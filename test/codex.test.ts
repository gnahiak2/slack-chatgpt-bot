import { EventEmitter } from 'node:events';
import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import type {
  AgentEvent,
  ModelProviderAccess,
  RunRequest,
  ToolContext,
  ToolDef,
} from '../src/contracts';
import {
  CODEX_RELAY_TOKEN_ENV,
  createCodexBackend,
  defaultCodexLauncher,
  type CodexBackendOptions,
  type CodexLaunchCommand,
  type CodexLauncher,
  type CodexSpawnProcess,
} from '../src/backend/codex';
import {
  JsonRpcClient,
  RpcClosedError,
  RpcProtocolError,
  RpcTimeoutError,
  killProcessesByUid,
  type RpcChildProcess,
  type RpcExitInfo,
} from '../src/backend/rpc';

const FAKE_SERVER_SOURCE = String.raw`
import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';

const scenario = process.argv[2] ?? 'text';
const outPath = process.argv[3] ?? '';
const log = [];
if (outPath) {
  writeFileSync(outPath + '.meta.json', JSON.stringify({ argv: process.argv, env: process.env }));
}
function writeLog() {
  if (outPath) writeFileSync(outPath, JSON.stringify(log));
}
function record(entry) {
  log.push(entry);
  writeLog();
}

let mainThreadId = 'thread-1';
let turnId = 'turn-1';
const pending = new Map();
let nextRequestId = 500;

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}
function notify(method, params) {
  send({ method, params });
}
function serverRequest(method, params, cb) {
  const id = nextRequestId++;
  pending.set(id, { method, cb });
  send({ method, id, params });
}
function finishTurn(text) {
  notify('item/completed', {
    threadId: mainThreadId,
    turnId,
    item: { id: 'msg-final', type: 'agentMessage', text, phase: 'final_answer' },
    completedAtMs: 1,
  });
  notify('turn/completed', {
    threadId: mainThreadId,
    turn: { id: turnId, status: 'completed', items: [], error: null },
  });
}
function usagePayload(total, last, threadId) {
  return {
    threadId,
    turnId,
    tokenUsage: {
      total,
      last,
      modelContextWindow: 1000,
    },
  };
}

function runTurn(params) {
  mainThreadId = params.threadId;
  turnId = 'turn-1';

  if (scenario === 'text' || scenario === 'skills') {
    notify('item/reasoning/summaryTextDelta', {
      threadId: mainThreadId,
      turnId,
      itemId: 'r1',
      delta: 'thinking',
      summaryIndex: 0,
    });
    notify('item/agentMessage/delta', {
      threadId: mainThreadId,
      turnId,
      itemId: 'm1',
      delta: 'Hel',
    });
    notify('item/agentMessage/delta', {
      threadId: mainThreadId,
      turnId,
      itemId: 'm1',
      delta: 'lo',
    });
    notify('turn/plan/updated', {
      threadId: mainThreadId,
      turnId,
      explanation: null,
      plan: [
        { step: 'One', status: 'completed' },
        { step: 'Two', status: 'inProgress' },
      ],
    });
    notify('item/completed', {
      threadId: mainThreadId,
      turnId,
      item: { id: 'm1', type: 'agentMessage', text: 'Hello', phase: 'final_answer' },
      completedAtMs: 1,
    });
    const first = {
      totalTokens: 30,
      inputTokens: 20,
      cachedInputTokens: 5,
      cacheWriteInputTokens: 0,
      outputTokens: 10,
      reasoningOutputTokens: 0,
    };
    notify('thread/tokenUsage/updated', usagePayload(first, first, mainThreadId));
    notify('thread/tokenUsage/updated', usagePayload(first, first, mainThreadId));
    notify(
      'thread/tokenUsage/updated',
      usagePayload(
        {
          totalTokens: 50,
          inputTokens: 35,
          cachedInputTokens: 5,
          cacheWriteInputTokens: 0,
          outputTokens: 15,
          reasoningOutputTokens: 0,
        },
        {
          totalTokens: 20,
          inputTokens: 15,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 5,
          reasoningOutputTokens: 0,
        },
        mainThreadId,
      ),
    );
    notify('turn/completed', {
      threadId: mainThreadId,
      turn: { id: turnId, status: 'completed', items: [], error: null },
    });
    return;
  }

  if (scenario === 'tool-ok' || scenario === 'tool-invalid') {
    serverRequest(
      'item/tool/call',
      {
        threadId: mainThreadId,
        turnId,
        callId: 'call-1',
        namespace: null,
        tool: 'echo_text',
        arguments: scenario === 'tool-ok' ? { text: 'hi' } : { text: 123 },
      },
      (response) => {
        record({ toolResult: response.result ?? response.error });
        finishTurn('Tool finished');
      },
    );
    return;
  }

  if (scenario === 'abort') {
    notify('item/agentMessage/delta', {
      threadId: mainThreadId,
      turnId,
      itemId: 'm1',
      delta: 'partial',
    });
    process.stdin.resume();
    return;
  }

  if (scenario === 'crash') {
    process.stdout.write(
      JSON.stringify({
        method: 'item/agentMessage/delta',
        params: {
          threadId: mainThreadId,
          turnId,
          itemId: 'm1',
          delta: 'before crash',
        },
      }) + '\n',
      () => process.exit(1),
    );
    return;
  }

  if (scenario === 'resume-fallback') {
    finishTurn('Fresh');
    return;
  }

  if (scenario === 'threads' || scenario === 'retention') {
    finishTurn('Threaded');
    return;
  }

  if (scenario === 'subagents') {
    notify('thread/started', {
      thread: {
        id: 'child-thread',
        parentThreadId: mainThreadId,
        ephemeral: false,
      },
    });
    notify('item/started', {
      threadId: mainThreadId,
      turnId,
      item: {
        id: 'collab-1',
        type: 'collabAgentToolCall',
        tool: 'spawnAgent',
        status: 'inProgress',
        senderThreadId: mainThreadId,
        receiverThreadIds: ['child-thread'],
        prompt: 'Research X',
        model: null,
        reasoningEffort: null,
        agentsStates: {},
      },
    });
    notify('item/agentMessage/delta', {
      threadId: 'child-thread',
      turnId: 'child-turn',
      itemId: 'child-msg',
      delta: 'child private text',
    });
    notify('item/started', {
      threadId: 'child-thread',
      turnId: 'child-turn',
      item: {
        id: 'cmd-1',
        type: 'commandExecution',
        command: 'ls -la',
        cwd: '/w',
        processId: null,
        source: 'agent',
        status: 'inProgress',
        aggregatedOutput: null,
        exitCode: null,
        durationMs: null,
        pluginId: null,
        scriptPath: null,
      },
    });
    notify('item/completed', {
      threadId: 'child-thread',
      turnId: 'child-turn',
      item: {
        id: 'cmd-1',
        type: 'commandExecution',
        command: 'ls -la',
        cwd: '/w',
        processId: null,
        source: 'agent',
        status: 'completed',
        aggregatedOutput: 'a\nb',
        exitCode: 0,
        durationMs: 5,
        pluginId: null,
        scriptPath: null,
      },
      completedAtMs: 1,
    });
    notify('item/completed', {
      threadId: mainThreadId,
      turnId,
      item: {
        id: 'collab-1',
        type: 'collabAgentToolCall',
        tool: 'spawnAgent',
        status: 'completed',
        senderThreadId: mainThreadId,
        receiverThreadIds: ['child-thread'],
        prompt: 'Research X',
        model: null,
        reasoningEffort: null,
        agentsStates: {},
      },
      completedAtMs: 1,
    });
    notify('item/completed', {
      threadId: mainThreadId,
      turnId,
      item: {
        id: 'msg-final',
        type: 'agentMessage',
        text: 'Subagents done',
        phase: 'final_answer',
      },
      completedAtMs: 1,
    });
    notify('turn/completed', {
      threadId: mainThreadId,
      turn: { id: turnId, status: 'completed', items: [], error: null },
    });
    return;
  }

  if (scenario === 'approvals') {
    const requests = [
      [
        'item/commandExecution/requestApproval',
        { itemId: 'i1', startedAtMs: 1, environmentId: null },
      ],
      ['item/fileChange/requestApproval', { itemId: 'i2', startedAtMs: 1 }],
      [
        'item/permissions/requestApproval',
        { itemId: 'i3', environmentId: null, startedAtMs: 1, cwd: '/tmp', reason: 'x', permissions: {} },
      ],
      [
        'item/tool/requestUserInput',
        { itemId: 'i4', questions: [], isBlocking: true },
      ],
      [
        'mcpServer/elicitation/request',
        { serverName: 'server', environmentId: null, mode: 'form', message: '?', requestedSchema: { type: 'object' } },
      ],
    ];
    const responses = {};
    let remaining = requests.length;
    for (const [method, extra] of requests) {
      serverRequest(method, { threadId: mainThreadId, turnId, ...extra }, (response) => {
        responses[method] = response.result ?? response.error;
        remaining -= 1;
        if (remaining === 0) {
          record({ approvals: responses });
          finishTurn('Approvals checked');
        }
      });
    }
    return;
  }

  if (scenario === 'classify') {
    notify('item/agentMessage/delta', {
      threadId: mainThreadId,
      turnId,
      itemId: 'm1',
      delta: 'y',
    });
    notify('item/agentMessage/delta', {
      threadId: mainThreadId,
      turnId,
      itemId: 'm1',
      delta: 'es',
    });
    finishTurn('yes');
    return;
  }

  if (scenario === 'env') {
    finishTurn('env-ok');
    return;
  }

  if (scenario === 'background') {
    const bg = spawn(
      process.execPath,
      ['-e', 'const a = new Int32Array(new SharedArrayBuffer(4)); Atomics.wait(a, 0, 0);'],
      { stdio: 'ignore' },
    );
    if (outPath) writeFileSync(outPath + '.bgpid', String(bg.pid ?? ''));
    finishTurn('Background spawned');
    return;
  }

  finishTurn('Done');
}

function handleMessage(message) {
  if (message.id !== undefined && message.method === undefined) {
    const entry = pending.get(message.id);
    if (entry) {
      pending.delete(message.id);
      entry.cb(message);
    }
    return;
  }
  if (message.method === undefined) return;
  if (message.id === undefined) {
    return;
  }
  const { id, method, params } = message;
  record({ method, params });
  switch (method) {
    case 'initialize':
      send({
        id,
        result: {
          userAgent: 'fake/0.180.0',
          codexHome: process.env.CODEX_HOME ?? '',
          platformFamily: 'unix',
          platformOs: 'linux',
        },
      });
      return;
    case 'skills/extraRoots/set':
      send({ id, result: {} });
      return;
    case 'thread/start': {
      const threadId = scenario === 'resume-fallback' ? 'fresh-thread' : 'thread-1';
      mainThreadId = threadId;
      send({
        id,
        result: { thread: { id: threadId, sessionId: threadId, ephemeral: false } },
      });
      return;
    }
    case 'thread/resume': {
      if (scenario === 'resume-fallback') {
        send({ id, error: { code: -32000, message: 'thread not found' } });
      } else {
        const threadId = params.threadId;
        mainThreadId = threadId;
        send({
          id,
          result: { thread: { id: threadId, sessionId: threadId, ephemeral: false } },
        });
      }
      return;
    }
    case 'thread/fork': {
      const threadId = 'forked-thread';
      mainThreadId = threadId;
      send({
        id,
        result: {
          thread: {
            id: threadId,
            sessionId: threadId,
            ephemeral: false,
            forkedFromId: params.threadId,
          },
        },
      });
      return;
    }
    case 'turn/start': {
      turnId = 'turn-1';
      send({ id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
      setImmediate(() => runTurn(params));
      return;
    }
    case 'turn/interrupt': {
      if (scenario === 'abort' && outPath) {
        writeFileSync(outPath + '.interrupt.json', JSON.stringify(params));
      }
      send({ id, result: {} });
      return;
    }
    case 'model/list':
      send({
        id,
        result: {
          data: [
            {
              id: 'gpt-test',
              model: 'gpt-test',
              displayName: 'GPT Test',
              isDefault: true,
              supportedReasoningEfforts: [
                { reasoningEffort: 'low' },
                { reasoningEffort: 'medium' },
                { reasoningEffort: 'high' },
                { reasoningEffort: 'xhigh' },
                { reasoningEffort: 'max' },
                { reasoningEffort: 'ultra' },
              ],
            },
            {
              id: 'gpt-empty',
              model: 'gpt-empty',
              displayName: 'GPT Empty',
              isDefault: false,
              supportedReasoningEfforts: [],
            },
          ],
          nextCursor: null,
        },
      });
      return;
    default:
      send({ id, error: { code: -32601, message: 'unknown method ' + method } });
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  while (true) {
    const newline = buffer.indexOf('\n');
    if (newline === -1) break;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line.length === 0) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    handleMessage(message);
  }
});
process.stdin.on('end', () => process.exit(0));
`;

type FakeChild = {
  child: RpcChildProcess;
  lines: Record<string, unknown>[];
  stdout: PassThrough;
  stderr: PassThrough;
  emitExit(code: number | null, signal?: NodeJS.Signals | null): void;
  send(message: unknown): void;
};

function createFakeChild(): FakeChild {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const lines: Record<string, unknown>[] = [];
  let buffer = '';
  stdin.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline === -1) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim().length > 0) {
        lines.push(JSON.parse(line) as Record<string, unknown>);
      }
    }
  });
  const fake = {
    stdin,
    stdout,
    stderr,
    pid: undefined,
    exitCode: null as number | null,
    kill: () => true,
    on: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.on(event, listener);
      return fake;
    },
  };
  return {
    child: fake as unknown as RpcChildProcess,
    lines,
    stdout,
    stderr,
    emitExit(code, signal = null) {
      fake.exitCode = code;
      emitter.emit('exit', code, signal);
    },
    send(message) {
      stdout.write(`${JSON.stringify(message)}\n`);
    },
  };
}

type TempRun = {
  dir: string;
  codexHome: string;
  cwd: string;
  logPath: string;
  launcher: CodexLauncher;
  readLog(): Record<string, unknown>[];
  meta(): { argv: string[]; env: Record<string, string> };
  cleanup(): void;
};

function prepareCodexHomeForUid(run: TempRun, uid: number): void {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return;
  mkdirSync(run.codexHome, { recursive: true, mode: 0o700 });
  chmodSync(run.dir, 0o755);
  chownSync(run.codexHome, uid, uid);
}

function makeTempRun(scenario: string): TempRun {
  const dir = mkdtempSync(join(tmpdir(), `codex-test-${scenario}-`));
  const codexHome = join(dir, 'codex-home');
  const cwd = join(dir, 'workspace');
  mkdirSync(cwd, { recursive: true });
  const logPath = join(dir, 'log.json');
  const launcher: CodexLauncher = (context) => ({
    command: process.execPath,
    args: [scriptPath, scenario, logPath],
    cwd: context.cwd,
    env: context.env,
  });
  return {
    dir,
    codexHome,
    cwd,
    logPath,
    launcher,
    readLog() {
      if (!existsSync(logPath)) return [];
      return JSON.parse(readFileSync(logPath, 'utf8')) as Record<string, unknown>[];
    },
    meta() {
      return JSON.parse(readFileSync(`${logPath}.meta.json`, 'utf8')) as {
        argv: string[];
        env: Record<string, string>;
      };
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

let scriptDir = '';
let scriptPath = '';

beforeAll(() => {
  scriptDir = mkdtempSync(join(tmpdir(), 'codex-fake-server-'));
  scriptPath = join(scriptDir, 'fake-app-server.mjs');
  writeFileSync(scriptPath, FAKE_SERVER_SOURCE, 'utf8');
});

afterAll(() => {
  rmSync(scriptDir, { recursive: true, force: true });
});

const PROVIDER: ModelProviderAccess = {
  baseUrl: 'http://127.0.0.1:9/v1',
  token: 'run-token-abc123',
};

function toolContext(): ToolContext {
  return {
    runId: 'run-1',
    userId: 'U1',
    teamId: 'T1',
    channelId: 'C1',
    threadTs: '1.1',
    messageTs: '1.2',
    isDm: true,
    scheduled: false,
    signal: new AbortController().signal,
  };
}

function baseRequest(run: TempRun, overrides: Partial<RunRequest> = {}): RunRequest {
  return {
    ctx: toolContext(),
    prompt: 'Hello',
    instructions: 'Answer briefly.',
    images: [],
    cwd: run.cwd,
    codexHome: run.codexHome,
    provider: PROVIDER,
    tools: [],
    approve: async () => true,
    ...overrides,
  };
}

function backendOptions(
  run: TempRun,
  overrides: Partial<CodexBackendOptions> = {},
): CodexBackendOptions {
  return {
    launcher: run.launcher,
    isRoot: false,
    baseEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    requestTimeoutMs: 5000,
    shutdownGraceMs: 150,
    abortGraceMs: 60,
    ...overrides,
  };
}

async function collect(iterable: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

function nextEventLoopTurn(): Promise<void> {
  const { promise, resolve: resolveTurn } = Promise.withResolvers<void>();
  setImmediate(resolveTurn);
  return promise;
}

const echoTool: ToolDef = {
  name: 'echo_text',
  description: 'Echo text back.',
  input: z.object({ text: z.string() }),
  readOnly: true,
  run: async (input) => ({ text: `echo: ${String(input.text)}` }),
};

describe('JsonRpcClient', () => {
  test('handles requests, notifications, server requests, bounded stderr, timeouts and exit rejection', async () => {
    const fake = createFakeChild();
    const notifications: { method: string; params: unknown }[] = [];
    const exits: RpcExitInfo[] = [];
    const client = new JsonRpcClient({
      child: fake.child,
      maxLineBytes: 128,
      maxStderrBytes: 8,
      requestTimeoutMs: 20,
      onNotification: (method, params) => notifications.push({ method, params }),
      onRequest: (method, params) => ({ method, params }),
      onExit: (info) => exits.push(info),
    });

    const pending = client.request('ping', { n: 1 });
    await nextEventLoopTurn();
    expect(fake.lines[0]).toEqual({ method: 'ping', id: 1, params: { n: 1 } });
    fake.send({ id: 1, result: { pong: true } });
    await expect(pending).resolves.toEqual({ pong: true });

    fake.send({ method: 'note', params: { a: 1 } });
    fake.send({ method: 'ask', id: 9, params: { q: 2 } });
    await nextEventLoopTurn();
    expect(notifications).toEqual([{ method: 'note', params: { a: 1 } }]);
    expect(fake.lines[1]).toEqual({ id: 9, result: { method: 'ask', params: { q: 2 } } });

    await expect(client.request('slow', {})).rejects.toBeInstanceOf(RpcTimeoutError);

    fake.stderr.write('1234567890');
    expect(client.stderr()).toContain('[truncated] 34567890');

    const hanging = client.request('hang', {});
    fake.emitExit(7, null);
    await expect(hanging).rejects.toBeInstanceOf(RpcClosedError);
    await expect(hanging).rejects.toThrow(/code 7/);
    expect(exits[0]?.code).toBe(7);

    const oversized = createFakeChild();
    const protocolErrors: RpcExitInfo[] = [];
    const bounded = new JsonRpcClient({
      child: oversized.child,
      maxLineBytes: 32,
      onExit: (info) => protocolErrors.push(info),
    });
    const waiting = bounded.request('never', {});
    oversized.stdout.write('x'.repeat(80));
    await expect(waiting).rejects.toBeInstanceOf(RpcProtocolError);
    expect(protocolErrors[0]?.error).toBeInstanceOf(RpcProtocolError);
  });
});

describe('CodexBackend', () => {
  test('default launcher spawns directly or through setpriv with cleared groups and no-new-privs', () => {
    const direct = defaultCodexLauncher({
      codexPath: '/usr/bin/codex',
      isRoot: false,
      cwd: '/work',
      env: { PATH: '/usr/bin' },
    });
    expect(direct).toEqual({
      command: '/usr/bin/codex',
      args: ['app-server', '--listen', 'stdio://'],
      cwd: '/work',
      env: { PATH: '/usr/bin' },
    });
    expect(() =>
      defaultCodexLauncher({
        codexPath: '/usr/bin/codex',
        isRoot: true,
        cwd: '/work',
        env: { PATH: '/usr/bin' },
      }),
    ).toThrow(/root.*uid/i);
    const container = defaultCodexLauncher({
      codexPath: '/usr/bin/codex',
      uid: 1000,
      gid: 1000,
      isRoot: true,
      cwd: '/work',
      env: { PATH: '/usr/bin' },
    });
    expect(container.command).toBe('setpriv');
    expect(container.args).toEqual([
      '--reuid=1000',
      '--regid=1000',
      '--clear-groups',
      '--no-new-privs',
      '--',
      '/usr/bin/codex',
      'app-server',
      '--listen',
      'stdio://',
    ]);
  });

  test('writes a locked-down config and a secret-free child environment', async () => {
    const run = makeTempRun('env');
    try {
      const backend = createCodexBackend(
        backendOptions(run, {
          baseEnv: {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            SLACK_BOT_TOKEN: 'xoxb-super-secret',
            OPENAI_API_KEY: 'sk-user-secret',
            ENCRYPTION_KEY: 'encryption-secret',
            ACCESS_TOKEN: 'chatgpt-access-token-secret',
            CHATGPT_ACCESS_TOKEN: 'chatgpt-plan-access-secret',
            HOME: '/root/should-not-leak',
            TMPDIR: '/tmp',
          },
        }),
      );
      const events = await collect(
        backend.run(baseRequest(run), new AbortController().signal),
      );
      expect(events.some((event) => event.type === 'done')).toBe(true);

      const meta = run.meta();
      expect(meta.env.CODEX_HOME).toBe(run.codexHome);
      expect(meta.env[CODEX_RELAY_TOKEN_ENV]).toBe(PROVIDER.token);
      expect(Object.keys(meta.env).sort()).toEqual(
        [
          'CODEX_BOT_RELAY_TOKEN',
          'CODEX_HOME',
          'HOME',
          'LANG',
          'LC_ALL',
          'NO_COLOR',
          'PATH',
          'TMPDIR',
        ].sort(),
      );
      const serializedEnv = JSON.stringify(meta.env);
      expect(serializedEnv).not.toContain('xoxb-super-secret');
      expect(serializedEnv).not.toContain('sk-user-secret');
      expect(serializedEnv).not.toContain('encryption-secret');
      expect(serializedEnv).not.toContain('chatgpt-access-token-secret');
      expect(serializedEnv).not.toContain('chatgpt-plan-access-secret');
      expect(serializedEnv).not.toContain('/root/should-not-leak');

      const initialize = run
        .readLog()
        .find((entry) => entry.method === 'initialize');
      expect(initialize?.params).toMatchObject({
        clientInfo: {
          name: 'slack_chatgpt_bot',
          title: 'Slack ChatGPT Bot',
          version: '0.1.0',
        },
      });

      const configPath = join(run.codexHome, 'config.toml');
      const mode = statSync(configPath).mode & 0o777;
      expect(mode).toBe(0o600);
      const config = readFileSync(configPath, 'utf8');
      expect(config).toContain('wire_api = "responses"');
      expect(config).toContain(`env_key = "${CODEX_RELAY_TOKEN_ENV}"`);
      expect(config).toContain('trust_level = "untrusted"');
      expect(config).toContain('hooks = false');
      expect(config).toContain('project_doc_max_bytes = 0');
      expect(config).toContain('inherit = "core"');
      expect(config).toContain('ignore_default_excludes = false');
      expect(config).toContain('"*KEY*" = "exclude"');
      expect(config).toContain('"*SECRET*" = "exclude"');
      expect(config).toContain('"*TOKEN*" = "exclude"');
      expect(config).toContain('enabled = true');
      expect(config).not.toContain(PROVIDER.token);
      expect(config).not.toContain('sk-user-secret');
      expect(config).not.toContain('xoxb-super-secret');
      expect(config).not.toContain('chatgpt-access-token-secret');
      expect(config).not.toContain('chatgpt-plan-access-secret');
    } finally {
      run.cleanup();
    }
  });

  test('streams text, reasoning, plan and cumulative usage without double counting', async () => {
    const run = makeTempRun('text');
    try {
      const skillDir = join(run.dir, 'skills');
      mkdirSync(skillDir, { recursive: true });
      const backend = createCodexBackend(
        backendOptions(run, {
          skillDirectories: [skillDir],
          maxToolResultChars: 12,
        }),
      );
      const events = await collect(
        backend.run(
          baseRequest(run, {
            tools: [
              {
                ...echoTool,
                inputJsonSchema: {
                  type: 'object',
                  properties: { text: { type: 'string', description: 'custom' } },
                  required: ['text'],
                },
              },
              {
                name: 'zod_tool',
                description: 'Plain zod tool',
                input: z.object({ count: z.number().int() }),
                readOnly: true,
                run: async () => ({ text: 'ok' }),
              },
            ],
          }),
          new AbortController().signal,
        ),
      );

      expect(events[0]).toEqual({ type: 'session', sessionId: 'thread-1' });
      expect(events.filter((event) => event.type === 'text_delta')).toEqual([
        { type: 'text_delta', text: 'Hel' },
        { type: 'text_delta', text: 'lo' },
      ]);
      expect(events.filter((event) => event.type === 'reasoning')).toEqual([
        { type: 'reasoning', text: 'thinking' },
      ]);
      expect(events.filter((event) => event.type === 'plan')).toEqual([
        {
          type: 'plan',
          steps: [
            { text: 'One', status: 'done' },
            { text: 'Two', status: 'active' },
          ],
        },
      ]);
      expect(events.filter((event) => event.type === 'usage')).toEqual([
        { type: 'usage', inputTokens: 20, cachedInputTokens: 5, outputTokens: 10 },
        { type: 'usage', inputTokens: 35, cachedInputTokens: 5, outputTokens: 15 },
      ]);
      expect(events.at(-1)).toEqual({ type: 'done', finalText: 'Hello' });

      const log = run.readLog();
      const skillCall = log.find((entry) => entry.method === 'skills/extraRoots/set');
      expect(skillCall?.params).toEqual({ extraRoots: [skillDir] });
      const threadStart = log.find((entry) => entry.method === 'thread/start');
      const params = threadStart?.params as Record<string, unknown>;
      expect(params.sandbox).toBe('workspace-write');
      expect(params.approvalPolicy).toBe('on-request');
      expect(params.approvalsReviewer).toBe('user');
      expect(params.developerInstructions).toBe('Answer briefly.');
      const dynamicTools = params.dynamicTools as Record<string, unknown>[];
      expect(dynamicTools[0]).toMatchObject({
        type: 'function',
        name: 'echo_text',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string', description: 'custom' } },
        },
      });
      const zodSchema = dynamicTools[1]?.inputSchema as Record<string, unknown>;
      expect(zodSchema.type).toBe('object');
      expect(zodSchema.$schema).toBeUndefined();
      expect(zodSchema.properties).toMatchObject({
        count: { type: 'integer' },
      });
    } finally {
      run.cleanup();
    }
  });

  test('allows danger-full-access only when the container uid boundary option is set', async () => {
    const run = makeTempRun('env');
    try {
      const backend = createCodexBackend(
        backendOptions(run, { containerUidIsBoundary: true }),
      );
      await collect(backend.run(baseRequest(run), new AbortController().signal));
      const threadStart = run
        .readLog()
        .find((entry) => entry.method === 'thread/start');
      const params = threadStart?.params as Record<string, unknown>;
      expect(params.sandbox).toBe('danger-full-access');
    } finally {
      run.cleanup();
    }
  });

  test('executes dynamic tools with validated input, abort signal and bounded results', async () => {
    const run = makeTempRun('tool-ok');
    try {
      let seenContext: ToolContext | undefined;
      let seenInput: Record<string, unknown> | undefined;
      const longTool: ToolDef = {
        name: 'echo_text',
        description: 'Echo text back.',
        input: z.object({ text: z.string() }),
        readOnly: true,
        run: async (input, ctx) => {
          seenInput = input;
          seenContext = ctx;
          return { text: 'x'.repeat(50) };
        },
      };
      const backend = createCodexBackend(
        backendOptions(run, { maxToolResultChars: 12 }),
      );
      const events = await collect(
        backend.run(
          baseRequest(run, { tools: [longTool] }),
          new AbortController().signal,
        ),
      );
      expect(seenInput).toEqual({ text: 'hi' });
      expect(seenContext?.signal).toBeInstanceOf(AbortSignal);
      expect(seenContext?.userId).toBe('U1');
      expect(
        events.filter(
          (event) => event.type === 'tool_start' || event.type === 'tool_end',
        ),
      ).toEqual([
        {
          type: 'tool_start',
          id: 'call-1',
          name: 'echo_text',
          label: 'echo_text',
        },
        { type: 'tool_end', id: 'call-1', ok: true },
      ]);
      expect(events.at(-1)).toEqual({ type: 'done', finalText: 'Tool finished' });
      const toolResult = run
        .readLog()
        .find((entry) => 'toolResult' in entry)?.toolResult as {
        contentItems: { type: string; text: string }[];
        success: boolean;
      };
      expect(toolResult.success).toBe(true);
      expect(toolResult.contentItems[0]?.text).toBe('xxxxxxxxxxx…');
    } finally {
      run.cleanup();
    }
  });

  test('rejects invalid dynamic tool arguments before running the tool', async () => {
    const run = makeTempRun('tool-invalid');
    try {
      let runs = 0;
      const tool: ToolDef = {
        name: 'echo_text',
        description: 'Echo text back.',
        input: z.object({ text: z.string() }),
        readOnly: true,
        run: async () => {
          runs += 1;
          return { text: 'should not run' };
        },
      };
      const backend = createCodexBackend(backendOptions(run));
      const events = await collect(
        backend.run(
          baseRequest(run, { tools: [tool] }),
          new AbortController().signal,
        ),
      );
      expect(runs).toBe(0);
      const end = events.find((event) => event.type === 'tool_end');
      expect(end).toMatchObject({ type: 'tool_end', id: 'call-1', ok: false });
      if (end?.type === 'tool_end') {
        expect(end.detail).toContain('Invalid arguments');
      }
      const toolResult = run
        .readLog()
        .find((entry) => 'toolResult' in entry)?.toolResult as {
        contentItems: { text: string }[];
        success: boolean;
      };
      expect(toolResult.success).toBe(false);
      expect(toolResult.contentItems[0]?.text).toContain('Invalid arguments');
    } finally {
      run.cleanup();
    }
  });

  test('abort sends turn/interrupt and kills the process group after the grace period', async () => {
    const run = makeTempRun('abort');
    try {
      let spawnedPid: number | undefined;
      const spawnProcess: CodexSpawnProcess = (command, args, options) => {
        const child = spawn(command, [...args], {
          cwd: options.cwd,
          env: options.env,
          stdio: 'pipe',
          detached: options.detached,
        });
        spawnedPid = child.pid;
        return child as unknown as RpcChildProcess;
      };
      const backend = createCodexBackend(
        backendOptions(run, { spawnProcess, abortGraceMs: 80 }),
      );
      const controller = new AbortController();
      const iterator = backend.run(
        baseRequest(run),
        controller.signal,
      )[Symbol.asyncIterator]();
      const first = await iterator.next();
      expect(first.value).toEqual({ type: 'session', sessionId: 'thread-1' });
      controller.abort();
      const rest: AgentEvent[] = [];
      for (;;) {
        const next = await iterator.next();
        if (next.done) break;
        rest.push(next.value);
      }
      expect(rest).toContainEqual({
        type: 'error',
        code: 'cancelled',
        message: 'Run cancelled',
      });
      expect(run.readLog().some((entry) => entry.method === 'turn/interrupt')).toBe(true);
      expect(existsSync(`${run.logPath}.interrupt.json`)).toBe(true);
      expect(spawnedPid).toBeDefined();
      expect(() => process.kill(spawnedPid as number, 0)).toThrow();
    } finally {
      run.cleanup();
    }
  });

  test('reports a typed backend error when the process crashes mid-turn', async () => {
    const run = makeTempRun('crash');
    try {
      const backend = createCodexBackend(backendOptions(run));
      const events = await collect(
        backend.run(baseRequest(run), new AbortController().signal),
      );
      expect(events).toContainEqual({
        type: 'text_delta',
        text: 'before crash',
      });
      const error = events.find((event) => event.type === 'error');
      expect(error).toMatchObject({ type: 'error', code: 'backend' });
      if (error?.type === 'error') {
        expect(error.message).toContain('exit code 1');
      }
    } finally {
      run.cleanup();
    }
  });

  test('falls back to a fresh thread and emits its session id when resume fails as missing', async () => {
    const run = makeTempRun('resume-fallback');
    try {
      const backend = createCodexBackend(backendOptions(run));
      const events = await collect(
        backend.run(
          baseRequest(run, { resume: 'missing-thread', fork: false }),
          new AbortController().signal,
        ),
      );
      expect(events[0]).toEqual({ type: 'session', sessionId: 'fresh-thread' });
      expect(events.at(-1)).toEqual({ type: 'done', finalText: 'Fresh' });
      const methods = run.readLog().map((entry) => entry.method);
      expect(methods.indexOf('thread/resume')).toBeGreaterThanOrEqual(0);
      expect(methods.indexOf('thread/start')).toBeGreaterThan(
        methods.indexOf('thread/resume'),
      );
    } finally {
      run.cleanup();
    }
  });

  test('supports start, resume and fork with model, effort, instructions and localImage inputs', async () => {
    const run = makeTempRun('threads');
    try {
      const backend = createCodexBackend(backendOptions(run));
      const resumeEvents = await collect(
        backend.run(
          baseRequest(run, {
            resume: 'existing-thread',
            model: 'gpt-test',
            effort: 'high',
            images: ['/tmp/a.png'],
          }),
          new AbortController().signal,
        ),
      );
      expect(resumeEvents[0]).toEqual({
        type: 'session',
        sessionId: 'existing-thread',
      });
      const log = run.readLog();
      const forkRun = makeTempRun('threads');
      try {
        const forkBackend = createCodexBackend(backendOptions(forkRun));
        const forkEvents = await collect(
          forkBackend.run(
            baseRequest(forkRun, { resume: 'existing-thread', fork: true }),
            new AbortController().signal,
          ),
        );
        expect(forkEvents[0]).toEqual({
          type: 'session',
          sessionId: 'forked-thread',
        });
        const fork = forkRun
          .readLog()
          .find((entry) => entry.method === 'thread/fork');
        expect(fork?.params).toMatchObject({
          threadId: 'existing-thread',
          excludeTurns: true,
        });
      } finally {
        forkRun.cleanup();
      }
      const resume = log.find((entry) => entry.method === 'thread/resume');
      expect(resume?.params).toMatchObject({
        threadId: 'existing-thread',
        model: 'gpt-test',
        developerInstructions: 'Answer briefly.',
        excludeTurns: true,
        sandbox: 'workspace-write',
      });
      const turns = log.filter((entry) => entry.method === 'turn/start');
      expect(turns[0]?.params).toMatchObject({
        threadId: 'existing-thread',
        model: 'gpt-test',
        effort: 'high',
      });
      const input = (turns[0]?.params as Record<string, unknown>).input as Record<
        string,
        unknown
      >[];
      expect(input).toContainEqual({ type: 'localImage', path: '/tmp/a.png' });
    } finally {
      run.cleanup();
    }
  });

  test('maps nested subagent activity with parent ids and keeps child text out of the final answer', async () => {
    const run = makeTempRun('subagents');
    try {
      const backend = createCodexBackend(backendOptions(run));
      const events = await collect(
        backend.run(baseRequest(run), new AbortController().signal),
      );
      expect(events.filter((event) => event.type === 'text_delta')).toEqual([]);
      expect(
        events.filter(
          (event) => event.type === 'tool_start' || event.type === 'tool_end',
        ),
      ).toEqual([
        {
          type: 'tool_start',
          id: 'collab-1',
          name: 'spawnAgent',
          label: 'Research X',
        },
        {
          type: 'tool_start',
          id: 'cmd-1',
          name: 'command',
          label: 'ls -la',
          parentId: 'collab-1',
        },
        {
          type: 'tool_end',
          id: 'cmd-1',
          ok: true,
          detail: 'completed (exit 0)',
        },
        {
          type: 'tool_end',
          id: 'collab-1',
          ok: true,
          detail: 'completed',
        },
      ]);
      expect(events.at(-1)).toEqual({
        type: 'done',
        finalText: 'Subagents done',
      });
    } finally {
      run.cleanup();
    }
  });

  test('declines unexpected approval and elicitation server requests', async () => {
    const run = makeTempRun('approvals');
    try {
      const backend = createCodexBackend(backendOptions(run));
      const events = await collect(
        backend.run(baseRequest(run), new AbortController().signal),
      );
      expect(events.at(-1)).toEqual({
        type: 'done',
        finalText: 'Approvals checked',
      });
      const approvals = run
        .readLog()
        .find((entry) => 'approvals' in entry)?.approvals as Record<
        string,
        unknown
      >;
      expect(approvals['item/commandExecution/requestApproval']).toEqual({
        decision: 'decline',
      });
      expect(approvals['item/fileChange/requestApproval']).toEqual({
        decision: 'decline',
      });
      expect(approvals['item/permissions/requestApproval']).toEqual({
        permissions: {},
        scope: 'turn',
      });
      expect(approvals['item/tool/requestUserInput']).toEqual({ answers: {} });
      expect(approvals['mcpServer/elicitation/request']).toEqual({
        action: 'decline',
        content: null,
        _meta: null,
      });
    } finally {
      run.cleanup();
    }
  });

  test('listModels uses model/list and filters reasoning efforts to supported values', async () => {
    const run = makeTempRun('models');
    try {
      const backend = createCodexBackend(backendOptions(run));
      const models = await backend.listModels({
        provider: PROVIDER,
        codexHome: run.codexHome,
      });
      expect(models).toEqual([
        {
          id: 'gpt-test',
          label: 'GPT Test',
          efforts: ['low', 'medium', 'high', 'xhigh'],
          isDefault: true,
        },
        {
          id: 'gpt-empty',
          label: 'GPT Empty',
          efforts: [],
          isDefault: false,
        },
      ]);
      expect(run.readLog().some((entry) => entry.method === 'model/list')).toBe(true);
    } finally {
      run.cleanup();
    }
  });

  test('classify uses an ephemeral tool-free isolated thread and returns the answer text', async () => {
    const run = makeTempRun('classify');
    try {
      const backend = createCodexBackend(
        backendOptions(run, { classifyModel: 'gpt-test' }),
      );
      const answer = await backend.classify({
        text: 'Is this a question?',
        provider: PROVIDER,
        codexHome: run.codexHome,
      });
      expect(answer).toBe('yes');
      const log = run.readLog();
      const threadStart = log.find((entry) => entry.method === 'thread/start');
      expect(threadStart?.params).toMatchObject({
        model: 'gpt-test',
        ephemeral: true,
        isolatedDynamicTools: true,
        environments: [],
        approvalPolicy: 'never',
      });
      const threadParams = threadStart?.params as Record<string, unknown>;
      expect(threadParams.dynamicTools).toBeUndefined();
      const turnStart = log.find((entry) => entry.method === 'turn/start');
      expect(turnStart?.params).toMatchObject({
        model: 'gpt-test',
        effort: 'low',
      });
      expect(
        log.some(
          (entry) =>
            entry.method === 'item/tool/call' ||
            entry.method === 'skills/extraRoots/set',
        ),
      ).toBe(false);
    } finally {
      run.cleanup();
    }
  });

  test('refuses to launch Codex as root without a uid and gid', async () => {
    const run = makeTempRun('env');
    try {
      const backend = createCodexBackend(
        backendOptions(run, { isRoot: true }),
      );
      const events = await collect(
        backend.run(baseRequest(run), new AbortController().signal),
      );
      const error = events.find((event) => event.type === 'error');
      expect(error).toMatchObject({ type: 'error', code: 'backend' });
      if (error?.type === 'error') {
        expect(error.message).toMatch(/root.*uid/i);
      }
      await expect(
        backend.listModels({ provider: PROVIDER, codexHome: run.codexHome }),
      ).rejects.toThrow(/root.*uid/i);
      await expect(
        backend.classify({
          text: 'hello',
          provider: PROVIDER,
          codexHome: run.codexHome,
        }),
      ).rejects.toThrow(/root.*uid/i);
      expect(existsSync(join(run.codexHome, 'config.toml'))).toBe(false);
      expect(run.readLog()).toEqual([]);
    } finally {
      run.cleanup();
    }
  });

  test('run, listModels and classify launch Codex through setpriv with the user uid and gid', async () => {
    const run = makeTempRun('env');
    const modelRun = makeTempRun('models');
    const classifyRun = makeTempRun('classify');
    try {
      const commands: CodexLaunchCommand[] = [];
      const wrapLauncher = (target: TempRun): CodexLauncher => {
        return (context) => {
          commands.push(
            defaultCodexLauncher({ ...context, codexPath: '/usr/bin/codex' }),
          );
          return target.launcher(context);
        };
      };
      const shared = {
        isRoot: false,
        listProcesses: () => [],
        killProcess: () => {},
      };
      const runBackend = createCodexBackend(
        backendOptions(run, { ...shared, launcher: wrapLauncher(run) }),
      );
      const runEvents = await collect(
        runBackend.run(
          baseRequest(run, { uid: 20_001, gid: 20_001 }),
          new AbortController().signal,
        ),
      );
      expect(runEvents.at(-1)).toEqual({ type: 'done', finalText: 'env-ok' });

      const modelBackend = createCodexBackend(
        backendOptions(modelRun, {
          ...shared,
          launcher: wrapLauncher(modelRun),
        }),
      );
      await modelBackend.listModels({
        provider: PROVIDER,
        codexHome: modelRun.codexHome,
        uid: 20_001,
        gid: 20_001,
      });

      const classifyBackend = createCodexBackend(
        backendOptions(classifyRun, {
          ...shared,
          launcher: wrapLauncher(classifyRun),
        }),
      );
      await classifyBackend.classify({
        text: 'hello',
        provider: PROVIDER,
        codexHome: classifyRun.codexHome,
        uid: 20_001,
        gid: 20_001,
      });

      expect(commands).toHaveLength(3);
      for (const command of commands) {
        expect(command.command).toBe('setpriv');
        expect(command.args).toEqual([
          '--reuid=20001',
          '--regid=20001',
          '--clear-groups',
          '--no-new-privs',
          '--',
          '/usr/bin/codex',
          'app-server',
          '--listen',
          'stdio://',
        ]);
      }
    } finally {
      run.cleanup();
      modelRun.cleanup();
      classifyRun.cleanup();
    }
  });

  test('refuses a symlinked codexHome without writing through it', async () => {
    const run = makeTempRun('env');
    try {
      const victimDir = join(run.dir, 'victim');
      mkdirSync(victimDir);
      const linkedHome = join(run.dir, 'codex-link');
      symlinkSync(victimDir, linkedHome);
      const backend = createCodexBackend(backendOptions(run));
      const events = await collect(
        backend.run(
          baseRequest(run, { codexHome: linkedHome }),
          new AbortController().signal,
        ),
      );
      const error = events.find((event) => event.type === 'error');
      expect(error).toMatchObject({ type: 'error', code: 'backend' });
      if (error?.type === 'error') {
        expect(error.message).toMatch(/non-directory or symlink/i);
      }
      expect(existsSync(join(victimDir, 'config.toml'))).toBe(false);
      expect(run.readLog()).toEqual([]);
    } finally {
      run.cleanup();
    }
  });

  test('kills a background child in the process group after the leader exits', async () => {
    const run = makeTempRun('background');
    let bgPid = 0;
    try {
      const backend = createCodexBackend(backendOptions(run));
      const events = await collect(
        backend.run(baseRequest(run), new AbortController().signal),
      );
      expect(events.at(-1)).toEqual({
        type: 'done',
        finalText: 'Background spawned',
      });
      bgPid = Number(readFileSync(`${run.logPath}.bgpid`, 'utf8'));
      expect(bgPid).toBeGreaterThan(0);
      let alive = true;
      for (let attempt = 0; attempt < 2000; attempt += 1) {
        try {
          process.kill(bgPid, 0);
        } catch {
          alive = false;
          break;
        }
        await nextEventLoopTurn();
      }
      expect(alive).toBe(false);
    } finally {
      if (bgPid > 0) {
        try {
          process.kill(bgPid, 'SIGKILL');
        } catch {
          // Already reaped.
        }
      }
      run.cleanup();
    }
  });

  test('keeps concurrent same-uid runs alive and sweeps the uid only after the last finishes', async () => {
    const run = makeTempRun('env');
    const uid = 20_001;
    prepareCodexHomeForUid(run, uid);
    try {
      type HoldChild = {
        child: RpcChildProcess;
        turnStarted: Promise<void>;
        readonly prompt: string | undefined;
        complete(text: string): void;
      };
      const createHoldChild = (): HoldChild => {
        const emitter = new EventEmitter();
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        let buffer = '';
        let exitCode: number | null = null;
        let prompt: string | undefined;
        const started = Promise.withResolvers<void>();
        const send = (message: unknown): void => {
          stdout.write(`${JSON.stringify(message)}\n`);
        };
        const fake = {
          stdin,
          stdout,
          stderr,
          pid: undefined as number | undefined,
          get exitCode(): number | null {
            return exitCode;
          },
          kill: () => {
            if (exitCode === null) {
              exitCode = 0;
              emitter.emit('exit', 0, null);
            }
            return true;
          },
          on: (event: string, listener: (...args: unknown[]) => void) => {
            emitter.on(event, listener);
            return fake;
          },
        };
        stdin.on('finish', () => {
          if (exitCode === null) {
            exitCode = 0;
            emitter.emit('exit', 0, null);
          }
        });
        stdin.on('data', (chunk: Buffer) => {
          buffer += chunk.toString('utf8');
          for (;;) {
            const newline = buffer.indexOf('\n');
            if (newline === -1) break;
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            if (line.trim().length === 0) continue;
            const message = JSON.parse(line) as {
              id?: number | string;
              method?: string;
              params?: { input?: Array<{ text?: string }> };
            };
            if (message.id === undefined) continue;
            if (message.method === 'initialize') {
              send({ id: message.id, result: {} });
            } else if (message.method === 'thread/start') {
              send({ id: message.id, result: { thread: { id: 'thread-1' } } });
            } else if (message.method === 'turn/start') {
              prompt = message.params?.input?.[0]?.text;
              send({ id: message.id, result: { turn: { id: 'turn-1' } } });
              started.resolve();
            } else if (message.method === 'turn/interrupt') {
              send({ id: message.id, result: {} });
            } else {
              send({ id: message.id, result: {} });
            }
          }
        });
        return {
          child: fake as unknown as RpcChildProcess,
          turnStarted: started.promise,
          get prompt() {
            return prompt;
          },
          complete(text: string) {
            send({
              method: 'item/completed',
              params: {
                threadId: 'thread-1',
                turnId: 'turn-1',
                item: {
                  id: 'm1',
                  type: 'agentMessage',
                  text,
                  phase: 'final_answer',
                },
              },
            });
            send({
              method: 'turn/completed',
              params: {
                threadId: 'thread-1',
                turn: { id: 'turn-1', status: 'completed' },
              },
            });
          },
        };
      };

      const children: HoldChild[] = [];
      const spawned = [
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
      ];
      let listCalls = 0;
      let survivors = [{ pid: 9001, uid }];
      const killed: number[] = [];
      const backend = createCodexBackend(
        backendOptions(run, {
          isRoot: true,
          launcher: (context) => ({
            command: 'codex',
            args: ['app-server', '--listen', 'stdio://'],
            cwd: context.cwd,
            env: context.env,
          }),
          spawnProcess: () => {
            const index = children.length;
            const child = createHoldChild();
            children.push(child);
            spawned[index]?.resolve();
            return child.child;
          },
          listProcesses: () => {
            listCalls += 1;
            return survivors.map((entry) => ({ ...entry }));
          },
          killProcess: (pid) => {
            killed.push(pid);
            survivors = survivors.filter((entry) => entry.pid !== pid);
          },
        }),
      );

      const runA = collect(
        backend.run(
          baseRequest(run, { uid, gid: uid, prompt: 'run-a' }),
          new AbortController().signal,
        ),
      );
      const runB = collect(
        backend.run(
          baseRequest(run, { uid, gid: uid, prompt: 'run-b' }),
          new AbortController().signal,
        ),
      );
      await Promise.all([spawned[0]!.promise, spawned[1]!.promise]);
      await Promise.all([children[0]!.turnStarted, children[1]!.turnStarted]);

      const childFor = (prompt: string): HoldChild => {
        const match = children.find((child) => child.prompt === prompt);
        if (!match) throw new Error(`Missing child for ${prompt}`);
        return match;
      };

      childFor('run-a').complete('first');
      const eventsA = await runA;
      expect(eventsA.at(-1)).toEqual({ type: 'done', finalText: 'first' });
      expect(listCalls).toBe(0);
      expect(killed).toEqual([]);

      childFor('run-b').complete('second');
      const eventsB = await runB;
      expect(eventsB.at(-1)).toEqual({ type: 'done', finalText: 'second' });
      expect(listCalls).toBeGreaterThanOrEqual(1);
      expect(killed).toEqual([9001]);
    } finally {
      run.cleanup();
    }
  });

  test('never signals uid 0 or a uid outside the allocated range', async () => {
    let listCalls = 0;
    const killed: number[] = [];
    const options = {
      minUid: 20_000,
      maxUid: 59_999,
      listProcesses: () => {
        listCalls += 1;
        return [{ pid: 4321, uid: 0 }];
      },
      killProcess: (pid: number) => {
        killed.push(pid);
      },
    };
    await killProcessesByUid(0, options);
    await killProcessesByUid(19_999, options);
    await killProcessesByUid(60_000, options);
    expect(listCalls).toBe(0);
    expect(killed).toEqual([]);
  });
});

type SseEvent = { type: string } & Record<string, unknown>;

function sseTextEvents(model: string, text: string, counter: number): SseEvent[] {
  const id = `msg_${counter}`;
  const responseId = `resp_${counter}`;
  const now = Math.floor(Date.now() / 1000);
  const messageItem = {
    id,
    type: 'message',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
  const usage = {
    input_tokens: 10,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 15,
  };
  return [
    {
      type: 'response.created',
      response: {
        id: responseId,
        object: 'response',
        created_at: now,
        status: 'in_progress',
        model,
        output: [],
        usage: null,
      },
    },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { id, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
    },
    {
      type: 'response.content_part.added',
      item_id: id,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    },
    {
      type: 'response.output_text.delta',
      item_id: id,
      output_index: 0,
      content_index: 0,
      delta: text,
    },
    {
      type: 'response.output_text.done',
      item_id: id,
      output_index: 0,
      content_index: 0,
      text,
    },
    {
      type: 'response.content_part.done',
      item_id: id,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text, annotations: [] },
    },
    { type: 'response.output_item.done', output_index: 0, item: messageItem },
    {
      type: 'response.completed',
      response: {
        id: responseId,
        object: 'response',
        created_at: now,
        status: 'completed',
        model,
        output: [messageItem],
        usage,
      },
    },
  ];
}

function sseFunctionCallEvents(
  model: string,
  name: string,
  args: Record<string, unknown>,
  counter: number,
): SseEvent[] {
  const id = `fc_${counter}`;
  const responseId = `resp_${counter}`;
  const now = Math.floor(Date.now() / 1000);
  const argsText = JSON.stringify(args);
  const callItem = {
    id,
    type: 'function_call',
    status: 'completed',
    call_id: `call_${counter}`,
    name,
    arguments: argsText,
  };
  const usage = {
    input_tokens: 12,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 4,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 16,
  };
  return [
    {
      type: 'response.created',
      response: {
        id: responseId,
        object: 'response',
        created_at: now,
        status: 'in_progress',
        model,
        output: [],
        usage: null,
      },
    },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: {
        id,
        type: 'function_call',
        status: 'in_progress',
        call_id: `call_${counter}`,
        name,
        arguments: '',
      },
    },
    {
      type: 'response.function_call_arguments.delta',
      item_id: id,
      output_index: 0,
      delta: argsText,
    },
    {
      type: 'response.function_call_arguments.done',
      item_id: id,
      output_index: 0,
      arguments: argsText,
    },
    { type: 'response.output_item.done', output_index: 0, item: callItem },
    {
      type: 'response.completed',
      response: {
        id: responseId,
        object: 'response',
        created_at: now,
        status: 'completed',
        model,
        output: [callItem],
        usage,
      },
    },
  ];
}

async function startFakeResponsesServer(
  token: string,
  build: (body: Record<string, unknown>, requestCount: number) => SseEvent[],
): Promise<{
  baseUrl: string;
  requests: Record<string, unknown>[];
  close(): Promise<void>;
}> {
  const requests: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (req.method !== 'POST' || !(req.url ?? '').endsWith('/responses')) {
        res.statusCode = 404;
        res.end('not found');
        return;
      }
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.statusCode = 401;
        res.end('unauthorized');
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        res.statusCode = 400;
        res.end('bad json');
        return;
      }
      requests.push(body);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      let events: SseEvent[];
      try {
        events = build(body, requests.length);
      } catch {
        res.end();
        return;
      }
      for (const event of events) {
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      res.end();
    });
  });
  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const address = server.address();
  const port =
    typeof address === 'object' && address !== null ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      }),
  };
}

const codexBinary = resolve(
  import.meta.dir,
  '..',
  'node_modules',
  '@openai',
  'codex',
  'bin',
  'codex.js',
);

describe('real codex binary', () => {
  test.skipIf(!existsSync(codexBinary))(
    'completes a text turn and a dynamic tool call against a fake Responses API',
    async () => {
      const token = 'relay-token-real-test';
      const dir = mkdtempSync(join(tmpdir(), 'codex-real-'));
      const codexHome = join(dir, 'codex-home');
      const cwd = join(dir, 'workspace');
      mkdirSync(cwd, { recursive: true });
      let server: Awaited<ReturnType<typeof startFakeResponsesServer>> | undefined;
      try {
        server = await startFakeResponsesServer(token, (body, count) => {
          const model = typeof body.model === 'string' ? body.model : 'gpt-5.6-sol';
          return sseTextEvents(model, `Hello from fake model #${count}`, count);
        });
        const backend = createCodexBackend({
          codexPath: codexBinary,
          isRoot: false,
          requestTimeoutMs: 30_000,
          shutdownGraceMs: 1000,
          abortGraceMs: 1000,
        });
        const events = await collect(
          backend.run(
            {
              ctx: toolContext(),
              prompt: 'Say hello.',
              instructions: 'Answer briefly.',
              images: [],
              model: 'gpt-5.6-sol',
              effort: 'low',
              cwd,
              codexHome,
              provider: { baseUrl: server.baseUrl, token },
              tools: [],
              approve: async () => true,
            },
            new AbortController().signal,
          ),
        );
        expect(events.find((event) => event.type === 'error')).toBeUndefined();
        const done = events.at(-1);
        expect(done?.type).toBe('done');
        if (done?.type === 'done') {
          expect(done.finalText).toContain('Hello from fake model');
        }
        expect(server.requests.length).toBeGreaterThanOrEqual(1);
        await server.close();
        server = undefined;

        let toolExecuted = 0;
        server = await startFakeResponsesServer(token, (body, count) => {
          const model = typeof body.model === 'string' ? body.model : 'gpt-5.6-sol';
          if (count === 1) {
            return sseFunctionCallEvents(
              model,
              'echo_text',
              { text: 'hi' },
              count,
            );
          }
          const input = Array.isArray(body.input) ? body.input : [];
          const output = input.find(
            (item) =>
              typeof item === 'object' &&
              item !== null &&
              (item as Record<string, unknown>).type === 'function_call_output',
          ) as Record<string, unknown> | undefined;
          const outputText = typeof output?.output === 'string' ? output.output : '';
          return sseTextEvents(model, `Tool said ${outputText}`, count);
        });
        const toolEvents = await collect(
          backend.run(
            {
              ctx: toolContext(),
              prompt: 'Use the echo tool.',
              instructions: 'Use tools when asked.',
              images: [],
              model: 'gpt-5.6-sol',
              effort: 'low',
              cwd,
              codexHome,
              provider: { baseUrl: server.baseUrl, token },
              tools: [
                {
                  name: 'echo_text',
                  description: 'Echo text back.',
                  input: z.object({ text: z.string() }),
                  readOnly: true,
                  run: async (input) => {
                    toolExecuted += 1;
                    return { text: `echo: ${String(input.text)}` };
                  },
                },
              ],
              approve: async () => true,
            },
            new AbortController().signal,
          ),
        );
        expect(toolEvents.find((event) => event.type === 'error')).toBeUndefined();
        expect(toolExecuted).toBe(1);
        expect(
          toolEvents.some(
            (event) => event.type === 'tool_end' && event.ok === true,
          ),
        ).toBe(true);
        const toolDone = toolEvents.at(-1);
        expect(toolDone?.type).toBe('done');
        if (toolDone?.type === 'done') {
          expect(toolDone.finalText).toContain('echo: hi');
        }
        expect(server.requests.length).toBe(2);
      } finally {
        if (server) await server.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
