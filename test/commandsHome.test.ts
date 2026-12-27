import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolContext } from '../src/contracts';
import {
  createChannelSettingsStore,
  type ModelChoice,
  type SlackUser,
  type UsersInfoFn,
} from '../src/channels';
import {
  CHATGPT_LOGIN_CALLBACK_ACTION_ID,
  CHATGPT_LOGIN_CALLBACK_BLOCK_ID,
  CHATGPT_LOGIN_MODAL_CALLBACK_ID,
  DEFAULT_PREFERENCE_VALUE,
  LOGIN_API_KEY_ACTION_ID,
  LOGIN_API_KEY_BLOCK_ID,
  LOGIN_CHATGPT_ACTION_ID,
  LOGIN_MODAL_CALLBACK_ID,
  MODEL_MODAL_CALLBACK_ID,
  MODEL_SELECT_ACTION_ID,
  MODEL_SELECT_BLOCK_ID,
  buildChatGptLoginModal,
  createCommandHandler,
  createPersonalBudgetStore,
  isValidModelName,
  parseMessageCommand,
  parseSlashCommand,
  type CommandContext,
  type CommandDependencies,
  type CommandHandler,
  type CommandRunInput,
  type CommandSkillsService,
  type CommandOutcome,
  type PreferencesStore,
  type SlackViewSubmissionBody,
  type UserPreferences,
} from '../src/commands';
import {
  CONNECTORS_ADD_ACTION_ID,
  CONNECTORS_ADD_MODAL_CALLBACK_ID,
  CONNECTORS_EDIT_ACTION_ID,
  CONNECTORS_EDIT_MODAL_CALLBACK_ID,
  CONNECTORS_REMOVE_ACTION_ID,
  CONNECTORS_REMOVE_MODAL_CALLBACK_ID,
  CONNECTOR_HEADERS_ACTION_ID,
  CONNECTOR_HEADERS_BLOCK_ID,
  CONNECTOR_NAME_ACTION_ID,
  CONNECTOR_NAME_BLOCK_ID,
  CONNECTOR_URL_ACTION_ID,
  CONNECTOR_URL_BLOCK_ID,
} from '../src/connectorViews';
import {
  ConnectorError,
  type ConnectorDraft,
  type ConnectorService,
  type ConnectorSummary,
  type ConnectorUpdate,
} from '../src/connectors';
import type { EncryptionKey } from '../src/crypto';
import {
  HOME_EFFORT_ACTION_ID,
  HOME_MEMORY_FORGET_ACTION_ID,
  HOME_MODEL_ACTION_ID,
  HOME_RESET_ACTION_ID,
  HOME_SLACK_CONNECT_ACTION_ID,
  HOME_SLACK_CONNECT_MODAL_CALLBACK_ID,
  HOME_SLACK_DISCONNECT_ACTION_ID,
  HOME_SLACK_DISCONNECT_MODAL_CALLBACK_ID,
  HOME_TASK_CANCEL_ACTION_ID,
  buildAppHome,
  buildHomeViewFor,
  handleHomeAction,
  handleHomeViewSubmission,
  loadAppHome,
  type AppHomeData,
  type HomeDependencies,
  type HomeSlackAccount,
} from '../src/home';
import { KnowledgeError, type KnowledgeBase, type KnowledgeFileInfo } from '../src/knowledge';
import { createMemoryService, type MemoryNote, type MemoryService } from '../src/memory';
import type { ParticipationController } from '../src/participation';
import {
  createScheduleService,
  type Schedule,
  type ScheduleService,
} from '../src/schedules';
import type { SkillInspection } from '../src/skills';
import {
  UsageTracker,
  type BudgetStatus,
  type BudgetWarningRecord,
  type BudgetWarningStore,
  type UsageRecord,
  type UsageRecordStore,
  type UsageStats,
} from '../src/usage';

const NOW = Date.UTC(2026, 11, 27, 16, 0, 0);
const OPENAI_SECRET = 'sk-testSECRET1234567890abcdef';
const SLACK_SECRET = 'xoxb-test-secret-1234567890';
const BOT_ID = 'UBOT';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'commands-home-test-'));
  tempDirs.push(dir);
  return dir;
}

function testKeys(): EncryptionKey[] {
  return [{ id: 'test-key', key: randomBytes(32) }];
}

function expectNoSecret(payload: unknown, secret: string): void {
  expect(JSON.stringify(payload)).not.toContain(secret);
}

function toolCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    runId: 'run-seed',
    userId: 'U1',
    teamId: 'T1',
    channelId: 'C1',
    threadTs: '100.1',
    messageTs: '100.1',
    isDm: false,
    scheduled: false,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function commandCtx(overrides: Partial<CommandContext> = {}): CommandContext {
  return {
    teamId: 'T1',
    userId: 'U1',
    channelId: 'C1',
    threadTs: '100.1',
    messageTs: '100.1',
    isDm: false,
    triggerId: 'trigger-1',
    ...overrides,
  };
}

function makeUsageTracker(): UsageTracker {
  return makeUsageTrackerWithBudgets({ personalMonthlyUsd: 20, channelMonthlyUsd: 100 });
}

function makeUsageTrackerWithBudgets(
  budgets: ConstructorParameters<typeof UsageTracker>[0]['budgets'],
): UsageTracker {
  const records: Record<string, UsageRecord> = {};
  const warnings: Record<string, BudgetWarningRecord> = {};
  const store: UsageRecordStore = {
    get(key) {
      const record = records[key];
      return record ? { ...record } : undefined;
    },
    async update(key, updater) {
      const next = await updater(records[key]);
      records[key] = next;
      return next;
    },
    snapshot() {
      return Object.fromEntries(
        Object.entries(records).map(([key, record]) => [key, { ...record }]),
      );
    },
  };
  const warningStore: BudgetWarningStore = {
    get(key) {
      const record = warnings[key];
      return record ? { ...record } : undefined;
    },
    async update(key, updater) {
      const next = await updater(warnings[key]);
      warnings[key] = next;
      return next;
    },
    async delete(key) {
      return delete warnings[key];
    },
  };
  return new UsageTracker({
    store,
    warningStore,
    prices: {
      'gpt-test': {
        inputPerMillionUsd: 1,
        cachedInputPerMillionUsd: 0.5,
        outputPerMillionUsd: 2,
      },
    },
    clock: () => NOW,
    ...(budgets ? { budgets } : {}),
  });
}

type ConnectorFake = Pick<
  ConnectorService,
  'list' | 'get' | 'addConnector' | 'updateConnector' | 'removeConnector'
> & {
  calls: { add: number; update: number; remove: number };
  lastUpdate?: { userId: string; id: string; update: ConnectorUpdate };
  seed(userId: string, overrides?: Partial<ConnectorSummary>): ConnectorSummary;
};

function createFakeConnectors(): ConnectorFake {
  const records = new Map<string, ConnectorSummary>();
  let sequence = 0;
  const calls = { add: 0, update: 0, remove: 0 };
  const keyOf = (userId: string, id: string): string => `${userId}:${id}`;
  const fake: ConnectorFake = {
    calls,
    async list(userId) {
      return [...records.values()]
        .filter((record) => record.userId === userId)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    },
    async get(userId, id) {
      return records.get(keyOf(userId, id));
    },
    async addConnector(userId: string, draft: ConnectorDraft) {
      calls.add++;
      if (draft.url.includes('blocked.example')) {
        throw new ConnectorError('invalid_url', 'Connector URL is not allowed.');
      }
      const id = `conn-${++sequence}`;
      const summary: ConnectorSummary = {
        id,
        userId,
        name: draft.name,
        url: draft.url,
        headerNames: Object.keys(draft.headers ?? {}),
        createdAt: NOW,
        updatedAt: NOW,
      };
      records.set(keyOf(userId, id), summary);
      return { ...summary };
    },
    async updateConnector(userId: string, id: string, update: ConnectorUpdate) {
      calls.update++;
      fake.lastUpdate = { userId, id, update };
      const existing = records.get(keyOf(userId, id));
      if (!existing) throw new ConnectorError('invalid_request', 'Connector not found.');
      const keep = new Set(update.headers.keep ?? []);
      const headerNames = [
        ...existing.headerNames.filter((name) => keep.has(name)),
        ...Object.keys(update.headers.set),
      ];
      const next: ConnectorSummary = {
        ...existing,
        name: update.name,
        url: update.url,
        headerNames,
        updatedAt: NOW,
      };
      records.set(keyOf(userId, id), next);
      return { ...next };
    },
    async removeConnector(userId: string, id: string) {
      calls.remove++;
      return records.delete(keyOf(userId, id));
    },
    seed(userId, overrides = {}) {
      const id = overrides.id ?? `conn-${++sequence}`;
      const summary: ConnectorSummary = {
        id,
        userId,
        name: 'Test connector',
        url: 'https://mcp.example.com/mcp',
        headerNames: ['Authorization'],
        createdAt: NOW,
        updatedAt: NOW,
        ...overrides,
      };
      records.set(keyOf(userId, id), summary);
      return summary;
    },
  };
  return fake;
}

type KnowledgeFake = Pick<KnowledgeBase, 'add' | 'list' | 'remove'> & {
  calls: { add: number; list: number; remove: number };
  files: Map<string, KnowledgeFileInfo[]>;
};

function createFakeKnowledge(): KnowledgeFake {
  const files = new Map<string, KnowledgeFileInfo[]>();
  const calls = { add: 0, list: 0, remove: 0 };
  return {
    calls,
    files,
    async add(channelId, userId, input) {
      calls.add++;
      if (input.name === 'conflict.txt') {
        throw new KnowledgeError(
          'conflict',
          'A reference file with that name already exists in this channel',
        );
      }
      const content = typeof input.content === 'string' ? input.content : '';
      const info: KnowledgeFileInfo = {
        id: `knowledge-${calls.add}`,
        name: input.name,
        size: new TextEncoder().encode(content).length,
        sha256: '0'.repeat(64),
        uploadedBy: userId,
        uploadedAt: NOW,
      };
      files.set(channelId, [...(files.get(channelId) ?? []), info]);
      return { ...info };
    },
    async list(channelId) {
      calls.list++;
      return [...(files.get(channelId) ?? [])];
    },
    async remove(channelId, _userId, name) {
      calls.remove++;
      const current = files.get(channelId) ?? [];
      const target = current.find((file) => file.name === name);
      if (!target) {
        throw new KnowledgeError('not_found', 'Reference file not found in this channel');
      }
      files.set(
        channelId,
        current.filter((file) => file.name !== name),
      );
      return { ...target };
    },
  };
}

function createFakeSlackAccount(
  options: { configured?: boolean; connected?: boolean; label?: string } = {},
): {
  account: HomeSlackAccount;
  connectInputs: Array<{ userId: string; teamId: string }>;
  disconnectCalls: string[];
  links: string[];
  setConnected(connected: boolean, label?: string): void;
} {
  let connected = options.connected ?? false;
  let label = options.label ?? (connected ? 'Slack account connected' : 'Not connected');
  const connectInputs: Array<{ userId: string; teamId: string }> = [];
  const disconnectCalls: string[] = [];
  const links: string[] = [];
  return {
    account: {
      ...(options.configured === undefined ? {} : { configured: options.configured }),
      status() {
        return connected
          ? { connected: true, label }
          : { connected: false, label: 'Not connected' };
      },
      connectUrl(input) {
        connectInputs.push({ ...input });
        const link = `https://slack.com/oauth/v2_user/authorize?client_id=test&state=link-${connectInputs.length}-${input.userId}-${input.teamId}`;
        links.push(link);
        return link;
      },
      async disconnect(userId) {
        disconnectCalls.push(userId);
        connected = false;
        label = 'Not connected';
      },
    },
    connectInputs,
    disconnectCalls,
    links,
    setConnected(next, nextLabel) {
      connected = next;
      label = nextLabel ?? (next ? 'Slack account connected' : 'Not connected');
    },
  };
}

function createFakeSkills(): CommandSkillsService & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async inspect(userId: string): Promise<SkillInspection> {
      calls.push(userId);
      return {
        skills: [
          {
            name: 'documents',
            description: `Work with <!channel> docs ${OPENAI_SECRET}`,
            dir: '/skills/documents',
            filePath: '/skills/documents/SKILL.md',
            source: 'bundled',
          },
        ],
        skipped: [{ name: 'bad', source: 'workspace', reason: 'invalid' }],
      };
    },
  };
}

function makeFixture() {
  const dir = tempDir();
  const keys = testKeys();
  const prefsData = new Map<string, UserPreferences>();
  const prefs: PreferencesStore = {
    get(userId) {
      return { ...(prefsData.get(userId) ?? {}) };
    },
    async set(userId, update) {
      const next: UserPreferences = {
        ...(update.model !== undefined ? { model: update.model } : {}),
        ...(update.effort !== undefined ? { effort: update.effort } : {}),
      };
      prefsData.set(userId, next);
      return { ...next };
    },
  };

  const runInputs: CommandRunInput[] = [];
  const resetCalls: Array<{ userId: string; channelId: string; threadTs: string }> = [];
  const resetUserCalls: string[] = [];
  const runState: { outcome: unknown; fail: boolean } = {
    outcome: { delivered: true },
    fail: false,
  };
  const runService = {
    async start(input: CommandRunInput) {
      runInputs.push(input);
      if (runState.fail) throw new Error(`start failed ${OPENAI_SECRET}`);
      return runState.outcome;
    },
    async resetThread(input: { userId: string; channelId: string; threadTs: string }) {
      resetCalls.push(input);
    },
    async resetUser(userId: string) {
      resetUserCalls.push(userId);
    },
  };

  const statuses = new Map<string, { connected: boolean; label: string }>([
    ['U1', { connected: true, label: 'Connected (****1234)' }],
    ['U2', { connected: false, label: 'Not connected' }],
  ]);
  const modelAccess = {
    status(userId: string) {
      return statuses.get(userId) ?? { connected: false, label: 'Not connected' };
    },
  };

  const credState: {
    saveCalls: Array<{ userId: string; apiKey: string }>;
    removeCalls: string[];
    failSave: boolean;
    removeResult: boolean;
  } = {
    saveCalls: [],
    removeCalls: [],
    failSave: false,
    removeResult: true,
  };
  const credentials = {
    async save(userId: string, apiKey: string) {
      if (credState.failSave) throw new Error(`credential store failed ${apiKey}`);
      credState.saveCalls.push({ userId, apiKey });
      return { kind: 'openai_api_key', masked: '****1234' };
    },
    async remove(userId: string) {
      credState.removeCalls.push(userId);
      return credState.removeResult;
    },
  };

  const usage = makeUsageTracker();
  const budgetOverrides = createPersonalBudgetStore({ filePath: join(dir, 'budgets.json') });
  const channelSettings = createChannelSettingsStore({
    filePath: join(dir, 'channel-settings.json'),
    keys,
  });
  const usersInfo: UsersInfoFn = async (id: string): Promise<SlackUser> => ({
    id,
    team_id: 'T1',
    profile: { display_name: 'Tester' },
  });
  const configure = { store: channelSettings, usersInfo };
  const connectors = createFakeConnectors();
  const knowledge = createFakeKnowledge();
  const memory = createMemoryService({
    filePath: join(dir, 'memories.json'),
    keys,
    now: () => NOW,
    requestApproval: async () => true,
    isAdmin: async () => false,
  });
  const schedules = createScheduleService({
    filePath: join(dir, 'schedules.json'),
    keys,
    now: () => NOW,
    requestApproval: async () => true,
  });
  const participationCalls: Array<{
    channelId: string;
    threadTs?: string;
    messageTs: string;
    text?: string;
  }> = [];
  const participation: Pick<ParticipationController, 'handleMuteCommand'> & {
    calls: typeof participationCalls;
  } = {
    calls: participationCalls,
    handleMuteCommand(input) {
      participationCalls.push(input);
      const action = input.text?.includes('unmute') ? 'unmute' : 'mute';
      const threadTs = input.threadTs || input.messageTs;
      if (!input.channelId || !threadTs) return null;
      return { action, channelId: input.channelId, threadTs };
    },
  };
  const skills = createFakeSkills();
  const modelLists = new Map<string, readonly ModelChoice[]>([
    [
      'U1',
      [
        { id: 'gpt-test', label: 'GPT Test' },
        { id: 'gpt-6', label: 'GPT 6' },
      ],
    ],
  ]);
  const listModels = async (userId: string): Promise<readonly ModelChoice[]> =>
    modelLists.get(userId) ?? [];

  const deps: CommandDependencies = {
    runService,
    prefs,
    modelAccess,
    credentials,
    usage,
    budgetOverrides,
    configure,
    connectors,
    knowledge,
    memory,
    schedules,
    participation,
    skills,
    listModels,
    botUserId: BOT_ID,
  };

  const resetSessionCalls: string[] = [];
  const resetState = { fail: false };
  const homeDeps: HomeDependencies = {
    prefs,
    modelAccess,
    connectors,
    usage,
    memory,
    schedules,
    resetSession: async (userId: string) => {
      if (resetState.fail) throw new Error('reset failed');
      resetSessionCalls.push(userId);
    },
    listModels,
  };

  return {
    dir,
    keys,
    prefsData,
    prefs,
    runInputs,
    resetCalls,
    resetUserCalls,
    runState,
    runService,
    statuses,
    modelAccess,
    credState,
    credentials,
    usage,
    budgetOverrides,
    channelSettings,
    configure,
    connectors,
    knowledge,
    memory,
    schedules,
    participation,
    participationCalls,
    skills,
    modelLists,
    listModels,
    deps,
    homeDeps,
    resetSessionCalls,
    resetState,
  };
}

async function seedMemoryNote(
  memory: MemoryService,
  userId: string,
  text: string,
  ctxOverrides: Partial<ToolContext> = {},
): Promise<string> {
  const remember = memory.tools().find((tool) => tool.name === 'remember');
  expect(remember).toBeDefined();
  const result = await remember!.run(
    { text, scope: 'personal' },
    toolCtx({ userId, ...ctxOverrides }),
  );
  expect(result.isError).toBeUndefined();
  const notes = memory.notesFor({
    teamId: 'T1',
    userId,
    channelId: ctxOverrides.channelId ?? 'C1',
    isDm: ctxOverrides.isDm ?? false,
  });
  const match = notes.personal.find((note) => note.text === text);
  expect(match).toBeDefined();
  return match!.id;
}

async function seedSchedule(
  schedules: ScheduleService,
  userId: string,
  prompt: string,
): Promise<Schedule> {
  const create = schedules.tools().find((tool) => tool.name === 'create_schedule');
  expect(create).toBeDefined();
  const result = await create!.run(
    { kind: 'interval', prompt, timezone: 'UTC', intervalMinutes: 60 },
    toolCtx({ userId }),
  );
  expect(result.isError).toBeUndefined();
  const schedule = schedules
    .listForUser('T1', userId)
    .find((candidate) => candidate.prompt === prompt);
  expect(schedule).toBeDefined();
  return schedule!;
}

function actionBody(
  actor: string,
  action: Record<string, unknown>,
  teamId = 'T1',
): {
  user: { id: string; team_id: string };
  team: { id: string };
  trigger_id: string;
  actions: Array<Record<string, unknown>>;
} {
  return {
    user: { id: actor, team_id: teamId },
    team: { id: teamId },
    trigger_id: 'trigger-1',
    actions: [action],
  };
}

function connectorFormState(input: { name?: string; url?: string; headers?: string }): {
  values: Record<string, Record<string, { type: string; value: string }>>;
} {
  return {
    values: {
      [CONNECTOR_NAME_BLOCK_ID]: {
        [CONNECTOR_NAME_ACTION_ID]: { type: 'plain_text_input', value: input.name ?? '' },
      },
      [CONNECTOR_URL_BLOCK_ID]: {
        [CONNECTOR_URL_ACTION_ID]: { type: 'plain_text_input', value: input.url ?? '' },
      },
      [CONNECTOR_HEADERS_BLOCK_ID]: {
        [CONNECTOR_HEADERS_ACTION_ID]: { type: 'plain_text_input', value: input.headers ?? '' },
      },
    },
  };
}

function viewBody(
  actor: string,
  callbackId: string,
  fields: Record<string, unknown> = {},
): SlackViewSubmissionBody {
  return {
    user: { id: actor, team_id: 'T1' },
    team: { id: 'T1' },
    view: { callback_id: callbackId, ...fields },
  } as SlackViewSubmissionBody;
}

async function runSlash(
  handler: CommandHandler,
  input: Parameters<CommandHandler['prepareSlash']>[0],
): Promise<CommandOutcome> {
  const plan = handler.prepareSlash(input);
  if (plan.kind === 'reply') return { kind: 'reply', reply: plan.reply };
  if (plan.kind === 'modal') return { kind: 'modal', view: plan.view };
  if (plan.kind === 'deferred_reply') return { kind: 'reply', reply: await plan.run() };
  const loaded = await plan.load();
  if (!loaded.ok) {
    return {
      kind: 'reply',
      reply: { text: loaded.message, ephemeral: true },
    };
  }
  return { kind: 'modal', view: loaded.view };
}

async function runView(
  handler: CommandHandler,
  body: SlackViewSubmissionBody,
) {
  const plan = handler.prepareViewSubmission(body);
  if (plan.kind === 'respond') return plan.outcome;
  const reply = await plan.complete();
  return {
    ok: true,
    callbackId: plan.callbackId,
    userId: plan.userId,
    response: plan.response,
    reply,
  };
}

function scheduleFixture(overrides: Partial<Extract<Schedule, { kind: 'interval' }>> = {}): Schedule {
  return {
    id: 'schedule-1',
    teamId: 'T1',
    userId: 'U1',
    prompt: 'Check status',
    timeZone: 'UTC',
    destination: { channelId: 'C1', threadTs: '100.1', isDm: false },
    createdAt: NOW,
    nextRunAt: NOW + 60_000,
    lastRunAt: null,
    kind: 'interval',
    intervalMinutes: 60,
    ...overrides,
  };
}

function noteFixture(overrides: Partial<MemoryNote> = {}): MemoryNote {
  return {
    id: 'note-1',
    scope: 'personal',
    teamId: 'T1',
    userId: 'U1',
    channelId: null,
    text: 'Remember this',
    createdAt: NOW,
    ...overrides,
  };
}

function connectorFixture(overrides: Partial<ConnectorSummary> = {}): ConnectorSummary {
  return {
    id: 'connector-1',
    userId: 'U1',
    name: 'Connector',
    url: 'https://mcp.example.com/mcp',
    headerNames: ['Authorization'],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe('message and slash command parsing', () => {
  test('parses commands, mentions, one-off model flags and unknown commands', () => {
    expect(parseMessageCommand('!help')).toEqual({ kind: 'command', command: 'help', args: '' });
    expect(parseMessageCommand(`<@${BOT_ID}> !stats all`, { botUserId: BOT_ID })).toEqual({
      kind: 'command',
      command: 'stats',
      args: 'all',
    });
    expect(parseMessageCommand('!knowledge add notes.md hello world')).toEqual({
      kind: 'command',
      command: 'knowledge',
      args: 'add notes.md hello world',
    });
    expect(parseMessageCommand('!stats extra')).toEqual({
      kind: 'error',
      message: 'Use `!stats` or `!stats all`.',
    });
    expect(parseMessageCommand('!mute now')).toEqual({
      kind: 'error',
      message: 'Use `!mute` with no arguments.',
    });
    expect(parseMessageCommand('--model gpt-6 explain this')).toEqual({
      kind: 'prompt',
      prompt: 'explain this',
      model: 'gpt-6',
    });
    expect(parseMessageCommand('--model')).toMatchObject({ kind: 'error' });
    expect(parseMessageCommand('--model gpt-6')).toMatchObject({ kind: 'error' });
    expect(parseMessageCommand('--model <bad> hello')).toMatchObject({ kind: 'error' });
    expect(parseMessageCommand('--modelfoo hello')).toEqual({
      kind: 'prompt',
      prompt: '--modelfoo hello',
    });
    expect(parseMessageCommand('!frobnicate')).toEqual({
      kind: 'unknown_command',
      command: 'frobnicate',
    });
    expect(parseMessageCommand('!')).toEqual({ kind: 'unknown_command', command: '' });
    expect(parseMessageCommand('   ')).toEqual({ kind: 'empty' });
    expect(parseMessageCommand(undefined)).toEqual({ kind: 'empty' });
    expect(parseMessageCommand('<@UOTHER> hello', { botUserId: BOT_ID })).toEqual({
      kind: 'prompt',
      prompt: '<@UOTHER> hello',
    });
    expect(parseMessageCommand('<@UOTHER> hi')).toEqual({
      kind: 'prompt',
      prompt: 'hi',
    });
  });

  test('detects pasted secrets in normal messages and command arguments', () => {
    expect(parseMessageCommand(`please use ${OPENAI_SECRET}`)).toEqual({
      kind: 'secret_pasted',
    });
    expect(parseMessageCommand(`!model ${OPENAI_SECRET}`)).toEqual({
      kind: 'secret_pasted',
    });
    expect(parseMessageCommand(`token ${SLACK_SECRET}`)).toEqual({
      kind: 'secret_pasted',
    });
    expect(parseMessageCommand('Bearer abc.def.ghi')).toEqual({ kind: 'secret_pasted' });
  });

  test('parses slash commands and validates model names', () => {
    expect(parseSlashCommand('/chatgpt-login')).toBe('chatgpt-login');
    expect(parseSlashCommand('chatgpt-logout')).toBe('chatgpt-logout');
    expect(parseSlashCommand('/chatgpt-reset')).toBe('chatgpt-reset');
    expect(parseSlashCommand(' /CHATGPT-MODEL ')).toBe('chatgpt-model');
    expect(parseSlashCommand('/other')).toBeNull();
    expect(isValidModelName('gpt-6.1')).toBe(true);
    expect(isValidModelName('')).toBe(false);
    expect(isValidModelName('has space')).toBe(false);
    expect(isValidModelName('<!channel>')).toBe(false);
    expect(isValidModelName('a'.repeat(76))).toBe(false);
  });
});

describe('command dispatch', () => {
  test('never accepts a pasted API key in a normal message', async () => {
    const fixture = makeFixture();
    const handler = createCommandHandler(fixture.deps);
    const outcome = await handler.handleMessage({
      text: `here is my key ${OPENAI_SECRET}`,
      ctx: commandCtx(),
    });
    expect(outcome.kind).toBe('reply');
    if (outcome.kind !== 'reply') throw new Error('expected reply');
    expect(outcome.reply.ephemeral).toBe(true);
    expect(outcome.reply.text).toContain('/chatgpt-login');
    expectNoSecret(outcome, OPENAI_SECRET);
    expect(fixture.runInputs).toHaveLength(0);
    expect(fixture.credState.saveCalls).toHaveLength(0);
  });

  test('help and unknown commands reply privately without echoing input', async () => {
    const fixture = makeFixture();
    const handler = createCommandHandler(fixture.deps);
    const help = await handler.handleMessage({ text: '!help', ctx: commandCtx() });
    expect(help.kind).toBe('reply');
    if (help.kind !== 'reply') throw new Error('expected reply');
    expect(help.reply.ephemeral).toBe(true);
    expect(help.reply.text).toContain('!model');
    expect(help.reply.text).toContain('/chatgpt-login');
    expect(help.reply.text.length).toBeLessThanOrEqual(3000);
    expect((help.reply.blocks ?? []).length).toBeLessThanOrEqual(50);

    const unknown = await handler.handleMessage({ text: '!unknown-thing', ctx: commandCtx() });
    expect(unknown.kind).toBe('reply');
    if (unknown.kind !== 'reply') throw new Error('expected reply');
    expect(unknown.reply.text).toContain('Unknown command');
    expect(unknown.reply.text).not.toContain('unknown-thing');
    expect(fixture.runInputs).toHaveLength(0);
  });

  test('model and effort preferences are per user and clear with default', async () => {
    const fixture = makeFixture();
    const handler = createCommandHandler(fixture.deps);

    const initial = await handler.handleMessage({ text: '!model', ctx: commandCtx() });
    expect(initial.kind).toBe('reply');
    if (initial.kind !== 'reply') throw new Error('expected reply');
    expect(initial.reply.text).toContain('workspace default');

    await handler.handleMessage({ text: '!model gpt-6', ctx: commandCtx() });
    expect(fixture.prefsData.get('U1')).toEqual({ model: 'gpt-6' });
    expect(fixture.prefsData.has('U2')).toBe(false);

    await handler.handleMessage({ text: '!effort high', ctx: commandCtx() });
    expect(fixture.prefsData.get('U1')).toEqual({ model: 'gpt-6', effort: 'high' });

    const invalidEffort = await handler.handleMessage({ text: '!effort extreme', ctx: commandCtx() });
    expect(invalidEffort.kind).toBe('reply');
    if (invalidEffort.kind !== 'reply') throw new Error('expected reply');
    expect(invalidEffort.reply.text).toContain('low, medium, high, xhigh');

    await handler.handleMessage({ text: '!model default', ctx: commandCtx() });
    expect(fixture.prefsData.get('U1')).toEqual({ effort: 'high' });
    await handler.handleMessage({ text: '!effort default', ctx: commandCtx() });
    expect(fixture.prefsData.get('U1')).toEqual({});

    const invalidModel = await handler.handleMessage({ text: '!model bad model', ctx: commandCtx() });
    expect(invalidModel.kind).toBe('reply');
    if (invalidModel.kind !== 'reply') throw new Error('expected reply');
    expect(invalidModel.reply.text).toContain('single model name');
  });

  test('one-off --model applies to a single run and does not change preferences', async () => {
    const fixture = makeFixture();
    const handler = createCommandHandler(fixture.deps);
    const outcome = await handler.handleMessage({
      text: '--model gpt-6 explain this',
      ctx: commandCtx(),
    });
    expect(outcome).toEqual({ kind: 'noop' });
    expect(fixture.runInputs).toHaveLength(1);
    expect(fixture.runInputs[0]).toMatchObject({
      teamId: 'T1',
      userId: 'U1',
      channelId: 'C1',
      threadTs: '100.1',
      messageTs: '100.1',
      isDm: false,
      prompt: 'explain this',
      model: 'gpt-6',
    });
    expect(fixture.prefsData.get('U1')).toBeUndefined();

    await handler.handleMessage({ text: 'normal prompt', ctx: commandCtx() });
    expect(fixture.runInputs[1]).toMatchObject({ prompt: 'normal prompt' });
    expect(fixture.runInputs[1]!.model).toBeUndefined();
  });

  test('pre-run refusal outcomes are shown privately with secrets redacted', async () => {
    const fixture = makeFixture();
    fixture.runState.outcome = {
      delivered: false,
      message: `Monthly budget reached ${OPENAI_SECRET}`,
    };
    const handler = createCommandHandler(fixture.deps);
    const outcome = await handler.handleMessage({ text: 'hello', ctx: commandCtx() });
    expect(outcome.kind).toBe('reply');
    if (outcome.kind !== 'reply') throw new Error('expected reply');
    expect(outcome.reply.ephemeral).toBe(true);
    expect(outcome.reply.text).toContain('Monthly budget reached');
    expectNoSecret(outcome, OPENAI_SECRET);
  });

  test('research, fork and restart wire the RunService contract', async () => {
    const fixture = makeFixture();
    const handler = createCommandHandler(fixture.deps);

    const emptyResearch = await handler.handleMessage({ text: '!research', ctx: commandCtx() });
    expect(emptyResearch.kind).toBe('reply');
    expect(fixture.runInputs).toHaveLength(0);

    await handler.handleMessage({ text: '!research why is the sky blue', ctx: commandCtx() });
    expect(fixture.runInputs[0]).toMatchObject({
      prompt: 'why is the sky blue',
      research: true,
    });

    const emptyFork = await handler.handleMessage({ text: '!fork', ctx: commandCtx() });
    expect(emptyFork.kind).toBe('reply');
    await handler.handleMessage({ text: '!fork continue here', ctx: commandCtx() });
    expect(fixture.runInputs[1]).toMatchObject({
      prompt: 'continue here',
      fork: { fromThreadTs: '100.1' },
    });

    await handler.handleMessage({ text: '!restart', ctx: commandCtx() });
    expect(fixture.resetCalls.at(-1)).toEqual({
      userId: 'U1',
      channelId: 'C1',
      threadTs: '100.1',
    });
    await handler.handleMessage({
      text: '!restart',
      ctx: commandCtx({ threadTs: '', messageTs: '200.2' }),
    });
    expect(fixture.resetCalls.at(-1)).toEqual({
      userId: 'U1',
      channelId: 'C1',
      threadTs: '200.2',
    });
    await runSlash(handler, {
      command: '/chatgpt-reset',
      text: '',
      ctx: commandCtx({ threadTs: '300.3' }),
    });
    expect(fixture.resetCalls.at(-1)).toEqual({
      userId: 'U1',
      channelId: 'C1',
      threadTs: '300.3',
    });
    await runSlash(handler, {
      command: '/chatgpt-reset',
      text: '',
      ctx: commandCtx({ threadTs: '' }),
    });
    expect(fixture.resetUserCalls).toEqual(['U1']);
  });

  test('budget overrides are durable, validated and shown in status', async () => {
    const fixture = makeFixture();
    fixture.runState.outcome = { delivered: true };
    const handler = createCommandHandler(fixture.deps);

    const set = await handler.handleMessage({ text: '!budget $25.50', ctx: commandCtx() });
    expect(set.kind).toBe('reply');
    if (set.kind !== 'reply') throw new Error('expected reply');
    expect(set.reply.text).toContain('$25.50');
    expect(fixture.budgetOverrides.get('U1')).toBe(25.5);
    const reloaded = createPersonalBudgetStore({ filePath: join(fixture.dir, 'budgets.json') });
    expect(reloaded.get('U1')).toBe(25.5);
    expect(reloaded.overrides()).toEqual({ U1: 25.5 });

    const off = await handler.handleMessage({ text: '!budget off', ctx: commandCtx() });
    expect(off.kind).toBe('reply');
    const reloadedAfterOff = createPersonalBudgetStore({
      filePath: join(fixture.dir, 'budgets.json'),
    });
    expect(reloadedAfterOff.get('U1')).toBeNull();
    expect(fixture.budgetOverrides.get('U1')).toBeNull();

    const invalid = await handler.handleMessage({ text: '!budget lots', ctx: commandCtx() });
    expect(invalid.kind).toBe('reply');
    if (invalid.kind !== 'reply') throw new Error('expected reply');
    expect(invalid.reply.text).toContain('!budget <usd>');

    const tooLarge = await handler.handleMessage({ text: '!budget 1000000', ctx: commandCtx() });
    expect(tooLarge.kind).toBe('reply');

    await fixture.budgetOverrides.set('U1', 12);
    const status = await handler.handleMessage({ text: '!budget', ctx: commandCtx() });
    expect(status.kind).toBe('reply');
    if (status.kind !== 'reply') throw new Error('expected reply');
    expect(status.reply.text).toContain('$12.00');
  });

  test('personal budget overrides are visible live to a UsageTracker using the live map', async () => {
    const dir = tempDir();
    const overrides = createPersonalBudgetStore({ filePath: join(dir, 'live-budgets.json') });
    const tracker = makeUsageTrackerWithBudgets({
      personalMonthlyUsd: 20,
      personalByUser: overrides.liveOverrides(),
    });
    expect(tracker.getBudgetStatus({ userId: 'U1', channelId: 'C1' }).personal.limitUsd).toBe(20);
    await overrides.set('U1', 7.5);
    expect(tracker.getBudgetStatus({ userId: 'U1', channelId: 'C1' }).personal.limitUsd).toBe(7.5);
    await overrides.set('U1', null);
    expect(tracker.getBudgetStatus({ userId: 'U1', channelId: 'C1' }).personal.limitUsd).toBeNull();
  });

  test('stats shows user and overall usage', async () => {
    const fixture = makeFixture();
    await fixture.usage.recordUsage({
      runId: 'run-1',
      userId: 'U1',
      channelId: 'C1',
      threadTs: '100.1',
      model: 'gpt-test',
      credentialKind: 'api_key',
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      outputTokens: 0,
    });
    const handler = createCommandHandler(fixture.deps);
    const outcome = await handler.handleMessage({ text: '!stats all', ctx: commandCtx() });
    expect(outcome.kind).toBe('reply');
    if (outcome.kind !== 'reply') throw new Error('expected reply');
    expect(outcome.reply.ephemeral).toBe(true);
    expect(outcome.reply.text).toContain('Usage');
    expect(outcome.reply.text).toContain('You:');
    expect(outcome.reply.text).toContain('Everyone:');
    expect(outcome.reply.text).toContain('$1.00');
  });

  test('memory and tasks outputs are private, escaped, redacted and block-bounded', async () => {
    const fixture = makeFixture();
    const noteId = await seedMemoryNote(
      fixture.memory,
      'U1',
      `remember <!channel> ${OPENAI_SECRET}`,
    );
    await seedMemoryNote(fixture.memory, 'U2', 'other user note');
    await fixture.memory.tools()
      .find((tool) => tool.name === 'remember')!
      .run({ text: 'channel note', scope: 'channel' }, toolCtx({ userId: 'U1' }));
    const handler = createCommandHandler(fixture.deps);
    const memoryOutcome = await handler.handleMessage({ text: '!memory', ctx: commandCtx() });
    expect(memoryOutcome.kind).toBe('reply');
    if (memoryOutcome.kind !== 'reply') throw new Error('expected reply');
    expect(memoryOutcome.reply.ephemeral).toBe(true);
    expect(memoryOutcome.reply.text).toContain(noteId);
    expect(memoryOutcome.reply.text).toContain('channel note');
    expect(memoryOutcome.reply.text).not.toContain('other user note');
    expect(memoryOutcome.reply.text).not.toContain('<!channel>');
    expectNoSecret(memoryOutcome, OPENAI_SECRET);

    const userTask = await seedSchedule(fixture.schedules, 'U1', `task ${OPENAI_SECRET}`);
    await seedSchedule(fixture.schedules, 'U2', 'other user task');
    const tasksOutcome = await handler.handleMessage({ text: '!tasks', ctx: commandCtx() });
    expect(tasksOutcome.kind).toBe('reply');
    if (tasksOutcome.kind !== 'reply') throw new Error('expected reply');
    expect(tasksOutcome.reply.text).toContain(userTask.id);
    expect(tasksOutcome.reply.text).not.toContain('other user task');
    expectNoSecret(tasksOutcome, OPENAI_SECRET);

    const manyNotes: MemoryNote[] = Array.from({ length: 200 }, (_, index) =>
      noteFixture({ id: `note-${index}`, text: `note ${index} ${OPENAI_SECRET}` }),
    );
    const manySchedules = Array.from({ length: 300 }, (_, index) =>
      scheduleFixture({ id: `schedule-${index}`, prompt: `prompt ${index}` }),
    );
    const manyDeps: CommandDependencies = {
      ...fixture.deps,
      memory: { notesFor: () => ({ personal: manyNotes, channel: [] }) },
      schedules: { listForUser: () => manySchedules },
    };
    const manyHandler = createCommandHandler(manyDeps);
    const manyMemory = await manyHandler.handleMessage({ text: '!memory', ctx: commandCtx() });
    expect(manyMemory.kind).toBe('reply');
    if (manyMemory.kind !== 'reply') throw new Error('expected reply');
    expect((manyMemory.reply.blocks ?? []).length).toBeLessThanOrEqual(50);
    expect(manyMemory.reply.text.length).toBeLessThanOrEqual(3000);
    expectNoSecret(manyMemory, OPENAI_SECRET);
    for (const block of manyMemory.reply.blocks ?? []) {
      if (
        block.type === 'section' &&
        typeof block.text === 'object' &&
        block.text !== null &&
        'text' in block.text &&
        typeof block.text.text === 'string'
      ) {
        expect(block.text.text.length).toBeLessThanOrEqual(3000);
      }
    }

    const manyTasks = await manyHandler.handleMessage({ text: '!tasks', ctx: commandCtx() });
    expect(manyTasks.kind).toBe('reply');
    if (manyTasks.kind !== 'reply') throw new Error('expected reply');
    expect((manyTasks.reply.blocks ?? []).length).toBeLessThanOrEqual(50);
    expect(manyTasks.reply.text.length).toBeLessThanOrEqual(3000);
  });

  test('configure, mute and unmute dispatch to injected services', async () => {
    const fixture = makeFixture();
    const handler = createCommandHandler(fixture.deps);
    const configure = await handler.handleMessage({ text: '!configure', ctx: commandCtx() });
    expect(configure.kind).toBe('reply');
    if (configure.kind !== 'reply') throw new Error('expected reply');
    expect(configure.reply.ephemeral).toBe(true);
    expect(configure.reply.text).toContain('Channel settings');

    const mute = await handler.handleMessage({ text: '!mute', ctx: commandCtx() });
    expect(mute.kind).toBe('reply');
    if (mute.kind !== 'reply') throw new Error('expected reply');
    expect(mute.reply.text).toContain('Muted');
    expect(fixture.participationCalls.at(-1)).toMatchObject({
      channelId: 'C1',
      threadTs: '100.1',
      messageTs: '100.1',
      text: '!mute',
    });
    const unmute = await handler.handleMessage({ text: '!unmute', ctx: commandCtx() });
    expect(unmute.kind).toBe('reply');
    expect(fixture.participationCalls.at(-1)).toMatchObject({ text: '!unmute' });
  });

  test('connectors and skills never reveal secrets and respect block limits', async () => {
    const fixture = makeFixture();
    for (let index = 0; index < 100; index += 1) {
      fixture.connectors.seed('U1', {
        id: `conn-${index}`,
        name: `Connector ${index} ${index === 0 ? OPENAI_SECRET : ''}`,
        headerNames: ['Authorization', 'X-API-Key'],
      });
    }
    fixture.connectors.seed('U2', { id: 'conn-u2', name: 'Other user connector' });
    const handler = createCommandHandler(fixture.deps);
    const connectors = await handler.handleMessage({ text: '!connectors', ctx: commandCtx() });
    expect(connectors.kind).toBe('reply');
    if (connectors.kind !== 'reply') throw new Error('expected reply');
    expect(connectors.reply.ephemeral).toBe(true);
    expect((connectors.reply.blocks ?? []).length).toBeLessThanOrEqual(50);
    expect(connectors.reply.text).not.toContain('Other user connector');
    expectNoSecret(connectors, OPENAI_SECRET);
    expect(JSON.stringify(connectors)).not.toContain('Bearer');

    const skills = await handler.handleMessage({ text: '!skills', ctx: commandCtx() });
    expect(skills.kind).toBe('reply');
    if (skills.kind !== 'reply') throw new Error('expected reply');
    expect(skills.reply.text).toContain('documents');
    expect(skills.reply.text).toContain('skipped');
    expect(skills.reply.text).not.toContain('<!channel>');
    expectNoSecret(skills, OPENAI_SECRET);
    expect(skills.reply.text.length).toBeLessThanOrEqual(3000);
  });

  test('knowledge add, list and remove require channel membership checks in the injected store', async () => {
    const fixture = makeFixture();
    const handler = createCommandHandler(fixture.deps);
    const empty = await handler.handleMessage({ text: '!knowledge list', ctx: commandCtx() });
    expect(empty.kind).toBe('reply');
    if (empty.kind !== 'reply') throw new Error('expected reply');
    expect(empty.reply.text).toContain('No reference files');

    const added = await handler.handleMessage({
      text: '!knowledge add notes.md some reference text',
      ctx: commandCtx(),
    });
    expect(added.kind).toBe('reply');
    if (added.kind !== 'reply') throw new Error('expected reply');
    expect(added.reply.text).toContain('notes.md');
    expect(fixture.knowledge.calls.add).toBe(1);
    expect(fixture.knowledge.files.get('C1')?.[0]).toMatchObject({
      name: 'notes.md',
      uploadedBy: 'U1',
    });

    const listed = await handler.handleMessage({ text: '!knowledge list', ctx: commandCtx() });
    expect(listed.kind).toBe('reply');
    if (listed.kind !== 'reply') throw new Error('expected reply');
    expect(listed.reply.text).toContain('notes.md');

    const conflict = await handler.handleMessage({
      text: '!knowledge add conflict.txt x',
      ctx: commandCtx(),
    });
    expect(conflict.kind).toBe('reply');
    if (conflict.kind !== 'reply') throw new Error('expected reply');
    expect(conflict.reply.text).toContain('already exists');

    const removed = await handler.handleMessage({
      text: '!knowledge remove notes.md',
      ctx: commandCtx(),
    });
    expect(removed.kind).toBe('reply');
    if (removed.kind !== 'reply') throw new Error('expected reply');
    expect(removed.reply.text).toContain('Removed');
    expect(fixture.knowledge.calls.remove).toBe(1);

    const missing = await handler.handleMessage({
      text: '!knowledge remove missing.md',
      ctx: commandCtx(),
    });
    expect(missing.kind).toBe('reply');
    if (missing.kind !== 'reply') throw new Error('expected reply');
    expect(missing.reply.text).toContain('not found');

    const secretAdd = await handler.handleMessage({
      text: `!knowledge add secret.txt ${OPENAI_SECRET}`,
      ctx: commandCtx(),
    });
    expect(secretAdd.kind).toBe('reply');
    if (secretAdd.kind !== 'reply') throw new Error('expected reply');
    expectNoSecret(secretAdd, OPENAI_SECRET);
    expect(fixture.knowledge.calls.add).toBe(2);

    const usage = await handler.handleMessage({ text: '!knowledge', ctx: commandCtx() });
    expect(usage.kind).toBe('reply');
    if (usage.kind !== 'reply') throw new Error('expected reply');
    expect(usage.reply.text).toContain('!knowledge list');
  });

  test('status reports connection, preferences, budget and counts with secrets redacted', async () => {
    const fixture = makeFixture();
    fixture.statuses.set('U1', { connected: true, label: `Connected ${OPENAI_SECRET}` });
    fixture.prefsData.set('U1', { model: 'gpt-6', effort: 'xhigh' });
    await seedSchedule(fixture.schedules, 'U1', 'later');
    fixture.connectors.seed('U1');
    const handler = createCommandHandler(fixture.deps);
    const outcome = await handler.handleMessage({ text: '!status', ctx: commandCtx() });
    expect(outcome.kind).toBe('reply');
    if (outcome.kind !== 'reply') throw new Error('expected reply');
    expect(outcome.reply.ephemeral).toBe(true);
    expect(outcome.reply.text).toContain('connected');
    expect(outcome.reply.text).toContain('gpt-6');
    expect(outcome.reply.text).toContain('xhigh');
    expect(outcome.reply.text).toContain('Scheduled tasks: 1');
    expect(outcome.reply.text).toContain('Connectors: 1');
    expectNoSecret(outcome, OPENAI_SECRET);
  });
});

describe('slash commands, login modal and model modal', () => {
  test('refuses copied ChatGPT callback addresses in ordinary messages', () => {
    const callback =
      'http://127.0.0.1:1455/auth/callback?code=secret-code&state=secret-state&client_id=oaiapp_123';
    expect(parseMessageCommand(`look at ${callback}`)).toEqual({ kind: 'secret_pasted' });
    expect(parseMessageCommand(`!help ${callback}`)).toEqual({ kind: 'secret_pasted' });
    expect(parseMessageCommand(callback)).toEqual({ kind: 'secret_pasted' });
    expect(
      parseMessageCommand('<@UBOT> http://127.0.0.1:1455/auth/callback?error=access_denied&state=x', {
        botUserId: BOT_ID,
      }),
    ).toEqual({ kind: 'secret_pasted' });
    expect(parseMessageCommand('tell me about code=hello')).toEqual({
      kind: 'prompt',
      prompt: 'tell me about code=hello',
    });
  });

  test('chatgpt login modal warns before the link and shows the callback field', () => {
    const authorizeUrl =
      'https://auth.openai.com/api/accounts/authorize?client_id=dynamic_agent_client&state=abc';
    const modal = buildChatGptLoginModal('U1', authorizeUrl);
    expect(modal.callback_id).toBe(CHATGPT_LOGIN_MODAL_CALLBACK_ID);
    const serialized = JSON.stringify(modal);
    const warningIndex = serialized.indexOf('stored encrypted on this bot');
    const linkIndex = serialized.indexOf(authorizeUrl.replace(/&/g, '&amp;'));
    expect(warningIndex).toBeGreaterThan(-1);
    expect(linkIndex).toBeGreaterThan(warningIndex);
    expect(serialized).toContain('may be against those terms');
    expect(serialized).toContain('An API key is the alternative');
    expect(serialized).toContain('will fail to load after approval');
    expect(serialized).toContain('Continue with ChatGPT');
    expect(serialized).toContain(CHATGPT_LOGIN_CALLBACK_BLOCK_ID);
    expect(serialized).toContain(CHATGPT_LOGIN_CALLBACK_ACTION_ID);
  });

  test('login modal offers Continue with ChatGPT only to allowed users', async () => {
    const fixture = makeFixture();
    const chatGptAuth = {
      async begin() {
        return { authorizeUrl: 'https://auth.openai.com/', expiresAt: NOW + 1000 };
      },
      async complete() {
        return { label: 'alice@example.com' };
      },
      cancel() {},
      async remove() {},
    };
    fixture.deps.chatGptAuth = chatGptAuth;
    fixture.deps.chatGptLoginAllowed = (userId) => userId === 'U1';
    const handler = createCommandHandler(fixture.deps);

    const allowed = await runSlash(handler, {
      command: '/chatgpt-login',
      text: '',
      ctx: commandCtx({ userId: 'U1' }),
    });
    expect(allowed.kind).toBe('modal');
    if (allowed.kind !== 'modal') throw new Error('expected modal');
    const allowedJson = JSON.stringify(allowed.view);
    expect(allowedJson).toContain(LOGIN_CHATGPT_ACTION_ID);
    expect(allowedJson).toContain('Continue with ChatGPT');
    expect(allowedJson).toContain(LOGIN_API_KEY_BLOCK_ID);

    const denied = await runSlash(handler, {
      command: '/chatgpt-login',
      text: '',
      ctx: commandCtx({ userId: 'U2' }),
    });
    expect(denied.kind).toBe('modal');
    if (denied.kind !== 'modal') throw new Error('expected modal');
    const deniedJson = JSON.stringify(denied.view);
    expect(deniedJson).not.toContain(LOGIN_CHATGPT_ACTION_ID);
    expect(deniedJson).not.toContain('Continue with ChatGPT');
    expect(deniedJson).toContain(LOGIN_API_KEY_BLOCK_ID);

    fixture.deps.chatGptLoginAllowed = () => false;
    const unset = await runSlash(handler, {
      command: '/chatgpt-login',
      text: '',
      ctx: commandCtx({ userId: 'U1' }),
    });
    if (unset.kind !== 'modal') throw new Error('expected modal');
    expect(JSON.stringify(unset.view)).not.toContain(LOGIN_CHATGPT_ACTION_ID);
  });

  test('chatgpt login submission acknowledges, completes, replaces the API key and never echoes the callback', async () => {
    const fixture = makeFixture();
    const callback =
      'http://127.0.0.1:1455/auth/callback?code=secret-code-123&state=secret-state-456&client_id=oaiapp_1';
    const completeCalls: Array<{ userId: string; callbackUrl: string }> = [];
    let completeError: unknown;
    const removeCalls: string[] = [];
    fixture.deps.chatGptAuth = {
      async begin() {
        return { authorizeUrl: 'https://auth.openai.com/', expiresAt: NOW + 1000 };
      },
      async complete(userId, callbackUrl) {
        completeCalls.push({ userId, callbackUrl });
        if (completeError !== undefined) throw completeError;
        return { label: 'alice@example.com' };
      },
      cancel() {},
      async remove(userId) {
        removeCalls.push(userId);
      },
    };
    const handler = createCommandHandler(fixture.deps);

    const success = await runView(
      handler,
      viewBody('U1', CHATGPT_LOGIN_MODAL_CALLBACK_ID, {
        private_metadata: JSON.stringify({ v: 1, userId: 'U1' }),
        state: {
          values: {
            [CHATGPT_LOGIN_CALLBACK_BLOCK_ID]: {
              [CHATGPT_LOGIN_CALLBACK_ACTION_ID]: { value: callback },
            },
          },
        },
      }),
    );
    expect(success.ok).toBe(true);
    expect(success.response).toEqual({ response_action: 'clear' });
    expect(completeCalls).toEqual([{ userId: 'U1', callbackUrl: callback }]);
    expect(fixture.credState.removeCalls).toEqual(['U1']);
    expect(success.reply?.ephemeral).toBe(true);
    expect(success.reply?.text).toContain('Connected your ChatGPT account');
    expect(success.reply?.text).toContain('alice@example.com');
    expect(JSON.stringify(success)).not.toContain('secret-code-123');
    expect(JSON.stringify(success)).not.toContain('secret-state-456');

    completeError = Object.assign(new Error('invalid'), { code: 'invalid_callback' });
    const failure = await runView(
      handler,
      viewBody('U1', CHATGPT_LOGIN_MODAL_CALLBACK_ID, {
        private_metadata: JSON.stringify({ v: 1, userId: 'U1' }),
        state: {
          values: {
            [CHATGPT_LOGIN_CALLBACK_BLOCK_ID]: {
              [CHATGPT_LOGIN_CALLBACK_ACTION_ID]: { value: callback },
            },
          },
        },
      }),
    );
    expect(failure.ok).toBe(true);
    expect(failure.response).toEqual({ response_action: 'clear' });
    expect(failure.reply?.text).toContain('not valid');
    expect(JSON.stringify(failure)).not.toContain('secret-code-123');
    expect(JSON.stringify(failure)).not.toContain('secret-state-456');

    const empty = await runView(
      handler,
      viewBody('U1', CHATGPT_LOGIN_MODAL_CALLBACK_ID, {
        private_metadata: JSON.stringify({ v: 1, userId: 'U1' }),
        state: {
          values: {
            [CHATGPT_LOGIN_CALLBACK_BLOCK_ID]: {
              [CHATGPT_LOGIN_CALLBACK_ACTION_ID]: { value: '   ' },
            },
          },
        },
      }),
    );
    expect(empty.ok).toBe(false);
    expect(empty.response).toMatchObject({ response_action: 'errors' });

    const wrongOwner = await runView(
      handler,
      viewBody('U2', CHATGPT_LOGIN_MODAL_CALLBACK_ID, {
        private_metadata: JSON.stringify({ v: 1, userId: 'U1' }),
        state: {
          values: {
            [CHATGPT_LOGIN_CALLBACK_BLOCK_ID]: {
              [CHATGPT_LOGIN_CALLBACK_ACTION_ID]: { value: callback },
            },
          },
        },
      }),
    );
    expect(wrongOwner.ok).toBe(false);
    expect(wrongOwner.reason).toBe('ownership');

    // Saving an API key removes the other login.
    removeCalls.length = 0;
    const apiKey = await runView(
      handler,
      viewBody('U1', LOGIN_MODAL_CALLBACK_ID, {
        private_metadata: JSON.stringify({ v: 1, userId: 'U1' }),
        state: {
          values: {
            [LOGIN_API_KEY_BLOCK_ID]: {
              [LOGIN_API_KEY_ACTION_ID]: { value: OPENAI_SECRET },
            },
          },
        },
      }),
    );
    expect(removeCalls).toEqual(['U1']);
    expect(JSON.stringify(apiKey)).not.toContain(OPENAI_SECRET);
  });

  test('logout removes both logins and cancels a pending attempt', async () => {
    const fixture = makeFixture();
    const events: string[] = [];
    fixture.deps.chatGptAuth = {
      async begin() {
        return { authorizeUrl: 'https://auth.openai.com/', expiresAt: NOW + 1000 };
      },
      async complete() {
        return { label: 'alice@example.com' };
      },
      cancel(userId) {
        events.push(`cancel:${userId}`);
      },
      async remove(userId) {
        events.push(`remove:${userId}`);
      },
    };
    const handler = createCommandHandler(fixture.deps);
    const plan = handler.prepareSlash({
      command: '/chatgpt-logout',
      text: '',
      ctx: commandCtx(),
    });
    expect(plan.kind).toBe('deferred_reply');
    // Cancel is deferred until after the acknowledgement.
    expect(events).toEqual([]);
    const outcome = await runSlash(handler, {
      command: '/chatgpt-logout',
      text: '',
      ctx: commandCtx(),
    });
    expect(events).toEqual(['cancel:U1', 'remove:U1']);
    expect(fixture.credState.removeCalls).toEqual(['U1']);
    if (outcome.kind !== 'reply') throw new Error('expected reply');
    expect(outcome.reply.text).toContain('Disconnected your account');

    fixture.statuses.set('U1', { connected: true, label: 'ChatGPT plan (alice@example.com)' });
    fixture.credState.removeResult = false;
    fixture.deps.chatGptAuth.remove = async () => {
      throw Object.assign(new Error('revoke failed'), { code: 'unavailable' });
    };
    const unconfirmed = await runSlash(handler, {
      command: '/chatgpt-logout',
      text: '',
      ctx: commandCtx(),
    });
    if (unconfirmed.kind !== 'reply') throw new Error('expected reply');
    expect(unconfirmed.reply.text).toContain('remote sign-out could not be confirmed');
  });

  test('login opens a modal and never accepts a key from slash text', async () => {
    const fixture = makeFixture();
    const handler = createCommandHandler(fixture.deps);
    const modal = await runSlash(handler, {
      command: '/chatgpt-login',
      text: '',
      ctx: commandCtx(),
    });
    expect(modal.kind).toBe('modal');
    if (modal.kind !== 'modal') throw new Error('expected modal');
    expect(modal.view.callback_id).toBe(LOGIN_MODAL_CALLBACK_ID);
    expect(modal.view.blocks.length).toBeLessThanOrEqual(100);
    expect(JSON.stringify(modal)).not.toContain(OPENAI_SECRET);

    const withKey = await runSlash(handler, {
      command: '/chatgpt-login',
      text: OPENAI_SECRET,
      ctx: commandCtx(),
    });
    expect(withKey.kind).toBe('reply');
    expectNoSecret(withKey, OPENAI_SECRET);
    expect(fixture.credState.saveCalls).toHaveLength(0);
  });

  test('login view submission checks ownership, validates the key and redacts output', async () => {
    const fixture = makeFixture();
    fixture.statuses.set('U1', { connected: true, label: `Connected ${OPENAI_SECRET}` });
    const handler = createCommandHandler(fixture.deps);
    const metadata = JSON.stringify({ v: 1, userId: 'U2' });
    const wrongUser = await runView(handler,
      viewBody('U1', LOGIN_MODAL_CALLBACK_ID, {
        private_metadata: metadata,
        state: {
          values: {
            [LOGIN_API_KEY_BLOCK_ID]: {
              [LOGIN_API_KEY_ACTION_ID]: { value: OPENAI_SECRET },
            },
          },
        },
      }),
    );
    expect(wrongUser.ok).toBe(false);
    expect(wrongUser.reason).toBe('ownership');
    expect(wrongUser.response).toEqual({ response_action: 'clear' });
    expect(fixture.credState.saveCalls).toHaveLength(0);

    const invalidKey = await runView(handler,
      viewBody('U1', LOGIN_MODAL_CALLBACK_ID, {
        private_metadata: JSON.stringify({ v: 1, userId: 'U1' }),
        state: {
          values: {
            [LOGIN_API_KEY_BLOCK_ID]: {
              [LOGIN_API_KEY_ACTION_ID]: { value: 'not-a-key' },
            },
          },
        },
      }),
    );
    expect(invalidKey.ok).toBe(false);
    expect(invalidKey.response).toMatchObject({ response_action: 'errors' });
    expect(fixture.credState.saveCalls).toHaveLength(0);
    expect(JSON.stringify(invalidKey)).not.toContain('not-a-key');

    const valid = await runView(handler,
      viewBody('U1', LOGIN_MODAL_CALLBACK_ID, {
        private_metadata: JSON.stringify({ v: 1, userId: 'U1' }),
        state: {
          values: {
            [LOGIN_API_KEY_BLOCK_ID]: {
              [LOGIN_API_KEY_ACTION_ID]: { value: OPENAI_SECRET },
            },
          },
        },
      }),
    );
    expect(valid.ok).toBe(true);
    expect(valid.response).toEqual({ response_action: 'clear' });
    expect(fixture.credState.saveCalls).toEqual([
      { userId: 'U1', apiKey: OPENAI_SECRET },
    ]);
    expect(valid.reply?.ephemeral).toBe(true);
    expectNoSecret(valid, OPENAI_SECRET);

    fixture.credState.failSave = true;
    const failedSave = await runView(handler,
      viewBody('U1', LOGIN_MODAL_CALLBACK_ID, {
        private_metadata: JSON.stringify({ v: 1, userId: 'U1' }),
        state: {
          values: {
            [LOGIN_API_KEY_BLOCK_ID]: {
              [LOGIN_API_KEY_ACTION_ID]: { value: OPENAI_SECRET },
            },
          },
        },
      }),
    );
    expect(failedSave.ok).toBe(true);
    expect(failedSave.response).toEqual({ response_action: 'clear' });
    expect(failedSave.reply?.text).toContain('Could not connect that API key');
    expect(fixture.credState.saveCalls).toHaveLength(1);
    expectNoSecret(failedSave, OPENAI_SECRET);
  });

  test('logout only disconnects the authenticated user', async () => {
    const fixture = makeFixture();
    const handler = createCommandHandler(fixture.deps);
    const plan = handler.prepareSlash({
      command: '/chatgpt-logout',
      text: '',
      ctx: commandCtx(),
    });
    expect(plan.kind).toBe('deferred_reply');
    expect(fixture.credState.removeCalls).toHaveLength(0);
    const outcome = await runSlash(handler, {
      command: '/chatgpt-logout',
      text: '',
      ctx: commandCtx(),
    });
    expect(outcome.kind).toBe('reply');
    if (outcome.kind !== 'reply') throw new Error('expected reply');
    expect(outcome.reply.ephemeral).toBe(true);
    expect(fixture.credState.removeCalls).toEqual(['U1']);

    fixture.credState.removeResult = false;
    const absent = await runSlash(handler, {
      command: '/chatgpt-logout',
      text: '',
      ctx: commandCtx(),
    });
    expect(absent.kind).toBe('reply');
    if (absent.kind !== 'reply') throw new Error('expected reply');
    expect(absent.reply.text).toContain('No connected account');
  });

  test('model slash command opens a picker and submission enforces ownership', async () => {
    const fixture = makeFixture();
    const handler = createCommandHandler(fixture.deps);
    const plan = handler.prepareSlash({
      command: '/chatgpt-model',
      text: '',
      ctx: commandCtx(),
    });
    expect(plan.kind).toBe('deferred_modal');
    if (plan.kind !== 'deferred_modal') throw new Error('expected deferred modal');
    expect(plan.loadingView.callback_id).toBe(MODEL_MODAL_CALLBACK_ID);
    expect(JSON.stringify(plan.loadingView.blocks)).toContain('Loading');
    const inline = await runSlash(handler, {
      command: '/chatgpt-model',
      text: '',
      ctx: commandCtx({ triggerId: undefined }),
    });
    expect(inline.kind).toBe('reply');

    const modal = await runSlash(handler, {
      command: '/chatgpt-model',
      text: '',
      ctx: commandCtx(),
    });
    expect(modal.kind).toBe('modal');
    if (modal.kind !== 'modal') throw new Error('expected modal');
    expect(modal.view.callback_id).toBe(MODEL_MODAL_CALLBACK_ID);
    const firstBlock = modal.view.blocks[0];
    expect(firstBlock?.type).toBe('input');
    const options =
      firstBlock &&
      typeof firstBlock.element === 'object' &&
      firstBlock.element !== null &&
      'options' in firstBlock.element &&
      Array.isArray(firstBlock.element.options)
        ? firstBlock.element.options
        : [];
    const optionValues = options.map((candidate) =>
      candidate && typeof candidate === 'object' && 'value' in candidate
        ? String(candidate.value)
        : '',
    );
    expect(optionValues).toContain('gpt-6');
    expect(optionValues[0]).toBe(DEFAULT_PREFERENCE_VALUE);

    const wrongUser = await runView(handler,
      viewBody('U1', MODEL_MODAL_CALLBACK_ID, {
        private_metadata: JSON.stringify({ v: 1, userId: 'U2' }),
        state: {
          values: {
            [MODEL_SELECT_BLOCK_ID]: {
              [MODEL_SELECT_ACTION_ID]: { selected_option: { value: 'gpt-6' } },
            },
          },
        },
      }),
    );
    expect(wrongUser.ok).toBe(false);
    expect(wrongUser.reason).toBe('ownership');
    expect(fixture.prefsData.has('U1')).toBe(false);

    const selected = await runView(handler,
      viewBody('U1', MODEL_MODAL_CALLBACK_ID, {
        private_metadata: JSON.stringify({ v: 1, userId: 'U1' }),
        state: {
          values: {
            [MODEL_SELECT_BLOCK_ID]: {
              [MODEL_SELECT_ACTION_ID]: { selected_option: { value: 'gpt-6' } },
            },
          },
        },
      }),
    );
    expect(selected.ok).toBe(true);
    expect(fixture.prefsData.get('U1')).toEqual({ model: 'gpt-6' });
    expect(selected.reply?.ephemeral).toBe(true);

    const reset = await runView(handler,
      viewBody('U1', MODEL_MODAL_CALLBACK_ID, {
        private_metadata: JSON.stringify({ v: 1, userId: 'U1' }),
        state: {
          values: {
            [MODEL_SELECT_BLOCK_ID]: {
              [MODEL_SELECT_ACTION_ID]: {
                selected_option: { value: DEFAULT_PREFERENCE_VALUE },
              },
            },
          },
        },
      }),
    );
    expect(reset.ok).toBe(true);
    expect(fixture.prefsData.get('U1')).toEqual({});

    const invalid = await runView(handler,
      viewBody('U1', MODEL_MODAL_CALLBACK_ID, {
        private_metadata: JSON.stringify({ v: 1, userId: 'U1' }),
        state: {
          values: {
            [MODEL_SELECT_BLOCK_ID]: {
              [MODEL_SELECT_ACTION_ID]: {
                selected_option: { value: '<bad model>' },
              },
            },
          },
        },
      }),
    );
    expect(invalid.ok).toBe(false);
    expect(invalid.response).toMatchObject({ response_action: 'errors' });
  });

  test('unknown slash commands and other modal callbacks are refused', async () => {
    const fixture = makeFixture();
    const handler = createCommandHandler(fixture.deps);
    const unknownSlash = await runSlash(handler, {
      command: '/nope',
      text: '',
      ctx: commandCtx(),
    });
    expect(unknownSlash.kind).toBe('reply');
    const unknownView = await runView(handler,
      viewBody('U1', 'some_other_callback', {}),
    );
    expect(unknownView.ok).toBe(false);
    expect(unknownView.reason).toBe('unknown_callback');
  });
});

describe('App Home builder', () => {
  test('builds an empty connected or disconnected home within limits', () => {
    const base: AppHomeData = {
      userId: 'U1',
      connected: false,
      connectionLabel: '',
      connectors: [],
      personalNotes: [],
      schedules: [],
    };
    const disconnected = buildAppHome(base);
    expect(disconnected.type).toBe('home');
    expect(disconnected.blocks.length).toBeLessThanOrEqual(100);
    const serialized = JSON.stringify(disconnected);
    expect(serialized).toContain('/chatgpt-login');
    expect(serialized).toContain(HOME_MODEL_ACTION_ID);
    expect(serialized).toContain(HOME_EFFORT_ACTION_ID);
    expect(serialized).toContain(CONNECTORS_ADD_ACTION_ID);
    expect(serialized).toContain(HOME_RESET_ACTION_ID);

    const usage = makeUsageTracker();
    const connected = buildAppHome({
      ...base,
      connected: true,
      connectionLabel: 'Connected (****1234)',
      model: 'gpt-6',
      effort: 'xhigh',
      models: [{ id: 'gpt-6', label: 'GPT 6' }],
      usage: usage.getStats('U1'),
      budget: usage.getBudgetStatus({ userId: 'U1', channelId: 'C1' }),
    });
    const blocks = JSON.stringify(connected);
    expect(blocks).toContain('Connected (****1234)');
    expect(blocks).toContain('gpt-6');
    expect(blocks).toContain('xhigh');
    expect(blocks).toContain('Usage');
    expect(blocks).toContain('Monthly budget');
  });

  test('bounds blocks, options, section lengths and redacts secrets with many items', () => {
    const models: ModelChoice[] = Array.from({ length: 500 }, (_, index) => ({
      id: `model-${index}`,
      label: `Model ${index} ${index === 0 ? OPENAI_SECRET : ''}`,
    }));
    const connectors = Array.from({ length: 500 }, (_, index) =>
      connectorFixture({
        id: `conn-${index}`,
        name: `Connector ${index} ${OPENAI_SECRET}`,
        url: `https://mcp.example.com/${index}`,
      }),
    );
    const personalNotes = Array.from({ length: 500 }, (_, index) =>
      noteFixture({
        id: `note-${index}`,
        text: `Note ${index} <!channel> ${OPENAI_SECRET}`,
      }),
    );
    const schedules = Array.from({ length: 500 }, (_, index) =>
      scheduleFixture({
        id: `schedule-${index}`,
        prompt: `Prompt ${index} <!here> ${OPENAI_SECRET}`,
      }),
    );
    const view = buildAppHome({
      userId: 'U1',
      connected: true,
      connectionLabel: `Connected ${OPENAI_SECRET}`,
      model: 'model-current',
      models,
      connectors,
      personalNotes,
      schedules,
      slackAccount: { connected: true, label: `Slack account connected ${OPENAI_SECRET}` },
    });
    expect(view.blocks.length).toBeLessThanOrEqual(100);
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain(OPENAI_SECRET);
    expect(serialized).not.toContain('<!channel>');
    expect(serialized).not.toContain('<!here>');
    expect(serialized).toContain('model-current');
    expect(serialized).toContain('Your Slack account');
    let sawCurrentModelOption = false;
    for (const block of view.blocks) {
      if (block.type === 'section' && typeof block.text === 'object' && block.text !== null) {
        const text = 'text' in block.text && typeof block.text.text === 'string' ? block.text.text : '';
        expect(text.length).toBeLessThanOrEqual(3000);
      }
      if (
        typeof block.accessory === 'object' &&
        block.accessory !== null &&
        'options' in block.accessory &&
        Array.isArray(block.accessory.options)
      ) {
        expect(block.accessory.options.length).toBeLessThanOrEqual(100);
        if (
          block.accessory.options.some(
            (option) =>
              option && typeof option === 'object' && 'value' in option && option.value === 'model-current',
          )
        ) {
          sawCurrentModelOption = true;
        }
      }
    }
    expect(sawCurrentModelOption).toBe(true);
  });

  test('renders the Slack account section only when configured', async () => {
    const base: AppHomeData = {
      userId: 'U1',
      connected: false,
      connectionLabel: '',
      connectors: [],
      personalNotes: [],
      schedules: [],
    };
    const off = buildAppHome(base);
    expect(JSON.stringify(off)).not.toContain('Your Slack account');
    expect(JSON.stringify(off)).not.toContain(HOME_SLACK_CONNECT_ACTION_ID);
    expect(JSON.stringify(off)).not.toContain(HOME_SLACK_DISCONNECT_ACTION_ID);

    const fixture = makeFixture();
    const fake = createFakeSlackAccount({ configured: false });
    const disabledDeps: HomeDependencies = {
      ...fixture.homeDeps,
      slackAccount: fake.account,
    };
    const disabledHome = await loadAppHome(disabledDeps, { userId: 'U1', teamId: 'T1' });
    expect(disabledHome.slackAccount).toBeUndefined();
    expect(JSON.stringify(buildAppHome(disabledHome))).not.toContain('Your Slack account');

    const enabled = createFakeSlackAccount({ configured: true });
    const deps: HomeDependencies = {
      ...fixture.homeDeps,
      slackAccount: enabled.account,
    };
    const disconnected = buildAppHome(await loadAppHome(deps, { userId: 'U1', teamId: 'T1' }));
    const disconnectedJson = JSON.stringify(disconnected);
    expect(disconnectedJson).toContain('Your Slack account');
    expect(disconnectedJson).toContain('Not connected');
    expect(disconnectedJson).toContain('search your own Slack in your DM with the bot');
    expect(disconnectedJson).toContain('public content only in channels');
    expect(disconnectedJson).toContain('approval for every write');
    expect(disconnectedJson).toContain(HOME_SLACK_CONNECT_ACTION_ID);
    expect(disconnectedJson).not.toContain(HOME_SLACK_DISCONNECT_ACTION_ID);
    expect(disconnectedJson).not.toContain('slack.com/oauth/v2_user/authorize');
    expect(enabled.connectInputs).toHaveLength(0);

    enabled.setConnected(true, 'Slack account connected');
    const connected = buildAppHome(await loadAppHome(deps, { userId: 'U1', teamId: 'T1' }));
    const connectedJson = JSON.stringify(connected);
    expect(connectedJson).toContain('Connected');
    expect(connectedJson).toContain(HOME_SLACK_DISCONNECT_ACTION_ID);
    expect(connectedJson).not.toContain(HOME_SLACK_CONNECT_ACTION_ID);
    expect(connectedJson).not.toContain('slack.com/oauth/v2_user/authorize');

    const failingDeps: HomeDependencies = {
      ...deps,
      slackAccount: {
        ...enabled.account,
        status: () => {
          throw new Error('status down');
        },
      },
    };
    const failed = await loadAppHome(failingDeps, { userId: 'U1', teamId: 'T1' });
    expect(failed.slackAccount).toEqual({ connected: false, label: '' });
  });

  test('loadAppHome scopes data to the requesting user and fails closed', async () => {
    const fixture = makeFixture();
    fixture.prefsData.set('U1', { model: 'gpt-6', effort: 'high' });
    fixture.prefsData.set('U2', { model: 'gpt-other' });
    const noteU1 = await seedMemoryNote(fixture.memory, 'U1', 'my note');
    await seedMemoryNote(fixture.memory, 'U2', 'their note');
    const scheduleU1 = await seedSchedule(fixture.schedules, 'U1', 'my task');
    await seedSchedule(fixture.schedules, 'U2', 'their task');
    fixture.connectors.seed('U1', { id: 'mine' });
    fixture.connectors.seed('U2', { id: 'theirs' });

    const home = await loadAppHome(fixture.homeDeps, { userId: 'U1', teamId: 'T1' });
    expect(home.connected).toBe(true);
    expect(home.model).toBe('gpt-6');
    expect(home.effort).toBe('high');
    expect(home.personalNotes.map((note) => note.id)).toEqual([noteU1]);
    expect(home.schedules.map((schedule) => schedule.id)).toEqual([scheduleU1.id]);
    expect(home.connectors.map((connector) => connector.id)).toEqual(['mine']);
    expect(home.usage).toBeDefined();

    const failingDeps: HomeDependencies = {
      ...fixture.homeDeps,
      connectors: {
        ...fixture.connectors,
        list: async () => {
          throw new Error('connectors down');
        },
      },
      usage: {
        getStats: () => {
          throw new Error('usage down');
        },
      },
    };
    const view = await buildHomeViewFor(failingDeps, { userId: 'U1', teamId: 'T1' });
    expect(view.type).toBe('home');
    expect(view.blocks.length).toBeLessThanOrEqual(100);
  });
});

describe('App Home action handlers and ownership', () => {
  test('model and effort pickers update only the acting user', async () => {
    const fixture = makeFixture();
    const modelResult = await handleHomeAction(
      fixture.homeDeps,
      actionBody('U1', {
        action_id: HOME_MODEL_ACTION_ID,
        selected_option: { value: 'gpt-6' },
      }),
    );
    expect(modelResult.ok).toBe(true);
    expect(fixture.prefsData.get('U1')).toEqual({ model: 'gpt-6' });
    expect(fixture.prefsData.has('U2')).toBe(false);

    const effortResult = await handleHomeAction(
      fixture.homeDeps,
      actionBody('U1', {
        action_id: HOME_EFFORT_ACTION_ID,
        selected_option: { value: 'high' },
      }),
    );
    expect(effortResult.ok).toBe(true);
    expect(fixture.prefsData.get('U1')).toEqual({ model: 'gpt-6', effort: 'high' });

    const resetDefault = await handleHomeAction(
      fixture.homeDeps,
      actionBody('U1', {
        action_id: HOME_MODEL_ACTION_ID,
        selected_option: { value: DEFAULT_PREFERENCE_VALUE },
      }),
    );
    expect(resetDefault.ok).toBe(true);
    expect(fixture.prefsData.get('U1')).toEqual({ effort: 'high' });

    const badEffort = await handleHomeAction(
      fixture.homeDeps,
      actionBody('U1', {
        action_id: HOME_EFFORT_ACTION_ID,
        selected_option: { value: 'extreme' },
      }),
    );
    expect(badEffort.ok).toBe(false);
    const badModel = await handleHomeAction(
      fixture.homeDeps,
      actionBody('U1', {
        action_id: HOME_MODEL_ACTION_ID,
        selected_option: { value: 'bad model' },
      }),
    );
    expect(badModel.ok).toBe(false);
  });

  test('session reset ignores values and resets only the actor', async () => {
    const fixture = makeFixture();
    const result = await handleHomeAction(
      fixture.homeDeps,
      actionBody('U1', { action_id: HOME_RESET_ACTION_ID, value: 'U2' }),
    );
    expect(result.ok).toBe(true);
    expect(fixture.resetSessionCalls).toEqual(['U1']);

    fixture.resetState.fail = true;
    const failed = await handleHomeAction(
      fixture.homeDeps,
      actionBody('U1', { action_id: HOME_RESET_ACTION_ID }),
    );
    expect(failed.ok).toBe(false);
    expect(fixture.resetSessionCalls).toEqual(['U1']);
  });

  test('memory forget requires owning the personal note', async () => {
    const fixture = makeFixture();
    const myNote = await seedMemoryNote(fixture.memory, 'U1', 'mine');
    const otherNote = await seedMemoryNote(fixture.memory, 'U2', 'theirs');
    const denied = await handleHomeAction(
      fixture.homeDeps,
      actionBody('U1', { action_id: HOME_MEMORY_FORGET_ACTION_ID, value: otherNote }),
    );
    expect(denied.ok).toBe(false);
    expect(
      fixture.memory
        .notesFor({ teamId: 'T1', userId: 'U2', channelId: '', isDm: true })
        .personal.map((note) => note.id),
    ).toContain(otherNote);

    const allowed = await handleHomeAction(
      fixture.homeDeps,
      actionBody('U1', { action_id: HOME_MEMORY_FORGET_ACTION_ID, value: myNote }),
    );
    expect(allowed.ok).toBe(true);
    expect(
      fixture.memory
        .notesFor({ teamId: 'T1', userId: 'U1', channelId: '', isDm: true })
        .personal,
    ).toHaveLength(0);
  });

  test('task cancellation requires owning the schedule', async () => {
    const fixture = makeFixture();
    const mySchedule = await seedSchedule(fixture.schedules, 'U1', 'mine');
    const otherSchedule = await seedSchedule(fixture.schedules, 'U2', 'theirs');
    const denied = await handleHomeAction(
      fixture.homeDeps,
      actionBody('U1', { action_id: HOME_TASK_CANCEL_ACTION_ID, value: otherSchedule.id }),
    );
    expect(denied.ok).toBe(false);
    expect(fixture.schedules.listForUser('T1', 'U2')).toHaveLength(1);

    const allowed = await handleHomeAction(
      fixture.homeDeps,
      actionBody('U1', { action_id: HOME_TASK_CANCEL_ACTION_ID, value: mySchedule.id }),
    );
    expect(allowed.ok).toBe(true);
    expect(fixture.schedules.listForUser('T1', 'U1')).toHaveLength(0);
  });

  test('Slack account connect creates a fresh link for the clicking user on click', async () => {
    const fixture = makeFixture();
    const fake = createFakeSlackAccount({ configured: true });
    const deps: HomeDependencies = {
      ...fixture.homeDeps,
      slackAccount: fake.account,
    };
    const first = await handleHomeAction(
      deps,
      actionBody('U2', { action_id: HOME_SLACK_CONNECT_ACTION_ID, value: 'U1' }),
    );
    expect(first.ok).toBe(true);
    expect(fake.connectInputs).toEqual([{ userId: 'U2', teamId: 'T1' }]);
    if (first.ok) {
      expect(first.refresh).toBe(false);
      expect(first.modal?.callback_id).toBe(HOME_SLACK_CONNECT_MODAL_CALLBACK_ID);
      expect(JSON.stringify(first.modal)).toContain(fake.links[0]!);
    }

    const second = await handleHomeAction(
      deps,
      actionBody('U2', { action_id: HOME_SLACK_CONNECT_ACTION_ID }),
    );
    expect(second.ok).toBe(true);
    expect(fake.connectInputs).toHaveLength(2);
    expect(fake.links[0]).not.toBe(fake.links[1]);
    if (second.ok) expect(JSON.stringify(second.modal)).toContain(fake.links[1]!);

    const noWorkspace = await handleHomeAction(deps, {
      user: { id: 'U2' },
      actions: [{ action_id: HOME_SLACK_CONNECT_ACTION_ID }],
    });
    expect(noWorkspace.ok).toBe(false);
    expect(fake.connectInputs).toHaveLength(2);

    const disabled = await handleHomeAction(
      {
        ...deps,
        slackAccount: { ...fake.account, configured: false },
      },
      actionBody('U1', { action_id: HOME_SLACK_CONNECT_ACTION_ID }),
    );
    expect(disabled.ok).toBe(false);
    expect(fake.connectInputs).toHaveLength(2);

    const failed = await handleHomeAction(
      {
        ...deps,
        slackAccount: {
          ...fake.account,
          connectUrl: () => {
            throw new Error('signing failed');
          },
        },
      },
      actionBody('U1', { action_id: HOME_SLACK_CONNECT_ACTION_ID }),
    );
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.reason).toBe('failed');
  });

  test('Slack account disconnect asks for confirmation and disconnects the actor', async () => {
    const fixture = makeFixture();
    const fake = createFakeSlackAccount({ configured: true, connected: true });
    const deps: HomeDependencies = {
      ...fixture.homeDeps,
      slackAccount: fake.account,
    };
    const prompt = await handleHomeAction(
      deps,
      actionBody('U1', { action_id: HOME_SLACK_DISCONNECT_ACTION_ID, value: 'U2' }),
    );
    expect(prompt.ok).toBe(true);
    if (prompt.ok) {
      expect(prompt.refresh).toBe(false);
      expect(prompt.modal?.callback_id).toBe(HOME_SLACK_DISCONNECT_MODAL_CALLBACK_ID);
      expect(JSON.stringify(prompt.modal)).toContain('Disconnect');
    }
    expect(fake.disconnectCalls).toEqual([]);

    const noWorkspace = await handleHomeViewSubmission(deps, {
      user: { id: 'U1' },
      view: { callback_id: HOME_SLACK_DISCONNECT_MODAL_CALLBACK_ID },
    });
    expect(noWorkspace.ok).toBe(false);
    expect(fake.disconnectCalls).toEqual([]);

    const confirmed = await handleHomeViewSubmission(
      deps,
      viewBody('U1', HOME_SLACK_DISCONNECT_MODAL_CALLBACK_ID),
    );
    expect(confirmed.ok).toBe(true);
    expect(confirmed.refresh).toBe(true);
    expect(confirmed.response).toEqual({ response_action: 'clear' });
    expect(fake.disconnectCalls).toEqual(['U1']);

    const failed = await handleHomeViewSubmission(
      {
        ...deps,
        slackAccount: {
          ...fake.account,
          async disconnect() {
            throw new Error('revoke failed');
          },
        },
      },
      viewBody('U1', HOME_SLACK_DISCONNECT_MODAL_CALLBACK_ID),
    );
    expect(failed.ok).toBe(false);
    expect(failed.refresh).toBe(false);
    expect(failed.message).toContain('revoke failed');

    const disabled = await handleHomeViewSubmission(
      {
        ...deps,
        slackAccount: { ...fake.account, configured: false },
      },
      viewBody('U1', HOME_SLACK_DISCONNECT_MODAL_CALLBACK_ID),
    );
    expect(disabled.ok).toBe(false);
    expect(fake.disconnectCalls).toEqual(['U1']);
  });

  test('connector edit and remove actions verify ownership before opening modals', async () => {
    const fixture = makeFixture();
    const mine = fixture.connectors.seed('U1', { id: 'mine' });
    const theirs = fixture.connectors.seed('U2', { id: 'theirs' });

    for (const actionId of [CONNECTORS_EDIT_ACTION_ID, CONNECTORS_REMOVE_ACTION_ID]) {
      const denied = await handleHomeAction(
        fixture.homeDeps,
        actionBody('U1', { action_id: actionId, value: theirs.id }),
      );
      expect(denied.ok).toBe(false);
      if (!denied.ok) expect(denied.reason).toBe('not_found');
    }

    const edit = await handleHomeAction(
      fixture.homeDeps,
      actionBody('U1', { action_id: CONNECTORS_EDIT_ACTION_ID, value: mine.id }),
    );
    expect(edit.ok).toBe(true);
    if (edit.ok) {
      expect(edit.modal?.callback_id).toBe(CONNECTORS_EDIT_MODAL_CALLBACK_ID);
    }
    const remove = await handleHomeAction(
      fixture.homeDeps,
      actionBody('U1', { action_id: CONNECTORS_REMOVE_ACTION_ID, value: mine.id }),
    );
    expect(remove.ok).toBe(true);
    if (remove.ok) {
      expect(remove.modal?.callback_id).toBe(CONNECTORS_REMOVE_MODAL_CALLBACK_ID);
    }
    const add = await handleHomeAction(
      fixture.homeDeps,
      actionBody('U1', { action_id: CONNECTORS_ADD_ACTION_ID }),
    );
    expect(add.ok).toBe(true);
    if (add.ok) expect(add.modal?.callback_id).toBe(CONNECTORS_ADD_MODAL_CALLBACK_ID);
  });

  test('unknown actions and unverified users fail closed', async () => {
    const fixture = makeFixture();
    const unknown = await handleHomeAction(
      fixture.homeDeps,
      actionBody('U1', { action_id: 'nope' }),
    );
    expect(unknown.ok).toBe(false);
    const unverified = await handleHomeAction(fixture.homeDeps, {
      actions: [{ action_id: HOME_RESET_ACTION_ID }],
    });
    expect(unverified.ok).toBe(false);
    expect(fixture.resetSessionCalls).toHaveLength(0);
  });

  test('connector modal submissions check ownership and preserve header handling', async () => {
    const fixture = makeFixture();
    const mine = fixture.connectors.seed('U1', {
      id: 'mine',
      name: 'Mine',
      headerNames: ['Authorization'],
    });
    const theirs = fixture.connectors.seed('U2', { id: 'theirs', name: 'Theirs' });

    const added = await handleHomeViewSubmission(
      fixture.homeDeps,
      viewBody('U1', CONNECTORS_ADD_MODAL_CALLBACK_ID, {
        state: connectorFormState({
          name: 'Docs',
          url: 'https://mcp.example.com/mcp',
          headers: 'Authorization: Bearer top-secret-token',
        }),
      }),
    );
    expect(added.ok).toBe(true);
    expect(added.response).toEqual({ response_action: 'clear' });
    expect(added.refresh).toBe(true);
    expect(fixture.connectors.calls.add).toBe(1);
    expectNoSecret(added, 'top-secret-token');

    const invalidUrl = await handleHomeViewSubmission(
      fixture.homeDeps,
      viewBody('U1', CONNECTORS_ADD_MODAL_CALLBACK_ID, {
        state: connectorFormState({
          name: 'Blocked',
          url: 'https://blocked.example/mcp',
        }),
      }),
    );
    expect(invalidUrl.ok).toBe(false);
    expect(invalidUrl.response).toEqual({ response_action: 'clear' });
    expect(invalidUrl.message).toContain('Connector URL is not allowed.');

    const editDenied = await handleHomeViewSubmission(
      fixture.homeDeps,
      viewBody('U1', CONNECTORS_EDIT_MODAL_CALLBACK_ID, {
        private_metadata: JSON.stringify({ v: 1, connectorId: theirs.id }),
        state: connectorFormState({
          name: 'Hijacked',
          url: 'https://mcp.example.com/mcp',
        }),
      }),
    );
    expect(editDenied.ok).toBe(false);
    expect(editDenied.response).toEqual({ response_action: 'clear' });
    expect(fixture.connectors.calls.update).toBe(0);

    const edited = await handleHomeViewSubmission(
      fixture.homeDeps,
      viewBody('U1', CONNECTORS_EDIT_MODAL_CALLBACK_ID, {
        private_metadata: JSON.stringify({ v: 1, connectorId: mine.id }),
        state: connectorFormState({
          name: 'Mine renamed',
          url: 'https://mcp.example.com/mcp',
          headers: 'Authorization:',
        }),
      }),
    );
    expect(edited.ok).toBe(true);
    expect(edited.refresh).toBe(true);
    expect(fixture.connectors.calls.update).toBe(1);
    expect(fixture.connectors.lastUpdate).toMatchObject({
      userId: 'U1',
      id: 'mine',
      update: {
        name: 'Mine renamed',
        headers: { set: {}, keep: ['Authorization'] },
      },
    });

    const removeDenied = await handleHomeViewSubmission(
      fixture.homeDeps,
      viewBody('U1', CONNECTORS_REMOVE_MODAL_CALLBACK_ID, {
        private_metadata: JSON.stringify({ v: 1, connectorId: theirs.id }),
      }),
    );
    expect(removeDenied.ok).toBe(false);
    expect(fixture.connectors.calls.remove).toBe(0);

    const removed = await handleHomeViewSubmission(
      fixture.homeDeps,
      viewBody('U1', CONNECTORS_REMOVE_MODAL_CALLBACK_ID, {
        private_metadata: JSON.stringify({ v: 1, connectorId: mine.id }),
      }),
    );
    expect(removed.ok).toBe(true);
    expect(removed.refresh).toBe(true);
    expect(fixture.connectors.calls.remove).toBe(1);
    expect(await fixture.connectors.list('U2')).toHaveLength(1);
  });

  test('connector modal submissions reject unknown callbacks and unverified users', async () => {
    const fixture = makeFixture();
    const unknown = await handleHomeViewSubmission(
      fixture.homeDeps,
      viewBody('U1', 'not_a_connector_modal', {}),
    );
    expect(unknown.ok).toBe(false);
    expect(unknown.response).toEqual({ response_action: 'clear' });

    const unverified = await handleHomeViewSubmission(fixture.homeDeps, {
      view: { callback_id: CONNECTORS_ADD_MODAL_CALLBACK_ID },
    });
    expect(unverified.ok).toBe(false);
  });
});
