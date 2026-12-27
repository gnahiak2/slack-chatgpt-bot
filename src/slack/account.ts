import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  ErrorCode,
  McpError,
  type Tool as McpTool,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { ApprovalRequest, ToolContext, ToolDef, ToolResult } from '../contracts';
import type { EncryptionKey } from '../crypto';
import { SealedJsonStore } from '../store';
import {
  SLACK_MCP_SERVER_URL,
  buildSlackMcpApprovalRequest,
  classifySlackMcpTool,
  evaluateSlackMcpToolPolicy,
  labelUntrustedSlackContent,
} from './accountPolicy';

const SLACK_AUTHORIZE_URL = 'https://slack.com/oauth/v2_user/authorize';
const SLACK_TOKEN_URL = 'https://slack.com/api/oauth.v2.user.access';
const SLACK_REVOKE_URL = 'https://slack.com/api/auth.revoke';
const SLACK_CONVERSATIONS_INFO_URL = 'https://slack.com/api/conversations.info';
const SLACK_MCP_ORIGIN = 'https://mcp.slack.com';
const SLACK_MCP_PATH = '/mcp';

/**
 * User-token scopes advertised by the Slack-hosted MCP server's authorization
 * metadata (https://mcp.slack.com/.well-known/oauth-authorization-server) and
 * documented at https://docs.slack.dev/ai/slack-mcp-server.
 */
export const SLACK_ACCOUNT_SCOPES: readonly string[] = [
  'canvases:read',
  'canvases:write',
  'channels:history',
  'channels:read',
  'channels:write',
  'chat:write',
  'emoji:read',
  'files:read',
  'files:write',
  'groups:history',
  'groups:read',
  'groups:write',
  'im:history',
  'im:read',
  'im:write',
  'lists:read',
  'lists:write',
  'mpim:history',
  'mpim:read',
  'mpim:write',
  'pins:read',
  'pins:write',
  'reactions:read',
  'reactions:write',
  'search:read.files',
  'search:read.im',
  'search:read.mpim',
  'search:read.private',
  'search:read.public',
  'search:read.users',
  'todos:read',
  'todos:write',
  'users:read',
];

const OAUTH_STATE_TTL_MS = 10 * 60_000;
const REFRESH_SKEW_MS = 60_000;
const OAUTH_REQUEST_TIMEOUT_MS = 15_000;
const MCP_REQUEST_TIMEOUT_MS = 30_000;
const MCP_CONNECT_TIMEOUT_MS = 30_000;
const MAX_MCP_TOOLS = 200;
const MAX_MCP_LIST_PAGES = 20;
const MAX_TOOL_SCHEMA_BYTES = 32 * 1024;
const MAX_TOOL_RESULT_BYTES = 32 * 1024;
const MAX_TOOL_DESCRIPTION_CHARS = 4000;
const MAX_PENDING_STATES = 10_000;
const OAUTH_STATE_PAYLOAD_MAX_CHARS = 2048;
const OAUTH_CODE_MAX_CHARS = 4096;
const SLACK_ID_PATTERN = /^[A-Z0-9_-]{1,64}$/;
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const HTML_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy':
    "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy':
    'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()',
};

export type SlackAccountServiceDeps = {
  clientId?: string;
  clientSecret?: string;
  redirectUrl?: string;
  encryptionKeys: readonly EncryptionKey[];
  agentStateDir: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  fetch?: typeof fetch;
  clientInfo?: { name: string; version: string };
};

export type SlackAccountTools = {
  tools: ToolDef[];
  notices: string[];
  close(): Promise<void>;
};

export type SlackAccountService = {
  connectUrl(input: { userId: string; teamId: string }): string;
  status(userId: string): { connected: boolean; label: string };
  disconnect(userId: string): Promise<void>;
  handleCallback(request: Request): Promise<Response>;
  connectTools(input: {
    ctx: ToolContext;
    approve(request: ApprovalRequest): Promise<boolean>;
  }): Promise<SlackAccountTools>;
};

const tokenRecordSchema = z
  .object({
    userId: z.string().min(1).max(200),
    teamId: z.string().min(1).max(200),
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1).optional(),
    tokenType: z.string().min(1).max(100).optional(),
    scopes: z.array(z.string().min(1).max(200)).max(500),
    expiresAt: z.number().finite().optional(),
    connectedAt: z.number().finite(),
  })
  .strict();

type TokenRecord = z.infer<typeof tokenRecordSchema>;

const tokenExchangeResponseSchema = z
  .object({
    ok: z.literal(true),
    access_token: z.string().min(1),
    token_type: z.string().min(1).optional(),
    scope: z.string().optional(),
    refresh_token: z.string().min(1).optional(),
    expires_in: z.number().finite().positive().optional(),
    user_id: z.string().min(1).max(200),
    team: z
      .object({
        id: z.string().min(1).max(200),
        name: z.string().optional(),
      })
      .passthrough(),
  })
  .passthrough();

const tokenRefreshResponseSchema = z
  .object({
    ok: z.literal(true),
    access_token: z.string().min(1),
    token_type: z.string().min(1).optional(),
    scope: z.string().optional(),
    refresh_token: z.string().min(1).optional(),
    expires_in: z.number().finite().positive().optional(),
  })
  .passthrough();

const slackErrorResponseSchema = z
  .object({
    ok: z.literal(false),
    error: z.string().optional(),
  })
  .passthrough();

const statePayloadSchema = z
  .object({
    v: z.literal(1),
    id: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/),
    userId: z.string().min(1).max(200),
    teamId: z.string().min(1).max(200),
    exp: z.number().int().positive(),
  })
  .strict();

type StatePayload = z.infer<typeof statePayloadSchema>;

type PendingState = {
  userId: string;
  teamId: string;
  expiresAt: number;
};

const channelInfoResponseSchema = z
  .object({
    ok: z.boolean(),
    channel: z
      .object({
        id: z.string().min(1).max(100),
        is_channel: z.boolean(),
        is_private: z.boolean(),
        is_im: z.boolean(),
        is_mpim: z.boolean(),
        is_group: z.boolean(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

class SlackAccountAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SlackAccountAuthError';
  }
}

class SlackAccountUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SlackAccountUnavailableError';
  }
}

class SlackAccountDisconnectedError extends Error {
  constructor() {
    super('Slack account was disconnected');
    this.name = 'SlackAccountDisconnectedError';
  }
}

const FATAL_REFRESH_ERRORS: Readonly<Record<string, true>> = {
  account_inactive: true,
  bad_client_secret: true,
  client_id_mismatch: true,
  invalid_auth: true,
  invalid_client_id: true,
  invalid_refresh_token: true,
  invalid_token: true,
  not_authed: true,
  refresh_token_expired: true,
  refresh_token_revoked: true,
  token_expired: true,
  token_revoked: true,
};

function staticPage(status: number, title: string, body: string): Response {
  const html = [
    '<!doctype html>',
    '<html lang="en">',
    '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${title}</title></head>`,
    `<body><h1>${title}</h1><p>${body}</p></body>`,
    '</html>',
  ].join('');
  return new Response(html, {
    status,
    headers: { ...HTML_SECURITY_HEADERS },
  });
}

function sanitizeInline(text: string, maxChars: number): string {
  const cleaned = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function redactSecrets(text: string): string {
  return text
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '[redacted]')
    .replace(/\bxox[a-zA-Z]-[A-Za-z0-9-]+\b/g, '[redacted]');
}

function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : 'unknown error';
  return sanitizeInline(redactSecrets(raw), 200) || 'unknown error';
}

function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.byteLength <= maxBytes) return text;
  const suffix = '\n[truncated]';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  if (maxBytes <= suffixBytes) {
    let end = maxBytes;
    while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
    return bytes.subarray(0, end).toString('utf8');
  }
  let end = maxBytes - suffixBytes;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return `${bytes.subarray(0, end).toString('utf8')}${suffix}`;
}

function prepareInputSchema(raw: unknown, maxBytes: number): Record<string, unknown> | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.type !== 'object') return null;
  let serialized: string;
  try {
    serialized = JSON.stringify(record);
  } catch {
    return null;
  }
  if (typeof serialized !== 'string') return null;
  if (Buffer.byteLength(serialized, 'utf8') > maxBytes) return null;
  return record;
}

function parseScopes(scope: string | undefined): string[] {
  if (scope === undefined) return [];
  return scope
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .slice(0, 500);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function formatMcpResult(raw: unknown): { text: string; isError: boolean } {
  if (!isPlainObject(raw)) {
    return { text: '[Slack MCP tool returned an invalid result]', isError: true };
  }
  const parts: string[] = [];
  if (Array.isArray(raw.content)) {
    for (const item of raw.content) {
      if (!isPlainObject(item)) continue;
      if (item.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text);
      } else if (item.type === 'resource' && isPlainObject(item.resource)) {
        const resource = item.resource;
        if (typeof resource.text === 'string') parts.push(resource.text);
        else parts.push('[resource content omitted]');
      } else if (typeof item.type === 'string') {
        parts.push(`[${sanitizeInline(item.type, 40)} content omitted]`);
      }
    }
  }
  if (parts.length === 0 && raw.structuredContent !== undefined) {
    try {
      const serialized = JSON.stringify(raw.structuredContent);
      if (typeof serialized === 'string') parts.push(serialized);
    } catch {
      parts.push('[unserializable structured content]');
    }
  }
  if (parts.length === 0) parts.push('[Slack MCP tool returned no content]');
  return { text: parts.join('\n'), isError: raw.isError === true };
}

function isAmbiguousWriteFailure(error: unknown): boolean {
  if (error instanceof SlackAccountAuthError || error instanceof SlackAccountUnavailableError) {
    return false;
  }
  if (error instanceof StreamableHTTPError) {
    if (typeof error.code === 'number') {
      return error.code >= 500 || error.code === 408 || error.code === 429;
    }
    return true;
  }
  if (error instanceof McpError) {
    return (
      error.code === ErrorCode.ConnectionClosed ||
      error.code === ErrorCode.RequestTimeout
    );
  }
  return true;
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  input: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  try {
    return await fetchImpl(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

async function closeTransport(connection: {
  client?: Client;
  transport?: StreamableHTTPClientTransport;
}): Promise<void> {
  if (connection.transport) {
    try {
      await connection.transport.terminateSession();
    } catch {
      // Terminating the remote MCP session is best effort.
    }
  }
  if (connection.client) {
    try {
      await connection.client.close();
    } catch {
      // Closing the local MCP client is best effort.
    }
  }
}

function makeDisabledService(): SlackAccountService {
  return {
    connectUrl(): string {
      throw new Error('Slack account connection is not configured');
    },
    status(): { connected: boolean; label: string } {
      return { connected: false, label: 'Not connected' };
    },
    async disconnect(): Promise<void> {},
    async handleCallback(): Promise<Response> {
      return staticPage(404, 'Not found', 'This page is not available.');
    },
    async connectTools(): Promise<SlackAccountTools> {
      return { tools: [], notices: [], close: async () => undefined };
    },
  };
}

export function createSlackAccountService(
  deps: SlackAccountServiceDeps,
): SlackAccountService {
  if (!deps || typeof deps !== 'object') {
    throw new Error('SlackAccountService dependencies are required');
  }
  const clientId = typeof deps.clientId === 'string' ? deps.clientId.trim() : '';
  const clientSecret =
    typeof deps.clientSecret === 'string' ? deps.clientSecret.trim() : '';
  const redirectUrl =
    typeof deps.redirectUrl === 'string' ? deps.redirectUrl.trim() : '';
  if (!clientId || !clientSecret || !redirectUrl) {
    return makeDisabledService();
  }
  if (
    !Array.isArray(deps.encryptionKeys) ||
    deps.encryptionKeys.length === 0
  ) {
    throw new Error('SlackAccountService requires at least one encryption key');
  }
  if (typeof deps.agentStateDir !== 'string' || deps.agentStateDir.length === 0) {
    throw new Error('SlackAccountService requires agentStateDir');
  }

  const now = deps.now ?? Date.now;
  const fetchImpl = deps.fetch ?? fetch;
  const agentStateDir = resolve(deps.agentStateDir);
  const clientInfo = deps.clientInfo ?? { name: 'slack-chatgpt-bot', version: '0.1.0' };
  const tokens = new SealedJsonStore<TokenRecord>({
    name: 'slack-account-tokens',
    filePath: join(agentStateDir, 'slack-accounts.json'),
    schema: tokenRecordSchema,
    keys: deps.encryptionKeys,
  });
  const pendingStates = new Map<string, PendingState>();
  const refreshes = new Map<string, Promise<TokenRecord>>();

  function signState(encodedPayload: string): string {
    return createHmac('sha256', clientSecret)
      .update(`slack-oauth-state.v1.${encodedPayload}`)
      .digest('base64url');
  }

  function pruneStates(): void {
    const current = now();
    for (const [id, record] of pendingStates) {
      if (current >= record.expiresAt) pendingStates.delete(id);
    }
    if (pendingStates.size >= MAX_PENDING_STATES) {
      const excess = pendingStates.size - MAX_PENDING_STATES + 1;
      let removed = 0;
      for (const id of pendingStates.keys()) {
        pendingStates.delete(id);
        removed += 1;
        if (removed >= excess) break;
      }
    }
  }

  function parseAndVerifyState(
    raw: string,
  ): { payload: StatePayload; record: PendingState } | undefined {
    if (raw.length > OAUTH_STATE_PAYLOAD_MAX_CHARS) return undefined;
    const dot = raw.indexOf('.');
    if (dot <= 0 || dot !== raw.lastIndexOf('.')) return undefined;
    const encoded = raw.slice(0, dot);
    const signature = raw.slice(dot + 1);
    if (!/^[A-Za-z0-9_-]+$/.test(encoded) || !/^[A-Za-z0-9_-]{32,128}$/.test(signature)) {
      return undefined;
    }
    const expected = signState(encoded);
    const actualBytes = Buffer.from(signature, 'utf8');
    const expectedBytes = Buffer.from(expected, 'utf8');
    if (
      actualBytes.length !== expectedBytes.length ||
      !timingSafeEqual(actualBytes, expectedBytes)
    ) {
      return undefined;
    }
    let payloadRaw: unknown;
    try {
      payloadRaw = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    } catch {
      return undefined;
    }
    const parsed = statePayloadSchema.safeParse(payloadRaw);
    if (!parsed.success) return undefined;
    const payload = parsed.data;
    const record = pendingStates.get(payload.id);
    if (!record) return undefined;
    // Consume synchronously before any await so the state is single-use even
    // under concurrent callbacks.
    pendingStates.delete(payload.id);
    if (record.userId !== payload.userId || record.teamId !== payload.teamId) {
      return undefined;
    }
    return { payload, record };
  }

  async function exchangeCode(
    code: string,
  ): Promise<
    | {
        ok: true;
        accessToken: string;
        refreshToken?: string;
        tokenType?: string;
        scopes: string[];
        expiresAt?: number;
        userId: string;
        teamId: string;
      }
    | { ok: false }
  > {
    let response: Response;
    try {
      response = await fetchWithTimeout(
        fetchImpl,
        SLACK_TOKEN_URL,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            code,
            redirect_uri: redirectUrl,
          }).toString(),
          redirect: 'manual',
        },
        OAUTH_REQUEST_TIMEOUT_MS,
      );
    } catch {
      return { ok: false };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false };
    }
    const data = await readJson(response);
    if (data === undefined) return { ok: false };
    const success = tokenExchangeResponseSchema.safeParse(data);
    if (!success.success) return { ok: false };
    const parsed = success.data;
    return {
      ok: true,
      accessToken: parsed.access_token,
      ...(parsed.refresh_token === undefined ? {} : { refreshToken: parsed.refresh_token }),
      ...(parsed.token_type === undefined ? {} : { tokenType: parsed.token_type }),
      scopes: parseScopes(parsed.scope),
      ...(parsed.expires_in === undefined
        ? {}
        : { expiresAt: now() + parsed.expires_in * 1000 }),
      userId: parsed.user_id,
      teamId: parsed.team.id,
    };
  }

  async function refreshTokens(
    userId: string,
    record: TokenRecord,
  ): Promise<TokenRecord> {
    if (!record.refreshToken) {
      await tokens.delete(userId).catch(() => undefined);
      throw new SlackAccountAuthError('Slack account cannot be refreshed');
    }
    let response: Response;
    try {
      response = await fetchWithTimeout(
        fetchImpl,
        SLACK_TOKEN_URL,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            grant_type: 'refresh_token',
            refresh_token: record.refreshToken,
          }).toString(),
          redirect: 'manual',
        },
        OAUTH_REQUEST_TIMEOUT_MS,
      );
    } catch {
      throw new SlackAccountUnavailableError('Slack token refresh failed');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new SlackAccountUnavailableError('Slack token refresh failed');
    }
    const data = await readJson(response);
    if (data === undefined) {
      throw new SlackAccountUnavailableError('Slack token refresh failed');
    }
    const failure = slackErrorResponseSchema.safeParse(data);
    if (failure.success) {
      const code = failure.data.error ?? '';
      if (Object.hasOwn(FATAL_REFRESH_ERRORS, code)) {
        await tokens.delete(userId).catch(() => undefined);
        throw new SlackAccountAuthError('Slack account authorization expired');
      }
      throw new SlackAccountUnavailableError('Slack token refresh was rejected');
    }
    const parsedResult = tokenRefreshResponseSchema.safeParse(data);
    if (!parsedResult.success) {
      throw new SlackAccountUnavailableError('Slack token refresh response was invalid');
    }
    const parsed = parsedResult.data;
    const next: TokenRecord = {
      userId: record.userId,
      teamId: record.teamId,
      accessToken: parsed.access_token,
      ...(parsed.refresh_token !== undefined
        ? { refreshToken: parsed.refresh_token }
        : record.refreshToken !== undefined
          ? { refreshToken: record.refreshToken }
          : {}),
      ...(parsed.token_type !== undefined
        ? { tokenType: parsed.token_type }
        : record.tokenType !== undefined
          ? { tokenType: record.tokenType }
          : {}),
      scopes:
        parsed.scope === undefined ? record.scopes : parseScopes(parsed.scope),
      ...(parsed.expires_in !== undefined
        ? { expiresAt: now() + parsed.expires_in * 1000 }
        : {}),
      connectedAt: record.connectedAt,
    };
    try {
      return await tokens.update(userId, (current) => {
        if (!current) throw new SlackAccountDisconnectedError();
        return next;
      });
    } catch (error) {
      if (error instanceof SlackAccountDisconnectedError) throw error;
      throw new SlackAccountUnavailableError('Slack token could not be saved');
    }
  }

  async function getAccessToken(
    userId: string,
    options: { forceRefresh?: boolean; staleToken?: string } = {},
  ): Promise<string | undefined> {
    const record = tokens.get(userId);
    if (!record) return undefined;
    const forceRefresh = options.forceRefresh === true;
    if (
      forceRefresh &&
      options.staleToken !== undefined &&
      record.accessToken !== options.staleToken
    ) {
      return record.accessToken;
    }
    const expiring =
      record.expiresAt !== undefined &&
      now() >= record.expiresAt - REFRESH_SKEW_MS;
    const expired =
      record.expiresAt !== undefined && now() >= record.expiresAt;
    const needsRefresh = forceRefresh || expiring;
    if (!needsRefresh) return record.accessToken;
    if (!record.refreshToken) {
      if (forceRefresh || expired) {
        await tokens.delete(userId).catch(() => undefined);
        return undefined;
      }
      return record.accessToken;
    }

    const inflight = refreshes.get(userId);
    if (inflight) {
      const refreshed = await inflight;
      return refreshed.accessToken;
    }

    const refreshPromise = refreshTokens(userId, record);
    const tracked: Promise<TokenRecord> = refreshPromise.finally(() => {
      if (refreshes.get(userId) === tracked) refreshes.delete(userId);
    });
    refreshes.set(userId, tracked);
    try {
      const refreshed = await tracked;
      return refreshed.accessToken;
    } catch (error) {
      if (error instanceof SlackAccountDisconnectedError) return undefined;
      throw error;
    }
  }

  async function revokeToken(token: string): Promise<void> {
    try {
      const response = await fetchWithTimeout(
        fetchImpl,
        SLACK_REVOKE_URL,
        {
          method: 'GET',
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json',
          },
          redirect: 'manual',
        },
        OAUTH_REQUEST_TIMEOUT_MS,
      );
      await response.body?.cancel().catch(() => undefined);
    } catch {
      // Local credentials are still removed; revocation is best effort.
    }
  }

  async function callSlackUserApi(
    userId: string,
    path: string,
    params: Record<string, string>,
  ): Promise<{ status: number; data: unknown } | undefined> {
    let token: string | undefined;
    try {
      token = await getAccessToken(userId);
    } catch {
      return undefined;
    }
    if (!token) return undefined;
    const query = new URLSearchParams(params).toString();
    const url = `${path}?${query}`;
    const send = async (bearer: string): Promise<Response> =>
      fetchWithTimeout(
        fetchImpl,
        url,
        {
          method: 'GET',
          headers: {
            authorization: `Bearer ${bearer}`,
            accept: 'application/json',
          },
          redirect: 'manual',
        },
        OAUTH_REQUEST_TIMEOUT_MS,
      );
    let response: Response;
    try {
      response = await send(token);
      if (response.status === 401) {
        let refreshed: string | undefined;
        try {
          refreshed = await getAccessToken(userId, {
            forceRefresh: true,
            staleToken: token,
          });
        } catch {
          refreshed = undefined;
        }
        if (refreshed && refreshed !== token) {
          await response.body?.cancel().catch(() => undefined);
          response = await send(refreshed);
        }
      }
    } catch {
      return undefined;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const data = await readJson(response);
    if (data === undefined) return undefined;
    return { status: response.status, data };
  }

  async function verifyPublicChannel(
    userId: string,
    channelId: string,
  ): Promise<boolean> {
    if (!SLACK_ID_PATTERN.test(channelId)) return false;
    const result = await callSlackUserApi(
      userId,
      SLACK_CONVERSATIONS_INFO_URL,
      { channel: channelId },
    );
    if (!result) return false;
    const parsed = channelInfoResponseSchema.safeParse(result.data);
    if (!parsed.success || parsed.data.ok !== true) return false;
    const channel = parsed.data.channel;
    if (!channel || channel.id !== channelId) return false;
    return (
      channel.is_channel === true &&
      channel.is_private === false &&
      channel.is_im === false &&
      channel.is_mpim === false &&
      channel.is_group === false
    );
  }

  function makeMcpFetch(
    userId: string,
    sessionSignal: AbortSignal,
  ): (url: string | URL, init?: RequestInit) => Promise<Response> {
    return async (url, init) => {
      let target: URL;
      try {
        target = new URL(typeof url === 'string' ? url : url.href);
      } catch {
        throw new Error('Slack MCP request URL is invalid');
      }
      if (
        target.protocol !== 'https:' ||
        target.origin !== SLACK_MCP_ORIGIN ||
        target.pathname !== SLACK_MCP_PATH ||
        target.search.length > 0
      ) {
        throw new Error('Slack MCP request must target the Slack-hosted MCP server');
      }
      if (sessionSignal.aborted) throw new Error('Slack tool session was closed');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET') {
        // Decline the optional server-to-client SSE stream so every request
        // stays bounded.
        return new Response(null, { status: 405 });
      }
      if (method !== 'POST' && method !== 'DELETE') {
        return new Response(null, { status: 405 });
      }
      const body = init?.body;
      const bodyReplayable =
        body === undefined ||
        body === null ||
        typeof body === 'string' ||
        body instanceof Uint8Array ||
        body instanceof ArrayBuffer;
      const baseSignal = init?.signal ?? undefined;
      const signal = AbortSignal.any([
        sessionSignal,
        ...(baseSignal ? [baseSignal] : []),
        AbortSignal.timeout(MCP_REQUEST_TIMEOUT_MS),
      ]);
      const send = async (token: string): Promise<Response> => {
        const headers = new Headers(init?.headers);
        headers.set('authorization', `Bearer ${token}`);
        return fetchImpl(target.href, {
          ...init,
          method,
          headers,
          redirect: 'manual',
          signal,
        });
      };
      const token = await getAccessToken(userId);
      if (!token) {
        throw new SlackAccountAuthError('Slack account is not connected');
      }
      let response = await send(token);
      if (response.status === 401 && bodyReplayable) {
        const refreshed = await getAccessToken(userId, {
          forceRefresh: true,
          staleToken: token,
        });
        if (!refreshed) {
          throw new SlackAccountAuthError('Slack account connection is no longer valid');
        }
        if (refreshed !== token) {
          await response.body?.cancel().catch(() => undefined);
          response = await send(refreshed);
        }
      }
      return response;
    };
  }

  return {
    connectUrl(input: { userId: string; teamId: string }): string {
      if (
        !input ||
        typeof input.userId !== 'string' ||
        input.userId.length === 0 ||
        input.userId.length > 200 ||
        typeof input.teamId !== 'string' ||
        input.teamId.length === 0 ||
        input.teamId.length > 200
      ) {
        throw new Error('Invalid Slack account connect input');
      }
      pruneStates();
      const id = randomBytes(24).toString('base64url');
      const expiresAt = now() + OAUTH_STATE_TTL_MS;
      const payload: StatePayload = {
        v: 1,
        id,
        userId: input.userId,
        teamId: input.teamId,
        exp: expiresAt,
      };
      const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString(
        'base64url',
      );
      const state = `${encoded}.${signState(encoded)}`;
      pendingStates.set(id, {
        userId: input.userId,
        teamId: input.teamId,
        expiresAt,
      });
      const url = new URL(SLACK_AUTHORIZE_URL);
      url.searchParams.set('client_id', clientId);
      url.searchParams.set('scope', SLACK_ACCOUNT_SCOPES.join(','));
      url.searchParams.set('redirect_uri', redirectUrl);
      url.searchParams.set('state', state);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('team', input.teamId);
      return url.toString();
    },

    status(userId: string): { connected: boolean; label: string } {
      if (typeof userId !== 'string' || userId.length === 0) {
        return { connected: false, label: 'Not connected' };
      }
      const record = tokens.get(userId);
      return record
        ? { connected: true, label: 'Slack account connected' }
        : { connected: false, label: 'Not connected' };
    },

    async disconnect(userId: string): Promise<void> {
      if (typeof userId !== 'string' || userId.length === 0) return;
      const inflight = refreshes.get(userId);
      if (inflight) {
        try {
          await inflight;
        } catch {
          // A failed refresh must not prevent local disconnect.
        }
      }
      const record = tokens.get(userId);
      await tokens.delete(userId);
      if (!record) return;
      await revokeToken(record.accessToken);
      if (
        record.refreshToken !== undefined &&
        record.refreshToken !== record.accessToken
      ) {
        await revokeToken(record.refreshToken);
      }
    },

    async handleCallback(request: Request): Promise<Response> {
      if (request.method !== 'GET') {
        const response = staticPage(405, 'Method not allowed', 'This page only accepts GET.');
        response.headers.set('allow', 'GET');
        return response;
      }
      let url: URL;
      try {
        url = new URL(request.url);
      } catch {
        return staticPage(400, 'Invalid request', 'This Slack connection link could not be processed.');
      }
      const stateRaw = url.searchParams.get('state');
      if (!stateRaw) {
        return staticPage(400, 'Invalid request', 'This Slack connection link is invalid or has expired.');
      }
      const verified = parseAndVerifyState(stateRaw);
      if (!verified) {
        return staticPage(400, 'Invalid request', 'This Slack connection link is invalid or has expired.');
      }
      if (now() >= verified.payload.exp || now() >= verified.record.expiresAt) {
        return staticPage(400, 'Link expired', 'This Slack connection link has expired. Please start again from Slack.');
      }
      const slackError = url.searchParams.get('error');
      const code = url.searchParams.get('code');
      if (slackError || !code || code.length > OAUTH_CODE_MAX_CHARS) {
        return staticPage(400, 'Not completed', 'Slack authorization was not completed. Please try again from Slack.');
      }
      const exchanged = await exchangeCode(code);
      if (!exchanged.ok) {
        return staticPage(502, 'Connection failed', 'Slack authorization could not be completed. Please try again.');
      }
      if (
        exchanged.userId !== verified.payload.userId ||
        exchanged.teamId !== verified.payload.teamId
      ) {
        return staticPage(
          403,
          'Workspace mismatch',
          'This Slack authorization did not match the requesting user and workspace.',
        );
      }
      const record: TokenRecord = {
        userId: exchanged.userId,
        teamId: exchanged.teamId,
        accessToken: exchanged.accessToken,
        ...(exchanged.refreshToken === undefined
          ? {}
          : { refreshToken: exchanged.refreshToken }),
        ...(exchanged.tokenType === undefined
          ? {}
          : { tokenType: exchanged.tokenType }),
        scopes: exchanged.scopes,
        ...(exchanged.expiresAt === undefined
          ? {}
          : { expiresAt: exchanged.expiresAt }),
        connectedAt: now(),
      };
      try {
        await tokens.set(exchanged.userId, record);
      } catch {
        return staticPage(500, 'Connection failed', 'Your Slack connection could not be saved. Please try again.');
      }
      return staticPage(200, 'Slack account connected', 'You can return to Slack and close this page.');
    },

    async connectTools(input): Promise<SlackAccountTools> {
      const notices: string[] = [];
      const closeEmpty = async (): Promise<void> => undefined;
      if (input.ctx.signal.aborted) {
        return { tools: [], notices, close: closeEmpty };
      }
      let initialToken: string | undefined;
      try {
        initialToken = await getAccessToken(input.ctx.userId);
      } catch (error) {
        notices.push(
          error instanceof SlackAccountAuthError
            ? 'Your Slack account connection has expired; reconnect your Slack account to use Slack tools.'
            : 'Slack account tools are unavailable right now.',
        );
        return { tools: [], notices, close: closeEmpty };
      }
      if (!initialToken) {
        return { tools: [], notices, close: closeEmpty };
      }

      let client: Client | undefined;
      let transport: StreamableHTTPClientTransport | undefined;
      let closed = false;
      const close = async (): Promise<void> => {
        if (closed) return;
        closed = true;
        await closeTransport({ client, transport });
      };

      try {
        transport = new StreamableHTTPClientTransport(
          new URL(SLACK_MCP_SERVER_URL),
          { fetch: makeMcpFetch(input.ctx.userId, input.ctx.signal) },
        );
        client = new Client(clientInfo);
        await client.connect(transport, {
          timeout: MCP_CONNECT_TIMEOUT_MS,
          signal: input.ctx.signal,
        });

        const rawTools: McpTool[] = [];
        const seenCursors = new Set<string>();
        let cursor: string | undefined;
        let truncated = false;
        for (let page = 0; page < MAX_MCP_LIST_PAGES; page += 1) {
          const listed = await client.listTools(
            cursor === undefined ? undefined : { cursor },
            {
              timeout: MCP_CONNECT_TIMEOUT_MS,
              signal: input.ctx.signal,
            },
          );
          const batch = Array.isArray(listed.tools) ? listed.tools : [];
          for (const tool of batch) {
            if (rawTools.length >= MAX_MCP_TOOLS) {
              truncated = true;
              break;
            }
            rawTools.push(tool);
          }
          const next =
            typeof listed.nextCursor === 'string' && listed.nextCursor.length > 0
              ? listed.nextCursor
              : undefined;
          if (next === undefined) break;
          if (rawTools.length >= MAX_MCP_TOOLS || seenCursors.has(next)) {
            truncated = true;
            break;
          }
          if (page === MAX_MCP_LIST_PAGES - 1) {
            truncated = true;
            break;
          }
          seenCursors.add(next);
          cursor = next;
        }
        if (truncated) {
          notices.push(
            `Slack account tools were limited to ${MAX_MCP_TOOLS}; some tools were omitted.`,
          );
        }

        const tools: ToolDef[] = [];
        const usedNames = new Set<string>();
        const inputSchemaZod = z.object({}).catchall(z.unknown());
        const activeClient = client;
        for (const rawTool of rawTools) {
          const rawName = typeof rawTool.name === 'string' ? rawTool.name : '';
          if (!TOOL_NAME_PATTERN.test(rawName) || usedNames.has(rawName)) {
            notices.push('A Slack tool with an invalid or duplicate name was skipped.');
            continue;
          }
          const inputJsonSchema =
            rawTool.inputSchema === undefined
              ? { type: 'object', properties: {} }
              : prepareInputSchema(rawTool.inputSchema, MAX_TOOL_SCHEMA_BYTES);
          if (inputJsonSchema === null) {
            notices.push(
              `Slack tool "${sanitizeInline(rawName, 80)}" was skipped because its input schema is invalid or too large.`,
            );
            continue;
          }
          usedNames.add(rawName);
          const kind = classifySlackMcpTool(rawName);
          const baseDescription =
            typeof rawTool.description === 'string' && rawTool.description.trim().length > 0
              ? rawTool.description.trim()
              : `Slack tool ${rawName}`;
          const policyNote =
            kind === 'read'
              ? 'Read-only Slack account tool. Outside the bot DM only public search and verified public channels are readable.'
              : 'Slack account write action; requires approval every time and is disabled in scheduled runs.';
          const description = truncateUtf8(
            `${sanitizeInline(baseDescription, MAX_TOOL_DESCRIPTION_CHARS)}\n${policyNote}`,
            MAX_TOOL_DESCRIPTION_CHARS,
          );
          const toolDef: ToolDef = {
            name: rawName,
            description,
            input: inputSchemaZod,
            inputJsonSchema,
            readOnly: kind === 'read',
            async run(
              toolInput: Record<string, unknown>,
              callCtx: ToolContext,
            ): Promise<ToolResult> {
              if (closed) {
                return { text: 'Error: Slack account tools are closed for this run.', isError: true };
              }
              if (
                callCtx.userId !== input.ctx.userId ||
                callCtx.teamId !== input.ctx.teamId
              ) {
                return {
                  text: 'Error: Slack tool call did not match the connected Slack account.',
                  isError: true,
                };
              }
              if (callCtx.signal.aborted) {
                return {
                  text: 'Error: the run was stopped before the Slack tool was called.',
                  isError: true,
                };
              }
              if (!isPlainObject(toolInput)) {
                return { text: 'Error: Slack tool arguments must be an object.', isError: true };
              }
              const decision = await evaluateSlackMcpToolPolicy({
                toolName: rawName,
                input: toolInput,
                isDm: callCtx.isDm,
                scheduled: callCtx.scheduled,
                verifyPublicChannel: (channelId) =>
                  verifyPublicChannel(input.ctx.userId, channelId),
              });
              if (decision.action === 'deny') {
                return { text: `Error: ${decision.reason}`, isError: true };
              }
              if (decision.action === 'approve') {
                let approved = false;
                try {
                  approved =
                    (await input.approve(
                      buildSlackMcpApprovalRequest({
                        toolName: rawName,
                        args: toolInput,
                      }),
                    )) === true;
                } catch {
                  return {
                    text: 'Error: Slack action approval failed; the action was not performed.',
                    isError: true,
                  };
                }
                if (!approved) {
                  return {
                    text: 'Error: Slack action was not approved; the action was not performed.',
                    isError: true,
                  };
                }
              }
              let rawResult: unknown;
              try {
                rawResult = await activeClient.callTool(
                  { name: rawName, arguments: toolInput },
                  undefined,
                  { timeout: MCP_REQUEST_TIMEOUT_MS, signal: callCtx.signal },
                );
              } catch (error) {
                if (kind === 'write') {
                  if (isAmbiguousWriteFailure(error)) {
                    return {
                      text: 'Error: the Slack write outcome is unknown because the connection dropped or timed out; it was not retried. Check Slack before trying again.',
                      isError: true,
                    };
                  }
                  return {
                    text: `Error: the Slack write failed: ${errorText(error)}`,
                    isError: true,
                  };
                }
                return {
                  text: `Error: the Slack tool call failed: ${errorText(error)}`,
                  isError: true,
                };
              }
              const formatted = formatMcpResult(rawResult);
              return {
                text: truncateUtf8(
                  labelUntrustedSlackContent(formatted.text),
                  MAX_TOOL_RESULT_BYTES,
                ),
                ...(formatted.isError ? { isError: true } : {}),
              };
            },
          };
          tools.push(toolDef);
        }

        return { tools, notices, close };
      } catch (error) {
        await close();
        notices.push(
          error instanceof SlackAccountAuthError
            ? 'Your Slack account connection has expired; reconnect your Slack account to use Slack tools.'
            : `Slack account tools are unavailable: ${errorText(error)}`,
        );
        return { tools: [], notices, close: closeEmpty };
      }
    },
  };
}
