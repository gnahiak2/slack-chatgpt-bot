import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { EncryptionKey } from './crypto';
import type { ModelPrice, PriceTable } from './usage';

export type Config = {
  slackBotToken: string;
  slackSigningSecret: string;
  /** Encryption keys in priority order; the first entry is the active key. */
  encryptionKeys: EncryptionKey[];
  port: number;
  dataDir: string;
  workspacesDir: string;
  agentStateDir: string;
  /** Empty when no allowlist is configured. */
  allowedSlackUserIds: string[];
  /** Slack users allowed to use Sign in with ChatGPT; unset means feature off. */
  chatGptLoginUsers?: 'all' | string[];
  defaultModel?: string;
  maxConcurrentRuns: number;
  maxRunsPerUser: number;
  runTimeoutMs: number;
  /** Slack account OAuth is off unless all three values are set. */
  slackClientId?: string;
  slackClientSecret?: string;
  slackOAuthRedirectUrl?: string;
  /** Allows danger-full-access in the Codex child when the container uid is the boundary. */
  containerUidBoundary: boolean;
  /** USD prices per model; empty means costs are unknown. */
  modelPrices: PriceTable;
};

export class ConfigError extends Error {
  constructor(variable: string, problem: string) {
    super(`${variable}: ${problem}`);
    this.name = 'ConfigError';
  }
}

type Env = Record<string, string | undefined>;

const KEY_ENTRY_PATTERN = /^([A-Za-z0-9_-]+):([0-9a-fA-F]{64})$/;
const USER_ID_PATTERN = /^[A-Za-z0-9]+$/;
const SLACK_USER_ID_PATTERN = /^[A-Z][A-Z0-9]+$/;

const modelPriceSchema = z
  .object({
    inputPerMillionUsd: z.number().finite().nonnegative(),
    cachedInputPerMillionUsd: z.number().finite().nonnegative().optional(),
    outputPerMillionUsd: z.number().finite().nonnegative(),
  })
  .strict();
const modelPricesSchema = z.record(z.string(), modelPriceSchema);

/**
 * Resolve a value from `NAME` or `NAME_FILE`. When `NAME_FILE` is set it takes
 * precedence and its trimmed contents are used. Empty values count as unset.
 * Errors never include the value, only the variable name.
 */
function readValue(env: Env, name: string): string | undefined {
  const fileVar = `${name}_FILE`;
  const filePath = env[fileVar]?.trim();
  if (filePath) {
    let content: string;
    try {
      content = readFileSync(filePath, 'utf8');
    } catch {
      throw new ConfigError(fileVar, 'file could not be read');
    }
    const value = content.trim();
    return value.length > 0 ? value : undefined;
  }
  const direct = env[name]?.trim();
  return direct && direct.length > 0 ? direct : undefined;
}

function required(env: Env, name: string): string {
  const value = readValue(env, name);
  if (value === undefined) {
    throw new ConfigError(name, `is required; set ${name} or ${name}_FILE`);
  }
  return value;
}

function parseInteger(
  env: Env,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = readValue(env, name);
  if (raw === undefined) return fallback;
  const schema = z
    .string()
    .regex(/^\d+$/)
    .transform((value) => Number(value))
    .pipe(z.number().int().min(min).max(max));
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new ConfigError(name, `must be an integer between ${min} and ${max}`);
  }
  return result.data;
}

function parseEncryptionKeys(env: Env): EncryptionKey[] {
  const raw = required(env, 'ENCRYPTION_KEYS');
  const entries = raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const result = z.array(z.string().regex(KEY_ENTRY_PATTERN)).min(1).safeParse(entries);
  if (!result.success) {
    throw new ConfigError(
      'ENCRYPTION_KEYS',
      'must be a comma-separated list of id:64hex entries',
    );
  }
  const keys: EncryptionKey[] = [];
  const seen = new Set<string>();
  for (const entry of result.data) {
    const match = KEY_ENTRY_PATTERN.exec(entry);
    if (!match) {
      throw new ConfigError('ENCRYPTION_KEYS', 'must be a comma-separated list of id:64hex entries');
    }
    const id = match[1] as string;
    const hex = match[2] as string;
    if (seen.has(id)) {
      throw new ConfigError('ENCRYPTION_KEYS', 'contains duplicate key ids');
    }
    seen.add(id);
    keys.push({ id, key: Buffer.from(hex, 'hex') });
  }
  return keys;
}

function parseBoolean(env: Env, name: string, fallback: boolean): boolean {
  const raw = readValue(env, name);
  if (raw === undefined) return fallback;
  const normalized = raw.toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off') {
    return false;
  }
  throw new ConfigError(name, 'must be true or false');
}

function parseModelPrices(env: Env): PriceTable {
  const raw = readValue(env, 'MODEL_PRICES');
  if (raw === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigError('MODEL_PRICES', 'must be a JSON object of model prices');
  }
  const result = modelPricesSchema.safeParse(parsed);
  if (!result.success) {
    throw new ConfigError(
      'MODEL_PRICES',
      'must map model names to {inputPerMillionUsd, cachedInputPerMillionUsd?, outputPerMillionUsd}',
    );
  }
  const table: Record<string, ModelPrice> = {};
  for (const [model, price] of Object.entries(result.data)) {
    if (model.trim().length === 0) {
      throw new ConfigError('MODEL_PRICES', 'model names must not be empty');
    }
    table[model] = {
      inputPerMillionUsd: price.inputPerMillionUsd,
      cachedInputPerMillionUsd: price.cachedInputPerMillionUsd ?? price.inputPerMillionUsd,
      outputPerMillionUsd: price.outputPerMillionUsd,
    };
  }
  return table;
}

type SlackOAuthConfig = {
  slackClientId?: string;
  slackClientSecret?: string;
  slackOAuthRedirectUrl?: string;
};

function parseSlackOAuth(env: Env): SlackOAuthConfig {
  const clientId = readValue(env, 'SLACK_CLIENT_ID');
  const clientSecret = readValue(env, 'SLACK_CLIENT_SECRET');
  const redirectUrl = readValue(env, 'SLACK_OAUTH_REDIRECT_URL');
  const missing: string[] = [];
  if (clientId === undefined) missing.push('SLACK_CLIENT_ID');
  if (clientSecret === undefined) missing.push('SLACK_CLIENT_SECRET');
  if (redirectUrl === undefined) missing.push('SLACK_OAUTH_REDIRECT_URL');
  if (missing.length === 3) return {};
  if (missing.length > 0) {
    throw new ConfigError(
      missing[0] as string,
      'must be set together with SLACK_CLIENT_ID, SLACK_CLIENT_SECRET and SLACK_OAUTH_REDIRECT_URL',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(redirectUrl as string);
  } catch {
    throw new ConfigError('SLACK_OAUTH_REDIRECT_URL', 'must be an absolute URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ConfigError('SLACK_OAUTH_REDIRECT_URL', 'must be an http or https URL');
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new ConfigError('SLACK_OAUTH_REDIRECT_URL', 'must not include credentials');
  }
  return {
    slackClientId: clientId as string,
    slackClientSecret: clientSecret as string,
    slackOAuthRedirectUrl: redirectUrl as string,
  };
}

function parseChatGptLoginUsers(
  env: Env,
): 'all' | string[] | undefined {
  const raw = readValue(env, 'CHATGPT_LOGIN_USERS');
  if (raw === undefined) return undefined;
  if (raw.toLowerCase() === 'all') return 'all';
  const entries = raw.split(',').map((part) => part.trim());
  if (
    entries.length === 0 ||
    entries.some((entry) => entry.length === 0 || !SLACK_USER_ID_PATTERN.test(entry))
  ) {
    throw new ConfigError(
      'CHATGPT_LOGIN_USERS',
      'must be "all" or a comma-separated list of Slack user IDs',
    );
  }
  return [...new Set(entries)];
}

function parseUserIds(env: Env): string[] {
  const raw = readValue(env, 'ALLOWED_SLACK_USER_IDS');
  if (raw === undefined) return [];
  const entries = raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const result = z.array(z.string().regex(USER_ID_PATTERN)).safeParse(entries);
  if (!result.success) {
    throw new ConfigError(
      'ALLOWED_SLACK_USER_IDS',
      'must be a comma-separated list of Slack user IDs',
    );
  }
  return [...new Set(result.data)];
}

export function loadConfig(env: Env): Config {
  const slackBotToken = required(env, 'SLACK_BOT_TOKEN');
  const slackSigningSecret = required(env, 'SLACK_SIGNING_SECRET');
  const encryptionKeys = parseEncryptionKeys(env);

  const port = parseInteger(env, 'PORT', 3000, 1, 65535);
  const dataDir = readValue(env, 'DATA_DIR') ?? './data';
  const workspacesDir = readValue(env, 'WORKSPACES_DIR') ?? './workspaces';
  const agentStateDir = readValue(env, 'AGENT_STATE_DIR') ?? './agent-state';
  const allowedSlackUserIds = parseUserIds(env);
  const chatGptLoginUsers = parseChatGptLoginUsers(env);
  const defaultModel = readValue(env, 'DEFAULT_MODEL');
  const maxConcurrentRuns = parseInteger(env, 'MAX_CONCURRENT_RUNS', 4, 1, 1000);
  const maxRunsPerUser = parseInteger(env, 'MAX_RUNS_PER_USER', 1, 1, 1000);
  const runTimeoutMs = parseInteger(env, 'RUN_TIMEOUT_MS', 300_000, 1, 86_400_000);
  const oauth = parseSlackOAuth(env);
  const containerUidBoundary = parseBoolean(env, 'CONTAINER_UID_BOUNDARY', false);
  const modelPrices = parseModelPrices(env);

  const config: Config = {
    slackBotToken,
    slackSigningSecret,
    encryptionKeys,
    port,
    dataDir,
    workspacesDir,
    agentStateDir,
    allowedSlackUserIds,
    maxConcurrentRuns,
    maxRunsPerUser,
    runTimeoutMs,
    containerUidBoundary,
    modelPrices,
  };
  if (defaultModel !== undefined) {
    config.defaultModel = defaultModel;
  }
  if (chatGptLoginUsers !== undefined) {
    config.chatGptLoginUsers = chatGptLoginUsers;
  }
  if (oauth.slackClientId !== undefined) config.slackClientId = oauth.slackClientId;
  if (oauth.slackClientSecret !== undefined) config.slackClientSecret = oauth.slackClientSecret;
  if (oauth.slackOAuthRedirectUrl !== undefined) {
    config.slackOAuthRedirectUrl = oauth.slackOAuthRedirectUrl;
  }
  return config;
}
