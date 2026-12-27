import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, realpathSync } from 'node:fs';
import {
  lstat,
  mkdir,
  open as openFile,
  rename,
  type FileHandle,
  unlink,
} from 'node:fs/promises';
import { join, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import type {
  AgentBackend,
  AgentEvent,
  ClassifyRequest,
  Effort,
  ListModelsRequest,
  ModelInfo,
  ModelProviderAccess,
  PlanStep,
  RunRequest,
  ToolDef,
  ToolContext,
  ToolResult,
} from '../contracts';
import {
  JsonRpcClient,
  RpcClosedError,
  RpcError,
  RpcTimeoutError,
  killProcessGroup,
  killProcessesByUid,
  listProcProcesses,
  type ProcessEntry,
  type RpcChildProcess,
  type RpcExitInfo,
} from './rpc';
import {
  DEFAULT_UID_BASE,
  DEFAULT_UID_MAX,
  writeCodexConfigAsUser,
} from '../privileges';

export const CODEX_RELAY_TOKEN_ENV = 'CODEX_BOT_RELAY_TOKEN';

const MODEL_PROVIDER_ID = 'slack_bot_relay';
const CLIENT_INFO = {
  name: 'slack_chatgpt_bot',
  title: 'Slack ChatGPT Bot',
  version: '0.1.0',
} as const;
const DEFAULT_CLASSIFY_MODEL = 'gpt-6-luna';
const DEFAULT_MAX_TOOL_RESULT_CHARS = 16_000;
const ALLOWED_EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh'];

export type WebSearchMode = 'disabled' | 'cached' | 'indexed' | 'live';

export type CodexLaunchContext = {
  codexPath: string;
  uid?: number;
  gid?: number;
  isRoot?: boolean;
  cwd: string;
  env: Record<string, string>;
};

export type CodexLaunchCommand = {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
};

export type CodexLauncher = (context: CodexLaunchContext) => CodexLaunchCommand;

export type CodexSpawnOptions = {
  cwd: string;
  env: Record<string, string>;
  detached: boolean;
};

export type CodexSpawnProcess = (
  command: string,
  args: readonly string[],
  options: CodexSpawnOptions,
) => RpcChildProcess;

export type CodexSkillDirectories =
  | readonly string[]
  | ((context: {
      userId: string;
      cwd: string;
      codexHome: string;
    }) => readonly string[] | Promise<readonly string[]>);

export type CodexBackendOptions = {
  /** Codex executable name or absolute path. Defaults to "codex". */
  codexPath?: string;
  /** Builds the process command. Defaults to direct spawn or setpriv when uid/gid are set. */
  launcher?: CodexLauncher;
  /** Spawns the process. Defaults to node:child_process.spawn. */
  spawnProcess?: CodexSpawnProcess;
  /** Source environment for the minimal child allowlist. Defaults to process.env. */
  baseEnv?: Record<string, string | undefined>;
  requestTimeoutMs?: number;
  shutdownGraceMs?: number;
  abortGraceMs?: number;
  classifyModel?: string;
  classifyTimeoutMs?: number;
  maxToolResultChars?: number;
  maxLineBytes?: number;
  maxStderrBytes?: number;
  /** Allows danger-full-access when the container uid is the isolation boundary. */
  containerUidIsBoundary?: boolean;
  webSearch?: WebSearchMode;
  subagents?: boolean;
  skillDirectories?: CodexSkillDirectories;
  /** Treat the bot as root for launch refusal and uid cleanup policy. Defaults to process.getuid() === 0. */
  isRoot?: boolean;
  /** Test hook: enumerate processes for the post-run uid sweep. Defaults to /proc. */
  listProcesses?: () =>
    | readonly ProcessEntry[]
    | Promise<readonly ProcessEntry[]>;
  /** Test hook: signal a process during the post-run uid sweep. Defaults to process.kill. */
  killProcess?: (pid: number, signal: NodeJS.Signals | number) => void;
};

type ResolvedCodexOptions = {
  codexPath: string;
  launcher: CodexLauncher;
  spawnProcess: CodexSpawnProcess;
  baseEnv: Record<string, string | undefined>;
  requestTimeoutMs: number;
  shutdownGraceMs: number;
  abortGraceMs: number;
  classifyModel: string;
  classifyTimeoutMs: number;
  maxToolResultChars: number;
  maxLineBytes?: number;
  maxStderrBytes?: number;
  containerUidIsBoundary: boolean;
  webSearch: WebSearchMode;
  subagents: boolean;
  skillDirectories?: CodexSkillDirectories;
  isRoot: boolean;
  uidLaunchTracker: UidLaunchTracker;
};

type UidLaunchTracker = {
  acquire(uid: number | undefined): void;
  release(uid: number | undefined): Promise<void>;
};

function processIsRoot(): boolean {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

function createUidLaunchTracker(options: {
  isRoot: boolean;
  listProcesses: () =>
    | readonly ProcessEntry[]
    | Promise<readonly ProcessEntry[]>;
  killProcess: (pid: number, signal: NodeJS.Signals | number) => void;
}): UidLaunchTracker {
  const active = new Map<number, number>();
  return {
    acquire(uid: number | undefined): void {
      if (uid === undefined) return;
      active.set(uid, (active.get(uid) ?? 0) + 1);
    },
    async release(uid: number | undefined): Promise<void> {
      if (uid === undefined) return;
      const current = active.get(uid) ?? 0;
      if (current <= 0) return;
      if (current > 1) {
        active.set(uid, current - 1);
        return;
      }
      active.delete(uid);
      if (!options.isRoot) return;
      await killProcessesByUid(uid, {
        minUid: DEFAULT_UID_BASE,
        maxUid: DEFAULT_UID_MAX,
        listProcesses: options.listProcesses,
        killProcess: options.killProcess,
        shouldContinue: () => (active.get(uid) ?? 0) === 0,
      });
    },
  };
}

const recordSchema = z.record(z.string(), z.unknown());
const threadResponseSchema = z
  .object({ thread: z.object({ id: z.string().min(1) }).passthrough() })
  .passthrough();
const turnStartResponseSchema = z
  .object({ turn: z.object({ id: z.string().min(1) }).passthrough() })
  .passthrough();
const modelListResponseSchema = z
  .object({
    data: z.array(
      z
        .object({
          id: z.string().optional(),
          model: z.string().optional(),
          displayName: z.string().optional(),
          isDefault: z.boolean().optional(),
          supportedReasoningEfforts: z
            .array(
              z
                .object({ reasoningEffort: z.string() })
                .passthrough(),
            )
            .optional(),
        })
        .passthrough(),
    ),
    nextCursor: z.string().nullish(),
  })
  .passthrough();

const PROVIDER_PATH = /^[A-Za-z0-9_./:@-]+$/;

function delay(ms: number): Promise<void> {
  const { promise, resolve: resolveDelay } = Promise.withResolvers<void>();
  const timer = setTimeout(resolveDelay, ms);
  timer.unref?.();
  return promise;
}

function truncate(text: string, max: number): string {
  if (max <= 0) return '';
  if (text.length <= max) return text;
  if (max === 1) return '…';
  return `${text.slice(0, max - 1)}…`;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  const parsed = recordSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function stringField(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' ? value : undefined;
}

function numberField(
  record: Record<string, unknown> | undefined,
  key: string,
): number {
  const value = record?.[key];
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function validateProvider(provider: ModelProviderAccess | undefined): ModelProviderAccess {
  if (
    !provider ||
    typeof provider.baseUrl !== 'string' ||
    typeof provider.token !== 'string' ||
    provider.baseUrl.length === 0 ||
    provider.token.length === 0
  ) {
    throw new Error('Invalid model provider access');
  }
  let url: URL;
  try {
    url = new URL(provider.baseUrl);
  } catch {
    throw new Error('Invalid model provider base URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Model provider base URL must use http or https');
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new Error('Model provider base URL must not contain credentials');
  }
  const host = url.hostname.toLowerCase();
  const loopback =
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]';
  if (!loopback) {
    throw new Error('Model provider base URL must be a loopback address');
  }
  return provider;
}

function validateIds(uid: number | undefined, gid: number | undefined): {
  uid?: number;
  gid?: number;
} {
  if ((uid === undefined) !== (gid === undefined)) {
    throw new Error('uid and gid must be provided together');
  }
  if (uid !== undefined && gid !== undefined) {
    if (
      !Number.isInteger(uid) ||
      !Number.isInteger(gid) ||
      uid < 0 ||
      gid < 0
    ) {
      throw new Error('uid and gid must be non-negative integers');
    }
  }
  return { uid, gid };
}

function validateCodexHome(codexHome: string): void {
  if (typeof codexHome !== 'string' || !isAbsolute(codexHome)) {
    throw new Error('codexHome must be an absolute path');
  }
}

export function defaultCodexLauncher(
  context: CodexLaunchContext,
): CodexLaunchCommand {
  const { codexPath, uid, gid, cwd, env } = context;
  const codexArgs = ['app-server', '--listen', 'stdio://'];
  if ((uid === undefined) !== (gid === undefined)) {
    throw new Error('uid and gid must be provided together');
  }
  if (uid === undefined && (context.isRoot ?? processIsRoot())) {
    throw new Error('Refusing to launch Codex as root without a uid and gid');
  }
  if (uid !== undefined && gid !== undefined) {
    return {
      command: 'setpriv',
      args: [
        `--reuid=${uid}`,
        `--regid=${gid}`,
        '--clear-groups',
        '--no-new-privs',
        '--',
        codexPath,
        ...codexArgs,
      ],
      cwd,
      env,
    };
  }
  return { command: codexPath, args: codexArgs, cwd, env };
}

function defaultSpawnProcess(
  command: string,
  args: readonly string[],
  options: CodexSpawnOptions,
): RpcChildProcess {
  const child = spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: 'pipe',
    detached: options.detached,
  });
  return child as unknown as RpcChildProcess;
}

/**
 * Build the minimal child environment. Only non-secret platform variables and
 * the per-run relay token are passed; bot secrets from the parent env never are.
 */
function buildChildEnvironment(
  codexHome: string,
  token: string,
  baseEnv: Record<string, string | undefined>,
): Record<string, string> {
  const env: Record<string, string> = {};
  const path = baseEnv.PATH;
  env.PATH =
    typeof path === 'string' && path.length > 0
      ? path
      : '/usr/local/bin:/usr/bin:/bin';
  env.HOME = codexHome;
  env.CODEX_HOME = codexHome;
  const tmpdir = baseEnv.TMPDIR;
  env.TMPDIR = typeof tmpdir === 'string' && tmpdir.length > 0 ? tmpdir : '/tmp';
  env.LANG =
    typeof baseEnv.LANG === 'string' && baseEnv.LANG.length > 0
      ? baseEnv.LANG
      : 'C.UTF-8';
  env.LC_ALL =
    typeof baseEnv.LC_ALL === 'string' && baseEnv.LC_ALL.length > 0
      ? baseEnv.LC_ALL
      : 'C.UTF-8';
  env.NO_COLOR = '1';
  env[CODEX_RELAY_TOKEN_ENV] = token;
  return env;
}

function renderConfig(params: {
  baseUrl: string;
  cwd: string;
  webSearch: WebSearchMode;
  subagents: boolean;
}): string {
  const lines = [
    `model_provider = ${tomlString(MODEL_PROVIDER_ID)}`,
    `web_search = ${tomlString(params.webSearch)}`,
    'project_doc_max_bytes = 0',
    '',
    `[model_providers.${MODEL_PROVIDER_ID}]`,
    'name = "Slack Bot Relay"',
    `base_url = ${tomlString(params.baseUrl)}`,
    `env_key = ${tomlString(CODEX_RELAY_TOKEN_ENV)}`,
    'wire_api = "responses"',
    'requires_openai_auth = false',
    'supports_websockets = false',
    '',
    '[shell_environment_policy]',
    'inherit = "core"',
    'ignore_default_excludes = false',
    '',
    '[shell_environment_policy.filters]',
    '"*KEY*" = "exclude"',
    '"*SECRET*" = "exclude"',
    '"*TOKEN*" = "exclude"',
    '"*PASSWORD*" = "exclude"',
    '',
    '[features]',
    'hooks = false',
    '',
    `[projects.${tomlString(params.cwd)}]`,
    'trust_level = "untrusted"',
    '',
    '[agents]',
    `enabled = ${params.subagents ? 'true' : 'false'}`,
    '',
  ];
  return lines.join('\n');
}

async function writeConfigFile(
  codexHome: string,
  content: string,
  uid: number | undefined,
  gid: number | undefined,
  useUidHelper: boolean,
): Promise<void> {
  if (useUidHelper && uid !== undefined && gid !== undefined) {
    await writeCodexConfigAsUser(codexHome, content, { uid, gid });
    return;
  }
  const resolvedHome = resolve(codexHome);
  let stat;
  try {
    stat = await lstat(resolvedHome);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Refusing to use non-directory or symlink for ${resolvedHome}`);
    }
  } else {
    await mkdir(resolvedHome, { recursive: true, mode: 0o700 });
  }
  const homeHandle = await openFile(
    resolvedHome,
    constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | constants.O_NOFOLLOW,
  );
  try {
    const homeStat = await homeHandle.stat();
    if (!homeStat.isDirectory()) {
      throw new Error(`Refusing to use non-directory or symlink for ${resolvedHome}`);
    }
  } finally {
    await homeHandle.close();
  }
  const configPath = join(resolvedHome, 'config.toml');
  const tempPath = join(
    resolvedHome,
    `.config.toml.${process.pid}.${randomUUID()}.tmp`,
  );
  let handle: FileHandle | null = null;
  try {
    handle = await openFile(
      tempPath,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    await handle.writeFile(content, 'utf8');
    await handle.sync().catch(() => {});
    await handle.chmod(0o600);
    if (uid !== undefined && gid !== undefined) {
      try {
        await handle.chown(uid, gid);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EPERM' && code !== 'EINVAL' && code !== 'ENOSYS') {
          throw error;
        }
      }
    }
    await handle.close();
    handle = null;
    await rename(tempPath, configPath);
  } catch (error) {
    try {
      await handle?.close();
    } catch {
      // Ignore close failure while cleaning up.
    }
    try {
      await unlink(tempPath);
    } catch {
      // Temp file may already have been renamed or removed.
    }
    throw error;
  }
}

async function stopProcess(
  child: RpcChildProcess,
  rpc: JsonRpcClient,
  shutdownGraceMs: number,
): Promise<void> {
  if (child.exitCode === null) {
    rpc.endInput();
    await Promise.race([rpc.waitForExit(), delay(shutdownGraceMs)]);
  }
  // Always signal the group so descendants survive neither leader exit nor EOF.
  killProcessGroup(child, 'SIGKILL');
  if (child.exitCode === null) {
    await Promise.race([rpc.waitForExit(), delay(1000)]);
  }
}

class AsyncEventQueue<T> {
  private items: T[] = [];
  private waiter: (() => void) | null = null;
  private ended = false;

  push(item: T): void {
    if (this.ended) return;
    this.items.push(item);
    this.wake();
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    this.wake();
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    while (true) {
      if (this.items.length > 0) {
        const item = this.items.shift();
        if (item !== undefined) yield item;
        continue;
      }
      if (this.ended) return;
      await new Promise<void>((resolveWait) => {
        this.waiter = resolveWait;
      });
    }
  }
}

type LaunchedProcess = {
  child: RpcChildProcess;
  rpc: JsonRpcClient;
  canonicalCwd: string;
  dispose(shutdownGraceMs: number): Promise<void>;
};

async function launchCodexProcess(
  options: ResolvedCodexOptions,
  params: {
    codexHome: string;
    cwd: string;
    uid?: number;
    gid?: number;
    provider: ModelProviderAccess;
  },
  callbacks: {
    onNotification?: (method: string, messageParams: unknown) => void;
    onRequest?: (method: string, requestParams: unknown) => unknown | Promise<unknown>;
    onExit?: (info: RpcExitInfo) => void;
  },
): Promise<LaunchedProcess> {
  const provider = validateProvider(params.provider);
  validateCodexHome(params.codexHome);
  const { uid, gid } = validateIds(params.uid, params.gid);
  if (options.isRoot && uid === undefined) {
    throw new Error('Refusing to launch Codex as root without a uid and gid');
  }
  const canonicalCwd = canonicalPath(params.cwd);
  if (!isAbsolute(params.cwd)) {
    throw new Error('cwd must be an absolute path');
  }
  const config = renderConfig({
    baseUrl: provider.baseUrl,
    cwd: canonicalCwd,
    webSearch: options.webSearch,
    subagents: options.subagents,
  });
  await writeConfigFile(
    params.codexHome,
    config,
    uid,
    gid,
    options.isRoot &&
      uid !== undefined &&
      gid !== undefined &&
      processIsRoot(),
  );
  const env = buildChildEnvironment(
    params.codexHome,
    provider.token,
    options.baseEnv,
  );
  const launch = options.launcher({
    codexPath: options.codexPath,
    uid,
    gid,
    isRoot: options.isRoot,
    cwd: canonicalCwd,
    env,
  });
  if (
    !launch ||
    typeof launch.command !== 'string' ||
    launch.command.length === 0 ||
    !Array.isArray(launch.args) ||
    typeof launch.cwd !== 'string' ||
    typeof launch.env !== 'object' ||
    launch.env === null
  ) {
    throw new Error('Invalid Codex launcher output');
  }
  const tracker = options.uidLaunchTracker;
  tracker.acquire(uid);
  let child: RpcChildProcess;
  try {
    child = options.spawnProcess(launch.command, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      detached: process.platform !== 'win32',
    });
  } catch (error) {
    await tracker.release(uid);
    throw error;
  }
  try {
    const rpc = new JsonRpcClient({
      child,
      ...(options.maxLineBytes !== undefined
        ? { maxLineBytes: options.maxLineBytes }
        : {}),
      ...(options.maxStderrBytes !== undefined
        ? { maxStderrBytes: options.maxStderrBytes }
        : {}),
      requestTimeoutMs: options.requestTimeoutMs,
      ...(callbacks.onNotification
        ? { onNotification: callbacks.onNotification }
        : {}),
      ...(callbacks.onRequest ? { onRequest: callbacks.onRequest } : {}),
      ...(callbacks.onExit ? { onExit: callbacks.onExit } : {}),
    });
    let disposal: Promise<void> | null = null;
    return {
      child,
      rpc,
      canonicalCwd,
      dispose(shutdownGraceMs: number): Promise<void> {
        if (!disposal) {
          disposal = (async () => {
            try {
              await stopProcess(child, rpc, shutdownGraceMs);
            } finally {
              await tracker.release(uid);
            }
          })();
        }
        return disposal;
      },
    };
  } catch (error) {
    killProcessGroup(child, 'SIGKILL');
    await tracker.release(uid);
    throw error;
  }
}

async function initializeRpc(rpc: JsonRpcClient): Promise<void> {
  await rpc.request('initialize', {
    clientInfo: CLIENT_INFO,
    capabilities: { experimentalApi: true, requestAttestation: false },
  });
  rpc.notify('initialized', {});
}

function toolInputSchema(tool: ToolDef): Record<string, unknown> {
  if (tool.inputJsonSchema) return tool.inputJsonSchema;
  const generated = z.toJSONSchema(tool.input, { io: 'input' }) as Record<
    string,
    unknown
  >;
  const { $schema: _ignored, ...rest } = generated;
  return rest;
}

function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join('.') : '(root)';
      return `${path}: ${issue.message}`;
    })
    .join('; ');
}

function mapCodexErrorCode(
  codexErrorInfo: unknown,
  message: string,
): 'auth' | 'rate_limit' | 'context' | 'cancelled' | 'backend' {
  let infoName: string | undefined;
  let httpStatus: number | undefined;
  if (typeof codexErrorInfo === 'string') {
    infoName = codexErrorInfo;
  } else {
    const info = asObject(codexErrorInfo);
    if (info) {
      const keys = Object.keys(info);
      if (keys.length === 1) infoName = keys[0];
      for (const value of Object.values(info)) {
        const nested = asObject(value);
        const status = nested?.httpStatusCode;
        if (typeof status === 'number') httpStatus = status;
      }
    }
  }
  if (infoName === 'unauthorized' || httpStatus === 401 || httpStatus === 403) {
    return 'auth';
  }
  if (
    infoName === 'rateLimitExceeded' ||
    infoName === 'usageLimitExceeded' ||
    infoName === 'apiKeySpendLimitExceeded' ||
    infoName === 'projectSpendLimitExceeded' ||
    infoName === 'organizationSpendLimitExceeded' ||
    infoName === 'gatewaySpendLimitExceeded' ||
    infoName === 'serverOverloaded' ||
    infoName === 'flexUnavailable' ||
    httpStatus === 429
  ) {
    return 'rate_limit';
  }
  if (infoName === 'contextWindowExceeded' || infoName === 'sessionBudgetExceeded') {
    return 'context';
  }
  if (infoName === 'cancelled' || infoName === 'interrupted') return 'cancelled';
  if (infoName === undefined) {
    const lower = message.toLowerCase();
    if (/unauthori[sz]ed|invalid api key|status 401|status 403/.test(lower)) {
      return 'auth';
    }
    if (/rate limit|too many requests|status 429|usage limit/.test(lower)) {
      return 'rate_limit';
    }
    if (/context (window|length)|too many tokens/.test(lower)) return 'context';
  }
  return 'backend';
}

function isMissingThreadError(error: unknown): boolean {
  if (!(error instanceof RpcError)) return false;
  const message = error.message.toLowerCase();
  if (message.includes('thread') || message.includes('rollout')) {
    return /not found|does not exist|unknown|missing|no such/.test(message);
  }
  if (message.includes('session')) {
    return /not found|does not exist|unknown|missing|no such/.test(message);
  }
  return false;
}

function declinedServerRequest(method: string): unknown | undefined {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { decision: 'decline' };
    case 'item/permissions/requestApproval':
      return { permissions: {}, scope: 'turn' };
    case 'item/tool/requestUserInput':
      return { answers: {} };
    case 'mcpServer/elicitation/request':
      return { action: 'decline', content: null, _meta: null };
    case 'execCommandApproval':
    case 'applyPatchApproval':
      return {
        decision: {
          denied: { rejection: 'Interactive approvals are not supported' },
        },
      };
    default:
      return undefined;
  }
}

function declineOnlyRequestHandler(method: string): unknown {
  const decline = declinedServerRequest(method);
  if (decline !== undefined) return decline;
  throw new RpcError(`Unsupported server request: ${method}`, -32601);
}

type UsageState = {
  input: number;
  cached: number;
  output: number;
  totalAll: number;
};

async function* runCodex(
  options: ResolvedCodexOptions,
  req: RunRequest,
  signal: AbortSignal,
): AsyncGenerator<AgentEvent> {
  const events = new AsyncEventQueue<AgentEvent>();
  let finished = false;
  let cancelled = false;
  let child: RpcChildProcess | null = null;
  let rpc: JsonRpcClient | null = null;
  let mainThreadId: string | null = null;
  let activeTurnId: string | null = null;
  let lastAgentText: string | null = null;
  let finalAnswerText: string | null = null;
  let streamedText = '';
  let abortKillPromise: Promise<void> | null = null;
  let launchedProcess: LaunchedProcess | null = null;
  const startedToolIds = new Set<string>();
  const threadParents = new Map<string, string>();
  const childThreadParentCall = new Map<string, string>();
  const usageByThread = new Map<string, UsageState>();
  const runUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };

  const emit = (event: AgentEvent): void => {
    events.push(event);
  };
  const finishStream = (): void => {
    if (finished) return;
    finished = true;
    events.end();
  };
  const emitError = (
    code: 'auth' | 'rate_limit' | 'context' | 'cancelled' | 'backend',
    message: string,
  ): void => {
    if (finished) return;
    emit({ type: 'error', code, message: truncate(message, 1000) });
    finishStream();
  };

  const parentIdForThread = (threadId: string | undefined): string | undefined => {
    if (!threadId) return undefined;
    if (threadId === mainThreadId) return undefined;
    return (
      childThreadParentCall.get(threadId) ??
      threadParents.get(threadId) ??
      undefined
    );
  };

  const emitToolStart = (
    id: string,
    name: string,
    label: string,
    parentId: string | undefined,
  ): void => {
    if (id.length === 0 || startedToolIds.has(id)) return;
    startedToolIds.add(id);
    const event: AgentEvent = {
      type: 'tool_start',
      id,
      name: truncate(name, 120),
      label: truncate(label.length > 0 ? label : name, 200),
    };
    if (parentId) event.parentId = parentId;
    emit(event);
  };

  const emitToolEnd = (id: string, ok: boolean, detail?: string): void => {
    if (id.length === 0) return;
    const event: AgentEvent = { type: 'tool_end', id, ok };
    if (detail !== undefined && detail.length > 0) {
      event.detail = truncate(detail, 300);
    }
    emit(event);
  };

  const isMainThread = (threadId: string | undefined): boolean =>
    threadId !== undefined && mainThreadId !== null && threadId === mainThreadId;

  const isMainTurn = (
    threadId: string | undefined,
    turnId: string | undefined,
  ): boolean => {
    if (!isMainThread(threadId)) return false;
    if (activeTurnId !== null && turnId !== undefined && turnId !== activeTurnId) {
      return false;
    }
    return true;
  };

  const describeItem = (
    item: Record<string, unknown>,
    threadId: string | undefined,
  ): { id: string; name: string; label: string; parentId?: string } | null => {
    const id = stringField(item, 'id');
    const type = stringField(item, 'type');
    if (!id || !type) return null;
    const parentId = parentIdForThread(threadId);
    switch (type) {
      case 'commandExecution':
        return {
          id,
          name: 'command',
          label: stringField(item, 'command') ?? 'command',
          parentId,
        };
      case 'fileChange': {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const paths: string[] = [];
        for (const change of changes) {
          const path = stringField(asObject(change), 'path');
          if (path) paths.push(path);
        }
        return {
          id,
          name: 'fileChange',
          label: paths.length > 0 ? paths.join(', ') : 'file changes',
          parentId,
        };
      }
      case 'mcpToolCall': {
        const tool = stringField(item, 'tool') ?? 'mcp';
        const server = stringField(item, 'server');
        return {
          id,
          name: tool,
          label: server ? `${server}/${tool}` : tool,
          parentId,
        };
      }
      case 'webSearch':
        return {
          id,
          name: 'webSearch',
          label: stringField(item, 'query') ?? 'web search',
          parentId,
        };
      case 'collabAgentToolCall': {
        const tool = stringField(item, 'tool') ?? 'subagent';
        return {
          id,
          name: tool,
          label: stringField(item, 'prompt') ?? tool,
          parentId,
        };
      }
      case 'subAgentActivity': {
        const agentThreadId = stringField(item, 'agentThreadId');
        return {
          id,
          name: 'subagent',
          label:
            stringField(item, 'agentPath') ?? agentThreadId ?? 'subagent',
          parentId:
            parentId ??
            (agentThreadId
              ? childThreadParentCall.get(agentThreadId)
              : undefined),
        };
      }
      default:
        return null;
    }
  };

  const describeCompletion = (
    item: Record<string, unknown>,
  ): { ok: boolean; detail?: string } | null => {
    const type = stringField(item, 'type');
    switch (type) {
      case 'commandExecution': {
        const status = stringField(item, 'status') ?? '';
        const exitCode = item.exitCode;
        return {
          ok: status === 'completed',
          detail:
            typeof exitCode === 'number'
              ? `${status} (exit ${exitCode})`
              : status,
        };
      }
      case 'fileChange':
      case 'collabAgentToolCall': {
        const status = stringField(item, 'status') ?? '';
        return { ok: status === 'completed', detail: status };
      }
      case 'mcpToolCall': {
        const status = stringField(item, 'status') ?? '';
        const errorMessage = stringField(asObject(item.error), 'message');
        return { ok: status === 'completed', detail: errorMessage ?? status };
      }
      case 'webSearch':
        return { ok: true, detail: stringField(item, 'query') };
      case 'subAgentActivity': {
        const kind = stringField(item, 'kind') ?? '';
        return { ok: kind === 'completed', detail: kind };
      }
      default:
        return null;
    }
  };

  const handleTokenUsage = (params: Record<string, unknown>): void => {
    const threadId = stringField(params, 'threadId');
    const tokenUsage = asObject(params.tokenUsage);
    const total = asObject(tokenUsage?.total);
    if (!threadId || !total) return;
    const totalInput = numberField(total, 'inputTokens');
    const totalCached = numberField(total, 'cachedInputTokens');
    const totalOutput = numberField(total, 'outputTokens');
    const totalAll = numberField(total, 'totalTokens');
    const previous = usageByThread.get(threadId);
    let deltaInput = 0;
    let deltaCached = 0;
    let deltaOutput = 0;
    if (!previous) {
      const last = asObject(tokenUsage?.last) ?? total;
      deltaInput = numberField(last, 'inputTokens');
      deltaCached = numberField(last, 'cachedInputTokens');
      deltaOutput = numberField(last, 'outputTokens');
    } else if (
      totalAll >= previous.totalAll &&
      totalInput >= previous.input &&
      totalOutput >= previous.output
    ) {
      deltaInput = totalInput - previous.input;
      deltaCached = Math.max(0, totalCached - previous.cached);
      deltaOutput = totalOutput - previous.output;
    } else {
      const last = asObject(tokenUsage?.last) ?? total;
      deltaInput = numberField(last, 'inputTokens');
      deltaCached = numberField(last, 'cachedInputTokens');
      deltaOutput = numberField(last, 'outputTokens');
    }
    usageByThread.set(threadId, {
      input: totalInput,
      cached: totalCached,
      output: totalOutput,
      totalAll,
    });
    if (deltaInput === 0 && deltaCached === 0 && deltaOutput === 0) return;
    runUsage.inputTokens += deltaInput;
    runUsage.cachedInputTokens += deltaCached;
    runUsage.outputTokens += deltaOutput;
    emit({
      type: 'usage',
      inputTokens: runUsage.inputTokens,
      cachedInputTokens: runUsage.cachedInputTokens,
      outputTokens: runUsage.outputTokens,
    });
  };

  const handleItem = (
    item: Record<string, unknown>,
    threadId: string | undefined,
    lifecycle: 'started' | 'completed',
  ): void => {
    const type = stringField(item, 'type');
    if (type === 'collabAgentToolCall') {
      const id = stringField(item, 'id');
      const receivers = Array.isArray(item.receiverThreadIds)
        ? item.receiverThreadIds
        : [];
      if (id) {
        for (const receiver of receivers) {
          if (typeof receiver === 'string') {
            childThreadParentCall.set(receiver, id);
          }
        }
      }
    }
    if (type === 'agentMessage') {
      if (
        lifecycle === 'completed' &&
        isMainTurn(threadId, stringField(item, 'turnId'))
      ) {
        const text = stringField(item, 'text') ?? '';
        const phase = stringField(item, 'phase') ?? null;
        lastAgentText = text;
        if (
          phase === 'final_answer' ||
          phase === 'partial_answer' ||
          (phase === null && finalAnswerText === null)
        ) {
          finalAnswerText = text;
        }
      }
      return;
    }
    const descriptor = describeItem(item, threadId);
    if (!descriptor) return;
    if (lifecycle === 'started') {
      emitToolStart(
        descriptor.id,
        descriptor.name,
        descriptor.label,
        descriptor.parentId,
      );
      return;
    }
    const completion = describeCompletion(item);
    if (!completion) return;
    emitToolStart(
      descriptor.id,
      descriptor.name,
      descriptor.label,
      descriptor.parentId,
    );
    emitToolEnd(descriptor.id, completion.ok, completion.detail);
  };

  const handleNotification = (method: string, rawParams: unknown): void => {
    if (finished) return;
    const params = asObject(rawParams) ?? {};
    const threadId = stringField(params, 'threadId');
    switch (method) {
      case 'item/agentMessage/delta': {
        const delta = stringField(params, 'delta');
        if (
          delta &&
          isMainTurn(threadId, stringField(params, 'turnId'))
        ) {
          streamedText += delta;
          emit({ type: 'text_delta', text: delta });
        }
        return;
      }
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        const delta = stringField(params, 'delta');
        if (
          delta &&
          isMainTurn(threadId, stringField(params, 'turnId'))
        ) {
          emit({ type: 'reasoning', text: delta });
        }
        return;
      }
      case 'item/started': {
        const item = asObject(params.item);
        if (item) handleItem(item, threadId, 'started');
        return;
      }
      case 'item/completed': {
        const item = asObject(params.item);
        if (item) handleItem(item, threadId, 'completed');
        return;
      }
      case 'turn/plan/updated': {
        if (!isMainThread(threadId)) return;
        const stepsRaw = Array.isArray(params.plan) ? params.plan : [];
        const steps: PlanStep[] = [];
        for (const rawStep of stepsRaw) {
          const step = asObject(rawStep);
          const text = stringField(step, 'step');
          if (!text) continue;
          const status = stringField(step, 'status');
          steps.push({
            text,
            status:
              status === 'completed'
                ? 'done'
                : status === 'inProgress'
                  ? 'active'
                  : 'pending',
          });
        }
        emit({ type: 'plan', steps });
        return;
      }
      case 'thread/tokenUsage/updated': {
        handleTokenUsage(params);
        return;
      }
      case 'thread/started': {
        const thread = asObject(params.thread);
        const id = stringField(thread, 'id');
        const parent = stringField(thread, 'parentThreadId');
        if (id && parent) threadParents.set(id, parent);
        return;
      }
      case 'warning': {
        const message = stringField(params, 'message');
        if (message && (threadId === undefined || isMainThread(threadId))) {
          emit({ type: 'status', text: truncate(message, 500) });
        }
        return;
      }
      case 'error': {
        const error = asObject(params.error);
        const message = stringField(error, 'message') ?? 'Codex error';
        const willRetry = params.willRetry === true;
        if (threadId !== undefined && mainThreadId !== null && threadId !== mainThreadId) {
          return;
        }
        if (willRetry) {
          emit({ type: 'status', text: truncate(`Retrying: ${message}`, 500) });
          return;
        }
        emitError(mapCodexErrorCode(error?.codexErrorInfo, message), message);
        return;
      }
      case 'turn/completed': {
        if (mainThreadId !== null && threadId !== mainThreadId) return;
        if (threadId !== undefined && mainThreadId === null) return;
        const turn = asObject(params.turn);
        const id = stringField(turn, 'id');
        if (activeTurnId !== null && id !== undefined && id !== activeTurnId) {
          return;
        }
        if (activeTurnId === null && id !== undefined) activeTurnId = id;
        const status = stringField(turn, 'status');
        if (status === 'completed') {
          const finalText =
            finalAnswerText ?? lastAgentText ?? streamedText;
          if (finished) return;
          emit({ type: 'done', finalText });
          finishStream();
        } else if (status === 'failed') {
          const error = asObject(turn?.error);
          const message = stringField(error, 'message') ?? 'Codex turn failed';
          if (cancelled) return;
          emitError(mapCodexErrorCode(error?.codexErrorInfo, message), message);
        } else if (status === 'interrupted') {
          if (cancelled) return;
          emitError('cancelled', 'Turn was interrupted');
        }
        return;
      }
      default:
        return;
    }
  };

  const toolsByName = new Map<string, ToolDef>();
  for (const tool of req.tools) toolsByName.set(tool.name, tool);

  const toolSignal = (): AbortSignal => {
    const base = req.ctx.signal;
    if (base === signal) return signal;
    try {
      return AbortSignal.any([signal, base]);
    } catch {
      return signal;
    }
  };

  const failedToolResult = (
    id: string,
    toolName: string,
    parentId: string | undefined,
    message: string,
  ): unknown => {
    emitToolStart(id, toolName, toolName, parentId);
    emitToolEnd(id, false, message);
    return {
      contentItems: [
        { type: 'inputText', text: truncate(message, options.maxToolResultChars) },
      ],
      success: false,
    };
  };

  const handleDynamicToolCall = async (rawParams: unknown): Promise<unknown> => {
    const params = asObject(rawParams) ?? {};
    const toolName = stringField(params, 'tool');
    const callId = stringField(params, 'callId') ?? '';
    const threadId = stringField(params, 'threadId');
    const parentId = parentIdForThread(threadId);
    const id = callId.length > 0 ? callId : `tool-${randomUUID()}`;
    if (!toolName) {
      return failedToolResult(id, 'unknown', parentId, 'Invalid tool call');
    }
    const tool = toolsByName.get(toolName);
    if (!tool) {
      return failedToolResult(
        id,
        toolName,
        parentId,
        `Unknown tool: ${toolName}`,
      );
    }
    emitToolStart(id, tool.name, tool.name, parentId);
    const parsed = tool.input.safeParse(params.arguments ?? {});
    if (!parsed.success) {
      const detail = `Invalid arguments: ${formatZodError(parsed.error)}`;
      emitToolEnd(id, false, detail);
      return {
        contentItems: [
          {
            type: 'inputText',
            text: truncate(detail, options.maxToolResultChars),
          },
        ],
        success: false,
      };
    }
    if (signal.aborted) {
      emitToolEnd(id, false, 'cancelled');
      return {
        contentItems: [{ type: 'inputText', text: 'Tool call cancelled.' }],
        success: false,
      };
    }
    const ctx: ToolContext = { ...req.ctx, signal: toolSignal() };
    let result: ToolResult;
    try {
      result = await tool.run(parsed.data as Record<string, unknown>, ctx);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      emitToolEnd(id, false, message);
      return {
        contentItems: [
          {
            type: 'inputText',
            text: truncate(
              `Tool error: ${message}`,
              options.maxToolResultChars,
            ),
          },
        ],
        success: false,
      };
    }
    if (signal.aborted) {
      emitToolEnd(id, false, 'cancelled');
      return {
        contentItems: [{ type: 'inputText', text: 'Tool call cancelled.' }],
        success: false,
      };
    }
    const ok = result.isError !== true;
    const text = truncate(
      typeof result.text === 'string' ? result.text : String(result.text),
      options.maxToolResultChars,
    );
    emitToolEnd(id, ok, ok ? undefined : text);
    return {
      contentItems: [{ type: 'inputText', text: text.length > 0 ? text : '(empty result)' }],
      success: ok,
    };
  };

  const handleServerRequest = async (
    method: string,
    rawParams: unknown,
  ): Promise<unknown> => {
    if (method === 'item/tool/call') {
      return handleDynamicToolCall(rawParams);
    }
    const decline = declinedServerRequest(method);
    if (decline !== undefined) return decline;
    throw new RpcError(`Unsupported server request: ${method}`, -32601);
  };

  const onExit = (info: RpcExitInfo): void => {
    if (finished || cancelled) return;
    const parts = ['Codex process exited unexpectedly'];
    if (info.error) {
      parts.push(info.error.message);
    } else if (info.signal) {
      parts.push(`signal ${info.signal}`);
    } else if (info.code !== null) {
      parts.push(`exit code ${info.code}`);
    }
    const stderr = info.stderr.trim();
    if (stderr.length > 0) parts.push(stderr);
    emitError('backend', parts.join(': '));
  };

  const onAbort = (): void => {
    if (finished || cancelled) return;
    cancelled = true;
    if (rpc && mainThreadId && !rpc.isClosed) {
      try {
        void rpc
          .request(
            'turn/interrupt',
            {
              threadId: mainThreadId,
              ...(activeTurnId ? { turnId: activeTurnId } : {}),
            },
            { timeoutMs: Math.min(1000, options.requestTimeoutMs || 1000) },
          )
          .catch(() => {});
      } catch {
        // Process already gone.
      }
    }
    emit({ type: 'error', code: 'cancelled', message: 'Run cancelled' });
    finishStream();
    if (child && !abortKillPromise) {
      const target = child;
      const rpcRef = rpc;
      abortKillPromise = new Promise<void>((resolveKill) => {
        const timer = setTimeout(async () => {
          killProcessGroup(target, 'SIGKILL');
          if (rpcRef) {
            await Promise.race([rpcRef.waitForExit(), delay(500)]);
          }
          resolveKill();
        }, options.abortGraceMs);
        timer.unref?.();
      });
    }
  };

  try {
    if (signal.aborted) {
      cancelled = true;
      emit({ type: 'error', code: 'cancelled', message: 'Run cancelled' });
      finishStream();
    } else {
      if (!isAbsolute(req.cwd)) throw new Error('cwd must be an absolute path');
      for (const image of req.images) {
        if (!isAbsolute(image)) {
          throw new Error('Image paths must be absolute');
        }
      }
      const rawSkillDirs =
        typeof options.skillDirectories === 'function'
          ? await options.skillDirectories({
              userId: req.ctx.userId,
              cwd: req.cwd,
              codexHome: req.codexHome,
            })
          : options.skillDirectories ?? [];
      const skillDirs: string[] = [];
      for (const dir of rawSkillDirs) {
        if (typeof dir !== 'string' || !isAbsolute(dir)) {
          throw new Error('Skill directories must be absolute paths');
        }
        if (!skillDirs.includes(dir)) skillDirs.push(dir);
      }
      const dynamicTools = req.tools.map((tool) => ({
        type: 'function' as const,
        name: tool.name,
        description: tool.description,
        inputSchema: toolInputSchema(tool),
      }));
      const launched = await launchCodexProcess(
        options,
        {
          codexHome: req.codexHome,
          cwd: req.cwd,
          ...(req.uid !== undefined ? { uid: req.uid } : {}),
          ...(req.gid !== undefined ? { gid: req.gid } : {}),
          provider: req.provider,
        },
        {
          onNotification: handleNotification,
          onRequest: handleServerRequest,
          onExit,
        },
      );
      launchedProcess = launched;
      child = launched.child;
      rpc = launched.rpc;
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();

      if (!finished) {
        await initializeRpc(rpc);
        if (skillDirs.length > 0 && !finished) {
          await rpc.request('skills/extraRoots/set', {
            extraRoots: skillDirs,
          });
        }
      }

      const sandbox = options.containerUidIsBoundary
        ? 'danger-full-access'
        : 'workspace-write';
      const commonThreadParams: Record<string, unknown> = {
        cwd: launched.canonicalCwd,
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandbox,
        developerInstructions: req.instructions,
        ...(req.model ? { model: req.model } : {}),
      };

      if (!finished && rpc) {
        let threadId: string | null = null;
        if (req.resume) {
          try {
            const result = req.fork
              ? await rpc.request('thread/fork', {
                  threadId: req.resume,
                  ...commonThreadParams,
                  excludeTurns: true,
                })
              : await rpc.request('thread/resume', {
                  threadId: req.resume,
                  ...commonThreadParams,
                  excludeTurns: true,
                });
            threadId = threadResponseSchema.parse(result).thread.id;
          } catch (error) {
            if (finished || cancelled || !isMissingThreadError(error)) throw error;
            threadId = null;
          }
        }
        if (!threadId && !finished) {
          const result = await rpc.request('thread/start', {
            ...commonThreadParams,
            dynamicTools,
          });
          threadId = threadResponseSchema.parse(result).thread.id;
        }
        if (threadId && !finished) {
          mainThreadId = threadId;
          emit({ type: 'session', sessionId: threadId });
          if (rpc) {
            const input: Record<string, unknown>[] = [];
            if (req.prompt.length > 0) {
              input.push({ type: 'text', text: req.prompt, text_elements: [] });
            }
            for (const image of req.images) {
              input.push({ type: 'localImage', path: image });
            }
            if (input.length === 0) {
              input.push({ type: 'text', text: '', text_elements: [] });
            }
            const turnResult = await rpc.request('turn/start', {
              threadId,
              input,
              approvalPolicy: 'on-request',
              approvalsReviewer: 'user',
              ...(req.model ? { model: req.model } : {}),
              ...(req.effort ? { effort: req.effort } : {}),
            });
            if (!finished) {
              activeTurnId = turnStartResponseSchema.parse(turnResult).turn.id;
            }
          }
        }
      }
    }
  } catch (error) {
    if (!finished && !cancelled) {
      if (error instanceof RpcTimeoutError) {
        emitError('backend', error.message);
      } else if (error instanceof RpcClosedError) {
        emitError('backend', error.message);
      } else if (error instanceof RpcError) {
        emitError(mapCodexErrorCode(undefined, error.message), error.message);
      } else {
        const message = error instanceof Error ? error.message : String(error);
        emitError(mapCodexErrorCode(undefined, message), message);
      }
    }
  }

  try {
    for await (const event of events) {
      yield event;
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (abortKillPromise) await abortKillPromise;
    if (launchedProcess) {
      await launchedProcess.dispose(options.shutdownGraceMs);
    }
  }
}

async function listCodexModels(
  options: ResolvedCodexOptions,
  req: ListModelsRequest,
): Promise<ModelInfo[]> {
  validateProvider(req.provider);
  validateCodexHome(req.codexHome);
  const cwd = canonicalPath(req.codexHome);
  const launched = await launchCodexProcess(
    options,
    {
      codexHome: req.codexHome,
      cwd,
      ...(req.uid !== undefined ? { uid: req.uid } : {}),
      ...(req.gid !== undefined ? { gid: req.gid } : {}),
      provider: req.provider,
    },
    {
      onRequest: (method) => declineOnlyRequestHandler(method),
    },
  );
  try {
    await initializeRpc(launched.rpc);
    const models: ModelInfo[] = [];
    let cursor: string | null | undefined;
    for (let page = 0; page < 20; page += 1) {
      const result = await launched.rpc.request('model/list', {
        limit: 100,
        includeHidden: false,
        ...(cursor ? { cursor } : {}),
      });
      const parsed = modelListResponseSchema.parse(result);
      for (const model of parsed.data) {
        const id = model.id ?? model.model;
        if (!id) continue;
        const efforts: Effort[] = [];
        for (const option of model.supportedReasoningEfforts ?? []) {
          const effort = option.reasoningEffort as Effort;
          if (ALLOWED_EFFORTS.includes(effort) && !efforts.includes(effort)) {
            efforts.push(effort);
          }
        }
        models.push({
          id,
          label: model.displayName && model.displayName.length > 0 ? model.displayName : id,
          efforts,
          isDefault: model.isDefault === true,
        });
      }
      cursor = parsed.nextCursor ?? null;
      if (!cursor) break;
    }
    return models;
  } finally {
    await launched.dispose(options.shutdownGraceMs);
  }
}

async function classifyCodex(
  options: ResolvedCodexOptions,
  req: ClassifyRequest,
): Promise<string> {
  validateProvider(req.provider);
  validateCodexHome(req.codexHome);
  const cwd = canonicalPath(req.codexHome);

  let settled = false;
  let resolved = false;
  let lastAgentText: string | null = null;
  let finalAnswerText: string | null = null;
  let streamedText = '';
  let mainThreadId: string | null = null;
  let activeTurnId: string | null = null;
  let child: RpcChildProcess | null = null;
  let rpc: JsonRpcClient | null = null;
  let launchedProcess: LaunchedProcess | null = null;
  const outcome = Promise.withResolvers<string>();
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

  const succeed = (value: string): void => {
    if (settled) return;
    settled = true;
    resolved = true;
    outcome.resolve(value.trim());
  };
  const fail = (error: Error): void => {
    if (settled) return;
    settled = true;
    outcome.reject(error);
  };
  const onExit = (info: RpcExitInfo): void => {
    if (settled) return;
    const detail = info.error
      ? info.error.message
      : info.signal
        ? `signal ${info.signal}`
        : `exit code ${info.code ?? 'unknown'}`;
    fail(new Error(`Codex process exited during classification: ${detail}`));
  };
  const onNotification = (method: string, rawParams: unknown): void => {
    if (settled) return;
    const params = asObject(rawParams) ?? {};
    const threadId = stringField(params, 'threadId');
    const turnId = stringField(params, 'turnId');
    const isMain =
      mainThreadId !== null &&
      threadId === mainThreadId &&
      (activeTurnId === null || turnId === undefined || turnId === activeTurnId);
    switch (method) {
      case 'item/agentMessage/delta': {
        if (isMain) {
          const delta = stringField(params, 'delta');
          if (delta) streamedText += delta;
        }
        return;
      }
      case 'item/completed': {
        if (!isMain) return;
        const item = asObject(params.item);
        if (stringField(item, 'type') !== 'agentMessage') return;
        const text = stringField(item, 'text') ?? '';
        const phase = stringField(item, 'phase') ?? null;
        lastAgentText = text;
        if (
          phase === 'final_answer' ||
          phase === 'partial_answer' ||
          (phase === null && finalAnswerText === null)
        ) {
          finalAnswerText = text;
        }
        return;
      }
      case 'error': {
        const error = asObject(params.error);
        const message = stringField(error, 'message') ?? 'Codex error';
        if (params.willRetry === true) return;
        if (threadId !== undefined && mainThreadId !== null && threadId !== mainThreadId) {
          return;
        }
        fail(new Error(message));
        return;
      }
      case 'turn/completed': {
        if (mainThreadId !== null && threadId !== mainThreadId) return;
        const turn = asObject(params.turn);
        const id = stringField(turn, 'id');
        if (activeTurnId !== null && id !== undefined && id !== activeTurnId) {
          return;
        }
        const status = stringField(turn, 'status');
        if (status === 'completed') {
          succeed(finalAnswerText ?? lastAgentText ?? streamedText);
        } else if (status === 'failed') {
          const error = asObject(turn?.error);
          fail(new Error(stringField(error, 'message') ?? 'Classification failed'));
        } else if (status === 'interrupted') {
          fail(new Error('Classification was interrupted'));
        }
        return;
      }
      default:
        return;
    }
  };

  try {
    const launched = await launchCodexProcess(
      options,
      {
        codexHome: req.codexHome,
        cwd,
        ...(req.uid !== undefined ? { uid: req.uid } : {}),
        ...(req.gid !== undefined ? { gid: req.gid } : {}),
        provider: req.provider,
      },
      {
        onNotification,
        onRequest: (method) => declineOnlyRequestHandler(method),
        onExit,
      },
    );
    launchedProcess = launched;
    child = launched.child;
    rpc = launched.rpc;
    timeoutTimer = setTimeout(() => {
      if (settled) return;
      if (child) killProcessGroup(child, 'SIGKILL');
      fail(new Error('Classification timed out'));
    }, options.classifyTimeoutMs);
    timeoutTimer.unref?.();

    await initializeRpc(rpc);
    const startResult = await rpc.request('thread/start', {
      cwd,
      model: options.classifyModel,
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
    const threadId = threadResponseSchema.parse(startResult).thread.id;
    mainThreadId = threadId;
    const turnResult = await rpc.request('turn/start', {
      threadId,
      model: options.classifyModel,
      effort: 'low',
      summary: 'none',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      input: [{ type: 'text', text: req.text, text_elements: [] }],
    });
    activeTurnId = turnStartResponseSchema.parse(turnResult).turn.id;
    return await outcome.promise;
  } finally {
    clearTimeout(timeoutTimer);
    if (launchedProcess) {
      if (settled && !resolved && launchedProcess.child.exitCode === null) {
        killProcessGroup(launchedProcess.child, 'SIGKILL');
      }
      await launchedProcess.dispose(options.shutdownGraceMs);
    }
  }
}

export function createCodexBackend(
  options: CodexBackendOptions = {},
): AgentBackend {
  const isRoot = options.isRoot ?? processIsRoot();
  const resolved: ResolvedCodexOptions = {
    codexPath: options.codexPath ?? 'codex',
    launcher: options.launcher ?? defaultCodexLauncher,
    spawnProcess: options.spawnProcess ?? defaultSpawnProcess,
    baseEnv: options.baseEnv ?? process.env,
    requestTimeoutMs: options.requestTimeoutMs ?? 30_000,
    shutdownGraceMs: options.shutdownGraceMs ?? 500,
    abortGraceMs: options.abortGraceMs ?? 500,
    classifyModel: options.classifyModel ?? DEFAULT_CLASSIFY_MODEL,
    classifyTimeoutMs: options.classifyTimeoutMs ?? 30_000,
    maxToolResultChars:
      options.maxToolResultChars ?? DEFAULT_MAX_TOOL_RESULT_CHARS,
    ...(options.maxLineBytes !== undefined
      ? { maxLineBytes: options.maxLineBytes }
      : {}),
    ...(options.maxStderrBytes !== undefined
      ? { maxStderrBytes: options.maxStderrBytes }
      : {}),
    containerUidIsBoundary: options.containerUidIsBoundary === true,
    webSearch: options.webSearch ?? 'cached',
    subagents: options.subagents !== false,
    ...(options.skillDirectories !== undefined
      ? { skillDirectories: options.skillDirectories }
      : {}),
    isRoot,
    uidLaunchTracker: createUidLaunchTracker({
      isRoot,
      listProcesses: options.listProcesses ?? (() => listProcProcesses()),
      killProcess:
        options.killProcess ??
        ((pid: number, signal: NodeJS.Signals | number) => {
          process.kill(pid, signal);
        }),
    }),
  };
  return {
    run(req: RunRequest, signal: AbortSignal): AsyncIterable<AgentEvent> {
      return runCodex(resolved, req, signal);
    },
    listModels(req: ListModelsRequest): Promise<ModelInfo[]> {
      return listCodexModels(resolved, req);
    },
    classify(req: ClassifyRequest): Promise<string> {
      return classifyCodex(resolved, req);
    },
  };
}

