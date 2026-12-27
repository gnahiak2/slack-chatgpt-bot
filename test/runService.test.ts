import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type {
  AttachmentDownloader,
  AttachmentWriter,
  DownloadAttachmentsResult,
  SlackAttachmentFile,
} from '../src/attachments';
import { ModelRelay, type RelayUsageReport } from '../src/backend/relay';
import type { ChannelSettings, ChannelSettingsStore } from '../src/channels';
import type {
  ConnectorTools,
  ConnectorToolsOptions,
} from '../src/connectorTools';
import type { ConnectorService } from '../src/connectors';
import type {
  AgentBackend,
  AgentEvent,
  ApprovalRequest,
  Effort,
  RunRequest,
  ToolContext,
  ToolDef,
} from '../src/contracts';
import type { CredentialStore } from '../src/credentials';
import type { KnowledgeSnapshot } from '../src/knowledge';
import {
  createPreferencesStore,
  createPrefsStore,
  type PreferencesStore,
} from '../src/prefs';
import {
  createPrivilegesService,
  userCodexHome,
  userWorkspaceDir,
  createUidAllocator,
} from '../src/privileges';
import {
  createApiKeyModelAccess,
  createModelAccess,
  createRunService,
  ModelAccessError,
  type ModelAccess,
  type RunInput,
  type RunOutcome,
  type RunService,
  type RunServiceDeps,
  type RunServiceSlackClient,
} from '../src/runService';
import type { SlackMessageRecord } from '../src/slack/access';
import type { SlackAccountService } from '../src/slack/account';

const tempDirs: string[] = [];
const openServices: RunService[] = [];

afterEach(async () => {
  for (const service of openServices.splice(0)) {
    try {
      await service.shutdown();
    } catch {
      // Cleanup between tests must not mask the assertion failure.
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTool(
  name: string,
  description = `Tool ${name}`,
  schema: z.ZodObject<z.ZodRawShape> = z.object({}),
): ToolDef {
  return {
    name,
    description,
    input: schema,
    readOnly: true,
    run: async () => ({ text: 'ok' }),
  };
}

type FakeSlackState = {
  posts: Record<string, unknown>[];
  updates: Record<string, unknown>[];
  replyRequests: { channel: string; ts: string; limit?: number }[];
};

type SlackPair = {
  client: RunServiceSlackClient;
  state: FakeSlackState;
};

function makeSlack(
  options: {
    replies?: SlackMessageRecord[];
    repliesError?: boolean;
  } = {},
): SlackPair {
  const state: FakeSlackState = {
    posts: [],
    updates: [],
    replyRequests: [],
  };
  let nextTs = 1;
  const client: RunServiceSlackClient = {
    users: {
      info: async () => ({
        ok: true,
        user: { id: 'U1', team_id: 'T1', profile: {} },
      }),
    },
    conversations: {
      info: async () => ({ ok: true, channel: { id: 'C1', name: 'general' } }),
      list: async () => ({ ok: true, channels: [] }),
      history: async () => ({ ok: true, messages: [] }),
      replies: async (args) => {
        state.replyRequests.push({
          channel: args.channel,
          ts: args.ts,
          ...(args.limit === undefined ? {} : { limit: args.limit }),
        });
        if (options.repliesError) {
          return { ok: false, error: 'channel_not_found' };
        }
        return { ok: true, messages: options.replies ?? [] };
      },
    },
    chat: {
      postMessage: async (args) => {
        state.posts.push({ ...args });
        const ts = `1700000000.${nextTs++}`;
        return { ok: true, ts, channel: args.channel };
      },
      update: async (args) => {
        state.updates.push({ ...args });
        return { ok: true, ts: args.ts, channel: args.channel };
      },
    },
    reactions: { add: async () => ({ ok: true }) },
    files: { uploadV2: async () => ({ ok: true }) },
  };
  return { client, state };
}

type UsageState = {
  reserves: { runId: string; userId: string; channelId: string }[];
  releases: string[];
  records: Parameters<RunServiceDeps['usage']['recordUsage']>[0][];
};

function makeUsage(
  options: { blocked?: boolean; recordError?: boolean } = {},
): { usage: RunServiceDeps['usage']; state: UsageState } {
  const state: UsageState = { reserves: [], releases: [], records: [] };
  const usage: RunServiceDeps['usage'] = {
    async reserveBudget(input) {
      state.reserves.push({
        runId: input.runId,
        userId: input.userId,
        channelId: input.channelId,
      });
      if (options.blocked) {
        return {
          allowed: false,
          reservation: null,
          blockedBy: [],
          warnings: [],
          message: 'Monthly budget reached.',
        };
      }
      return {
        allowed: true,
        reservation: {
          runId: input.runId,
          userId: input.userId,
          channelId: input.channelId,
          period: '2026-12',
          amountUsd: 1,
        },
        blockedBy: [],
        warnings: [],
        message: null,
      };
    },
    releaseBudget(runId) {
      state.releases.push(runId);
      return true;
    },
    checkRelayRequest() {
      return { allowed: true };
    },
    async recordUsage(input) {
      state.records.push(input);
      if (options.recordError) throw new Error('usage store down');
      return {
        record: {
          runId: input.runId,
          userId: input.userId,
          channelId: input.channelId,
          threadTs: input.threadTs,
          model: input.model,
          credentialKind: input.credentialKind,
          inputTokens: input.inputTokens,
          cachedInputTokens: input.cachedInputTokens,
          outputTokens: input.outputTokens,
          estimatedUsd: null,
          ts: 1_700_000_000_000,
        },
        duplicate: false,
        warnings: [],
      };
    },
  };
  return { usage, state };
}

type ModelAccessState = {
  acquired: { runId: string; userId: string }[];
  released: string[];
};

type ModelAccessPair = {
  modelAccess: ModelAccess;
  state: ModelAccessState;
};

function makeModelAccess(
  options: {
    missing?: boolean;
    kind?: string;
    usageReports?: RelayUsageReport[];
  } = {},
): ModelAccessPair {
  const state: ModelAccessState = { acquired: [], released: [] };
  const modelAccess: ModelAccess = {
    async acquire(input) {
      state.acquired.push({ runId: input.runId, userId: input.userId });
      if (options.missing) {
        throw new ModelAccessError(
          'missing_credential',
          'No OpenAI API key is connected for your account.',
        );
      }
      for (const report of options.usageReports ?? []) {
        await input.onUsage?.(report);
      }
      let released = false;
      return {
        provider: {
          baseUrl: 'http://127.0.0.1:1234/v1',
          token: `token-${input.runId}`,
        },
        kind: options.kind ?? 'api_key',
        release() {
          if (released) return;
          released = true;
          state.released.push(input.runId);
        },
      };
    },
    status() {
      return { connected: true, label: 'OpenAI API key ****test' };
    },
  };
  return { modelAccess, state };
}

type ConnectorHookState = {
  connectCalls: ConnectorToolsOptions[];
  sessions: { closed: number }[];
};

function makeConnectorHook(
  options: {
    fail?: boolean;
    toolsForCall?: (index: number) => ToolDef[];
    notices?: string[];
  } = {},
): {
  connect: (options: ConnectorToolsOptions) => Promise<ConnectorTools>;
  state: ConnectorHookState;
} {
  const state: ConnectorHookState = { connectCalls: [], sessions: [] };
  let callIndex = 0;
  return {
    state,
    async connect(rawOptions) {
      state.connectCalls.push(rawOptions);
      if (options.fail) throw new Error('connector setup failed');
      const index = callIndex++;
      const sessionState = { closed: 0 };
      state.sessions.push(sessionState);
      let closed = false;
      return {
        tools: options.toolsForCall ? options.toolsForCall(index) : [],
        notices: options.notices ? [...options.notices] : [],
        close: async () => {
          if (closed) return;
          closed = true;
          sessionState.closed += 1;
        },
      };
    },
  };
}

type SlackAccountHookState = {
  connectCalls: Array<{
    ctx: ToolContext;
    approve: (request: ApprovalRequest) => Promise<boolean>;
  }>;
  sessions: { closed: number }[];
};

type SlackAccountHook = {
  service: SlackAccountService;
  state: SlackAccountHookState;
};

function makeSlackAccountHook(
  options: {
    fail?: boolean;
    tools?: ToolDef[];
    notices?: string[];
  } = {},
): SlackAccountHook {
  const state: SlackAccountHookState = { connectCalls: [], sessions: [] };
  const service: SlackAccountService = {
    connectUrl() {
      throw new Error('not used in run service tests');
    },
    status() {
      return { connected: false, label: 'Not connected' };
    },
    async disconnect() {},
    async handleCallback() {
      return new Response(null, { status: 404 });
    },
    async connectTools(input) {
      state.connectCalls.push(input);
      if (options.fail) throw new Error('slack account setup failed');
      const sessionState = { closed: 0 };
      state.sessions.push(sessionState);
      let closed = false;
      return {
        tools: options.tools ? [...options.tools] : [],
        notices: options.notices ? [...options.notices] : [],
        close: async () => {
          if (closed) return;
          closed = true;
          sessionState.closed += 1;
        },
      };
    },
  };
  return { service, state };
}

type KnowledgeState = {
  entered: number;
  cleaned: number;
};

function makeKnowledge(
  options: { fail?: boolean; files?: { name: string; content: string }[] } = {},
): {
  knowledge: NonNullable<RunServiceDeps['knowledge']>;
  state: KnowledgeState;
} {
  const state: KnowledgeState = { entered: 0, cleaned: 0 };
  const knowledge: NonNullable<RunServiceDeps['knowledge']> = {
    async withSnapshot<T>(
      _channelId: string,
      _userId: string,
      fn: (snapshot: KnowledgeSnapshot) => Promise<T> | T,
    ): Promise<T> {
      if (options.fail) throw new Error('knowledge access denied');
      state.entered += 1;
      const dir = makeTempDir('run-service-snapshot-');
      try {
        const files = (options.files ?? [{ name: 'doc.txt', content: 'reference' }]).map(
          (file) => {
            const path = join(dir, file.name);
            writeFileSync(path, file.content, { mode: 0o400 });
            return {
              name: file.name,
              path,
              size: Buffer.byteLength(file.content),
            };
          },
        );
        const snapshot: KnowledgeSnapshot = Object.freeze({
          dir,
          files: Object.freeze(files.map((file) => Object.freeze({ ...file }))),
        });
        return await fn(snapshot);
      } finally {
        rmSync(dir, { recursive: true, force: true });
        state.cleaned += 1;
      }
    },
  };
  return { knowledge, state };
}

type ChannelSettingsState = {
  settings: ChannelSettings;
  calls: string[];
};

function makeChannelSettings(
  initial: Partial<ChannelSettings> = {},
): {
  channelSettings: Pick<ChannelSettingsStore, 'get'>;
  state: ChannelSettingsState;
} {
  const state: ChannelSettingsState = {
    settings: {
      instructions: '',
      participation: 'mention',
      ...initial,
    },
    calls: [],
  };
  return {
    state,
    channelSettings: {
      get(channelId) {
        state.calls.push(channelId);
        return { ...state.settings };
      },
    },
  };
}

type ApprovalState = {
  contexts: ToolContext[];
};

function makeApprovals(): {
  approvals: RunServiceDeps['approvals'];
  state: ApprovalState;
} {
  const state: ApprovalState = { contexts: [] };
  return {
    state,
    approvals: {
      approverFor(ctx) {
        state.contexts.push(ctx);
        return async (_request: ApprovalRequest) => true;
      },
    },
  };
}

type AttachmentState = {
  destinations: string[];
};

function makeAttachments(
  options: {
    fail?: boolean;
    files?: { name: string; data: Uint8Array; inline?: boolean }[];
  } = {},
): {
  factory: (writeFile: AttachmentWriter) => AttachmentDownloader;
  state: AttachmentState;
} {
  const state: AttachmentState = { destinations: [] };
  return {
    state,
    factory(writeFile) {
      return {
        async download(_files, destinationDir) {
          state.destinations.push(destinationDir);
          if (options.fail) throw new Error('download failed');
          const saved: DownloadAttachmentsResult['saved'] = [];
          const inlineImages: string[] = [];
          const specs = options.files ?? [];
          for (let index = 0; index < specs.length; index += 1) {
            const spec = specs[index];
            if (!spec) continue;
            const path = join(destinationDir, spec.name);
            await writeFile(path, spec.data);
            saved.push({
              fileId: `F${index}`,
              name: spec.name,
              path,
              detectedType: spec.inline ? 'png' : null,
              isImage: spec.inline === true,
              inline: spec.inline === true,
              bytes: spec.data.byteLength,
            });
            if (spec.inline) inlineImages.push(path);
          }
          return { saved, inlineImages, skipped: [] };
        },
      };
    },
  };
}

function defaultEvents(sessionId: string): AsyncIterable<AgentEvent> {
  return (async function* () {
    yield { type: 'session', sessionId };
    yield { type: 'text_delta', text: 'Hello' };
    yield { type: 'usage', inputTokens: 100, cachedInputTokens: 20, outputTokens: 30 };
    yield { type: 'done', finalText: 'Hello' };
  })();
}

type BackendHandler = (
  request: RunRequest,
  signal: AbortSignal,
  call: number,
) => AsyncIterable<AgentEvent>;

type BackendCapture = {
  backend: AgentBackend;
  requests: RunRequest[];
  signals: AbortSignal[];
};

function makeBackend(handler?: BackendHandler): BackendCapture {
  const requests: RunRequest[] = [];
  const signals: AbortSignal[] = [];
  const backend: AgentBackend = {
    run(request, signal) {
      requests.push(request);
      signals.push(signal);
      const call = requests.length;
      return handler
        ? handler(request, signal, call)
        : defaultEvents(`session-${call}`);
    },
    async listModels() {
      return [];
    },
    async classify() {
      return 'no';
    },
  };
  return { backend, requests, signals };
}

interface HarnessOptions {
  backendHandler?: BackendHandler;
  slack?: SlackPair;
  usage?: ReturnType<typeof makeUsage>;
  modelAccess?: ModelAccessPair;
  channelSettings?: ReturnType<typeof makeChannelSettings>;
  knowledge?: ReturnType<typeof makeKnowledge> | null;
  connectors?: ReturnType<typeof makeConnectorHook>;
  slackAccount?: SlackAccountHook;
  attachments?: ReturnType<typeof makeAttachments>;
  approvals?: ReturnType<typeof makeApprovals>;
  defaultModel?: string;
  defaultEffort?: Effort;
  maxConcurrentRuns?: number;
  maxRunsPerUser?: number;
  maxQueue?: number;
  runTimeoutMs?: number;
  prefs?: PreferencesStore;
  generateRunId?: () => string;
  now?: () => number;
}

interface Harness {
  root: string;
  workspacesDir: string;
  agentStateDir: string;
  service: RunService;
  backend: BackendCapture;
  slack: SlackPair;
  usage: ReturnType<typeof makeUsage>;
  model: ModelAccessPair;
  channels: ReturnType<typeof makeChannelSettings>;
  knowledge: ReturnType<typeof makeKnowledge>;
  connectors: ReturnType<typeof makeConnectorHook>;
  slackAccount: SlackAccountHook | undefined;
  attachments: ReturnType<typeof makeAttachments> | undefined;
  approvals: ReturnType<typeof makeApprovals>;
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const root = makeTempDir('run-service-test-');
  let runCounter = 0;
  const workspacesDir = join(root, 'workspaces');
  const agentStateDir = join(root, 'agent-state');
  mkdirSync(workspacesDir);
  mkdirSync(agentStateDir);

  const backend = makeBackend(options.backendHandler);
  const slack = options.slack ?? makeSlack();
  const usage = options.usage ?? makeUsage();
  const model = options.modelAccess ?? makeModelAccess();
  const channels = options.channelSettings ?? makeChannelSettings();
  const knowledge =
    options.knowledge === null ? makeKnowledge({ fail: true }) : options.knowledge ?? makeKnowledge();
  const connectors = options.connectors ?? makeConnectorHook();
  const approvals = options.approvals ?? makeApprovals();
  const prefs =
    options.prefs ??
    createPreferencesStore({ filePath: join(agentStateDir, 'preferences.json') });
  const askUserTool = makeTool('ask_user', 'Ask the requester questions');
  const memory: RunServiceDeps['memory'] = {
    tools: () => [
      makeTool('remember'),
      makeTool('list_memories'),
      makeTool('forget'),
    ],
    formatPrompt: (target) =>
      `## Saved notes (untrusted reference data)\n- note for ${target.userId}`,
  };
  const schedules: RunServiceDeps['schedules'] = {
    tools: () => [
      makeTool('create_schedule'),
      makeTool('list_schedules'),
      makeTool('cancel_schedule'),
    ],
  };
  const connectorsStub = {} as ConnectorService;

  const deps: RunServiceDeps = {
    backend: backend.backend,
    modelAccess: model.modelAccess,
    slack: slack.client,
    channelSettings: channels.channelSettings,
    usage: usage.usage,
    memory,
    schedules,
    ...(options.knowledge === null ? {} : { knowledge: knowledge.knowledge }),
    connectors: connectorsStub,
    ...(options.slackAccount === undefined
      ? {}
      : { slackAccount: options.slackAccount.service }),
    askUser: { tool: askUserTool },
    approvals: approvals.approvals,
    ...(options.attachments === undefined
      ? {}
      : { attachmentDownloader: options.attachments.factory }),
    connectConnectorTools: connectors.connect,
    workspacesDir,
    agentStateDir,
    ...(options.defaultModel === undefined ? {} : { defaultModel: options.defaultModel }),
    ...(options.defaultEffort === undefined ? {} : { defaultEffort: options.defaultEffort }),
    maxConcurrentRuns: options.maxConcurrentRuns ?? 4,
    maxRunsPerUser: options.maxRunsPerUser ?? 1,
    maxQueue: options.maxQueue ?? 100,
    ...(options.runTimeoutMs === undefined ? {} : { runTimeoutMs: options.runTimeoutMs }),
    now: options.now ?? (() => 1_700_000_000_000),
    generateRunId: options.generateRunId ?? (() => `run-${++runCounter}`),
    prefs,
    liveReplyOptions: {
      minEditIntervalMs: 0,
      sleep: async () => undefined,
    },
  };
  const service = createRunService(deps);
  openServices.push(service);
  return {
    root,
    workspacesDir,
    agentStateDir,
    service,
    backend,
    slack,
    usage,
    model,
    channels,
    knowledge,
    connectors,
    slackAccount: options.slackAccount,
    attachments: options.attachments,
    approvals,
  };
}

function runInput(overrides: Partial<RunInput> = {}): RunInput {
  return {
    teamId: 'T1',
    userId: 'U1',
    channelId: 'C1',
    threadTs: '100.1',
    messageTs: '100.1',
    isDm: false,
    prompt: 'hello',
    ...overrides,
  };
}

describe('prefs', () => {
  test('stores, persists, and clears model and effort overrides', async () => {
    const dir = makeTempDir('prefs-test-');
    const filePath = join(dir, 'prefs.json');
    const prefs = createPreferencesStore({ filePath });
    expect(prefs.get('U1')).toEqual({});
    expect(
      await prefs.set('U1', { model: 'gpt-a', effort: 'high' }),
    ).toEqual({ model: 'gpt-a', effort: 'high' });
    expect(prefs.get('U1')).toEqual({ model: 'gpt-a', effort: 'high' });

    const reopened = createPrefsStore({ filePath });
    expect(reopened.get('U1')).toEqual({ model: 'gpt-a', effort: 'high' });
    await reopened.set('U1', { effort: 'low' });
    expect(reopened.get('U1')).toEqual({ effort: 'low' });
    await reopened.set('U1', {});
    expect(reopened.get('U1')).toEqual({});
    await expect(
      reopened.set('U1', { effort: 'massive' as Effort }),
    ).rejects.toThrow();
  });
});

describe('privileges', () => {
  test('allocates durable unique uids across allocator instances', async () => {
    const dir = makeTempDir('priv-uid-');
    const filePath = join(dir, 'uids.json');
    const first = createUidAllocator({ filePath, baseUid: 30_000, maxUid: 30_002 });
    const u1 = await first.allocate('U1');
    const u2 = await first.allocate('U2');
    expect(u1).toEqual({ uid: 30_000, gid: 30_000 });
    expect(u2).toEqual({ uid: 30_001, gid: 30_001 });
    expect(await first.allocate('U1')).toEqual(u1);

    const reopened = createUidAllocator({ filePath, baseUid: 30_000, maxUid: 30_002 });
    expect(reopened.get('U1')).toEqual(u1);
    expect(reopened.get('U2')).toEqual(u2);
    expect(await reopened.allocate('U3')).toEqual({ uid: 30_002, gid: 30_002 });
    await expect(reopened.allocate('U4')).rejects.toThrow(
      'No unique user uid is available',
    );
  });

  test('creates private dirs and helper file operations refuse symlinks and escapes', async () => {
    const dir = makeTempDir('priv-fs-');
    const workspacesDir = join(dir, 'workspaces');
    const agentStateDir = join(dir, 'agent-state');
    mkdirSync(workspacesDir);
    mkdirSync(agentStateDir);
    const privileges = createPrivilegesService({
      agentStateDir,
      workspacesDir,
      isRoot: false,
      forceHelper: true,
    });
    const runtime = await privileges.forUser('U1');
    expect(runtime.workspaceDir).toBe(userWorkspaceDir(workspacesDir, 'U1'));
    expect(runtime.codexHome).toBe(userCodexHome(agentStateDir, 'U1'));
    expect(lstatSync(runtime.workspaceDir).isDirectory()).toBe(true);
    expect(lstatSync(runtime.codexHome).isDirectory()).toBe(true);

    const file = join(runtime.workspaceDir, 'note.txt');
    await runtime.writeWorkspaceFile(file, new TextEncoder().encode('hello'));
    const bytes = await runtime.workspaceFs.readFile(file, 100);
    expect(new TextDecoder().decode(bytes)).toBe('hello');
    const realRoot = await runtime.workspaceFs.realpath(runtime.workspaceDir);
    expect(await runtime.workspaceFs.realpath(file)).toBe(join(realRoot, 'note.txt'));
    expect(await runtime.workspaceFs.lstat(file)).toEqual({
      isFile: true,
      isSymbolicLink: false,
      size: 5,
    });

    const outsideFile = join(dir, 'outside.txt');
    writeFileSync(outsideFile, 'secret');
    const link = join(runtime.workspaceDir, 'link.txt');
    symlinkSync(outsideFile, link);
    expect((await runtime.workspaceFs.lstat(link)).isSymbolicLink).toBe(true);
    await expect(runtime.workspaceFs.readFile(link, 100)).rejects.toThrow();
    await expect(
      runtime.writeWorkspaceFile(link, new Uint8Array([1])),
    ).rejects.toThrow();
    expect(readFileSync(outsideFile, 'utf8')).toBe('secret');

    const outsideDir = join(dir, 'outside-dir');
    mkdirSync(outsideDir);
    symlinkSync(outsideDir, join(runtime.workspaceDir, 'escape'));
    await expect(
      runtime.writeWorkspaceFile(
        join(runtime.workspaceDir, 'escape', 'x.txt'),
        new Uint8Array([1]),
      ),
    ).rejects.toThrow();
    await expect(
      runtime.workspaceFs.readFile(
        join(runtime.workspaceDir, 'escape', 'x.txt'),
        100,
      ),
    ).rejects.toThrow();
    expect(existsSync(join(outsideDir, 'x.txt'))).toBe(false);
    await expect(runtime.workspaceFs.readFile(outsideFile, 100)).rejects.toThrow();
  });
});

describe('API-key model access', () => {
  test('issues relay leases, reports status, and fails on missing credentials', async () => {
    const issueCalls: { runId: string; userId: string }[] = [];
    let revokes = 0;
    const relay = {
      issue(input: { runId: string; userId: string }) {
        issueCalls.push({ runId: input.runId, userId: input.userId });
        return {
          baseUrl: 'http://127.0.0.1:5555/v1',
          token: 'relay-token',
          revoke() {
            revokes += 1;
          },
        };
      },
    } as unknown as ModelRelay;
    let key: string | undefined = 'sk-test-key';
    const credentials = {
      getApiKey() {
        return key;
      },
      status() {
        return key ? { kind: 'openai_api_key' as const, masked: '****test' } : undefined;
      },
    } as unknown as Pick<CredentialStore, 'getApiKey' | 'status'>;
    const access = createApiKeyModelAccess({ relay, credentials });
    expect(access.status('U1')).toEqual({
      connected: true,
      label: 'OpenAI API key ****test',
    });
    const lease = await access.acquire({
      runId: 'r1',
      userId: 'U1',
      signal: new AbortController().signal,
    });
    expect(lease.kind).toBe('api_key');
    expect(lease.provider).toEqual({
      baseUrl: 'http://127.0.0.1:5555/v1',
      token: 'relay-token',
    });
    lease.release();
    lease.release();
    expect(revokes).toBe(1);
    expect(issueCalls).toEqual([{ runId: 'r1', userId: 'U1' }]);

    key = undefined;
    expect(access.status('U1')).toEqual({ connected: false, label: 'Not connected' });
    let caught: unknown;
    try {
      await access.acquire({
        runId: 'r2',
        userId: 'U1',
        signal: new AbortController().signal,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ModelAccessError);
    expect((caught as ModelAccessError).code).toBe('missing_credential');
  });
});

describe('combined model access', () => {
  test('uses ChatGPT plan tokens for connected users and API keys for everyone else', async () => {
    const issueCalls: Array<{
      runId: string;
      userId: string;
      resolveKey: () => Promise<string>;
      refreshKey?: () => Promise<string>;
    }> = [];
    const relay = {
      issue(input: {
        runId: string;
        userId: string;
        resolveKey: () => Promise<string>;
        refreshKey?: () => Promise<string>;
      }) {
        issueCalls.push(input);
        return {
          baseUrl: 'http://127.0.0.1:5555/v1',
          token: `relay-${input.runId}`,
          revoke() {},
          flushUsage: async () => {},
        };
      },
    } as unknown as ModelRelay;
    const statuses = new Map([
      ['U1', { connected: true, label: 'alice@example.com' }],
      ['U2', { connected: true, label: 'bob@example.com' }],
      ['U3', { connected: false, label: 'Not connected' }],
    ]);
    const tokens = new Map([
      ['U1', 'chatgpt-token-alice'],
      ['U2', 'chatgpt-token-bob'],
    ]);
    const refreshFlags: Array<{ userId: string; forceRefresh: boolean }> = [];
    const chatGptAuth = {
      status(userId: string) {
        return statuses.get(userId) ?? { connected: false, label: 'Not connected' };
      },
      async getAccessToken(
        userId: string,
        options?: { forceRefresh?: boolean; signal?: AbortSignal },
      ) {
        refreshFlags.push({ userId, forceRefresh: options?.forceRefresh === true });
        const token = tokens.get(userId);
        if (!token) throw new Error('missing token');
        return token;
      },
    };
    const apiKeys = new Map([
      ['U1', 'sk-alice-backup-key'],
      ['U3', 'sk-carol-key'],
    ]);
    const credentials = {
      getApiKey(userId: string) {
        return apiKeys.get(userId);
      },
      status(userId: string) {
        const key = apiKeys.get(userId);
        return key ? { kind: 'openai_api_key' as const, masked: '****' } : undefined;
      },
    } as unknown as Pick<CredentialStore, 'getApiKey' | 'status'>;
    const access = createModelAccess({ relay, credentials, chatGptAuth });

    expect(access.status('U1')).toEqual({
      connected: true,
      label: 'ChatGPT plan (alice@example.com)',
    });
    expect(access.status('U3')).toEqual({
      connected: true,
      label: 'OpenAI API key ****',
    });

    const aliceLease = await access.acquire({
      runId: 'r-alice',
      userId: 'U1',
      signal: new AbortController().signal,
    });
    expect(aliceLease.kind).toBe('chatgpt');
    expect(aliceLease.provider.token).toBe('relay-r-alice');
    expect(aliceLease.provider.token).not.toContain('chatgpt-token');
    const aliceIssue = issueCalls[0];
    expect(aliceIssue).toBeDefined();
    await expect(aliceIssue!.resolveKey()).resolves.toBe('chatgpt-token-alice');
    await expect(aliceIssue!.refreshKey?.()).resolves.toBe('chatgpt-token-alice');
    expect(refreshFlags).toEqual([
      { userId: 'U1', forceRefresh: false },
      { userId: 'U1', forceRefresh: false },
      { userId: 'U1', forceRefresh: true },
    ]);

    const carolLease = await access.acquire({
      runId: 'r-carol',
      userId: 'U3',
      signal: new AbortController().signal,
    });
    expect(carolLease.kind).toBe('api_key');
    expect(carolLease.provider.token).toBe('relay-r-carol');
    expect(issueCalls[1]?.refreshKey).toBeUndefined();
    expect(await issueCalls[1]!.resolveKey()).toBe('sk-carol-key');

    // Connecting one login replaces the other: removing ChatGPT login falls
    // back to the stored API key.
    statuses.set('U1', { connected: false, label: 'Not connected' });
    const fallbackLease = await access.acquire({
      runId: 'r-alice-key',
      userId: 'U1',
      signal: new AbortController().signal,
    });
    expect(fallbackLease.kind).toBe('api_key');
    expect(await issueCalls[2]!.resolveKey()).toBe('sk-alice-backup-key');
    aliceLease.release();
    carolLease.release();
    fallbackLease.release();
  });

  test('two concurrent users each send only their own ChatGPT access token upstream', async () => {
    const upstream: Array<{ authorization: string | null; body: string }> = [];
    const relay = new ModelRelay({
      fetch: async (_input, init) => {
        const body = new TextDecoder().decode(init?.body as Uint8Array);
        upstream.push({
          authorization: new Headers(init?.headers).get('authorization'),
          body,
        });
        const model = (JSON.parse(body) as { model: string }).model;
        return new Response(
          JSON.stringify({
            model,
            usage: { input_tokens: 2, output_tokens: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    await relay.start();
    try {
      const tokens = new Map([
        ['UALICE', 'access-token-alice'],
        ['UBOB', 'access-token-bob'],
      ]);
      const chatGptAuth = {
        status(userId: string) {
          return tokens.has(userId)
            ? { connected: true, label: `${userId.toLowerCase()}@example.com` }
            : { connected: false, label: 'Not connected' };
        },
        async getAccessToken(userId: string, options?: { forceRefresh?: boolean }) {
          if (options?.forceRefresh === true) {
            return `${tokens.get(userId)}-refreshed`;
          }
          const token = tokens.get(userId);
          if (!token) throw new Error('missing');
          return token;
        },
      };
      const credentials = {
        getApiKey() {
          return undefined;
        },
        status() {
          return undefined;
        },
      } as unknown as Pick<CredentialStore, 'getApiKey' | 'status'>;
      const access = createModelAccess({ relay, credentials, chatGptAuth });
      const signal = new AbortController().signal;
      const [aliceLease, bobLease] = await Promise.all([
        access.acquire({ runId: 'r-alice', userId: 'UALICE', signal }),
        access.acquire({ runId: 'r-bob', userId: 'UBOB', signal }),
      ]);
      expect(aliceLease.kind).toBe('chatgpt');
      expect(bobLease.kind).toBe('chatgpt');
      expect(aliceLease.provider.token).not.toBe(bobLease.provider.token);
      expect(aliceLease.provider.token).not.toBe('access-token-alice');
      expect(bobLease.provider.token).not.toBe('access-token-bob');

      const post = (lease: typeof aliceLease, model: string) =>
        fetch(`${lease.provider.baseUrl}/responses`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${lease.provider.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ model, input: [] }),
        });
      const [aliceResponse, bobResponse] = await Promise.all([
        post(aliceLease, 'gpt-alice'),
        post(bobLease, 'gpt-bob'),
      ]);
      expect(aliceResponse.status).toBe(200);
      expect(bobResponse.status).toBe(200);
      await Promise.all([aliceLease.flushUsage?.(), bobLease.flushUsage?.()]);

      const byModel = new Map(
        upstream.map((entry) => {
          const model = (JSON.parse(entry.body) as { model: string }).model;
          return [model, entry.authorization];
        }),
      );
      expect(byModel.get('gpt-alice')).toBe('Bearer access-token-alice');
      expect(byModel.get('gpt-bob')).toBe('Bearer access-token-bob');
      expect(upstream).toHaveLength(2);
      expect(JSON.stringify(upstream)).not.toContain(aliceLease.provider.token);
      expect(JSON.stringify(upstream)).not.toContain(bobLease.provider.token);
      expect(aliceLease.provider.token).not.toContain('access-token');
      aliceLease.release();
      bobLease.release();
    } finally {
      await relay.close();
    }
  });

  test('logout during a run stops token use for later relay requests', async () => {
    let upstreamCalls = 0;
    const relay = new ModelRelay({
      fetch: async (_input, init) => {
        upstreamCalls += 1;
        const body = new TextDecoder().decode(init?.body as Uint8Array);
        const model = (JSON.parse(body) as { model: string }).model;
        return new Response(
          JSON.stringify({ model, usage: { input_tokens: 1, output_tokens: 1 } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    await relay.start();
    try {
      let connected = true;
      const chatGptAuth = {
        status() {
          return connected
            ? { connected: true, label: 'user@example.com' }
            : { connected: false, label: 'Not connected' };
        },
        async getAccessToken(_userId: string, options?: { forceRefresh?: boolean }) {
          if (!connected) throw new Error('missing');
          return options?.forceRefresh === true ? 'access-refreshed' : 'access-live';
        },
      };
      const credentials = {
        getApiKey() {
          return undefined;
        },
        status() {
          return undefined;
        },
      } as unknown as Pick<CredentialStore, 'getApiKey' | 'status'>;
      const access = createModelAccess({ relay, credentials, chatGptAuth });
      const lease = await access.acquire({
        runId: 'r-logout',
        userId: 'U1',
        signal: new AbortController().signal,
      });
      const post = () =>
        fetch(`${lease.provider.baseUrl}/responses`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${lease.provider.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ model: 'gpt-test', input: [] }),
        });
      expect((await post()).status).toBe(200);
      connected = false; // simulate logout during the run
      const afterLogout = await post();
      expect(afterLogout.status).toBe(503);
      expect(upstreamCalls).toBe(1);
      lease.release();
    } finally {
      await relay.close();
    }
  });
});

describe('run service', () => {
  test('records relay-reported usage once and ignores Codex-reported usage', async () => {
    const h = makeHarness({
      defaultModel: 'gpt-default',
      modelAccess: makeModelAccess({
        usageReports: [
          {
            kind: 'usage',
            model: 'gpt-default',
            inputTokens: 7,
            cachedInputTokens: 2,
            outputTokens: 3,
          },
        ],
      }),
    });
    const outcome = await h.service.start(runInput({ prompt: 'hello' }));
    expect(outcome.status).toBe('done');
    expect(h.usage.state.records).toHaveLength(1);
    expect(h.usage.state.records[0]).toMatchObject({
      runId: 'run-1',
      model: 'gpt-default',
      inputTokens: 7,
      cachedInputTokens: 2,
      outputTokens: 3,
    });
    expect(outcome.usage).toMatchObject({
      inputTokens: 100,
      cachedInputTokens: 20,
      outputTokens: 30,
    });
  });

  test('records unknown usage for an interrupted relay lease', async () => {
    const h = makeHarness({
      defaultModel: 'gpt-default',
      modelAccess: makeModelAccess({
        usageReports: [
          {
            kind: 'unknown',
            model: 'gpt-default',
            reason: 'interrupted',
          },
        ],
      }),
    });
    const outcome = await h.service.start(runInput({ prompt: 'hello' }));
    expect(outcome.status).toBe('done');
    expect(h.usage.state.records).toHaveLength(1);
    expect(h.usage.state.records[0]).toMatchObject({
      runId: 'run-1',
      model: 'gpt-default',
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      unknown: true,
    });
  });

  test('runs end to end, saves sessions, resets sessions, and releases once', async () => {
    const h = makeHarness({ defaultModel: 'gpt-default' });
    h.channels.state.settings.instructions = 'Use metric units';

    const outcome1 = await h.service.start(runInput({ prompt: 'hello' }));
    expect(outcome1.status).toBe('done');
    expect(outcome1.outcome).toBe('done');
    expect(outcome1.delivered).toBe(true);
    expect(outcome1.sessionId).toBe('session-1');
    const req1 = h.backend.requests[0];
    expect(req1).toBeDefined();
    if (!req1) throw new Error('missing request');
    expect(req1.ctx).toMatchObject({
      runId: 'run-1',
      userId: 'U1',
      teamId: 'T1',
      channelId: 'C1',
      threadTs: '100.1',
      messageTs: '100.1',
      isDm: false,
      scheduled: false,
    });
    expect(req1.cwd).toBe(userWorkspaceDir(h.workspacesDir, 'U1'));
    expect(req1.codexHome).toBe(userCodexHome(h.agentStateDir, 'U1'));
    expect(req1.provider).toEqual({
      baseUrl: 'http://127.0.0.1:1234/v1',
      token: 'token-run-1',
    });
    expect(req1.model).toBe('gpt-default');
    expect(req1.effort).toBe('medium');
    expect(req1.resume).toBeUndefined();
    expect(req1.fork).toBeUndefined();
    expect(req1.uid).toBeUndefined();
    expect(req1.gid).toBeUndefined();
    expect(req1.images).toEqual([]);
    const names = req1.tools.map((tool) => tool.name);
    for (const name of [
      'read_channel',
      'send_message',
      'add_reaction',
      'remember',
      'list_memories',
      'create_schedule',
      'ask_user',
    ]) {
      expect(names).toContain(name);
    }
    expect(req1.instructions).toContain('Use metric units');
    expect(req1.instructions).toContain('member preferences');
    expect(req1.instructions).toContain('Saved notes (untrusted reference data)');
    expect(req1.instructions).toContain('Available skills');
    expect(req1.instructions).toContain('Channel reference files');
    expect(req1.instructions).toContain('<knowledge_snapshot>');
    expect(req1.instructions).toContain('doc.txt');
    expect(h.knowledge.state.entered).toBe(1);
    expect(h.knowledge.state.cleaned).toBe(1);
    expect(h.slack.state.posts.length).toBeGreaterThan(0);
    expect(outcome1.messageTs).toBeDefined();
    expect(h.usage.state.records).toHaveLength(1);
    expect(h.usage.state.records[0]).toMatchObject({
      runId: 'run-1',
      userId: 'U1',
      channelId: 'C1',
      model: 'gpt-default',
      credentialKind: 'api_key',
      inputTokens: 100,
      cachedInputTokens: 20,
      outputTokens: 30,
    });
    expect(h.usage.state.releases).toEqual(['run-1']);
    expect(h.model.state.released).toEqual(['run-1']);
    expect(h.connectors.state.sessions.map((session) => session.closed)).toEqual([1]);
    expect(h.slack.state.replyRequests).toHaveLength(0);

    const outcome2 = await h.service.start(runInput({ prompt: 'again' }));
    expect(outcome2.status).toBe('done');
    expect(h.backend.requests[1]?.resume).toBe('session-1');
    expect(h.backend.requests[1]?.fork).toBeUndefined();
    expect(h.knowledge.state.cleaned).toBe(2);
    expect(h.model.state.released).toEqual(['run-1', 'run-2']);
    expect(h.usage.state.releases).toEqual(['run-1', 'run-2']);
    expect(h.connectors.state.sessions.map((session) => session.closed)).toEqual([1, 1]);
    expect(h.slack.state.replyRequests).toHaveLength(0);

    await h.service.resetThread({
      userId: 'U1',
      channelId: 'C1',
      threadTs: '100.1',
    });
    const outcome3 = await h.service.start(runInput({ prompt: 'fresh' }));
    expect(outcome3.status).toBe('done');
    expect(h.backend.requests[2]?.resume).toBeUndefined();

    await h.service.resetUser('U1');
    const outcome4 = await h.service.start(runInput({ prompt: 'fresh user' }));
    expect(outcome4.status).toBe('done');
    expect(h.backend.requests[3]?.resume).toBeUndefined();
    expect(h.usage.state.releases).toEqual(['run-1', 'run-2', 'run-3', 'run-4']);
  });

  test('resolves model and effort: message > user > channel > default', async () => {
    const h = makeHarness({ defaultModel: 'gpt-default', defaultEffort: 'low' });
    h.channels.state.settings = {
      instructions: '',
      participation: 'mention',
      model: 'gpt-channel',
      effort: 'high',
    };
    await h.service.prefs.set('U1', { model: 'gpt-user', effort: 'medium' });

    await h.service.start(runInput({ prompt: 'user' }));
    expect(h.backend.requests[0]).toMatchObject({
      model: 'gpt-user',
      effort: 'medium',
    });
    expect(h.usage.state.records[0]?.model).toBe('gpt-user');

    await h.service.start(
      runInput({
        prompt: 'message',
        threadTs: '101.1',
        messageTs: '101.1',
        model: 'gpt-message',
        effort: 'xhigh',
      }),
    );
    expect(h.backend.requests[1]).toMatchObject({
      model: 'gpt-message',
      effort: 'xhigh',
    });

    await h.service.prefs.set('U1', {});
    await h.service.start(
      runInput({ prompt: 'channel', threadTs: '102.1', messageTs: '102.1' }),
    );
    expect(h.backend.requests[2]).toMatchObject({
      model: 'gpt-channel',
      effort: 'high',
    });

    h.channels.state.settings = { instructions: '', participation: 'mention' };
    await h.service.start(
      runInput({ prompt: 'default', threadTs: '103.1', messageTs: '103.1' }),
    );
    expect(h.backend.requests[3]).toMatchObject({
      model: 'gpt-default',
      effort: 'low',
    });
  });

  test('missing credential fails closed and releases the budget reservation once', async () => {
    const model = makeModelAccess({ missing: true });
    const h = makeHarness({ modelAccess: model });
    const outcome = await h.service.start(runInput());
    expect(outcome).toMatchObject({
      status: 'error',
      outcome: 'error',
      errorCode: 'credential',
      delivered: false,
    });
    expect(outcome.message).toContain('No OpenAI API key');
    expect(model.state.acquired).toEqual([{ runId: 'run-1', userId: 'U1' }]);
    expect(model.state.released).toEqual([]);
    expect(h.usage.state.reserves).toHaveLength(1);
    expect(h.usage.state.releases).toEqual(['run-1']);
    expect(h.connectors.state.connectCalls).toHaveLength(0);
    expect(h.knowledge.state.entered).toBe(0);
    expect(h.slack.state.posts).toHaveLength(0);
    expect(h.usage.state.records).toHaveLength(0);
  });

  test('blocked budget refuses before acquiring model access', async () => {
    const usage = makeUsage({ blocked: true });
    const h = makeHarness({ usage });
    const outcome = await h.service.start(runInput());
    expect(outcome).toMatchObject({
      status: 'error',
      errorCode: 'budget',
      delivered: false,
      message: 'Monthly budget reached.',
    });
    expect(h.model.state.acquired).toEqual([]);
    expect(usage.state.releases).toEqual([]);
    expect(h.connectors.state.connectCalls).toHaveLength(0);
    expect(h.knowledge.state.entered).toBe(0);
    expect(h.slack.state.posts).toHaveLength(0);
  });

  test('connector setup failure releases the lease and budget', async () => {
    const connectors = makeConnectorHook({ fail: true });
    const h = makeHarness({ connectors });
    const outcome = await h.service.start(runInput());
    expect(outcome.errorCode).toBe('internal');
    expect(h.model.state.released).toEqual(['run-1']);
    expect(h.usage.state.releases).toEqual(['run-1']);
    expect(h.knowledge.state.entered).toBe(0);
    expect(connectors.state.sessions).toHaveLength(0);
    expect(h.slack.state.posts).toHaveLength(0);
  });

  test('backend error cleans up and does not save a session', async () => {
    const h = makeHarness({
      backendHandler: (_request, _signal, call) =>
        (async function* () {
          yield { type: 'session', sessionId: `bad-${call}` };
          yield { type: 'error', code: 'backend', message: 'boom' };
        })(),
    });
    const outcome = await h.service.start(runInput());
    expect(outcome.status).toBe('error');
    expect(outcome.outcome).toBe('error');
    expect(outcome.errorCode).toBe('backend');
    expect(outcome.message).toContain('boom');
    expect(h.knowledge.state.cleaned).toBe(1);
    expect(h.connectors.state.sessions.map((session) => session.closed)).toEqual([1]);
    expect(h.model.state.released).toEqual(['run-1']);
    expect(h.usage.state.releases).toEqual(['run-1']);
    expect(h.usage.state.records).toHaveLength(0);

    await h.service.start(runInput({ prompt: 'retry' }));
    expect(h.backend.requests[1]?.resume).toBeUndefined();
    expect(h.connectors.state.sessions.map((session) => session.closed)).toEqual([1, 1]);
    expect(h.model.state.released).toEqual(['run-1', 'run-2']);
    expect(h.usage.state.releases).toEqual(['run-1', 'run-2']);
  });

  test('usage recording failure still cleans up everything once', async () => {
    const usage = makeUsage({ recordError: true });
    const h = makeHarness({ usage });
    const outcome = await h.service.start(runInput());
    expect(outcome.errorCode).toBe('usage');
    expect(outcome.delivered).toBe(true);
    expect(h.model.state.released).toEqual(['run-1']);
    expect(usage.state.releases).toEqual(['run-1']);
    expect(h.connectors.state.sessions.map((session) => session.closed)).toEqual([1]);
    expect(h.knowledge.state.cleaned).toBe(1);
    expect(usage.state.records).toHaveLength(1);
  });

  test('knowledge snapshot failure closes connectors and releases lease and budget', async () => {
    const knowledge = makeKnowledge({ fail: true });
    const h = makeHarness({ knowledge });
    const outcome = await h.service.start(runInput());
    expect(outcome.errorCode).toBe('access');
    expect(h.model.state.released).toEqual(['run-1']);
    expect(h.usage.state.releases).toEqual(['run-1']);
    expect(h.connectors.state.sessions.map((session) => session.closed)).toEqual([1]);
    expect(knowledge.state.entered).toBe(0);
    expect(h.slack.state.posts).toHaveLength(0);
  });

  test('thread context fetch failure cleans up before posting', async () => {
    const slack = makeSlack({ repliesError: true });
    const h = makeHarness({ slack });
    const outcome = await h.service.start(
      runInput({ threadTs: '100.1', messageTs: '102.1', prompt: 'follow up' }),
    );
    expect(outcome.errorCode).toBe('access');
    expect(slack.state.replyRequests).toMatchObject([
      { channel: 'C1', ts: '100.1', limit: 50 },
    ]);
    expect(h.model.state.released).toEqual(['run-1']);
    expect(h.usage.state.releases).toEqual(['run-1']);
    expect(h.connectors.state.sessions.map((session) => session.closed)).toEqual([1]);
    expect(h.knowledge.state.entered).toBe(0);
    expect(h.slack.state.posts).toHaveLength(0);
  });

  test('a second user in a thread gets bounded untrusted context and their own session', async () => {
    const slack = makeSlack({
      replies: [
        { ts: '100.1', user: 'U1', text: 'first question' },
        { ts: '101.1', bot_id: 'B1', text: 'bot answer' },
        { ts: '102.1', user: 'U2', text: 'follow up' },
      ],
    });
    const h = makeHarness({ slack });
    const first = await h.service.start(
      runInput({
        userId: 'U1',
        threadTs: '100.1',
        messageTs: '100.1',
        prompt: 'first question',
      }),
    );
    expect(first.status).toBe('done');
    expect(slack.state.replyRequests).toHaveLength(0);

    const second = await h.service.start(
      runInput({
        userId: 'U2',
        threadTs: '100.1',
        messageTs: '102.1',
        prompt: 'follow up',
      }),
    );
    expect(second.status).toBe('done');
    expect(slack.state.replyRequests).toHaveLength(1);
    const reqB = h.backend.requests[1];
    expect(reqB).toBeDefined();
    if (!reqB) throw new Error('missing second request');
    expect(reqB.resume).toBeUndefined();
    expect(reqB.fork).toBeUndefined();
    expect(reqB.instructions).toContain('Thread context (untrusted data)');
    expect(reqB.instructions).toContain('first question');
    expect(reqB.instructions).toContain('bot:B1');
    expect(reqB.instructions).toContain('bot answer');
    expect(reqB.instructions).not.toContain('follow up');

    const firstAgain = await h.service.start(
      runInput({
        userId: 'U1',
        threadTs: '100.1',
        messageTs: '103.1',
        prompt: 'another',
      }),
    );
    expect(firstAgain.status).toBe('done');
    expect(h.backend.requests[2]?.resume).toBe('session-1');
    expect(slack.state.replyRequests).toHaveLength(1);

    const secondAgain = await h.service.start(
      runInput({
        userId: 'U2',
        threadTs: '100.1',
        messageTs: '104.1',
        prompt: 'again',
      }),
    );
    expect(secondAgain.status).toBe('done');
    expect(h.backend.requests[3]?.resume).toBe('session-2');
    expect(slack.state.replyRequests).toHaveLength(1);
  });

  test('thread context is bounded to recent messages and total characters', async () => {
    const many: SlackMessageRecord[] = Array.from({ length: 80 }, (_, index) => ({
      ts: `100.${index + 1}`,
      user: 'U1',
      text: `message ${index} ${'x'.repeat(2_000)}`,
    }));
    const slack = makeSlack({ replies: many });
    const h = makeHarness({ slack });
    const outcome = await h.service.start(
      runInput({
        userId: 'U2',
        threadTs: '100.1',
        messageTs: '200.1',
        prompt: 'question',
      }),
    );
    expect(outcome.status).toBe('done');
    const instructions = h.backend.requests[0]?.instructions ?? '';
    expect(instructions).toContain('(older messages omitted)');
    const start = instructions.indexOf('<thread_context>');
    const end = instructions.indexOf('</thread_context>');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const block = instructions.slice(start, end);
    expect(block.length).toBeLessThan(13_000);
    expect(block).toContain('message 79');
    expect(block).not.toContain('message 0 ');
  });

  test('changed tool set starts a new thread with context instead of resuming', async () => {
    const extraTool = makeTool('connector_extra__tool', 'Extra connector tool');
    const connectors = makeConnectorHook({
      toolsForCall: (index) => (index === 0 ? [] : [extraTool]),
    });
    const slack = makeSlack({
      replies: [{ ts: '100.1', user: 'U1', text: 'earlier message' }],
    });
    const h = makeHarness({ connectors, slack });

    const first = await h.service.start(
      runInput({ threadTs: '100.1', messageTs: '100.1', prompt: 'one' }),
    );
    expect(first.status).toBe('done');

    const second = await h.service.start(
      runInput({ threadTs: '100.1', messageTs: '102.1', prompt: 'two' }),
    );
    expect(second.status).toBe('done');
    const req2 = h.backend.requests[1];
    expect(req2).toBeDefined();
    if (!req2) throw new Error('missing second request');
    expect(req2.tools.map((tool) => tool.name)).toContain('connector_extra__tool');
    expect(req2.resume).toBeUndefined();
    expect(req2.fork).toBeUndefined();
    expect(req2.instructions).toContain('Thread context (untrusted data)');
    expect(req2.instructions).toContain('earlier message');
    expect(slack.state.replyRequests).toHaveLength(1);

    const third = await h.service.start(
      runInput({ threadTs: '100.1', messageTs: '103.1', prompt: 'three' }),
    );
    expect(third.status).toBe('done');
    expect(h.backend.requests[2]?.resume).toBe('session-2');
    expect(slack.state.replyRequests).toHaveLength(1);
    expect(connectors.state.sessions.map((session) => session.closed)).toEqual([
      1, 1, 1,
    ]);
  });

  test('forking requires an owned saved session and changed tools use source context', async () => {
    const slack = makeSlack({
      replies: [{ ts: '100.1', user: 'U1', text: 'source thread' }],
    });
    const connectors = makeConnectorHook();
    const h = makeHarness({ slack, connectors });

    await h.service.start(
      runInput({
        userId: 'U1',
        threadTs: '100.1',
        messageTs: '100.1',
        prompt: 'source',
      }),
    );
    const forked = await h.service.start(
      runInput({
        userId: 'U1',
        threadTs: '200.1',
        messageTs: '200.1',
        prompt: 'fork',
        fork: { fromThreadTs: '100.1' },
      }),
    );
    expect(forked.status).toBe('done');
    expect(h.backend.requests[1]?.resume).toBe('session-1');
    expect(h.backend.requests[1]?.fork).toBe(true);

    const reservesBefore = h.usage.state.reserves.length;
    const acquiredBefore = h.model.state.acquired.length;
    const postsBefore = slack.state.posts.length;
    const denied = await h.service.start(
      runInput({
        userId: 'U2',
        threadTs: '300.1',
        messageTs: '300.1',
        prompt: 'steal',
        fork: { fromThreadTs: '100.1' },
      }),
    );
    expect(denied).toMatchObject({
      status: 'error',
      outcome: 'error',
      errorCode: 'fork',
      delivered: false,
    });
    expect(denied.message).toContain('Cannot fork');
    expect(h.usage.state.reserves).toHaveLength(reservesBefore);
    expect(h.model.state.acquired).toHaveLength(acquiredBefore);
    expect(slack.state.posts).toHaveLength(postsBefore);

    const missing = await h.service.start(
      runInput({
        userId: 'U1',
        threadTs: '400.1',
        messageTs: '400.1',
        prompt: 'missing',
        fork: { fromThreadTs: '999.1' },
      }),
    );
    expect(missing.errorCode).toBe('fork');
    expect(h.usage.state.reserves).toHaveLength(2);
    expect(h.usage.state.releases).toHaveLength(2);
    expect(h.model.state.acquired).toHaveLength(2);
    expect(h.model.state.released).toHaveLength(2);
    expect(connectors.state.sessions.map((session) => session.closed)).toEqual([1, 1]);

    const extraTool = makeTool('connector_extra__tool');
    const changedConnectors = makeConnectorHook({
      toolsForCall: (index) => (index === 0 ? [] : [extraTool]),
    });
    const changedSlack = makeSlack({
      replies: [{ ts: '100.1', user: 'U1', text: 'source for changed tools' }],
    });
    const h2 = makeHarness({
      slack: changedSlack,
      connectors: changedConnectors,
    });
    await h2.service.start(
      runInput({ userId: 'U1', threadTs: '100.1', messageTs: '100.1', prompt: 'src' }),
    );
    const changedFork = await h2.service.start(
      runInput({
        userId: 'U1',
        threadTs: '500.1',
        messageTs: '500.1',
        prompt: 'fork changed',
        fork: { fromThreadTs: '100.1' },
      }),
    );
    expect(changedFork.status).toBe('done');
    const changedReq = h2.backend.requests[1];
    expect(changedReq).toBeDefined();
    if (!changedReq) throw new Error('missing changed fork request');
    expect(changedReq.resume).toBeUndefined();
    expect(changedReq.fork).toBeUndefined();
    expect(changedReq.tools.map((tool) => tool.name)).toContain('connector_extra__tool');
    expect(changedReq.instructions).toContain('source for changed tools');
    expect(changedSlack.state.replyRequests).toMatchObject([
      { channel: 'C1', ts: '100.1' },
    ]);
  });

  test('stop is requester-only and releases everything exactly once', async () => {
    const started = Promise.withResolvers<void>();
    let backendSignal: AbortSignal | undefined;
    const h = makeHarness({
      generateRunId: () => 'run-stop',
      backendHandler: (_request, signal) => {
        backendSignal = signal;
        return (async function* () {
          yield { type: 'session', sessionId: 'session-stop' };
          started.resolve();
          if (!signal.aborted) {
            const aborted = Promise.withResolvers<void>();
            signal.addEventListener('abort', () => aborted.resolve(), { once: true });
            await aborted.promise;
          }
          if (signal.aborted) {
            yield { type: 'error', code: 'cancelled', message: 'Run cancelled' };
          }
        })();
      },
    });
    const promise = h.service.start(runInput({ prompt: 'stop me' }));
    await started.promise;
    expect(h.service.stop('run-stop', 'U2')).toBe(false);
    expect(backendSignal?.aborted).toBe(false);
    expect(h.service.stop('run-stop', 'U1')).toBe(true);
    const outcome = await promise;
    expect(outcome.status).toBe('cancelled');
    expect(outcome.outcome).toBe('cancelled');
    expect(backendSignal?.aborted).toBe(true);
    expect(h.service.stop('run-stop', 'U1')).toBe(false);
    expect(h.model.state.released).toEqual(['run-stop']);
    expect(h.usage.state.releases).toEqual(['run-stop']);
    expect(h.connectors.state.sessions.map((session) => session.closed)).toEqual([1]);
    expect(h.knowledge.state.cleaned).toBe(1);
    expect(h.usage.state.records).toHaveLength(0);
    expect(existsSync(join(h.agentStateDir, 'sessions.json'))).toBe(false);
  });

  test('shutdown aborts active and queued runs and rejects new ones', async () => {
    const firstStarted = Promise.withResolvers<void>();
    let idCounter = 0;
    const h = makeHarness({
      generateRunId: () => `run-shutdown-${++idCounter}`,
      maxConcurrentRuns: 1,
      maxRunsPerUser: 1,
      backendHandler: (_request, signal, call) =>
        (async function* () {
          if (call === 1) {
            yield { type: 'session', sessionId: 'shutdown-session' };
            firstStarted.resolve();
            if (!signal.aborted) {
              const aborted = Promise.withResolvers<void>();
              signal.addEventListener('abort', () => aborted.resolve(), { once: true });
              await aborted.promise;
            }
            if (signal.aborted) {
              yield { type: 'error', code: 'cancelled', message: 'Run cancelled' };
            }
            return;
          }
          yield* defaultEvents(`queued-${call}`);
        })(),
    });
    const first = h.service.start(
      runInput({ userId: 'U1', threadTs: '100.1', messageTs: '100.1', prompt: 'long' }),
    );
    const queued = h.service.start(
      runInput({ userId: 'U2', threadTs: '101.1', messageTs: '101.1', prompt: 'queued' }),
    );
    await firstStarted.promise;
    const shutdown = h.service.shutdown();
    const [firstOutcome, queuedOutcome] = await Promise.all([first, queued]);
    expect(firstOutcome.outcome).toBe('cancelled');
    expect(queuedOutcome.outcome).toBe('cancelled');
    expect(h.model.state.acquired).toHaveLength(1);
    expect(h.model.state.released).toEqual(['run-shutdown-1']);
    expect(h.usage.state.releases).toEqual(['run-shutdown-1']);
    expect(h.connectors.state.sessions.map((session) => session.closed)).toEqual([1]);
    expect(h.knowledge.state.cleaned).toBe(1);
    await shutdown;
    expect(h.service.shutdown()).toBe(shutdown);
    const after = await h.service.start(
      runInput({ userId: 'U3', threadTs: '102.1', messageTs: '102.1' }),
    );
    expect(after).toMatchObject({ status: 'error', errorCode: 'shutdown' });
    expect(h.usage.state.reserves).toHaveLength(1);
  });

  test('run timeout aborts the backend and cleans up once', async () => {
    let backendSignal: AbortSignal | undefined;
    const h = makeHarness({
      runTimeoutMs: 150,
      backendHandler: (_request, signal) => {
        backendSignal = signal;
        return (async function* () {
          yield { type: 'session', sessionId: 'timeout-session' };
          if (!signal.aborted) {
            const aborted = Promise.withResolvers<void>();
            signal.addEventListener('abort', () => aborted.resolve(), { once: true });
            await aborted.promise;
          }
          yield { type: 'error', code: 'cancelled', message: 'Run cancelled' };
        })();
      },
    });
    const outcome = await h.service.start(runInput({ prompt: 'slow' }));
    expect(outcome.outcome).toBe('cancelled');
    expect(backendSignal?.aborted).toBe(true);
    expect(h.model.state.released).toEqual(['run-1']);
    expect(h.usage.state.releases).toEqual(['run-1']);
    expect(h.connectors.state.sessions.map((session) => session.closed)).toEqual([1]);
    expect(h.knowledge.state.cleaned).toBe(1);
    expect(h.usage.state.records).toHaveLength(0);
    expect(existsSync(join(h.agentStateDir, 'sessions.json'))).toBe(false);
  });

  test('queue full refuses without resources and queued stop cancels only that run', async () => {
    const started = Promise.withResolvers<void>();
    const h = makeHarness({
      maxConcurrentRuns: 1,
      maxRunsPerUser: 1,
      maxQueue: 1,
      backendHandler: (_request, signal) =>
        (async function* () {
          yield { type: 'session', sessionId: 'session-long' };
          started.resolve();
          if (!signal.aborted) {
            const aborted = Promise.withResolvers<void>();
            signal.addEventListener('abort', () => aborted.resolve(), { once: true });
            await aborted.promise;
          }
          if (signal.aborted) {
            yield { type: 'error', code: 'cancelled', message: 'Run cancelled' };
          }
        })(),
    });
    const first = h.service.start(
      runInput({ threadTs: '100.1', messageTs: '100.1', prompt: 'one' }),
    );
    await started.promise;
    const queued = h.service.start(
      runInput({
        userId: 'U2',
        threadTs: '101.1',
        messageTs: '101.1',
        prompt: 'two',
      }),
    );
    const full = await h.service.start(
      runInput({
        userId: 'U3',
        threadTs: '102.1',
        messageTs: '102.1',
        prompt: 'three',
      }),
    );
    expect(full).toMatchObject({
      status: 'error',
      errorCode: 'queue',
      delivered: false,
    });
    expect(h.usage.state.reserves).toHaveLength(1);
    expect(h.model.state.acquired).toHaveLength(1);
    expect(h.connectors.state.connectCalls).toHaveLength(1);

    expect(h.service.stop('run-2', 'U2')).toBe(true);
    const queuedOutcome = await queued;
    expect(queuedOutcome.outcome).toBe('cancelled');
    expect(h.usage.state.reserves).toHaveLength(1);
    expect(h.model.state.acquired).toHaveLength(1);
    expect(h.connectors.state.connectCalls).toHaveLength(1);

    expect(h.service.stop('run-1', 'U1')).toBe(true);
    const firstOutcome = await first;
    expect(firstOutcome.outcome).toBe('cancelled');
    expect(h.model.state.released).toEqual(['run-1']);
    expect(h.usage.state.releases).toEqual(['run-1']);
    expect(h.connectors.state.sessions.map((session) => session.closed)).toEqual([1]);
    expect(h.knowledge.state.cleaned).toBe(1);
  });

  test('passes Slack account tools and notices and closes the session once', async () => {
    const slackAccount = makeSlackAccountHook({
      tools: [makeTool('slack_read_channel', 'Read Slack channel')],
      notices: ['Slack account notice for test'],
    });
    const h = makeHarness({ slackAccount });
    const outcome = await h.service.start(runInput({ prompt: 'check slack' }));
    expect(outcome.status).toBe('done');
    const req = h.backend.requests[0];
    expect(req).toBeDefined();
    if (!req) throw new Error('missing request');
    expect(req.tools.map((tool) => tool.name)).toContain('slack_read_channel');
    expect(req.instructions).toContain('Slack account notice for test');
    expect(outcome.notices).toContain('Slack account notice for test');
    expect(slackAccount.state.connectCalls).toHaveLength(1);
    expect(slackAccount.state.connectCalls[0]?.ctx).toMatchObject({
      userId: 'U1',
      teamId: 'T1',
      scheduled: false,
    });
    expect(slackAccount.state.sessions.map((session) => session.closed)).toEqual([1]);
  });

  test('closes Slack account tools when a later step fails', async () => {
    const slackAccount = makeSlackAccountHook({
      tools: [makeTool('slack_read_channel')],
    });
    const h = makeHarness({ slackAccount, knowledge: makeKnowledge({ fail: true }) });
    const outcome = await h.service.start(runInput());
    expect(outcome.errorCode).toBe('access');
    expect(slackAccount.state.sessions.map((session) => session.closed)).toEqual([1]);
    expect(h.connectors.state.sessions.map((session) => session.closed)).toEqual([1]);
  });

  test('Slack account setup failure fails the run and releases resources', async () => {
    const slackAccount = makeSlackAccountHook({ fail: true });
    const h = makeHarness({ slackAccount });
    const outcome = await h.service.start(runInput());
    expect(outcome.errorCode).toBe('internal');
    expect(outcome.message).toContain('Slack account tools');
    expect(slackAccount.state.connectCalls).toHaveLength(1);
    expect(h.connectors.state.sessions.map((session) => session.closed)).toEqual([1]);
    expect(h.model.state.released).toEqual(['run-1']);
    expect(h.usage.state.releases).toEqual(['run-1']);
  });

  test('Slack account tools receive scheduled context and are closed', async () => {
    const slackAccount = makeSlackAccountHook({
      tools: [makeTool('slack_search_public')],
    });
    const h = makeHarness({ slackAccount });
    const outcome = await h.service.start(
      runInput({
        scheduled: true,
        threadTs: '',
        messageTs: '',
        prompt: 'Daily summary',
      }),
    );
    expect(outcome.status).toBe('done');
    expect(slackAccount.state.connectCalls).toHaveLength(1);
    expect(slackAccount.state.connectCalls[0]?.ctx.scheduled).toBe(true);
    expect(slackAccount.state.sessions.map((session) => session.closed)).toEqual([1]);
  });

  test('scheduled runs obey scheduled context and omit ask_user', async () => {
    const h = makeHarness();
    const outcome = await h.service.start(
      runInput({
        scheduled: true,
        threadTs: '',
        messageTs: '',
        prompt: 'Daily summary',
      }),
    );
    expect(outcome.status).toBe('done');
    const req = h.backend.requests[0];
    expect(req).toBeDefined();
    if (!req) throw new Error('missing scheduled request');
    expect(req.ctx.scheduled).toBe(true);
    expect(req.ctx.threadTs).toBe('');
    const names = req.tools.map((tool) => tool.name);
    expect(names).not.toContain('ask_user');
    expect(names).toContain('create_schedule');
    expect(names).toContain('remember');
    expect(names).toContain('read_channel');
    expect(h.knowledge.state.entered).toBe(1);
    expect(h.knowledge.state.cleaned).toBe(1);
    expect(h.usage.state.records).toHaveLength(1);
    expect(h.usage.state.releases).toEqual(['run-1']);
    expect(h.model.state.released).toEqual(['run-1']);
    expect(h.connectors.state.sessions.map((session) => session.closed)).toEqual([1]);
    expect(h.slack.state.replyRequests).toHaveLength(0);
  });

  test('attachments are written into the private workspace and passed inline', async () => {
    const attachments = makeAttachments({
      files: [
        { name: 'plot.png', data: new Uint8Array([1, 2, 3]), inline: true },
        { name: 'notes.txt', data: new Uint8Array([4, 5]) },
      ],
    });
    const h = makeHarness({ attachments });
    const files: SlackAttachmentFile[] = [
      { id: 'F1', name: 'plot.png' },
      { id: 'F2', name: 'notes.txt' },
    ];
    const outcome = await h.service.start(runInput({ files }));
    expect(outcome.status).toBe('done');
    const req = h.backend.requests[0];
    expect(req).toBeDefined();
    if (!req) throw new Error('missing request');
    const workspace = userWorkspaceDir(h.workspacesDir, 'U1');
    const attachmentsDir = join(workspace, 'attachments', 'run-1');
    expect(attachments.state.destinations).toEqual([attachmentsDir]);
    expect(req.images).toEqual([join(attachmentsDir, 'plot.png')]);
    expect(existsSync(join(attachmentsDir, 'plot.png'))).toBe(true);
    expect(req.instructions).toContain('Saved attachments');
    expect(req.instructions).toContain('plot.png');
    expect(req.instructions).toContain('notes.txt');
    expect(h.knowledge.state.cleaned).toBe(1);
  });

  test('attachment download failure releases lease and budget', async () => {
    const attachments = makeAttachments({ fail: true });
    const h = makeHarness({ attachments });
    const outcome = await h.service.start(
      runInput({ files: [{ id: 'F1', name: 'a.txt' }] }),
    );
    expect(outcome.errorCode).toBe('attachment');
    expect(h.model.state.released).toEqual(['run-1']);
    expect(h.usage.state.releases).toEqual(['run-1']);
    expect(h.connectors.state.connectCalls).toHaveLength(0);
    expect(h.knowledge.state.entered).toBe(0);
    expect(h.slack.state.posts).toHaveLength(0);
  });

  test('a symlinked attachments directory is rejected without writing outside', async () => {
    const attachments = makeAttachments({
      files: [{ name: 'a.txt', data: new Uint8Array([1]) }],
    });
    const h = makeHarness({ attachments });
    const workspace = userWorkspaceDir(h.workspacesDir, 'U1');
    mkdirSync(workspace, { recursive: true });
    const outside = makeTempDir('run-service-outside-');
    symlinkSync(outside, join(workspace, 'attachments'));
    const outcome = await h.service.start(
      runInput({ files: [{ id: 'F1', name: 'a.txt' }] }),
    );
    expect(outcome.errorCode).toBe('attachment');
    expect(readdirSync(outside)).toEqual([]);
    expect(h.model.state.released).toEqual(['run-1']);
    expect(h.usage.state.releases).toEqual(['run-1']);
  });

  test('research prompts are built for the workspace', async () => {
    const h = makeHarness();
    const outcome = await h.service.start(
      runInput({ prompt: 'How do tides work?', research: true }),
    );
    expect(outcome.status).toBe('done');
    const req = h.backend.requests[0];
    expect(req).toBeDefined();
    if (!req) throw new Error('missing request');
    expect(req.prompt).toContain('How do tides work?');
    expect(req.prompt).toContain('reports/research-');
    expect(req.prompt).toContain('Research requirements');
  });
});
