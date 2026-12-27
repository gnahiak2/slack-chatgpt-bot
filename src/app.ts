import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import {
  App,
  LogLevel,
  webApi,
  type AckFn,
  type Receiver,
  type ReceiverEvent,
  type types as SlackTypes,
} from '@slack/bolt';
import { z } from 'zod';
import { APPROVAL_ACTION_IDS, ApprovalRegistry } from './approvals';
import {
  ASK_USER_ACTION_ID,
  ASK_USER_CALLBACK_ID,
  createAskUserService,
} from './askUser';
import {
  createAttachmentDownloader,
  isAllowedSlackFileUrl,
  type SlackAttachmentFile,
} from './attachments';
import { createCodexBackend } from './backend/codex';
import { ModelRelay, type RelayFetch } from './backend/relay';
import {
  CONFIGURE_CARD_ACTION_ID,
  CONFIGURE_MODAL_CALLBACK_ID,
  buildConfigureFailureModal,
  buildConfigureLoadingModal,
  createChannelSettingsStore,
  isSlackChannelId,
  openConfigureModal,
  prepareConfigureSubmission,
  usersInfoFromClient,
  type ChannelSettingsStore,
  type SlackViewSubmission,
} from './channels';
import {
  CHATGPT_LOGIN_MODAL_CALLBACK_ID,
  LOGIN_CHATGPT_ACTION_ID,
  LOGIN_MODAL_CALLBACK_ID,
  MODEL_MODAL_CALLBACK_ID,
  SLASH_COMMANDS,
  buildChatGptLoginModal,
  buildModelFailureModal,
  createCommandHandler,
  createPersonalBudgetStore,
  describeChatGptLoginError,
  parseMessageCommand,
  parseMetadataUserId,
  redactDeep,
  type CommandContext,
  type CommandOutcome,
  type CommandReply,
  type CommandRunService,
  type PersonalBudgetStore,
  type SlackViewSubmissionBody,
} from './commands';
import {
  CONNECTORS_ADD_ACTION_ID,
  CONNECTORS_ADD_MODAL_CALLBACK_ID,
  CONNECTORS_EDIT_ACTION_ID,
  CONNECTORS_EDIT_MODAL_CALLBACK_ID,
  CONNECTORS_REMOVE_ACTION_ID,
  CONNECTORS_REMOVE_MODAL_CALLBACK_ID,
} from './connectorViews';
import {
  createConnectorPermissionStore,
  createConnectorService,
  createConnectorStore,
  type DnsResolver,
} from './connectors';
import { createChatGptAuth, type ChatGptAuth } from './chatgptAuth';
import type { Config } from './config';
import type { AgentBackend, ApprovalRequest, ToolContext } from './contracts';
import { CredentialStore } from './credentials';
import {
  HOME_EFFORT_ACTION_ID,
  HOME_MEMORY_FORGET_ACTION_ID,
  HOME_MODEL_ACTION_ID,
  HOME_RESET_ACTION_ID,
  HOME_SLACK_CONNECT_ACTION_ID,
  HOME_SLACK_DISCONNECT_ACTION_ID,
  HOME_SLACK_DISCONNECT_MODAL_CALLBACK_ID,
  HOME_TASK_CANCEL_ACTION_ID,
  buildHomeViewFor,
  handleHomeAction,
  prepareHomeViewSubmission,
  type HomeActionBody,
  type HomeDependencies,
} from './home';
import {
  createSlackHttpServer,
  type SlackHttpDispatch,
  type SlackHttpDispatchResult,
  type SlackHttpServer,
} from './http';
import {
  createKnowledgeBase,
  createSlackMemberVerifier,
  knowledgeChannelRecordSchema,
} from './knowledge';
import { createMemoryService } from './memory';
import { createParticipationController } from './participation';
import {
  createPrivilegesService,
  userWorkspaceDir,
  type PrivilegesService,
} from './privileges';
import {
  createModelAccess,
  createRunService,
  type ModelProviderLease,
  type RunService,
  type RunServiceSlackClient,
} from './runService';
import { createScheduleService, createScheduler } from './schedules';
import { createSlackAccountService } from './slack/account';
import { SLACK_MCP_SERVER_NAME } from './slack/accountPolicy';
import { escapeMrkdwn, neutralizeMentions, redactSecrets } from './slack/format';
import { STOP_ACTION_ID } from './slack/live';
import { BUNDLED_SKILLS_DIR, discoverSkills, inspectSkills, skillDirectories } from './skills';
import { JsonStore } from './store';
import {
  UsageTracker,
  budgetWarningSchema,
  usageRecordSchema,
  type BudgetWarningNotice,
} from './usage';

const HOME_ACTION_IDS = new Set<string>([
  HOME_MODEL_ACTION_ID,
  HOME_EFFORT_ACTION_ID,
  HOME_RESET_ACTION_ID,
  HOME_TASK_CANCEL_ACTION_ID,
  HOME_MEMORY_FORGET_ACTION_ID,
  HOME_SLACK_CONNECT_ACTION_ID,
  HOME_SLACK_DISCONNECT_ACTION_ID,
  CONNECTORS_ADD_ACTION_ID,
  CONNECTORS_EDIT_ACTION_ID,
  CONNECTORS_REMOVE_ACTION_ID,
]);

const APPROVAL_ACTION_ID_SET = new Set<string>(Object.values(APPROVAL_ACTION_IDS));

const DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;
const DEDUPE_MAX_ENTRIES = 20_000;
const dedupeRecordSchema = z.object({ at: z.number().finite() }).strict();
type DedupeRecord = z.infer<typeof dedupeRecordSchema>;

type UsageTrackedLease =
  | { allowed: false; message: string }
  | { allowed: true; lease: ModelProviderLease; release: () => Promise<void> };

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function normalizeSlackApiUrl(url: string): string {
  return url.endsWith('/') ? url : `${url}/`;
}

function truncateText(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 1) return text.slice(0, Math.max(0, max));
  return `${text.slice(0, max - 1)}…`;
}

function stripBotMention(text: string, botUserId: string): string {
  if (!botUserId) return text;
  const escaped = botUserId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mention = new RegExp(`^<@${escaped}(?:\\|[^>]*)?>\\s*`);
  return text.replace(mention, '');
}

function mapSlackFiles(raw: unknown): SlackAttachmentFile[] {
  if (!Array.isArray(raw)) return [];
  const files: SlackAttachmentFile[] = [];
  for (const entry of raw) {
    const record = asRecord(entry);
    const id = stringField(record, 'id');
    if (!id) continue;
    const file: SlackAttachmentFile = { id };
    const name = stringField(record, 'name');
    if (name !== undefined) file.name = name;
    const title = stringField(record, 'title');
    if (title !== undefined) file.title = title;
    const mimetype = stringField(record, 'mimetype');
    if (mimetype !== undefined) file.mimetype = mimetype;
    const filetype = stringField(record, 'filetype');
    if (filetype !== undefined) file.filetype = filetype;
    if (typeof record.size === 'number' && Number.isFinite(record.size)) {
      file.size = record.size;
    }
    const urlPrivate = stringField(record, 'url_private');
    if (urlPrivate !== undefined) file.url_private = urlPrivate;
    const urlDownload = stringField(record, 'url_private_download');
    if (urlDownload !== undefined) file.url_private_download = urlDownload;
    const mode = stringField(record, 'mode');
    if (mode !== undefined) file.mode = mode;
    files.push(file);
  }
  return files;
}

function extractKnowledgeFileName(trimmed: string): string | undefined | null {
  const match = /^!knowledge\s+add(?:\s+(\S+))?\s*$/i.exec(trimmed);
  if (!match) return null;
  return match[1];
}

function extractSlackCommand(trimmed: string): { args: string } | null {
  const match = /^!slack(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match) return null;
  return { args: (match[1] ?? '').trim() };
}

function interactiveTeamId(record: Record<string, unknown>): string | undefined {
  const team = asRecord(record.team);
  return (
    stringField(team, 'id') ??
    stringField(record, 'team_id') ??
    stringField(asRecord(record.user), 'team_id')
  );
}


export type SlackBotAppOptions = {
  config: Config;
  /** Injected for tests; defaults to the real Codex backend. */
  backend?: AgentBackend;
  now?: () => number;
  /** Override the Slack Web API base URL (used by tests). */
  slackApiUrl?: string;
  /** Fetch implementation for Slack Web API, OAuth and file downloads. */
  fetch?: typeof fetch;
  codexPath?: string;
  schedulerPollIntervalMs?: number;
  /** Starts the scheduler automatically with `app.start()`. Defaults to true. */
  schedulerEnabled?: boolean;
  /** Injected fetch for the model relay; tests use this to stub upstream replies. */
  modelRelayFetch?: RelayFetch;
  /** Injected DNS resolver for connector URL validation (tests). */
  connectorDns?: DnsResolver;
};

export type SlackBotApp = {
  readonly botUserId: string;
  readonly teamId: string;
  start(options?: { port?: number; hostname?: string }): Promise<{ port: number; url: string }>;
  stop(): Promise<void>;
  readonly runService: RunService;
  readonly channels: ChannelSettingsStore;
  readonly personalBudgets: PersonalBudgetStore;
  triggerSchedulerTick(): Promise<void>;
};

type RawMessageEvent = SlackMessageEventShape & {
  files?: unknown;
};

type SlackMessageEventShape = {
  type?: string;
  subtype?: string;
  channel?: string;
  channel_type?: string;
  user?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
  bot_id?: string;
  app_id?: string;
  edited?: unknown;
  team?: string;
};

type EventEnvelopeShape = {
  team_id?: string;
  event_id?: string;
  event?: unknown;
};

function messageEventFromRecord(record: Record<string, unknown>): RawMessageEvent {
  const event: RawMessageEvent = {};
  const type = stringField(record, 'type');
  if (type !== undefined) event.type = type;
  const subtype = stringField(record, 'subtype');
  if (subtype !== undefined) event.subtype = subtype;
  const channel = stringField(record, 'channel');
  if (channel !== undefined) event.channel = channel;
  const channelType = stringField(record, 'channel_type');
  if (channelType !== undefined) event.channel_type = channelType;
  const user = stringField(record, 'user');
  if (user !== undefined) event.user = user;
  const text = stringField(record, 'text');
  if (text !== undefined) event.text = text;
  const ts = stringField(record, 'ts');
  if (ts !== undefined) event.ts = ts;
  const threadTs = stringField(record, 'thread_ts');
  if (threadTs !== undefined) event.thread_ts = threadTs;
  if (record.bot_id !== undefined) event.bot_id = 'set';
  if (record.app_id !== undefined) event.app_id = 'set';
  if (record.edited !== undefined) event.edited = record.edited;
  const team = stringField(record, 'team');
  if (team !== undefined) event.team = team;
  if (record.files !== undefined) event.files = record.files;
  return event;
}

async function readResponseBytesLimited(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const declared = response.headers.get('content-length');
  if (declared !== null) {
    if (!/^\d+$/.test(declared) || Number(declared) > maxBytes) return null;
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Best effort.
        }
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function awaitAbortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  const { promise: aborted, resolve } = Promise.withResolvers<undefined>();
  const onAbort = (): void => resolve(undefined);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function oauthStateClaim(state: string): { userId?: string; teamId?: string } {
  const payloadPart = state.split('.')[0];
  if (!payloadPart) return {};
  try {
    const parsed: unknown = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
    const record = asRecord(parsed);
    const userId = stringField(record, 'userId');
    const teamId = stringField(record, 'teamId');
    return {
      ...(userId && userId.length > 0 ? { userId } : {}),
      ...(teamId && teamId.length > 0 ? { teamId } : {}),
    };
  } catch {
    return {};
  }
}

export async function createSlackBotApp(options: SlackBotAppOptions): Promise<SlackBotApp> {
  const config = options.config;
  const now = options.now ?? Date.now;
  const fetchImpl = options.fetch ?? fetch;
  const dataDir = resolve(config.dataDir);
  const workspacesDir = resolve(config.workspacesDir);
  const agentStateDir = resolve(config.agentStateDir);
  const allowedUserIds = new Set(config.allowedSlackUserIds);

  const clientOptions: webApi.WebClientOptions = {
    ...(options.slackApiUrl === undefined
      ? {}
      : { slackApiUrl: normalizeSlackApiUrl(options.slackApiUrl) }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    retryConfig: { retries: 2 },
  };
  const client = new webApi.WebClient(config.slackBotToken, clientOptions);

  let authRecord: Record<string, unknown>;
  try {
    authRecord = asRecord(await client.auth.test());
  } catch {
    throw new Error('SLACK_BOT_TOKEN: could not authenticate with Slack');
  }
  if (authRecord.ok !== true) {
    throw new Error('SLACK_BOT_TOKEN: could not authenticate with Slack');
  }
  const botUserId = stringField(authRecord, 'user_id');
  const botId = stringField(authRecord, 'bot_id') ?? '';
  const teamId = stringField(authRecord, 'team_id');
  if (!botUserId) {
    throw new Error('SLACK_BOT_TOKEN: Slack authentication did not return a bot user id');
  }
  if (!teamId) {
    throw new Error('SLACK_BOT_TOKEN: Slack authentication did not return a workspace id');
  }

  const isAllowedUser = (userId: string | undefined): boolean => {
    if (!userId) return false;
    return allowedUserIds.size === 0 || allowedUserIds.has(userId);
  };
  const isChatGptLoginAllowed = (userId: string): boolean => {
    if (!isAllowedUser(userId)) return false;
    const setting = config.chatGptLoginUsers;
    if (setting === undefined) return false;
    if (setting === 'all') return true;
    return setting.includes(userId);
  };
  const isOurTeam = (team: string | undefined): boolean =>
    typeof team === 'string' && team.length > 0 && team === teamId;

  const receiver: Receiver = {
    init() {},
    async start() {},
    async stop() {},
  };

  const bolt = new App({
    token: config.slackBotToken,
    botId,
    botUserId,
    clientOptions,
    receiver,
    convoStore: false,
    logLevel: LogLevel.ERROR,
  });

  const privileges: PrivilegesService = createPrivilegesService({
    agentStateDir,
    workspacesDir,
  });

  const backend =
    options.backend ??
    createCodexBackend({
      ...(options.codexPath === undefined ? {} : { codexPath: options.codexPath }),
      containerUidIsBoundary: config.containerUidBoundary,
      skillDirectories: async ({ cwd }) =>
        skillDirectories(
          await discoverSkills({ bundledDir: BUNDLED_SKILLS_DIR, workspaceDir: cwd }),
        ),
    });

  const credentials = new CredentialStore({
    filePath: join(dataDir, 'credentials.json'),
    keys: config.encryptionKeys,
  });

  const channelSettings = createChannelSettingsStore({
    filePath: join(dataDir, 'channel-settings.json'),
    keys: config.encryptionKeys,
  });

  const usersInfo = usersInfoFromClient(client);

  const personalBudgets = createPersonalBudgetStore({
    filePath: join(dataDir, 'personal-budgets.json'),
  });

  const budgetWarningStore = new JsonStore({
    name: 'budget-warnings',
    filePath: join(dataDir, 'budget-warnings.json'),
    schema: budgetWarningSchema,
  });
  const usageStore = new JsonStore({
    name: 'usage-records',
    filePath: join(dataDir, 'usage-records.json'),
    schema: usageRecordSchema,
  });

  const channelBudgetOverrides = new Proxy<Record<string, number | null>>(
    {},
    {
      get(_target, property) {
        if (typeof property !== 'string' || !isSlackChannelId(property)) {
          return undefined;
        }
        try {
          return channelSettings.get(property).monthlyBudgetUsd;
        } catch {
          return undefined;
        }
      },
      has(_target, property) {
        if (typeof property !== 'string' || !isSlackChannelId(property)) {
          return false;
        }
        try {
          return channelSettings.get(property).monthlyBudgetUsd !== undefined;
        } catch {
          return false;
        }
      },
      getOwnPropertyDescriptor(_target, property) {
        if (typeof property !== 'string' || !isSlackChannelId(property)) {
          return undefined;
        }
        try {
          const value = channelSettings.get(property).monthlyBudgetUsd;
          if (value === undefined) return undefined;
          return { configurable: true, enumerable: true, value, writable: false };
        } catch {
          return undefined;
        }
      },
      ownKeys() {
        return [];
      },
    },
  );

  const notifyBudgetWarning = async (notice: BudgetWarningNotice): Promise<void> => {
    try {
      if (notice.scope === 'channel') {
        await client.chat.postMessage({
          channel: notice.channelId,
          text: notice.text,
          unfurl_links: false,
          unfurl_media: false,
        });
      } else if (notice.channelId.startsWith('D')) {
        await client.chat.postMessage({
          channel: notice.channelId,
          text: notice.text,
          unfurl_links: false,
          unfurl_media: false,
        });
      } else {
        await client.chat.postEphemeral({
          channel: notice.channelId,
          user: notice.userId,
          text: notice.text,
        });
      }
    } catch {
      // Budget warnings are best effort and must not fail the run that recorded usage.
    }
  };

  const usage = new UsageTracker({
    store: usageStore,
    warningStore: budgetWarningStore,
    prices: config.modelPrices,
    clock: now,
    budgets: {
      personalByUser: personalBudgets.liveOverrides(),
      channelByChannel: channelBudgetOverrides,
    },
    notify: notifyBudgetWarning,
  });

  const connectorStore = createConnectorStore({
    filePath: join(dataDir, 'connectors.json'),
    keys: config.encryptionKeys,
  });
  const connectorPermissions = createConnectorPermissionStore({
    filePath: join(dataDir, 'connector-permissions.json'),
  });
  const connectors = createConnectorService({
    store: connectorStore,
    permissions: connectorPermissions,
    now,
    ...(options.connectorDns === undefined ? {} : { dns: options.connectorDns }),
  });

  const isSlackAdmin = async (userId: string, team?: string): Promise<boolean> => {
    try {
      const result = asRecord(await client.users.info({ user: userId }));
      if (result.ok !== true) return false;
      const user = asRecord(result.user);
      if (stringField(user, 'id') !== userId) return false;
      if (
        user.deleted === true ||
        user.is_bot === true ||
        user.is_app_user === true ||
        user.is_restricted === true ||
        user.is_ultra_restricted === true
      ) {
        return false;
      }
      const userTeam = stringField(user, 'team_id');
      if (team !== undefined && userTeam !== undefined && userTeam !== team) return false;
      return user.is_admin === true || user.is_owner === true || user.is_primary_owner === true;
    } catch {
      return false;
    }
  };

  const approvalsRef: { current?: ApprovalRegistry } = {};
  const requestApproval = async (
    request: ApprovalRequest,
    ctx: ToolContext,
  ): Promise<boolean> => {
    const registry = approvalsRef.current;
    if (!registry) return false;
    return registry.approverFor(ctx)(request);
  };

  const resolveConnectorForApproval = async (
    request: ApprovalRequest,
    ctx: ToolContext,
  ): Promise<{ id: string; name: string } | undefined> => {
    const connectorName = request.server;
    if (!connectorName || typeof connectorName !== 'string') return undefined;
    if (connectorName === SLACK_MCP_SERVER_NAME) return undefined;
    try {
      const listed = await connectors.list(ctx.userId);
      const matches = listed.filter((connector) => connector.name === connectorName);
      if (matches.length !== 1) return undefined;
      return { id: matches[0]!.id, name: matches[0]!.name };
    } catch {
      return undefined;
    }
  };

  const approvals = new ApprovalRegistry({
    client,
    now,
    alwaysAllowAvailable: async (request, ctx) =>
      (await resolveConnectorForApproval(request, ctx)) !== undefined,
    onAlwaysAllow: async (request, ctx) => {
      const connector = await resolveConnectorForApproval(request, ctx);
      if (!connector) {
        throw new Error('Always allow is only available for connectors');
      }
      await connectors.setToolPermission(
        ctx.userId,
        connector.id,
        request.tool,
        'always_allow',
      );
    },
  });
  approvalsRef.current = approvals;

  const memory = createMemoryService({
    filePath: join(dataDir, 'memories.json'),
    keys: config.encryptionKeys,
    now,
    requestApproval,
    isAdmin: (userId, team) => isSlackAdmin(userId, team),
  });

  const schedules = createScheduleService({
    filePath: join(dataDir, 'schedules.json'),
    keys: config.encryptionKeys,
    now,
    requestApproval,
  });

  const knowledge = createKnowledgeBase({
    store: new JsonStore({
      name: 'knowledge',
      filePath: join(dataDir, 'knowledge.json'),
      schema: knowledgeChannelRecordSchema,
    }),
    filesDir: join(dataDir, 'knowledge-files'),
    snapshotRoot: join(agentStateDir, 'knowledge-snapshots'),
    now,
    verifyMember: createSlackMemberVerifier({ client, teamId }),
    isAdmin: ({ userId }) => isSlackAdmin(userId, teamId),
  });

  const askUser = createAskUserService({ client, now });

  const relay =
    options.modelRelayFetch === undefined
      ? new ModelRelay()
      : new ModelRelay({ fetch: options.modelRelayFetch });
  try {
    await relay.start();
  } catch {
    throw new Error('Failed to start the model relay');
  }

  let appClosed = false;
  const closeRelayIfNeeded = async (): Promise<void> => {
    if (appClosed) return;
    appClosed = true;
    try {
      await relay.close();
    } catch {
      // Best-effort cleanup.
    }
  };

  let chatGptAuth: ChatGptAuth | undefined;
  const closeAuthIfNeeded = async (): Promise<void> => {
    if (!chatGptAuth) return;
    const auth = chatGptAuth;
    chatGptAuth = undefined;
    try {
      await auth.close();
    } catch {
      // Best-effort cleanup.
    }
  };
  try {
    chatGptAuth = createChatGptAuth({
      isAllowed: isChatGptLoginAllowed,
      filePath: join(dataDir, 'chatgpt-auth.json'),
      keys: config.encryptionKeys,
      agentName: 'slack_chatgpt_bot',
      fetch: (url, init) => fetchImpl(url, init),
      now,
    });
    const modelAccess = createModelAccess({ relay, credentials, chatGptAuth });

    const slackAccount = createSlackAccountService({
      ...(config.slackClientId === undefined ? {} : { clientId: config.slackClientId }),
      ...(config.slackClientSecret === undefined
        ? {}
        : { clientSecret: config.slackClientSecret }),
      ...(config.slackOAuthRedirectUrl === undefined
        ? {}
        : { redirectUrl: config.slackOAuthRedirectUrl }),
      encryptionKeys: config.encryptionKeys,
      agentStateDir,
      now,
      fetch: fetchImpl,
    });

    const runService = createRunService({
      backend,
      modelAccess,
      slack: client as unknown as RunServiceSlackClient,
      channelSettings,
      usage,
      memory,
      schedules,
      knowledge,
      connectors,
      slackAccount,
      askUser: { tool: askUser.tool },
      approvals,
      attachmentDownloader: (writeFile) =>
        createAttachmentDownloader({
          botToken: config.slackBotToken,
          fetch: (url, init) => fetchImpl(url, init),
          writeFile,
          now,
        }),
      workspacesDir,
      agentStateDir,
      ...(config.defaultModel === undefined ? {} : { defaultModel: config.defaultModel }),
      maxConcurrentRuns: config.maxConcurrentRuns,
      maxRunsPerUser: config.maxRunsPerUser,
      runTimeoutMs: config.runTimeoutMs,
      now,
      privileges,
    });

    const acquireUsageTrackedLease = async (input: {
      runId: string;
      userId: string;
      channelId: string;
      threadTs: string;
      signal: AbortSignal;
    }): Promise<UsageTrackedLease> => {
      const reservation = await usage.reserveBudget({
        runId: input.runId,
        userId: input.userId,
        channelId: input.channelId,
      });
      if (!reservation.allowed) {
        return { allowed: false as const, message: reservation.message };
      }
      let lease: ModelProviderLease;
      let credentialKind: 'api_key' | 'chatgpt' = 'api_key';
      let recordSeq = 0;
      try {
        lease = await modelAccess.acquire({
          runId: input.runId,
          userId: input.userId,
          signal: input.signal,
          onUsage: async (report) => {
            const recordId =
              recordSeq === 0 ? input.runId : `${input.runId}:${recordSeq}`;
            recordSeq += 1;
            try {
              await usage.recordUsage({
                runId: input.runId,
                recordId,
                userId: input.userId,
                channelId: input.channelId,
                threadTs: input.threadTs,
                model: report.model,
                credentialKind,
                inputTokens: report.kind === 'usage' ? report.inputTokens : 0,
                cachedInputTokens:
                  report.kind === 'usage' ? report.cachedInputTokens : 0,
                outputTokens: report.kind === 'usage' ? report.outputTokens : 0,
                ...(report.kind === 'unknown' ? { unknown: true } : {}),
              });
            } catch {
              // Classification and model-listing usage failures are best-effort.
            }
          },
          checkRequest: (request) => {
            const check = usage.checkRelayRequest({
              userId: input.userId,
              channelId: input.channelId,
              route: request.route,
              model: request.model,
            });
            return check.allowed
              ? null
              : { status: check.status, type: check.type, message: check.message };
          },
        });
      } catch (error) {
        usage.releaseBudget(input.runId);
        throw error;
      }
      credentialKind = lease.kind === 'chatgpt' ? 'chatgpt' : 'api_key';
      let released = false;
      const release = async (): Promise<void> => {
        if (released) return;
        released = true;
        try {
          lease.release();
        } catch {
          // Lease release is best-effort.
        }
        try {
          await lease.flushUsage?.();
        } catch {
          // Usage flush is best-effort.
        }
        try {
          usage.releaseBudget(input.runId);
        } catch {
          // Budget release is best-effort.
        }
      };
      return { allowed: true as const, lease, release };
    };

    const resolveAuthorContext = async (
      userId: string,
      context?: { channelId?: string },
    ) => {
      let runtime;
      try {
        runtime = await privileges.forUser(userId);
      } catch {
        return undefined;
      }
      const channelId = context?.channelId ?? `D${userId}`;
      let acquired: UsageTrackedLease | undefined;
      try {
        acquired = await acquireUsageTrackedLease({
          runId: `classify-${randomUUID()}`,
          userId,
          channelId,
          threadTs: '',
          signal: new AbortController().signal,
        });
      } catch {
        return undefined;
      }
      if (!acquired.allowed) return undefined;
      return {
        provider: acquired.lease.provider,
        codexHome: runtime.codexHome,
        ...(runtime.uid === undefined ? {} : { uid: runtime.uid }),
        ...(runtime.gid === undefined ? {} : { gid: runtime.gid }),
        release: acquired.release,
      };
    };

    const participation = createParticipationController({
      botUserId,
      now,
      resolveAuthorContext,
      classifier: (request) => backend.classify(request),
    });

    const listModelsFor = async (
      userId: string,
    ): Promise<readonly { id: string; label?: string }[]> => {
      let runtime;
      try {
        runtime = await privileges.forUser(userId);
      } catch {
        return [];
      }
      const acquired = await acquireUsageTrackedLease({
        runId: `models-${randomUUID()}`,
        userId,
        channelId: `D${userId}`,
        threadTs: '',
        signal: new AbortController().signal,
      });
      if (!acquired.allowed) return [];
      try {
        const models = await backend.listModels({
          provider: acquired.lease.provider,
          codexHome: runtime.codexHome,
          ...(runtime.uid === undefined ? {} : { uid: runtime.uid }),
          ...(runtime.gid === undefined ? {} : { gid: runtime.gid }),
        });
        return models.map((model) => ({ id: model.id, label: model.label }));
      } finally {
        await acquired.release();
      }
    };

    const skillsService = {
      inspect: (userId: string) =>
        inspectSkills({
          bundledDir: BUNDLED_SKILLS_DIR,
          workspaceDir: userWorkspaceDir(workspacesDir, userId),
        }),
    };

    const commandRunService: CommandRunService = {
      start: (input) => {
        const { files: _ignored, ...rest } = input;
        return runService.start(rest);
      },
      resetThread: (input) => runService.resetThread(input),
      resetUser: (userId) => runService.resetUser(userId),
    };

    const configureDeps = {
      store: channelSettings,
      usersInfo,
      listModels: listModelsFor,
    };
    const commandHandler = createCommandHandler({
      runService: commandRunService,
      prefs: runService.prefs,
      modelAccess,
      credentials,
      chatGptAuth,
      chatGptLoginAllowed: isChatGptLoginAllowed,
      usage,
      budgetOverrides: personalBudgets,
      configure: configureDeps,
      connectors,
      knowledge,
      memory,
      schedules,
      participation,
      skills: skillsService,
      listModels: listModelsFor,
      botUserId,
    });

    const slackAccountConfigured =
      config.slackClientId !== undefined &&
      config.slackClientSecret !== undefined &&
      config.slackOAuthRedirectUrl !== undefined;
    const homeDeps: HomeDependencies = {
      prefs: runService.prefs,
      modelAccess,
      connectors,
      usage,
      memory,
      schedules,
      resetSession: (userId) => runService.resetUser(userId),
      listModels: listModelsFor,
      slackAccount: {
        configured: slackAccountConfigured,
        status: (userId) => slackAccount.status(userId),
        connectUrl: (input) => slackAccount.connectUrl(input),
        disconnect: (userId) => slackAccount.disconnect(userId),
      },
    };

    const dedupeStore = new JsonStore({
      name: 'slack-dedupe',
      filePath: join(dataDir, 'slack-dedupe.json'),
      schema: dedupeRecordSchema,
    });

    const claimDedupe = async (
      eventId: string | undefined,
      channelId: string | undefined,
      ts: string | undefined,
    ): Promise<boolean> => {
      const keys: string[] = [];
      if (eventId) keys.push(`e:${eventId}`);
      if (channelId && ts) keys.push(`m:${channelId}:${ts}`);
      if (keys.length === 0) return true;
      let duplicate = false;
      await dedupeStore.mutate((records) => {
        const current = now();
        for (const [key, record] of Object.entries(records)) {
          if (current - record.at > DEDUPE_TTL_MS) delete records[key];
        }
        for (const key of keys) {
          const record = records[key];
          if (record && current - record.at <= DEDUPE_TTL_MS) {
            duplicate = true;
            break;
          }
        }
        if (duplicate) return;
        for (const key of keys) {
          records[key] = { at: current };
        }
        const entries = Object.entries(records);
        if (entries.length > DEDUPE_MAX_ENTRIES) {
          entries.sort((left, right) => left[1].at - right[1].at);
          const excess = entries.length - DEDUPE_MAX_ENTRIES;
          for (let index = 0; index < excess; index += 1) {
            const key = entries[index]?.[0];
            if (key !== undefined) delete records[key];
          }
        }
      });
      return !duplicate;
    };

    type BlockKitBlocks = (SlackTypes.KnownBlock | SlackTypes.Block)[];

    const deliverPrivate = async (input: {
      channelId: string;
      userId: string;
      isDm: boolean;
      threadTs?: string;
      text: string;
      blocks?: readonly unknown[];
    }): Promise<void> => {
      const text = redactSecrets(input.text);
      const blocks = input.blocks
        ? (redactDeep(input.blocks) as unknown as BlockKitBlocks)
        : undefined;
      try {
        if (input.isDm || input.channelId.startsWith('D')) {
          await client.chat.postMessage({
            channel: input.channelId,
            ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
            text,
            ...(blocks ? { blocks } : {}),
            unfurl_links: false,
            unfurl_media: false,
          });
        } else {
          await client.chat.postEphemeral({
            channel: input.channelId,
            user: input.userId,
            ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
            text,
            ...(blocks ? { blocks } : {}),
          });
        }
      } catch {
        // Private replies are best effort; failing to post must not crash the bot.
      }
    };

    type ModalLoadResult =
      | { ok: true; view: unknown }
      | { ok: false; message: string };

    const openModalWithLoading = async (input: {
      triggerId: string;
      loadingView: unknown;
      load: () => Promise<ModalLoadResult>;
      failureView?: (message: string) => unknown;
      notify: { channelId: string; userId: string; isDm: boolean; threadTs?: string };
    }): Promise<void> => {
      let viewId: string | undefined;
      try {
        const opened = await client.views.open({
          trigger_id: input.triggerId,
          view: input.loadingView as SlackTypes.View,
        });
        const openedRecord = asRecord(opened);
        viewId = stringField(asRecord(openedRecord.view), 'id');
        if (openedRecord.ok !== true) {
          await deliverPrivate({
            ...input.notify,
            text: 'Could not open the form. Please try again.',
          });
          return;
        }
      } catch {
        await deliverPrivate({
          ...input.notify,
          text: 'Could not open the form. Please try again.',
        });
        return;
      }

      let loaded: ModalLoadResult;
      try {
        loaded = await input.load();
      } catch {
        loaded = { ok: false, message: 'Could not prepare the form. Please try again.' };
      }
      if (!loaded.ok) {
        await deliverPrivate({ ...input.notify, text: loaded.message });
        if (viewId && input.failureView) {
          try {
            await client.views.update({
              view_id: viewId,
              view: input.failureView(loaded.message) as SlackTypes.View,
            });
          } catch {
            // Replacing the loading view is best effort.
          }
        }
        return;
      }
      if (!viewId) {
        await deliverPrivate({
          ...input.notify,
          text: 'Could not finish opening the form. Please try again.',
        });
        return;
      }
      try {
        await client.views.update({
          view_id: viewId,
          view: loaded.view as SlackTypes.View,
        });
      } catch {
        await deliverPrivate({
          ...input.notify,
          text: 'Could not finish opening the form. Please try again.',
        });
      }
    };

    const deliverCommandReply = async (
      reply: CommandReply,
      ctx: CommandContext,
    ): Promise<void> => {
      await deliverPrivate({
        channelId: ctx.channelId,
        userId: ctx.userId,
        isDm: ctx.isDm,
        threadTs: ctx.threadTs || undefined,
        text: reply.text,
        ...(reply.blocks ? { blocks: reply.blocks } : {}),
      });
    };

    const publishHome = async (userId: string): Promise<void> => {
      try {
        const view = await buildHomeViewFor(homeDeps, { userId, teamId });
        await client.views.publish({
          user_id: userId,
          view: view as unknown as SlackTypes.View,
        });
      } catch {
        // Home publishing is best effort.
      }
    };

    const downloadKnowledgeFile = async (
      file: SlackAttachmentFile,
      maxBytes: number,
    ): Promise<Uint8Array | null> => {
      const url = file.url_private_download ?? file.url_private;
      if (!url || !isAllowedSlackFileUrl(url)) return null;
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: 'GET',
          headers: { authorization: `Bearer ${config.slackBotToken}` },
          redirect: 'manual',
        });
      } catch {
        return null;
      }
      if (!response.ok) return null;
      return await readResponseBytesLimited(response, maxBytes);
    };

    const handleKnowledgeFileAdd = async (input: {
      trimmed: string;
      explicitName: string | undefined;
      files: SlackAttachmentFile[];
      channelId: string;
      userId: string;
      isDm: boolean;
      threadTs?: string;
    }): Promise<void> => {
      if (input.files.length === 0) return;
      if (input.explicitName !== undefined && input.files.length > 1) {
        await deliverPrivate({
          channelId: input.channelId,
          userId: input.userId,
          isDm: input.isDm,
          ...(input.threadTs ? { threadTs: input.threadTs } : {}),
          text: 'Attach one file at a time when naming a knowledge file explicitly.',
        });
        return;
      }
      const added: string[] = [];
      try {
        for (let index = 0; index < input.files.length; index += 1) {
          const file = input.files[index]!;
          const name =
            input.explicitName ??
            file.name ??
            file.title ??
            `file-${index + 1}`;
          const bytes = await downloadKnowledgeFile(file, knowledge.limits.maxFileBytes);
          if (bytes === null) {
            await deliverPrivate({
              channelId: input.channelId,
              userId: input.userId,
              isDm: input.isDm,
              ...(input.threadTs ? { threadTs: input.threadTs } : {}),
              text: `Could not download \`${escapeMrkdwn(name)}\`.`,
            });
            return;
          }
          await knowledge.add(input.channelId, input.userId, { name, content: bytes });
          added.push(name);
        }
      } catch (error) {
        const message =
          error instanceof Error && error.message.length > 0
            ? redactSecrets(error.message)
            : 'Could not add that reference file.';
        await deliverPrivate({
          channelId: input.channelId,
          userId: input.userId,
          isDm: input.isDm,
          ...(input.threadTs ? { threadTs: input.threadTs } : {}),
          text: message,
        });
        return;
      }
      await deliverPrivate({
        channelId: input.channelId,
        userId: input.userId,
        isDm: input.isDm,
        ...(input.threadTs ? { threadTs: input.threadTs } : {}),
        text: `Added reference file${added.length === 1 ? '' : 's'} ${added
          .map((name) => `\`${escapeMrkdwn(name)}\``)
          .join(', ')} to this channel.`,
      });
    };

    const handleSlackAccountCommand = async (
      args: string,
      ctx: { userId: string; teamId: string },
    ): Promise<{ text: string; blocks?: readonly unknown[] }> => {
      const sub = args.toLowerCase();
      if (sub === '' || sub === 'status') {
        const status = slackAccount.status(ctx.userId);
        if (status.connected) {
          return {
            text: `*Slack account*\nConnected (${escapeMrkdwn(status.label)}). Use \`!slack disconnect\` to disconnect it.`,
          };
        }
        let url: string | undefined;
        try {
          url = slackAccount.connectUrl({ userId: ctx.userId, teamId: ctx.teamId });
        } catch {
          url = undefined;
        }
        if (!url) {
          return {
            text: '*Slack account*\nNot connected. Slack account connection is not configured on this bot.',
          };
        }
        return {
          text: '*Slack account*\nNot connected. Connect your Slack account to let ChatGPT use your Slack tools.',
          blocks: [
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: '*Slack account*\nNot connected. Connect your Slack account to let ChatGPT use your Slack tools.',
              },
            },
            {
              type: 'actions',
              elements: [
                {
                  type: 'button',
                  text: { type: 'plain_text', text: 'Connect Slack account', emoji: false },
                  style: 'primary',
                  url,
                },
              ],
            },
          ],
        };
      }
      if (sub === 'connect') {
        let url: string;
        try {
          url = slackAccount.connectUrl({ userId: ctx.userId, teamId: ctx.teamId });
        } catch {
          return {
            text: 'Slack account connection is not configured on this bot.',
          };
        }
        return {
          text: `Connect your Slack account: ${url}`,
          blocks: [
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: 'Connect your Slack account to let ChatGPT use your Slack tools.',
              },
            },
            {
              type: 'actions',
              elements: [
                {
                  type: 'button',
                  text: { type: 'plain_text', text: 'Connect Slack account', emoji: false },
                  style: 'primary',
                  url,
                },
              ],
            },
          ],
        };
      }
      if (sub === 'disconnect') {
        const before = slackAccount.status(ctx.userId).connected;
        await slackAccount.disconnect(ctx.userId);
        return {
          text: before
            ? 'Disconnected your Slack account.'
            : 'No Slack account was connected.',
        };
      }
      return { text: 'Use `!slack`, `!slack connect`, or `!slack disconnect`.' };
    };

    const processMessageEvent = async (input: {
      envelope: EventEnvelopeShape;
      event: RawMessageEvent;
      userId: string;
      channelId: string;
      ts: string;
      isDm: boolean;
    }): Promise<void> => {
      const { event, userId, channelId, ts, isDm } = input;
      const text = event.text ?? '';
      let settings;
      try {
        settings = channelSettings.get(channelId);
      } catch {
        return;
      }
      const muteResult = participation.handleMuteCommand({
        channelId,
        ...(event.thread_ts ? { threadTs: event.thread_ts } : {}),
        messageTs: ts,
        text,
      });
      if (muteResult) {
        await deliverPrivate({
          channelId,
          userId,
          isDm,
          threadTs: event.thread_ts ?? ts,
          text:
            muteResult.action === 'mute'
              ? 'Muted this thread. Use `!unmute` to resume replies here.'
              : 'Unmuted this thread.',
        });
        return;
      }
      const decision = await participation.decide({
        settings,
        event: { ...event, type: 'message' },
        ...(input.envelope.event_id ? { eventId: input.envelope.event_id } : {}),
      });
      if (!decision.respond) return;
      const ctx: CommandContext = {
        teamId,
        userId,
        channelId: decision.channelId,
        threadTs: decision.threadTs,
        messageTs: ts,
        isDm: decision.isDm,
      };
      const trimmed = stripBotMention(text, botUserId).trim();
      const slackCommand = extractSlackCommand(trimmed);
      if (slackCommand) {
        const reply = await handleSlackAccountCommand(slackCommand.args, {
          userId,
          teamId,
        });
        await deliverPrivate({
          channelId,
          userId,
          isDm: decision.isDm,
          threadTs: decision.threadTs,
          text: reply.text,
          ...(reply.blocks ? { blocks: reply.blocks } : {}),
        });
        return;
      }
      const files = mapSlackFiles(event.files);
      if (files.length > 0) {
        const explicitName = extractKnowledgeFileName(trimmed);
        if (explicitName !== null) {
          await handleKnowledgeFileAdd({
            trimmed,
            explicitName,
            files,
            channelId,
            userId,
            isDm: decision.isDm,
            threadTs: decision.threadTs,
          });
          return;
        }
      }
      const parsed = parseMessageCommand(text, { botUserId });
      if (parsed.kind === 'prompt') {
        const outcome = await runService.start({
          teamId,
          userId,
          channelId,
          threadTs: decision.threadTs,
          messageTs: ts,
          isDm: decision.isDm,
          prompt: parsed.prompt,
          ...(parsed.model ? { model: parsed.model } : {}),
          ...(files.length > 0 ? { files } : {}),
        });
        if (outcome.delivered === false && typeof outcome.message === 'string') {
          const message = outcome.message.trim();
          if (message.length > 0) {
            await deliverPrivate({
              channelId,
              userId,
              isDm: decision.isDm,
              threadTs: decision.threadTs,
              text: message,
            });
          }
        } else if (outcome.messageTs) {
          participation.recordBotReply({
            channelId,
            replyTs: outcome.messageTs,
            threadTs: decision.threadTs,
            requesterId: userId,
          });
        }
        return;
      }
      const outcome: CommandOutcome = await commandHandler.handleMessage({ text, ctx });
      if (outcome.kind === 'reply') {
        await deliverCommandReply(outcome.reply, ctx);
      }
    };

    const handleMessageLikeEvent = async (
      envelope: Record<string, unknown>,
      eventRecord: Record<string, unknown>,
      kind: 'app_mention' | 'message',
    ): Promise<void> => {
      const envelopeShape: EventEnvelopeShape = {
        ...(stringField(envelope, 'team_id') === undefined
          ? {}
          : { team_id: stringField(envelope, 'team_id') }),
        ...(stringField(envelope, 'event_id') === undefined
          ? {}
          : { event_id: stringField(envelope, 'event_id') }),
        event: eventRecord,
      };
      if (!isOurTeam(envelopeShape.team_id)) return;
      const event = messageEventFromRecord(eventRecord);
      if (event.team !== undefined && event.team !== teamId) return;
      if (
        event.bot_id !== undefined ||
        event.app_id !== undefined ||
        event.subtype === 'bot_message'
      ) {
        return;
      }
      if (
        event.subtype === 'message_changed' ||
        event.subtype === 'message_deleted' ||
        event.edited !== undefined
      ) {
        return;
      }
      if (kind === 'message') {
        if (
          event.subtype !== undefined &&
          event.subtype !== 'thread_broadcast' &&
          event.subtype !== 'file_share'
        ) {
          return;
        }
      }
      const userId = event.user;
      if (!userId || userId === botUserId) return;
      if (!isAllowedUser(userId)) return;
      const channelId = event.channel;
      const ts = event.ts;
      if (!channelId || !ts) return;
      const claimed = await claimDedupe(envelopeShape.event_id, channelId, ts);
      if (!claimed) return;
      await processMessageEvent({
        envelope: envelopeShape,
        event,
        userId,
        channelId,
        ts,
        isDm: event.channel_type === 'im' || channelId.startsWith('D'),
      });
    };

    const handleReactionEvent = async (eventRecord: Record<string, unknown>) => {
      const userId = stringField(eventRecord, 'user');
      if (
        !userId ||
        !isAllowedUser(userId) ||
        userId === botUserId ||
        userId.startsWith('B') ||
        stringField(eventRecord, 'bot_id') !== undefined ||
        stringField(eventRecord, 'app_id') !== undefined
      ) {
        return;
      }
      const reaction = stringField(eventRecord, 'reaction') ?? '';
      const item = asRecord(eventRecord.item);
      participation.handleReactionAdded({
        type: stringField(eventRecord, 'type'),
        user: userId,
        reaction,
        item: {
          type: stringField(item, 'type'),
          channel: stringField(item, 'channel'),
          ts: stringField(item, 'ts'),
        },
      });
    };

    const handleHomeOpened = async (eventRecord: Record<string, unknown>) => {
      const userId = stringField(eventRecord, 'user');
      if (!isAllowedUser(userId)) return;
      const tab = stringField(eventRecord, 'tab');
      if (tab !== undefined && tab !== 'home') return;
      await publishHome(userId as string);
    };

    const processSlashCommand = async (args: {
      command: unknown;
      ack: AckFn<any>;
    }): Promise<void> => {
      const commandRecord = asRecord(args.command);
      const commandName = stringField(commandRecord, 'command') ?? '';
      const userId = stringField(commandRecord, 'user_id');
      const team = stringField(commandRecord, 'team_id');
      if (!isOurTeam(team) || !isAllowedUser(userId)) {
        await args.ack();
        return;
      }
      const channelId = stringField(commandRecord, 'channel_id') ?? '';
      const triggerId = stringField(commandRecord, 'trigger_id');
      const ctx: CommandContext = {
        teamId,
        userId: userId as string,
        channelId,
        threadTs: '',
        messageTs: '',
        isDm: channelId.startsWith('D'),
        ...(triggerId ? { triggerId } : {}),
      };
      const plan = commandHandler.prepareSlash({
        command: commandName,
        text: stringField(commandRecord, 'text') ?? '',
        ctx,
      });
      if (plan.kind === 'reply') {
        await args.ack({
          response_type: 'ephemeral',
          text: plan.reply.text,
          ...(plan.reply.blocks ? { blocks: plan.reply.blocks } : {}),
        });
        return;
      }
      const replyChannelId = channelId.length > 0 ? channelId : (userId as string);
      const replyIsDm = channelId.length === 0 || channelId.startsWith('D');
      const notify = {
        channelId: replyChannelId,
        userId: userId as string,
        isDm: replyIsDm,
      };
      if (plan.kind === 'modal') {
        if (!triggerId) {
          await args.ack({
            response_type: 'ephemeral',
            text: 'This form could not be opened.',
          });
          return;
        }
        await args.ack();
        try {
          await client.views.open({
            trigger_id: triggerId,
            view: plan.view as unknown as SlackTypes.View,
          });
        } catch {
          await deliverPrivate({
            ...notify,
            text: 'Could not open the form. Please try again.',
          });
        }
        return;
      }
      if (plan.kind === 'deferred_reply') {
        await args.ack();
        let reply: CommandReply | undefined;
        try {
          reply = await plan.run();
        } catch {
          reply = undefined;
        }
        await deliverPrivate({
          ...notify,
          text:
            reply?.text ??
            'Something went wrong while handling that command. Please try again.',
          ...(reply?.blocks ? { blocks: reply.blocks } : {}),
        });
        return;
      }
      if (!triggerId) {
        await args.ack({
          response_type: 'ephemeral',
          text: 'This form could not be opened.',
        });
        return;
      }
      await args.ack();
      await openModalWithLoading({
        triggerId,
        loadingView: plan.loadingView,
        load: plan.load,
        failureView: (message) => buildModelFailureModal(userId as string, message),
        notify,
      });
    };

    const processAction = async (args: {
      body: unknown;
      action: unknown;
      ack: AckFn<any>;
    }): Promise<void> => {
      await args.ack();
      const body = asRecord(args.body);
      const action = asRecord(args.action);
      const actor = stringField(asRecord(body.user), 'id');
      if (!isOurTeam(interactiveTeamId(body)) || !isAllowedUser(actor)) return;
      const actionId = stringField(action, 'action_id') ?? '';
      const value = stringField(action, 'value');
      if (actionId === STOP_ACTION_ID) {
        if (value) runService.stop(value, actor as string);
        return;
      }
      if (APPROVAL_ACTION_ID_SET.has(actionId)) {
        await approvals.handleAction(body);
        return;
      }
      if (actionId === ASK_USER_ACTION_ID) {
        await askUser.handleAction(body);
        return;
      }
      if (actionId === CONFIGURE_CARD_ACTION_ID) {
        const channelInfo = asRecord(body.channel);
        const channelId =
          value ??
          stringField(channelInfo, 'id') ??
          stringField(asRecord(body.container), 'channel_id') ??
          '';
        const triggerId = stringField(body, 'trigger_id');
        if (!isSlackChannelId(channelId) || !triggerId) return;
        await openModalWithLoading({
          triggerId,
          loadingView: buildConfigureLoadingModal(channelId),
          load: async () => {
            const opened = await openConfigureModal(configureDeps, {
              channelId,
              userId: actor as string,
              teamId,
            });
            return opened.ok
              ? { ok: true, view: opened.view }
              : { ok: false, message: opened.message };
          },
          failureView: (message) => buildConfigureFailureModal(channelId, message),
          notify: {
            channelId,
            userId: actor as string,
            isDm: channelId.startsWith('D'),
          },
        });
        return;
      }
      if (actionId === LOGIN_CHATGPT_ACTION_ID) {
        const view = asRecord(body.view);
        const metadataUserId = parseMetadataUserId(stringField(view, 'private_metadata'));
        if (!actor || metadataUserId !== actor) return;
        if (!isChatGptLoginAllowed(actor)) {
          await deliverPrivate({
            channelId: actor,
            userId: actor,
            isDm: true,
            text: 'ChatGPT login is not enabled for your Slack account. Use `/chatgpt-login` to connect an OpenAI API key instead.',
          });
          return;
        }
        let authorizeUrl: string;
        try {
          if (!chatGptAuth) throw new Error('ChatGPT login is not configured');
          const started = await chatGptAuth.begin(actor);
          authorizeUrl = started.authorizeUrl;
        } catch (error) {
          await deliverPrivate({
            channelId: actor,
            userId: actor,
            isDm: true,
            text: describeChatGptLoginError(error),
          });
          return;
        }
        const modal = buildChatGptLoginModal(actor, authorizeUrl) as unknown as SlackTypes.View;
        const viewId = stringField(view, 'id');
        const triggerId = stringField(body, 'trigger_id');
        try {
          if (viewId) {
            await client.views.update({ view_id: viewId, view: modal });
          } else if (triggerId) {
            await client.views.open({ trigger_id: triggerId, view: modal });
          }
        } catch {
          await deliverPrivate({
            channelId: actor,
            userId: actor,
            isDm: true,
            text: 'Could not open the ChatGPT sign-in form. Please try again.',
          });
        }
        return;
      }
      if (HOME_ACTION_IDS.has(actionId)) {
        const result = await handleHomeAction(homeDeps, body as unknown as HomeActionBody);
        const targetUser = result.userId ?? actor;
        if (!result.ok) {
          if (targetUser) {
            await deliverPrivate({
              channelId: targetUser,
              userId: targetUser,
              isDm: true,
              text: result.message,
            });
          }
          return;
        }
        if (result.modal) {
          const triggerId = stringField(body, 'trigger_id');
          if (triggerId) {
            try {
              await client.views.open({
                trigger_id: triggerId,
                view: result.modal as unknown as SlackTypes.View,
              });
            } catch {
              if (targetUser) {
                await deliverPrivate({
                  channelId: targetUser,
                  userId: targetUser,
                  isDm: true,
                  text: 'Could not open the form. Please try again.',
                });
              }
            }
          }
        }
        if (result.refresh) {
          await publishHome(result.userId);
        }
        if (result.message && targetUser) {
          await deliverPrivate({
            channelId: targetUser,
            userId: targetUser,
            isDm: true,
            text: result.message,
          });
        }
      }
    };

    const processView = async (args: {
      body: unknown;
      ack: AckFn<any>;
    }): Promise<void> => {
      const body = asRecord(args.body);
      const actor = stringField(asRecord(body.user), 'id');
      const view = asRecord(body.view);
      const callbackId = stringField(view, 'callback_id') ?? '';
      if (!isOurTeam(interactiveTeamId(body)) || !isAllowedUser(actor)) {
        await args.ack({ response_action: 'clear' });
        return;
      }
      const deliverActorMessage = async (text: string): Promise<void> => {
        if (!actor) return;
        await deliverPrivate({
          channelId: actor,
          userId: actor,
          isDm: true,
          text,
        });
      };
      try {
        if (
          callbackId === LOGIN_MODAL_CALLBACK_ID ||
          callbackId === CHATGPT_LOGIN_MODAL_CALLBACK_ID ||
          callbackId === MODEL_MODAL_CALLBACK_ID
        ) {
          const plan = commandHandler.prepareViewSubmission(
            body as unknown as SlackViewSubmissionBody,
          );
          if (plan.kind === 'respond') {
            await args.ack(plan.outcome.response);
            return;
          }
          await args.ack(plan.response);
          const reply = await plan.complete().catch(() => undefined);
          await deliverPrivate({
            channelId: actor as string,
            userId: actor as string,
            isDm: true,
            text:
              reply?.text ??
              'Something went wrong while saving that form. Please try again.',
            ...(reply?.blocks ? { blocks: reply.blocks } : {}),
          });
          return;
        }
        if (callbackId === CONFIGURE_MODAL_CALLBACK_ID) {
          const plan = prepareConfigureSubmission(
            configureDeps,
            body as unknown as SlackViewSubmission,
          );
          if (plan.kind === 'respond') {
            await args.ack(plan.result.response);
            if (
              !plan.result.ok &&
              plan.result.response.response_action === 'clear'
            ) {
              await deliverActorMessage(plan.result.message);
            }
            return;
          }
          await args.ack(plan.response);
          const result = await plan.complete().catch(() => undefined);
          if (!result) {
            await deliverActorMessage('Could not save channel settings. Please try again.');
            return;
          }
          if (!result.ok) {
            await deliverActorMessage(result.message);
            return;
          }
          if (result.changed) {
            const channelId = stringField(view, 'private_metadata') ?? '';
            if (isSlackChannelId(channelId)) {
              try {
                await client.chat.postMessage({
                  channel: channelId,
                  text: result.announcement.text,
                  blocks: result.announcement.blocks as unknown as BlockKitBlocks,
                  unfurl_links: false,
                  unfurl_media: false,
                });
              } catch {
                // Announcements are best effort.
              }
            }
          }
          return;
        }
        if (callbackId === ASK_USER_CALLBACK_ID) {
          const outcome = await askUser.handleViewSubmission(body);
          await args.ack(outcome.response);
          return;
        }
        if (
          callbackId === CONNECTORS_ADD_MODAL_CALLBACK_ID ||
          callbackId === CONNECTORS_EDIT_MODAL_CALLBACK_ID ||
          callbackId === CONNECTORS_REMOVE_MODAL_CALLBACK_ID ||
          callbackId === HOME_SLACK_DISCONNECT_MODAL_CALLBACK_ID
        ) {
          const plan = await prepareHomeViewSubmission(
            homeDeps,
            body as unknown as SlackViewSubmissionBody,
          );
          if (plan.kind === 'respond') {
            await args.ack(plan.result.response);
            if (
              !plan.result.ok &&
              plan.result.response.response_action === 'clear'
            ) {
              await deliverActorMessage(
                plan.result.message ?? 'That form could not be saved.',
              );
            }
            return;
          }
          await args.ack(plan.response);
          const result = await plan.complete().catch(() => undefined);
          if (!result) {
            await deliverActorMessage('That change could not be saved right now.');
            return;
          }
          if (result.ok) {
            if (result.refresh && actor) await publishHome(actor);
          } else {
            await deliverActorMessage(result.message ?? 'That change could not be saved right now.');
          }
          return;
        }
        await args.ack({ response_action: 'clear' });
      } catch {
        await args.ack({ response_action: 'clear' });
      }
    };

    // Register every Slack surface. Each handler gates team and allowlist via
    // the same helpers before using any service.
    bolt.event('app_mention', async ({ event, body }) => {
      await handleMessageLikeEvent(asRecord(body), asRecord(event), 'app_mention');
    });
    bolt.event('message', async ({ event, body }) => {
      await handleMessageLikeEvent(asRecord(body), asRecord(event), 'message');
    });
    bolt.event('reaction_added', async ({ event, body }) => {
      const envelope = asRecord(body);
      if (!isOurTeam(stringField(envelope, 'team_id'))) return;
      const eventRecord = asRecord(event);
      if (!isAllowedUser(stringField(eventRecord, 'user'))) return;
      if (!(await claimDedupe(stringField(envelope, 'event_id'), undefined, undefined))) return;
      await handleReactionEvent(eventRecord);
    });
    bolt.event('app_home_opened', async ({ event, body }) => {
      const envelope = asRecord(body);
      if (!isOurTeam(stringField(envelope, 'team_id'))) return;
      const eventRecord = asRecord(event);
      if (!isAllowedUser(stringField(eventRecord, 'user'))) return;
      if (!(await claimDedupe(stringField(envelope, 'event_id'), undefined, undefined))) return;
      await handleHomeOpened(eventRecord);
    });
    for (const commandName of SLASH_COMMANDS) {
      bolt.command(`/${commandName}`, async ({ command, ack }) => {
        await processSlashCommand({ command, ack });
      });
    }
    bolt.action(/.*/, async ({ body, action, ack }) => {
      await processAction({ body, action, ack });
    });
    bolt.view(/.*/, async ({ body, ack }) => {
      await processView({ body, ack });
    });

    const scheduler = createScheduler({
      service: schedules,
      ...(options.schedulerPollIntervalMs === undefined
        ? {}
        : { pollIntervalMs: options.schedulerPollIntervalMs }),
      run: async (job, signal) => {
        const { schedule } = job;
        if (!isAllowedUser(schedule.userId)) return;
        if (signal.aborted) return;
        const topText = truncateText(
          `Scheduled task: ${redactSecrets(neutralizeMentions(schedule.prompt)).replace(/\s+/g, ' ')}`,
          500,
        );
        let topTs: string | undefined;
        try {
          const posted = await client.chat.postMessage({
            channel: schedule.destination.channelId,
            text: topText,
            unfurl_links: false,
            unfurl_media: false,
          });
          if (posted.ok !== true || typeof posted.ts !== 'string' || posted.ts.length === 0) {
            return;
          }
          topTs = posted.ts;
        } catch {
          return;
        }
        const runPromise = runService.start({
          teamId: schedule.teamId,
          userId: schedule.userId,
          channelId: schedule.destination.channelId,
          threadTs: topTs,
          messageTs: topTs,
          isDm: schedule.destination.isDm,
          prompt: schedule.prompt,
          scheduled: true,
        });
        const outcome = await awaitAbortable(runPromise, signal);
        if (!outcome) return;
        if (outcome.delivered === false && typeof outcome.message === 'string') {
          const message = outcome.message.trim();
          if (message.length > 0) {
            try {
              if (schedule.destination.isDm) {
                await client.chat.postMessage({
                  channel: schedule.destination.channelId,
                  thread_ts: topTs,
                  text: message,
                  unfurl_links: false,
                  unfurl_media: false,
                });
              } else {
                await client.chat.postEphemeral({
                  channel: schedule.destination.channelId,
                  user: schedule.userId,
                  thread_ts: topTs,
                  text: message,
                });
              }
            } catch {
              // Best effort refusal notice.
            }
          }
        }
      },
      onError: () => {
        // Scheduler errors are intentionally not logged with payloads or secrets.
      },
    });

    const dispatch: SlackHttpDispatch = async (input) => {
      const body = input.body;
      const type = stringField(body, 'type');
      if (type === 'event_callback') {
        const event: ReceiverEvent = {
          body: body as Record<string, unknown>,
          ...(input.retryNum === undefined ? {} : { retryNum: input.retryNum }),
          ...(input.retryReason === undefined ? {} : { retryReason: input.retryReason }),
          ack: async () => undefined,
        };
        void bolt.processEvent(event).catch(() => undefined);
        return { status: 200 };
      }
      if (type === 'view_closed') {
        const view = asRecord(body.view);
        if (stringField(view, 'callback_id') === CHATGPT_LOGIN_MODAL_CALLBACK_ID) {
          const userId = parseMetadataUserId(stringField(view, 'private_metadata'));
          if (userId && isAllowedUser(userId)) {
            try {
              chatGptAuth?.cancel(userId);
            } catch {
              // Discarding a pending attempt is best-effort.
            }
          }
        }
        return { status: 200 };
      }
      const isInteractive =
        typeof body.command === 'string' ||
        type === 'block_actions' ||
        type === 'interactive_message' ||
        type === 'view_submission' ||
        type === 'shortcut' ||
        type === 'message_action';
      if (!isInteractive) {
        return { status: 400 };
      }
      const { promise, resolve } = Promise.withResolvers<SlackHttpDispatchResult>();
      let acknowledged = false;
      const ack = (response?: unknown): Promise<void> => {
        if (!acknowledged) {
          acknowledged = true;
          resolve({
            status: 200,
            ...(response === undefined ? {} : { body: response }),
          });
        }
        return Promise.resolve();
      };
      const event: ReceiverEvent = {
        body: body as Record<string, unknown>,
        ...(input.retryNum === undefined ? {} : { retryNum: input.retryNum }),
        ...(input.retryReason === undefined ? {} : { retryReason: input.retryReason }),
        ack,
      };
      void bolt.processEvent(event).catch(() => {
        if (!acknowledged) {
          acknowledged = true;
          resolve({ status: 200 });
        }
      });
      return promise;
    };

    const oauthCallbackPaths: string[] = [];
    if (config.slackOAuthRedirectUrl) {
      try {
        oauthCallbackPaths.push(new URL(config.slackOAuthRedirectUrl).pathname);
      } catch {
        // Config validation already rejects malformed URLs.
      }
    }

    let httpServer: SlackHttpServer | undefined;
    let stopping: Promise<void> | undefined;

    const app: SlackBotApp = {
      botUserId,
      teamId,
      runService,
      channels: channelSettings,
      personalBudgets,
      async start(startOptions = {}) {
        if (httpServer) throw new Error('The Slack bot is already started');
        httpServer = createSlackHttpServer({
          signingSecret: config.slackSigningSecret,
          port: startOptions.port ?? config.port,
          ...(startOptions.hostname === undefined ? {} : { hostname: startOptions.hostname }),
          dispatch,
          handleOAuthCallback: async (request) => {
            const state = new URL(request.url).searchParams.get('state');
            const claim = state ? oauthStateClaim(state) : {};
            if (
              (claim.userId !== undefined && !isAllowedUser(claim.userId)) ||
              (claim.teamId !== undefined && !isOurTeam(claim.teamId))
            ) {
              return new Response('Forbidden', {
                status: 403,
                headers: {
                  'content-type': 'text/plain; charset=utf-8',
                  'cache-control': 'no-store',
                  'x-content-type-options': 'nosniff',
                },
              });
            }
            const response = await slackAccount.handleCallback(request);
            if (
              response.status === 200 &&
              claim.userId !== undefined &&
              isAllowedUser(claim.userId)
            ) {
              await publishHome(claim.userId);
            }
            return response;
          },
          oauthCallbackPaths,
          now,
        });
        if (options.schedulerEnabled !== false) {
          scheduler.start();
        }
        return { port: httpServer.port, url: httpServer.url };
      },
      stop() {
        if (stopping) return stopping;
        stopping = (async () => {
          // Graceful order: stop accepting events, scheduler, runs, relay.
          if (httpServer) await httpServer.stop();
          try {
            await scheduler.stop();
          } catch {
            // Continue shutting down the rest of the services.
          }
          try {
            await runService.shutdown();
          } catch {
            // Continue shutting down the relay.
          }
          await closeAuthIfNeeded();
          await closeRelayIfNeeded();
        })();
        return stopping;
      },
      async triggerSchedulerTick() {
        await scheduler.tick();
      },
    };

    return app;
  } catch (error) {
    await closeAuthIfNeeded();
    await closeRelayIfNeeded();
    throw error;
  }
}
