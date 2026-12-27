import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';

/**
 * Captures the real Responses API request bodies emitted by the pinned Codex
 * 0.180.0 binary for this bot's Responses provider configuration, and checks
 * them against OpenAI's Sign in with ChatGPT preview limitations.
 */

const CODEX_BIN = resolve(import.meta.dir, '..', 'node_modules', '.bin', 'codex');
const RELAY_TOKEN = 'relay-run-token-not-a-real-credential';

const FORBIDDEN_FIELDS = [
  'background',
  'conversation',
  'max_output_tokens',
  'max_tool_calls',
  'metadata',
  'moderation',
  'multi_agent',
  'previous_response_id',
  'programmatic_tool_calling',
  'prompt',
  'prompt_cache_retention',
  'safety_identifier',
  'temperature',
  'top_logprobs',
  'top_p',
  'truncation',
  'user',
] as const;

const UNSUPPORTED_TOOL_TYPES = new Set([
  'tool_search',
  'programmatic_tool_calling',
  'image_generation',
  'file_search',
  'code_interpreter',
  'computer_use',
  'computer_use_preview',
  'mcp',
]);

type CapturedBody = Record<string, unknown>;

type RunningCodex = {
  child: ChildProcessWithoutNullStreams;
  send(method: string, params: unknown): Promise<Record<string, unknown>>;
  notifyInitialized(): void;
  stop(): Promise<void>;
};

type FakeResponsesServer = {
  url: string;
  captured: CapturedBody[];
  waitForRequest(index: number): Promise<CapturedBody>;
  close(): Promise<void>;
};

function startFakeResponsesServer(): Promise<FakeResponsesServer> {
  const captured: CapturedBody[] = [];
  const waiters = new Map<number, (body: CapturedBody) => void>();
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      if (req.method !== 'POST' || !req.url?.endsWith('/responses')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{"error":"not found"}');
        return;
      }
      const body = JSON.parse(raw) as CapturedBody;
      const index = captured.length;
      captured.push(body);
      waiters.get(index)?.(body);
      waiters.delete(index);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (event: Record<string, unknown>): void => {
        res.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
      };
      send({ type: 'response.created', response: { id: 'resp_1', model: body.model } });
      send({
        type: 'response.completed',
        response: {
          id: 'resp_1',
          model: body.model,
          status: 'completed',
          output: [
            {
              type: 'message',
              id: 'msg_1',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'ok' }],
            },
          ],
          usage: {
            input_tokens: 1,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 1,
          },
        },
      });
      res.end('data: [DONE]\n\n');
    });
  });
  const listening = Promise.withResolvers<number>();
  server.once('error', listening.reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    listening.resolve(typeof address === 'object' && address ? address.port : 0);
  });
  return listening.promise.then((port) => ({
    url: `http://127.0.0.1:${port}/v1`,
    captured,
    waitForRequest(index: number): Promise<CapturedBody> {
      const existing = captured[index];
      if (existing) return Promise.resolve(existing);
      const { promise, resolve: resolveRequest } = Promise.withResolvers<CapturedBody>();
      waiters.set(index, resolveRequest);
      return promise;
    },
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      }),
  }));
}

function threadIdOf(result: Record<string, unknown>): string {
  const thread = result.thread;
  if (
    typeof thread !== 'object' ||
    thread === null ||
    !('id' in thread) ||
    typeof thread.id !== 'string' ||
    thread.id.length === 0
  ) {
    throw new Error('thread/start did not return an id');
  }
  return thread.id;
}

function startCodex(options: {
  baseUrl: string;
  codexHome: string;
  extraConfig?: string[];
}): RunningCodex {
  const args = [
    'app-server',
    '--listen',
    'stdio://',
    '-c',
    'model_provider="slack_bot_relay"',
    '-c',
    'model_providers.slack_bot_relay.name="Slack Bot Relay"',
    '-c',
    `model_providers.slack_bot_relay.base_url="${options.baseUrl}"`,
    '-c',
    'model_providers.slack_bot_relay.env_key="CODEX_BOT_RELAY_TOKEN"',
    '-c',
    'model_providers.slack_bot_relay.wire_api="responses"',
    '-c',
    'model_providers.slack_bot_relay.requires_openai_auth=false',
    '-c',
    'model_providers.slack_bot_relay.supports_websockets=false',
    '-c',
    'web_search="live"',
    '-c',
    'project_doc_max_bytes=0',
    ...(options.extraConfig ?? []).flatMap((entry) => ['-c', entry]),
  ];
  const child = spawn(CODEX_BIN, args, {
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: options.codexHome,
      CODEX_HOME: options.codexHome,
      TMPDIR: tmpdir(),
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      NO_COLOR: '1',
      CODEX_BOT_RELAY_TOKEN: RELAY_TOKEN,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  let nextId = 1;
  const pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }
  >();
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline === -1) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line.length === 0) continue;
      const message = JSON.parse(line) as {
        id?: number;
        method?: string;
        result?: Record<string, unknown>;
        error?: unknown;
      };
      if (message.method === 'item/tool/call' && message.id !== undefined) {
        child.stdin.write(
          `${JSON.stringify({
            id: message.id,
            result: {
              contentItems: [{ type: 'inputText', text: 'ok' }],
              success: true,
            },
          })}\n`,
        );
        continue;
      }
      if (message.id !== undefined && pending.has(message.id)) {
        const waiter = pending.get(message.id)!;
        pending.delete(message.id);
        if (message.error !== undefined) {
          waiter.reject(new Error(JSON.stringify(message.error)));
        } else {
          waiter.resolve(message.result ?? {});
        }
      }
    }
  });
  child.once('exit', (code, signal) => {
    for (const waiter of pending.values()) {
      waiter.reject(
        new Error(`Codex exited (${String(signal ?? code)}): ${stderr.trim()}`),
      );
    }
    pending.clear();
  });

  return {
    child,
    send(method: string, params: unknown): Promise<Record<string, unknown>> {
      const id = nextId++;
      const { promise, resolve: resolveRequest, reject } = Promise.withResolvers<
        Record<string, unknown>
      >();
      pending.set(id, { resolve: resolveRequest, reject });
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      return promise;
    },
    notifyInitialized(): void {
      child.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`);
    },
    async stop(): Promise<void> {
      if (child.exitCode !== null || child.killed) return;
      const exited = Promise.withResolvers<void>();
      child.once('exit', () => exited.resolve());
      child.kill('SIGKILL');
      await exited.promise;
    },
  };
}

async function initialize(codex: RunningCodex): Promise<void> {
  await codex.send('initialize', {
    clientInfo: {
      name: 'slack_chatgpt_bot',
      title: 'Slack ChatGPT Bot',
      version: '0.1.0',
    },
    capabilities: { experimentalApi: true, requestAttestation: false },
  });
  codex.notifyInitialized();
}

const dynamicTools = [
  {
    type: 'function',
    name: 'echo_text',
    description: 'Echo text back.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
  {
    type: 'function',
    name: 'slack_post',
    description: 'Post a Slack message.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string' },
        text: { type: 'string' },
      },
      required: ['channel', 'text'],
    },
  },
];

function assertPreviewCompliant(body: CapturedBody): void {
  expect(body.store).toBe(false);
  expect(body.stream).toBe(true);
  expect(Array.isArray(body.input)).toBe(true);
  for (const field of FORBIDDEN_FIELDS) {
    expect(body[field]).toBeUndefined();
  }

  const input = body.input as Array<Record<string, unknown>>;
  for (const item of input) {
    if (item.type === 'message') {
      expect(item.role).not.toBe('system');
    }
  }

  const toolTypes: string[] = [];
  const topLevelTools = Array.isArray(body.tools)
    ? (body.tools as Array<Record<string, unknown>>)
    : [];
  for (const tool of topLevelTools) {
    expect(tool.type).not.toBe('function');
    expect(tool.type).not.toBe('custom');
    toolTypes.push(String(tool.type));
  }
  for (const item of input) {
    if (item.type !== 'additional_tools') continue;
    const tools = Array.isArray(item.tools) ? (item.tools as Array<Record<string, unknown>>) : [];
    for (const tool of tools) {
      if (tool.type === 'namespace') {
        expect(typeof tool.name).toBe('string');
        const nested = Array.isArray(tool.tools)
          ? (tool.tools as Array<Record<string, unknown>>)
          : [];
        for (const child of nested) {
          toolTypes.push(String(child.type));
        }
      } else {
        toolTypes.push(String(tool.type));
      }
    }
  }
  for (const type of toolTypes) {
    expect(UNSUPPORTED_TOOL_TYPES.has(type)).toBe(false);
  }
  expect(JSON.stringify(body)).not.toContain('"type":"tool_search"');
  expect(JSON.stringify(body)).not.toContain('programmatic_tool_calling');
}

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const task of cleanup.splice(0).reverse()) {
    try {
      await task();
    } catch {
      // Best-effort test cleanup.
    }
  }
});

describe('Codex 0.180.0 Responses preview compliance', () => {
  test('captured request bodies with dynamic tools, subagents, web search and classification obey preview limitations', async () => {
    const fake = await startFakeResponsesServer();
    cleanup.push(() => fake.close());
    const home = mkdtempSync(join(tmpdir(), 'codex-preview-'));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));

    // Normal run: dynamic tools, subagents, web search configuration.
    const runHome = join(home, 'run');
    mkdirSync(runHome, { recursive: true });
    const runCodex = startCodex({
      baseUrl: fake.url,
      codexHome: runHome,
      extraConfig: ['agents.enabled=true'],
    });
    cleanup.push(() => runCodex.stop());
    await initialize(runCodex);
    const thread = await runCodex.send('thread/start', {
      cwd: tmpdir(),
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'workspace-write',
      developerInstructions: 'Test developer instructions.',
      dynamicTools,
    });
    const threadId = threadIdOf(thread);
    await runCodex.send('turn/start', {
      threadId,
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      input: [{ type: 'text', text: 'Say ok', text_elements: [] }],
    });
    const normalBody = await fake.waitForRequest(0);
    await runCodex.stop();
    assertPreviewCompliant(normalBody);
    const normalJson = JSON.stringify(normalBody);
    expect(normalJson).toContain('echo_text');
    expect(normalJson).toContain('slack_post');
    expect(normalJson).toContain('spawn_agent');
    expect(normalJson).not.toContain(RELAY_TOKEN);
    const additional = (normalBody.input as Array<Record<string, unknown>>).find(
      (item) => item.type === 'additional_tools',
    );
    expect(additional).toBeDefined();
    expect(JSON.stringify(additional)).toContain('"type":"namespace"');

    // Classification: ephemeral isolated thread with no dynamic tools.
    const classifyHome = join(home, 'classify');
    mkdirSync(classifyHome, { recursive: true });
    const classifyCodex = startCodex({
      baseUrl: fake.url,
      codexHome: classifyHome,
      extraConfig: ['agents.enabled=false'],
    });
    cleanup.push(() => classifyCodex.stop());
    await initialize(classifyCodex);
    const classifyThread = await classifyCodex.send('thread/start', {
      cwd: tmpdir(),
      model: 'gpt-6-luna',
      ephemeral: true,
      sandbox: 'read-only',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      isolatedDynamicTools: true,
      environments: [],
      baseInstructions:
        'You are a classification helper. Reply with only the requested label. Do not use tools.',
      developerInstructions:
        'Classify the user text and reply with a short plain-text label only.',
    });
    const classifyThreadId = threadIdOf(classifyThread);
    await classifyCodex.send('turn/start', {
      threadId: classifyThreadId,
      model: 'gpt-6-luna',
      effort: 'low',
      summary: 'none',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      input: [{ type: 'text', text: 'hello', text_elements: [] }],
    });
    const classifyBody = await fake.waitForRequest(1);
    await classifyCodex.stop();
    assertPreviewCompliant(classifyBody);
    const classifyInput = classifyBody.input as Array<Record<string, unknown>>;
    expect(
      classifyInput.some(
        (item) => item.type === 'additional_tools' || item.type === 'message',
      ),
    ).toBe(true);
    expect(classifyBody.tools).toBeUndefined();
    expect(
      classifyInput.some(
        (item) =>
          item.type === 'additional_tools' &&
          Array.isArray(item.tools) &&
          item.tools.length > 0,
      ),
    ).toBe(false);
  }, 30000);
});
