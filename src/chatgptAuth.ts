import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { EncryptionKey } from './crypto';
import { JsonStore, SealedJsonStore } from './store';

/**
 * Sign in with ChatGPT (OSS flow) for ChatGPT plan usage.
 *
 * The flow is a public-client OAuth 2.0 Authorization Code + PKCE flow with
 * dynamic client registration on first sign-in. Tokens are stored sealed in the
 * bot process and are only ever handed to the single configured Slack owner.
 */

const ISSUER = 'https://auth.openai.com';
const AUTHORIZATION_ENDPOINT = 'https://auth.openai.com/api/accounts/authorize';
const TOKEN_ENDPOINT = 'https://auth.openai.com/api/accounts/oauth/token';
const REVOCATION_ENDPOINT = 'https://auth.openai.com/api/accounts/oauth/revoke';
const JWKS_URI = 'https://auth.openai.com/.well-known/jwks.json';
const RESOURCE = 'https://api.openai.com/v1';

const DYNAMIC_CLIENT_ID = 'dynamic_agent_client';
const IDENTITY_SCOPES = ['openid', 'profile', 'email'] as const;
const PLAN_SCOPES = ['offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct'] as const;
const REQUESTED_SCOPES: readonly string[] = [...IDENTITY_SCOPES, ...PLAN_SCOPES];
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';

const CALLBACK_HOST = '127.0.0.1';
const CALLBACK_PATH = '/auth/callback';
const DEFAULT_REDIRECT_PORT = 1455;
const DEFAULT_AGENT_NAME = 'slack_chatgpt_bot';
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_REFRESH_SKEW_MS = 60_000;
const ATTEMPT_TTL_MS = 10 * 60_000;
const JWKS_CACHE_TTL_MS = 10 * 60_000;
const MAX_CALLBACK_URL_CHARS = 20_000;
const MAX_AUTH_CODE_CHARS = 4096;
const MAX_TOKEN_CHARS = 65_536;
const MAX_CLIENT_ID_CHARS = 512;
const REVOKE_MAX_ATTEMPTS = 3;
const REVOKE_BASE_DELAY_MS = 200;

const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const HOST_ID_PATTERN =
  /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

const FATAL_REFRESH_ERRORS: ReadonlySet<string> = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
]);

export type ChatGptAuthErrorCode =
  | 'not_allowed'
  | 'missing'
  | 'reauth'
  | 'plan_not_granted'
  | 'invalid_callback'
  | 'expired'
  | 'unavailable';

const ERROR_MESSAGES: Readonly<Record<ChatGptAuthErrorCode, string>> = {
  not_allowed: 'ChatGPT sign-in is not allowed for this user',
  missing: 'ChatGPT sign-in is not connected',
  reauth: 'ChatGPT sign-in must be repeated',
  plan_not_granted: 'ChatGPT plan usage permission was not granted',
  invalid_callback: 'ChatGPT sign-in callback is invalid',
  expired: 'ChatGPT sign-in attempt expired',
  unavailable: 'ChatGPT sign-in is temporarily unavailable',
};

/** Secret-free typed failure. Messages are static and never include URLs or tokens. */
export class ChatGptAuthError extends Error {
  readonly code: ChatGptAuthErrorCode;

  constructor(code: ChatGptAuthErrorCode) {
    super(ERROR_MESSAGES[code]);
    this.name = 'ChatGptAuthError';
    this.code = code;
  }
}

export type ChatGptAuthFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type ChatGptAuthDeps = {
  /**
   * Decides whether a Slack user may use Sign in with ChatGPT. Every begin,
   * complete and token use calls this. When unset the feature is disabled and
   * those operations are `not_allowed`. `cancel` and `remove` remain available
   * so users can always discard attempts and delete their stored login.
   */
  isAllowed?: (userId: string) => boolean;
  /** Sealed credential store path, for example `<dataDir>/chatgpt-auth.json`. */
  filePath: string;
  /** Encryption keys in priority order; the first entry is the active key. */
  keys: readonly EncryptionKey[];
  /** Optional host id file path; defaults next to `filePath`. */
  hostIdFilePath?: string;
  /** Logical sealed store name used for associated data binding. */
  storeName?: string;
  /** App name sent as `agent_name_hint` only on initial dynamic registration. */
  agentName?: string;
  /** Loopback callback port on 127.0.0.1; defaults to 1455. */
  redirectPort?: number;
  /** Injected for tests; defaults to the runtime's global fetch. */
  fetch?: ChatGptAuthFetch;
  /** Injected clock returning epoch milliseconds. */
  now?: () => number;
  /** Injected backoff sleep. */
  sleep?: (ms: number) => Promise<void>;
  /** HTTP request timeout in milliseconds. */
  timeoutMs?: number;
  /** Refresh the access token this many milliseconds before expiry. */
  refreshSkewMs?: number;
};

export type ChatGptAuth = {
  begin(userId: string): Promise<{ authorizeUrl: string; expiresAt: number }>;
  complete(userId: string, callbackUrl: string): Promise<{ label: string }>;
  cancel(userId: string): void;
  status(userId: string): { connected: boolean; label: string };
  getAccessToken(
    userId: string,
    options?: { forceRefresh?: boolean; signal?: AbortSignal },
  ): Promise<string>;
  remove(userId: string): Promise<void>;
  close(): Promise<void>;
};

const storedTokensSchema = z
  .object({
    accessToken: z.string().min(1).max(MAX_TOKEN_CHARS),
    refreshToken: z.string().min(1).max(MAX_TOKEN_CHARS).optional(),
    idToken: z.string().min(1).max(MAX_TOKEN_CHARS),
    tokenType: z.literal('Bearer'),
    scopes: z.array(z.string().min(1).max(256)).max(100),
    expiresAt: z.number().finite(),
    savedAt: z.number().finite(),
  })
  .strict();

const storedRegistrationSchema = z
  .object({
    clientId: z
      .string()
      .min(1)
      .max(MAX_CLIENT_ID_CHARS)
      .refine((value) => value !== DYNAMIC_CLIENT_ID, {
        message: 'The dynamic registration client id must not be stored',
      }),
    issuer: z.literal(ISSUER),
    subject: z.string().min(1).max(512),
    email: z.string().min(1).max(512).optional(),
    hostId: z.string().regex(HOST_ID_PATTERN),
    tokens: storedTokensSchema.optional(),
  })
  .strict();

type StoredRegistration = z.infer<typeof storedRegistrationSchema>;
type StoredTokens = z.infer<typeof storedTokensSchema>;

const hostIdRecordSchema = z
  .object({
    hostId: z.string().regex(HOST_ID_PATTERN),
  })
  .strict();

type HostIdRecord = z.infer<typeof hostIdRecordSchema>;

const tokenResponseSchema = z
  .object({
    access_token: z.string().min(1).max(MAX_TOKEN_CHARS),
    refresh_token: z.string().min(1).max(MAX_TOKEN_CHARS).optional(),
    id_token: z.string().min(1).max(MAX_TOKEN_CHARS).optional(),
    token_type: z.string().min(1).max(64).optional(),
    expires_in: z.number().finite().positive(),
    scope: z.string().max(4096).optional(),
    earliest_refresh_at: z.unknown().optional(),
  })
  .passthrough();

const oauthErrorSchema = z
  .object({
    error: z.string().min(1).max(200),
  })
  .passthrough();

const jwkSchema = z
  .object({
    kty: z.string(),
    kid: z.string().min(1).max(256),
    n: z.string().optional(),
    e: z.string().optional(),
    use: z.string().optional(),
    alg: z.string().optional(),
  })
  .passthrough();

const jwksSchema = z
  .object({
    keys: z.array(jwkSchema).max(100),
  })
  .passthrough();

type JwkRecord = z.infer<typeof jwkSchema>;

const jwtHeaderSchema = z
  .object({
    alg: z.string(),
    kid: z.string().min(1).max(256),
  })
  .passthrough();

const idTokenPayloadSchema = z
  .object({
    iss: z.string(),
    aud: z.union([z.string(), z.array(z.string())]),
    exp: z.number().finite(),
    nonce: z.string(),
    sub: z.string().min(1).max(512),
    email: z.string().min(1).max(512).optional(),
  })
  .passthrough();

type PendingAttempt = {
  userId: string;
  state: string;
  nonce: string;
  codeVerifier: string;
  redirectUri: string;
  hostId: string;
  expiresAt: number;
};

type InflightRefresh = {
  promise: Promise<string>;
  version: number;
  refreshToken: string;
};

class SupersededError extends Error {
  constructor() {
    super('superseded');
    this.name = 'SupersededError';
  }
}

function safeEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, 'utf8');
  const rightBytes = Buffer.from(right, 'utf8');
  if (leftBytes.length !== rightBytes.length) return false;
  return timingSafeEqual(leftBytes, rightBytes);
}

function parseScopes(scope: string | undefined): string[] {
  if (scope === undefined) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of scope.split(/\s+/)) {
    if (entry.length === 0 || seen.has(entry)) continue;
    seen.add(entry);
    result.push(entry);
  }
  return result;
}

function generateHostId(): string {
  const bytes = randomBytes(16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `urn:uuid:${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function isValidIssuedClientId(value: string): boolean {
  if (value.length === 0 || value.length > MAX_CLIENT_ID_CHARS) return false;
  if (value === DYNAMIC_CLIENT_ID) return false;
  return /^[\x21-\x7e]+$/.test(value);
}

function decodeJwtJson(part: string): unknown {
  if (!BASE64URL_PATTERN.test(part)) {
    throw new ChatGptAuthError('invalid_callback');
  }
  const bytes = Buffer.from(part, 'base64url');
  if (bytes.length === 0) {
    throw new ChatGptAuthError('invalid_callback');
  }
  try {
    return JSON.parse(bytes.toString('utf8')) as unknown;
  } catch {
    throw new ChatGptAuthError('invalid_callback');
  }
}

function defaultHostIdFilePath(filePath: string): string {
  return filePath.endsWith('.json')
    ? `${filePath.slice(0, -'.json'.length)}.host.json`
    : `${filePath}.host.json`;
}

async function fetchWithTimeout(
  fetchImpl: ChatGptAuthFetch,
  input: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  let onAbort: (() => void) | undefined;
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      onAbort = () => controller.abort();
      externalSignal.addEventListener('abort', onAbort, { once: true });
    }
  }
  try {
    return await fetchImpl(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (externalSignal && onAbort) {
      externalSignal.removeEventListener('abort', onAbort);
    }
  }
}

function isExactCallbackUrl(url: URL, redirectUri: string): boolean {
  let expected: URL;
  try {
    expected = new URL(redirectUri);
  } catch {
    return false;
  }
  return (
    url.protocol === 'http:' &&
    expected.protocol === 'http:' &&
    url.hostname === CALLBACK_HOST &&
    expected.hostname === CALLBACK_HOST &&
    url.port === expected.port &&
    url.pathname === CALLBACK_PATH &&
    expected.pathname === CALLBACK_PATH &&
    url.username === '' &&
    url.password === '' &&
    url.hash === '' &&
    url.origin === expected.origin
  );
}

export function createChatGptAuth(deps: ChatGptAuthDeps): ChatGptAuth {
  if (!deps || typeof deps !== 'object') {
    throw new Error('ChatGptAuth dependencies are required');
  }
  if (typeof deps.filePath !== 'string' || deps.filePath.length === 0) {
    throw new Error('ChatGptAuth requires filePath');
  }
  if (!Array.isArray(deps.keys) || deps.keys.length === 0) {
    throw new Error('ChatGptAuth requires at least one encryption key');
  }
  if (deps.isAllowed !== undefined && typeof deps.isAllowed !== 'function') {
    throw new Error('ChatGptAuth isAllowed must be a function');
  }
  const isAllowedPredicate = deps.isAllowed ?? (() => false);
  const hostIdFilePath =
    deps.hostIdFilePath === undefined
      ? defaultHostIdFilePath(deps.filePath)
      : deps.hostIdFilePath;
  if (typeof hostIdFilePath !== 'string' || hostIdFilePath.length === 0) {
    throw new Error('ChatGptAuth requires a valid hostIdFilePath');
  }
  const agentName = (deps.agentName ?? DEFAULT_AGENT_NAME).trim();
  if (agentName.length === 0 || agentName.length > 200 || /[\u0000-\u001f\u007f]/.test(agentName)) {
    throw new Error('Invalid ChatGPT agent name');
  }
  const redirectPort = deps.redirectPort ?? DEFAULT_REDIRECT_PORT;
  if (!Number.isInteger(redirectPort) || redirectPort < 1 || redirectPort > 65535) {
    throw new Error('Invalid ChatGPT redirect port');
  }
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('timeoutMs must be positive');
  }
  const refreshSkewMs = deps.refreshSkewMs ?? DEFAULT_REFRESH_SKEW_MS;
  if (!Number.isFinite(refreshSkewMs) || refreshSkewMs < 0) {
    throw new Error('refreshSkewMs must be non-negative');
  }
  const now = deps.now ?? Date.now;
  const fetchImpl: ChatGptAuthFetch =
    deps.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const store = new SealedJsonStore<StoredRegistration>({
    name: deps.storeName ?? 'chatgpt-auth',
    filePath: deps.filePath,
    schema: storedRegistrationSchema,
    keys: deps.keys,
  });
  const hostStore = new JsonStore<HostIdRecord>({
    name: 'chatgpt-auth-host',
    filePath: hostIdFilePath,
    schema: hostIdRecordSchema,
  });

  const attempts = new Map<string, PendingAttempt>();
  const versions = new Map<string, number>();
  const lastChange = new Map<string, 'login' | 'remove'>();
  const refreshes = new Map<string, InflightRefresh>();

  let hostIdPromise: Promise<string> | undefined;
  let jwksCache: Map<string, JwkRecord> | undefined;
  let jwksFetchedAt = 0;
  let jwksInflight: Promise<Map<string, JwkRecord>> | undefined;

  function isAllowedUser(userId: string): boolean {
    if (typeof userId !== 'string' || !USER_ID_PATTERN.test(userId)) return false;
    try {
      return isAllowedPredicate(userId) === true;
    } catch {
      return false;
    }
  }

  function requireOwner(userId: string): void {
    if (!isAllowedUser(userId)) {
      throw new ChatGptAuthError('not_allowed');
    }
  }

  function requireValidUserId(userId: string): void {
    if (typeof userId !== 'string' || !USER_ID_PATTERN.test(userId)) {
      throw new ChatGptAuthError('not_allowed');
    }
  }

  function currentVersion(userId: string): number {
    return versions.get(userId) ?? 0;
  }

  function bumpVersion(userId: string, kind: 'login' | 'remove'): number {
    const next = currentVersion(userId) + 1;
    versions.set(userId, next);
    lastChange.set(userId, kind);
    return next;
  }

  function ensureHostId(): Promise<string> {
    if (!hostIdPromise) {
      hostIdPromise = (async () => {
        const existing = hostStore.get('host');
        if (existing) return existing.hostId;
        const hostId = generateHostId();
        await hostStore.set('host', { hostId });
        return hostId;
      })().catch((error: unknown) => {
        hostIdPromise = undefined;
        throw error;
      });
    }
    return hostIdPromise;
  }

  async function fetchJwks(): Promise<Map<string, JwkRecord>> {
    let response: Response;
    try {
      response = await fetchWithTimeout(
        fetchImpl,
        JWKS_URI,
        {
          method: 'GET',
          headers: { accept: 'application/json' },
          redirect: 'manual',
        },
        timeoutMs,
      );
    } catch {
      throw new ChatGptAuthError('unavailable');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new ChatGptAuthError('unavailable');
    }
    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      throw new ChatGptAuthError('unavailable');
    }
    const parsed = jwksSchema.safeParse(raw);
    if (!parsed.success) throw new ChatGptAuthError('unavailable');
    const map = new Map<string, JwkRecord>();
    for (const key of parsed.data.keys) {
      if (!map.has(key.kid)) map.set(key.kid, key);
    }
    jwksCache = map;
    jwksFetchedAt = now();
    return map;
  }

  async function getJwks(forceRefresh: boolean): Promise<Map<string, JwkRecord>> {
    if (!forceRefresh && jwksCache && now() - jwksFetchedAt < JWKS_CACHE_TTL_MS) {
      return jwksCache;
    }
    if (jwksInflight) return jwksInflight;
    const request = fetchJwks();
    jwksInflight = request;
    try {
      return await request;
    } finally {
      if (jwksInflight === request) jwksInflight = undefined;
    }
  }

  async function verifyIdToken(
    idToken: string,
    expected: { clientId: string; nonce: string },
  ): Promise<{ subject: string; email?: string }> {
    if (idToken.length === 0 || idToken.length > MAX_TOKEN_CHARS) {
      throw new ChatGptAuthError('invalid_callback');
    }
    const parts = idToken.split('.');
    if (parts.length !== 3) throw new ChatGptAuthError('invalid_callback');
    const headerPart = parts[0] as string;
    const payloadPart = parts[1] as string;
    const signaturePart = parts[2] as string;
    if (
      !BASE64URL_PATTERN.test(headerPart) ||
      !BASE64URL_PATTERN.test(payloadPart) ||
      !BASE64URL_PATTERN.test(signaturePart)
    ) {
      throw new ChatGptAuthError('invalid_callback');
    }

    const headerRaw = decodeJwtJson(headerPart);
    const headerParsed = jwtHeaderSchema.safeParse(headerRaw);
    if (!headerParsed.success) throw new ChatGptAuthError('invalid_callback');
    const header = headerParsed.data;
    // Restrict to the single algorithm advertised by the published metadata.
    if (header.alg !== 'RS256') throw new ChatGptAuthError('invalid_callback');

    let keys = await getJwks(false);
    let jwk = keys.get(header.kid);
    if (!jwk) {
      keys = await getJwks(true);
      jwk = keys.get(header.kid);
    }
    if (!jwk) throw new ChatGptAuthError('invalid_callback');
    if (jwk.kty !== 'RSA') throw new ChatGptAuthError('invalid_callback');
    if (jwk.use !== undefined && jwk.use !== 'sig') {
      throw new ChatGptAuthError('invalid_callback');
    }
    if (jwk.alg !== undefined && jwk.alg !== 'RS256') {
      throw new ChatGptAuthError('invalid_callback');
    }
    if (!jwk.n || !jwk.e) throw new ChatGptAuthError('invalid_callback');

    const subtle = globalThis.crypto?.subtle;
    if (!subtle) throw new ChatGptAuthError('unavailable');

    let publicKey: CryptoKey;
    try {
      publicKey = await subtle.importKey(
        'jwk',
        { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify'],
      );
    } catch {
      throw new ChatGptAuthError('invalid_callback');
    }

    const signature = Buffer.from(signaturePart, 'base64url');
    const signedData = Buffer.from(`${headerPart}.${payloadPart}`, 'ascii');
    let valid = false;
    try {
      valid = await subtle.verify(
        'RSASSA-PKCS1-v1_5',
        publicKey,
        signature,
        signedData,
      );
    } catch {
      throw new ChatGptAuthError('invalid_callback');
    }
    if (!valid) throw new ChatGptAuthError('invalid_callback');

    const payloadRaw = decodeJwtJson(payloadPart);
    const payloadParsed = idTokenPayloadSchema.safeParse(payloadRaw);
    if (!payloadParsed.success) throw new ChatGptAuthError('invalid_callback');
    const payload = payloadParsed.data;

    if (payload.iss !== ISSUER) throw new ChatGptAuthError('invalid_callback');
    const audienceMatches =
      typeof payload.aud === 'string'
        ? payload.aud === expected.clientId
        : payload.aud.some((entry) => entry === expected.clientId);
    if (!audienceMatches) throw new ChatGptAuthError('invalid_callback');
    if (now() >= payload.exp * 1000) throw new ChatGptAuthError('invalid_callback');
    if (!safeEqual(payload.nonce, expected.nonce)) {
      throw new ChatGptAuthError('invalid_callback');
    }

    return {
      subject: payload.sub,
      ...(payload.email === undefined ? {} : { email: payload.email }),
    };
  }

  async function exchangeCode(params: {
    clientId: string;
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<z.infer<typeof tokenResponseSchema> & { id_token: string }> {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: params.clientId,
      code: params.code,
      code_verifier: params.codeVerifier,
      redirect_uri: params.redirectUri,
      resource: RESOURCE,
    });
    let response: Response;
    try {
      response = await fetchWithTimeout(
        fetchImpl,
        TOKEN_ENDPOINT,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: body.toString(),
          redirect: 'manual',
        },
        timeoutMs,
      );
    } catch {
      throw new ChatGptAuthError('unavailable');
    }
    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      raw = undefined;
    }
    if (!response.ok) {
      if (
        response.status >= 500 ||
        response.status === 408 ||
        response.status === 429
      ) {
        throw new ChatGptAuthError('unavailable');
      }
      throw new ChatGptAuthError('invalid_callback');
    }
    const parsed = tokenResponseSchema.safeParse(raw);
    if (!parsed.success) throw new ChatGptAuthError('unavailable');
    const data = parsed.data;
    if (data.token_type !== undefined && data.token_type.toLowerCase() !== 'bearer') {
      throw new ChatGptAuthError('unavailable');
    }
    if (data.id_token === undefined) throw new ChatGptAuthError('unavailable');
    return { ...data, id_token: data.id_token };
  }

  async function clearTokensForVersion(
    userId: string,
    expectedVersion: number,
    expectedRefreshToken: string | undefined,
  ): Promise<boolean> {
    if (currentVersion(userId) !== expectedVersion) return false;
    try {
      await store.update(userId, (current) => {
        if (!current) throw new SupersededError();
        if (currentVersion(userId) !== expectedVersion) throw new SupersededError();
        if (!current.tokens) return current;
        if (current.tokens.refreshToken !== expectedRefreshToken) {
          throw new SupersededError();
        }
        const { tokens: _removed, ...rest } = current;
        return rest;
      });
      return true;
    } catch {
      return false;
    }
  }

  function resolveSuperseded(userId: string): string {
    if (lastChange.get(userId) === 'remove') {
      throw new ChatGptAuthError('missing');
    }
    const current = store.get(userId);
    if (current?.tokens) return current.tokens.accessToken;
    throw new ChatGptAuthError('missing');
  }

  async function performRefresh(
    userId: string,
    clientId: string,
    refreshToken: string,
    version: number,
    previousTokens: StoredTokens,
    signal?: AbortSignal,
  ): Promise<string> {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: refreshToken,
      resource: RESOURCE,
    });
    let response: Response;
    try {
      response = await fetchWithTimeout(
        fetchImpl,
        TOKEN_ENDPOINT,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: body.toString(),
          redirect: 'manual',
        },
        timeoutMs,
        signal,
      );
    } catch {
      if (currentVersion(userId) !== version) return resolveSuperseded(userId);
      throw new ChatGptAuthError('unavailable');
    }

    if (currentVersion(userId) !== version) {
      await response.body?.cancel().catch(() => undefined);
      return resolveSuperseded(userId);
    }

    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      raw = undefined;
    }

    if (currentVersion(userId) !== version) {
      return resolveSuperseded(userId);
    }

    const oauthError = oauthErrorSchema.safeParse(raw);
    if (!response.ok || oauthError.success) {
      const errorCode = oauthError.success ? oauthError.data.error : undefined;
      if (errorCode !== undefined && FATAL_REFRESH_ERRORS.has(errorCode)) {
        await clearTokensForVersion(userId, version, refreshToken);
        throw new ChatGptAuthError('reauth');
      }
      if (errorCode === 'invalid_client') {
        throw new ChatGptAuthError('reauth');
      }
      if (
        response.status >= 500 ||
        response.status === 408 ||
        response.status === 429
      ) {
        throw new ChatGptAuthError('unavailable');
      }
      if (!response.ok) {
        throw new ChatGptAuthError('reauth');
      }
      throw new ChatGptAuthError('unavailable');
    }

    const parsed = tokenResponseSchema.safeParse(raw);
    if (!parsed.success) throw new ChatGptAuthError('unavailable');
    const data = parsed.data;
    if (data.token_type !== undefined && data.token_type.toLowerCase() !== 'bearer') {
      throw new ChatGptAuthError('unavailable');
    }

    const scopes = data.scope === undefined ? previousTokens.scopes : parseScopes(data.scope);
    if (data.scope !== undefined && !scopes.includes(PLAN_SCOPE)) {
      await clearTokensForVersion(userId, version, refreshToken);
      throw new ChatGptAuthError('plan_not_granted');
    }

    const savedAt = now();
    const nextTokens: StoredTokens = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? refreshToken,
      idToken: previousTokens.idToken,
      tokenType: 'Bearer',
      scopes,
      expiresAt: savedAt + data.expires_in * 1000,
      savedAt,
    };

    if (currentVersion(userId) !== version) {
      return resolveSuperseded(userId);
    }

    try {
      await store.update(userId, (current) => {
        if (!current) throw new SupersededError();
        if (currentVersion(userId) !== version) throw new SupersededError();
        if (current.clientId !== clientId) throw new SupersededError();
        if (!current.tokens || current.tokens.refreshToken !== refreshToken) {
          throw new SupersededError();
        }
        return { ...current, tokens: nextTokens };
      });
    } catch (error) {
      if (error instanceof SupersededError) return resolveSuperseded(userId);
      throw new ChatGptAuthError('unavailable');
    }

    return nextTokens.accessToken;
  }

  async function revokeSession(refreshToken: string, clientId: string): Promise<void> {
    const body = new URLSearchParams({
      token: refreshToken,
      token_type_hint: 'refresh_token',
      client_id: clientId,
    });
    for (let attempt = 0; attempt < REVOKE_MAX_ATTEMPTS; attempt += 1) {
      let retryable = false;
      try {
        const response = await fetchWithTimeout(
          fetchImpl,
          REVOCATION_ENDPOINT,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/x-www-form-urlencoded',
              accept: 'application/json',
            },
            body: body.toString(),
            redirect: 'manual',
          },
          timeoutMs,
        );
        await response.body?.cancel().catch(() => undefined);
        if (response.status >= 200 && response.status < 300) return;
        retryable =
          response.status >= 500 ||
          response.status === 429 ||
          response.status === 408;
      } catch {
        retryable = true;
      }
      if (!retryable || attempt === REVOKE_MAX_ATTEMPTS - 1) return;
      await sleep(REVOKE_BASE_DELAY_MS * 2 ** attempt);
    }
  }

  return {
    async begin(userId: string): Promise<{ authorizeUrl: string; expiresAt: number }> {
      requireOwner(userId);
      let hostId: string;
      try {
        hostId = await ensureHostId();
      } catch {
        throw new ChatGptAuthError('unavailable');
      }
      const existing = store.get(userId);
      const state = randomBytes(32).toString('base64url');
      const nonce = randomBytes(32).toString('base64url');
      const codeVerifier = randomBytes(64).toString('base64url');
      const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
      const redirectUri = `http://${CALLBACK_HOST}:${redirectPort}${CALLBACK_PATH}`;
      const expiresAt = now() + ATTEMPT_TTL_MS;

      const authorize = new URL(AUTHORIZATION_ENDPOINT);
      if (existing) {
        authorize.searchParams.set('client_id', existing.clientId);
        // Never place the retained ID token in the authorize URL: the URL is
        // shown to the user in Slack and may be logged. The login hint selects
        // the same account without exposing a token.
        if (existing.email !== undefined) {
          authorize.searchParams.set('login_hint', existing.email);
        }
      } else {
        authorize.searchParams.set('client_id', DYNAMIC_CLIENT_ID);
        authorize.searchParams.set('agent_name_hint', agentName);
      }
      authorize.searchParams.set('ext_agent_host_id', hostId);
      authorize.searchParams.set('response_type', 'code');
      authorize.searchParams.set('redirect_uri', redirectUri);
      authorize.searchParams.set('scope', REQUESTED_SCOPES.join(' '));
      authorize.searchParams.set('resource', RESOURCE);
      authorize.searchParams.set('state', state);
      authorize.searchParams.set('nonce', nonce);
      authorize.searchParams.set('code_challenge_method', 'S256');
      authorize.searchParams.set('code_challenge', codeChallenge);

      attempts.set(userId, {
        userId,
        state,
        nonce,
        codeVerifier,
        redirectUri,
        hostId,
        expiresAt,
      });
      return { authorizeUrl: authorize.toString(), expiresAt };
    },

    async complete(userId: string, callbackUrl: string): Promise<{ label: string }> {
      requireOwner(userId);
      if (
        typeof callbackUrl !== 'string' ||
        callbackUrl.length === 0 ||
        callbackUrl.length > MAX_CALLBACK_URL_CHARS
      ) {
        throw new ChatGptAuthError('invalid_callback');
      }
      let url: URL;
      try {
        url = new URL(callbackUrl);
      } catch {
        throw new ChatGptAuthError('invalid_callback');
      }
      const attempt = attempts.get(userId);
      const stateValues = url.searchParams.getAll('state');
      if (stateValues.length !== 1) throw new ChatGptAuthError('invalid_callback');
      const state = stateValues[0] as string;
      if (!attempt || attempt.userId !== userId) {
        throw new ChatGptAuthError('invalid_callback');
      }
      if (!safeEqual(state, attempt.state)) {
        throw new ChatGptAuthError('invalid_callback');
      }
      // Consume synchronously so the attempt is single-use even under concurrent calls.
      attempts.delete(userId);
      if (now() >= attempt.expiresAt) {
        throw new ChatGptAuthError('expired');
      }
      if (!isExactCallbackUrl(url, attempt.redirectUri)) {
        throw new ChatGptAuthError('invalid_callback');
      }

      const errorValues = url.searchParams.getAll('error');
      if (errorValues.length > 1) throw new ChatGptAuthError('invalid_callback');
      const oauthError = errorValues[0];
      if (oauthError !== undefined) {
        if (oauthError === 'access_denied') {
          throw new ChatGptAuthError('plan_not_granted');
        }
        if (oauthError === 'server_error' || oauthError === 'temporarily_unavailable') {
          throw new ChatGptAuthError('unavailable');
        }
        throw new ChatGptAuthError('invalid_callback');
      }

      const codeValues = url.searchParams.getAll('code');
      if (codeValues.length !== 1) throw new ChatGptAuthError('invalid_callback');
      const code = codeValues[0] as string;
      if (code.length === 0 || code.length > MAX_AUTH_CODE_CHARS) {
        throw new ChatGptAuthError('invalid_callback');
      }
      const clientIdValues = url.searchParams.getAll('client_id');
      if (clientIdValues.length > 1) throw new ChatGptAuthError('invalid_callback');
      const callbackClientId = clientIdValues[0];

      const existing = store.get(userId);
      let effectiveClientId: string;
      if (existing) {
        if (callbackClientId !== undefined && callbackClientId !== existing.clientId) {
          throw new ChatGptAuthError('invalid_callback');
        }
        effectiveClientId = existing.clientId;
      } else {
        if (callbackClientId === undefined || !isValidIssuedClientId(callbackClientId)) {
          throw new ChatGptAuthError('invalid_callback');
        }
        effectiveClientId = callbackClientId;
      }

      const tokenData = await exchangeCode({
        clientId: effectiveClientId,
        code,
        codeVerifier: attempt.codeVerifier,
        redirectUri: attempt.redirectUri,
      });

      const claims = await verifyIdToken(tokenData.id_token, {
        clientId: effectiveClientId,
        nonce: attempt.nonce,
      });
      if (existing && claims.subject !== existing.subject) {
        throw new ChatGptAuthError('invalid_callback');
      }

      const scopes = parseScopes(tokenData.scope);
      if (!scopes.includes(PLAN_SCOPE)) {
        throw new ChatGptAuthError('plan_not_granted');
      }

      const savedAt = now();
      const tokens: StoredTokens = {
        accessToken: tokenData.access_token,
        ...(tokenData.refresh_token === undefined
          ? {}
          : { refreshToken: tokenData.refresh_token }),
        idToken: tokenData.id_token,
        tokenType: 'Bearer',
        scopes,
        expiresAt: savedAt + tokenData.expires_in * 1000,
        savedAt,
      };
      const record: StoredRegistration = {
        clientId: effectiveClientId,
        issuer: ISSUER,
        subject: claims.subject,
        ...(claims.email === undefined ? {} : { email: claims.email }),
        hostId: attempt.hostId,
        tokens,
      };

      bumpVersion(userId, 'login');
      try {
        await store.mutate((records) => {
          for (const [otherId, other] of Object.entries(records)) {
            if (otherId === userId) continue;
            if (
              other.tokens !== undefined &&
              other.issuer === ISSUER &&
              other.subject === claims.subject
            ) {
              throw new SupersededError();
            }
          }
          records[userId] = record;
        });
      } catch (error) {
        if (error instanceof SupersededError) {
          throw new ChatGptAuthError('not_allowed');
        }
        throw new ChatGptAuthError('unavailable');
      }
      return { label: record.email ?? 'ChatGPT account' };
    },

    cancel(userId: string): void {
      requireValidUserId(userId);
      attempts.delete(userId);
    },

    status(userId: string): { connected: boolean; label: string } {
      if (!isAllowedUser(userId)) {
        return { connected: false, label: 'Not connected' };
      }
      const record = store.get(userId);
      if (!record?.tokens) return { connected: false, label: 'Not connected' };
      return { connected: true, label: record.email ?? 'ChatGPT account' };
    },

    async getAccessToken(
      userId: string,
      options: { forceRefresh?: boolean; signal?: AbortSignal } = {},
    ): Promise<string> {
      requireOwner(userId);
      if (options.signal?.aborted) {
        throw new ChatGptAuthError('unavailable');
      }
      const record = store.get(userId);
      const tokens = record?.tokens;
      if (!record || !tokens) {
        throw new ChatGptAuthError('missing');
      }
      const forceRefresh = options.forceRefresh === true;
      const expiring = now() >= tokens.expiresAt - refreshSkewMs;
      if (!forceRefresh && !expiring) {
        return tokens.accessToken;
      }
      if (!tokens.refreshToken) {
        if (forceRefresh || now() >= tokens.expiresAt) {
          const version = bumpVersion(userId, 'remove');
          await clearTokensForVersion(userId, version, undefined);
          throw new ChatGptAuthError('reauth');
        }
        return tokens.accessToken;
      }

      const version = currentVersion(userId);
      const existingRefresh = refreshes.get(userId);
      if (
        existingRefresh &&
        existingRefresh.version === version &&
        existingRefresh.refreshToken === tokens.refreshToken
      ) {
        return await existingRefresh.promise;
      }

      const promise = performRefresh(
        userId,
        record.clientId,
        tokens.refreshToken,
        version,
        tokens,
        options.signal,
      );
      const tracked: InflightRefresh = {
        promise,
        version,
        refreshToken: tokens.refreshToken,
      };
      refreshes.set(userId, tracked);
      try {
        return await promise;
      } finally {
        if (refreshes.get(userId) === tracked) {
          refreshes.delete(userId);
        }
      }
    },

    async remove(userId: string): Promise<void> {
      requireValidUserId(userId);
      const record = store.get(userId);
      const version = bumpVersion(userId, 'remove');
      if (!record) return;
      const tokens = record.tokens;
      if (tokens) {
        try {
          await store.update(userId, (current) => {
            if (!current) throw new SupersededError();
            if (currentVersion(userId) !== version) throw new SupersededError();
            if (!current.tokens) return current;
            const { tokens: _removed, ...rest } = current;
            return rest;
          });
        } catch (error) {
          if (!(error instanceof SupersededError)) {
            throw new ChatGptAuthError('unavailable');
          }
        }
      }
      if (tokens?.refreshToken !== undefined) {
        await revokeSession(tokens.refreshToken, record.clientId);
      }
    },

    async close(): Promise<void> {
      attempts.clear();
      jwksCache = undefined;
      jwksFetchedAt = 0;
      await Promise.allSettled([...refreshes.values()].map((entry) => entry.promise));
      refreshes.clear();
    },
  };
}
