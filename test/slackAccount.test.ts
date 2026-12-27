import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CallToolResult, Tool as McpTool } from '@modelcontextprotocol/sdk/types.js';
import type { ApprovalRequest, ToolContext, ToolDef } from '../src/contracts';
import type { EncryptionKey } from '../src/crypto';
import {
  createSlackAccountService,
  type SlackAccountService,
  type SlackAccountServiceDeps,
} from '../src/slack/account';
import {
  classifySlackMcpTool,
  evaluateSlackMcpToolPolicy,
  SLACK_UNTRUSTED_LABEL,
} from '../src/slack/accountPolicy';

const TEST_KEY: EncryptionKey = {
  id: 'test-key',
  key: Buffer.alloc(32, 7),
};
const CLIENT_ID = 'client-id';
const CLIENT_SECRET = 'client-secret';
const REDIRECT_URL = 'https://bot.example/slack/oauth/callback';
const tempDirs: string[] = [];

afterEach(() => {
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
  annotations?: Record<string, unknown>,
): McpTool {
  return {
    name,
    description,
    inputSchema: {
      type: 'object',
      properties: {},
    },
    ...(annotations === undefined ? {} : { annotations: annotations as McpTool['annotations'] }),
  };
}

type FakePlatformState = {
  now: number;
  exchangeUserId: string;
  exchangeTeamId: string;
  exchangeExpiresIn: number;
  exchangeRefreshToken: boolean;
  exchangeOverride?: (params: URLSearchParams) => unknown | Promise<unknown>;
  refreshOverride?: (params: URLSearchParams) => unknown | Promise<unknown>;
  refreshHold?: () => Promise<void>;
  tools: McpTool[];
  onCall?: (
    name: string,
    args: Record<string, unknown>,
  ) => CallToolResult | Promise<CallToolResult>;
  channels: Map<string, Record<string, unknown>>;
  exchangeRequests: URLSearchParams[];
  refreshRequests: URLSearchParams[];
  revokeTokens: string[];
  conversationCalls: string[];
  mcpCalls: Array<{ name: string; args: Record<string, unknown>; authorization: string }>;
  mcpAuthHeaders: string[];
  mcpDeletes: string[];
};

type FakePlatform = {
  state: FakePlatformState;
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
};

function makePlatform(): FakePlatform {
  let accessCounter = 0;
  let refreshCounter = 0;
  const state: FakePlatformState = {
    now: 1_000_000,
    exchangeUserId: 'U1',
    exchangeTeamId: 'T1',
    exchangeExpiresIn: 43_200,
    exchangeRefreshToken: true,
    tools: [],
    channels: new Map(),
    exchangeRequests: [],
    refreshRequests: [],
    revokeTokens: [],
    conversationCalls: [],
    mcpCalls: [],
    mcpAuthHeaders: [],
    mcpDeletes: [],
  };
  const json = (
    body: unknown,
    status = 200,
    headers: Record<string, string> = {},
  ): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });

  const fetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl);

    if (url.origin === 'https://slack.com' && url.pathname === '/api/oauth.v2.user.access') {
      const bodyText = typeof init?.body === 'string' ? init.body : '';
      const params = new URLSearchParams(bodyText);
      if (params.get('grant_type') === 'refresh_token') {
        state.refreshRequests.push(new URLSearchParams(params));
        if (state.refreshHold) {
          await state.refreshHold();
        }
        if (state.refreshOverride) {
          return json(await state.refreshOverride(params));
        }
        refreshCounter += 1;
        return json({
          ok: true,
          access_token: `xoxp-refreshed-${refreshCounter}`,
          refresh_token: `xoxe-rotated-${refreshCounter}`,
          expires_in: 43_200,
          token_type: 'Bearer',
        });
      }
      state.exchangeRequests.push(new URLSearchParams(params));
      if (state.exchangeOverride) {
        return json(await state.exchangeOverride(params));
      }
      accessCounter += 1;
      return json({
        ok: true,
        access_token: `xoxp-access-${accessCounter}`,
        token_type: 'Bearer',
        scope: 'chat:write,search:read.public',
        ...(state.exchangeRefreshToken
          ? {
              refresh_token: `xoxe-refresh-${accessCounter}`,
              expires_in: state.exchangeExpiresIn,
            }
          : {}),
        user_id: state.exchangeUserId,
        team: { id: state.exchangeTeamId, name: 'Test Workspace' },
      });
    }

    if (url.origin === 'https://slack.com' && url.pathname === '/api/auth.revoke') {
      const authorization = new Headers(init?.headers).get('authorization') ?? '';
      state.revokeTokens.push(
        authorization.startsWith('Bearer ') ? authorization.slice(7) : '',
      );
      return json({ ok: true, revoked: true });
    }

    if (url.origin === 'https://slack.com' && url.pathname === '/api/conversations.info') {
      const channelId = url.searchParams.get('channel') ?? '';
      state.conversationCalls.push(channelId);
      const channel = state.channels.get(channelId);
      return json(
        channel ? { ok: true, channel } : { ok: false, error: 'channel_not_found' },
      );
    }

    if (url.origin === 'https://mcp.slack.com' && url.pathname === '/mcp') {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET') return new Response(null, { status: 405 });
      const authorization = new Headers(init?.headers).get('authorization') ?? '';
      if (method === 'DELETE') {
        state.mcpDeletes.push(authorization);
        return new Response(null, { status: 405 });
      }
      if (method !== 'POST') return new Response(null, { status: 405 });
      state.mcpAuthHeaders.push(authorization);
      const bodyText = typeof init?.body === 'string' ? init.body : '{}';
      const message = JSON.parse(bodyText) as {
        id?: string | number;
        method?: string;
        params?: Record<string, unknown>;
      };
      if (message.id === undefined) {
        return new Response(null, { status: 202 });
      }
      const id = message.id;
      if (message.method === 'initialize') {
        const requestedVersion =
          typeof message.params?.protocolVersion === 'string'
            ? message.params.protocolVersion
            : '2025-06-18';
        return json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: requestedVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'slack-fake', version: '1.0.0' },
            },
          },
          200,
          { 'mcp-session-id': 'session-1' },
        );
      }
      if (message.method === 'tools/list') {
        return json({ jsonrpc: '2.0', id, result: { tools: state.tools } });
      }
      if (message.method === 'tools/call') {
        const name = typeof message.params?.name === 'string' ? message.params.name : '';
        const rawArgs = message.params?.arguments;
        const args =
          rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : {};
        state.mcpCalls.push({ name, args, authorization });
        if (state.onCall) {
          const result = await state.onCall(name, args);
          return json({ jsonrpc: '2.0', id, result });
        }
        return json({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `called ${name}` }] },
        });
      }
      return json({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: 'unknown method' },
      });
    }

    throw new Error(`unexpected fetch ${url.href}`);
  };
  return { state, fetch };
}

function makeService(
  platform: FakePlatform,
  overrides: Partial<SlackAccountServiceDeps> = {},
): {
  service: SlackAccountService;
  agentStateDir: string;
  fetch: FakePlatform['fetch'];
} {
  const root = makeTempDir('slack-account-test-');
  const agentStateDir = overrides.agentStateDir ?? join(root, 'state');
  mkdirSync(agentStateDir, { recursive: true });
  const service = createSlackAccountService({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    redirectUrl: REDIRECT_URL,
    encryptionKeys: [TEST_KEY],
    agentStateDir,
    now: () => platform.state.now,
    fetch: platform.fetch as unknown as typeof fetch,
    ...overrides,
  });
  return { service, agentStateDir, fetch: platform.fetch };
}

function stateFromConnectUrl(service: SlackAccountService, userId = 'U1', teamId = 'T1'): string {
  const url = new URL(service.connectUrl({ userId, teamId }));
  const state = url.searchParams.get('state');
  if (!state) throw new Error('missing state');
  return state;
}

async function callback(
  service: SlackAccountService,
  state: string,
  code = 'oauth-code-1',
): Promise<Response> {
  const url = new URL(REDIRECT_URL);
  url.searchParams.set('code', code);
  url.searchParams.set('state', state);
  return service.handleCallback(new Request(url.toString(), { method: 'GET' }));
}

async function connectUser(
  service: SlackAccountService,
  userId = 'U1',
  teamId = 'T1',
): Promise<Response> {
  return callback(service, stateFromConnectUrl(service, userId, teamId));
}

function makeCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    runId: 'run-1',
    userId: 'U1',
    teamId: 'T1',
    channelId: 'C1',
    threadTs: '1.000',
    messageTs: '1.000',
    isDm: false,
    scheduled: false,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function toolByName(tools: ToolDef[], name: string): ToolDef {
  const found = tools.find((tool) => tool.name === name);
  if (!found) throw new Error(`Missing tool ${name}`);
  return found;
}

function makeApprover(
  allow: boolean | (() => boolean) = true,
): {
  approve: (request: ApprovalRequest) => Promise<boolean>;
  requests: ApprovalRequest[];
  setAllow: (value: boolean | (() => boolean)) => void;
} {
  const requests: ApprovalRequest[] = [];
  let current = allow;
  return {
    requests,
    setAllow(value) {
      current = value;
    },
    async approve(request) {
      requests.push(request);
      return typeof current === 'function' ? current() : current;
    },
  };
}

function tokenFile(agentStateDir: string): string {
  return join(agentStateDir, 'slack-accounts.json');
}

describe('slack account oauth', () => {
  test('builds a signed user-token authorize URL and stores sealed tokens', async () => {
    const platform = makePlatform();
    const { service, agentStateDir } = makeService(platform);
    expect(service.status('U1')).toEqual({ connected: false, label: 'Not connected' });

    const connectUrl = new URL(service.connectUrl({ userId: 'U1', teamId: 'T1' }));
    expect(`${connectUrl.origin}${connectUrl.pathname}`).toBe(
      'https://slack.com/oauth/v2_user/authorize',
    );
    expect(connectUrl.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(connectUrl.searchParams.get('redirect_uri')).toBe(REDIRECT_URL);
    expect(connectUrl.searchParams.get('team')).toBe('T1');
    expect(connectUrl.searchParams.get('response_type')).toBe('code');
    const scopes = (connectUrl.searchParams.get('scope') ?? '').split(',');
    expect(scopes).toContain('search:read.public');
    expect(scopes).toContain('chat:write');
    expect(scopes).toContain('channels:history');
    const state = connectUrl.searchParams.get('state') ?? '';
    expect(state.split('.')).toHaveLength(2);

    const response = await callback(service, state, 'secret-code-value');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const html = await response.text();
    expect(html).toContain('Slack account connected');
    expect(html).not.toContain('secret-code-value');
    expect(html).not.toContain('xoxp-access-1');
    expect(html).not.toContain(state);

    expect(platform.state.exchangeRequests).toHaveLength(1);
    const exchangeBody = platform.state.exchangeRequests[0];
    expect(exchangeBody?.get('code')).toBe('secret-code-value');
    expect(exchangeBody?.get('client_id')).toBe(CLIENT_ID);
    expect(exchangeBody?.get('client_secret')).toBe(CLIENT_SECRET);
    expect(exchangeBody?.get('redirect_uri')).toBe(REDIRECT_URL);

    expect(service.status('U1').connected).toBe(true);
    expect(service.status('U2').connected).toBe(false);
    const filePath = tokenFile(agentStateDir);
    expect(existsSync(filePath)).toBe(true);
    const raw = readFileSync(filePath, 'utf8');
    expect(raw).not.toContain('xoxp-access-1');
    expect(raw).not.toContain('xoxe-refresh-1');
    expect(raw).not.toContain(CLIENT_SECRET);
    const stored = JSON.parse(raw) as Record<string, unknown>;
    expect(typeof stored.U1).toBe('string');
    expect(String(stored.U1).startsWith('v1:')).toBe(true);
  });

  test('rejects replayed state and does not exchange again', async () => {
    const platform = makePlatform();
    const { service } = makeService(platform);
    const state = stateFromConnectUrl(service);
    const first = await callback(service, state);
    expect(first.status).toBe(200);
    const replay = await callback(service, state, 'second-code');
    expect(replay.status).toBe(400);
    expect(platform.state.exchangeRequests).toHaveLength(1);
    expect(service.status('U1').connected).toBe(true);
  });

  test('rejects expired state', async () => {
    const platform = makePlatform();
    const { service } = makeService(platform);
    const state = stateFromConnectUrl(service);
    platform.state.now += 10 * 60_000 + 1;
    const response = await callback(service, state);
    expect(response.status).toBe(400);
    expect(platform.state.exchangeRequests).toHaveLength(0);
    expect(service.status('U1').connected).toBe(false);
  });

  test('rejects foreign, tampered, and unknown state', async () => {
    const platform = makePlatform();
    const dirA = join(makeTempDir('slack-account-a-'), 'state');
    const dirB = join(makeTempDir('slack-account-b-'), 'state');
    const a = makeService(platform, { agentStateDir: dirA });
    const b = makeService(platform, {
      agentStateDir: dirB,
      clientSecret: 'other-client-secret',
    });
    const foreignState = stateFromConnectUrl(b.service);
    expect((await callback(a.service, foreignState)).status).toBe(400);
    expect(platform.state.exchangeRequests).toHaveLength(0);

    const tampered = `${stateFromConnectUrl(a.service).slice(0, -1)}X`;
    expect((await callback(a.service, tampered)).status).toBe(400);
    expect(platform.state.exchangeRequests).toHaveLength(0);

    const unknown = `${stateFromConnectUrl(a.service).split('.')[0] ?? ''}.${'A'.repeat(43)}`;
    expect((await callback(a.service, unknown)).status).toBe(400);
    expect(platform.state.exchangeRequests).toHaveLength(0);

    const missing = await a.service.handleCallback(
      new Request(REDIRECT_URL, { method: 'GET' }),
    );
    expect(missing.status).toBe(400);
    expect(platform.state.exchangeRequests).toHaveLength(0);
  });

  test('rejects identity mismatch after the code exchange', async () => {
    const platform = makePlatform();
    const { service } = makeService(platform);
    platform.state.exchangeUserId = 'U2';
    const wrongUser = await connectUser(service, 'U1', 'T1');
    expect(wrongUser.status).toBe(403);
    expect(wrongUser.headers.get('x-content-type-options')).toBe('nosniff');
    const wrongUserText = await wrongUser.text();
    expect(wrongUserText).not.toContain('U2');
    expect(service.status('U1').connected).toBe(false);
    expect(service.status('U2').connected).toBe(false);

    platform.state.exchangeUserId = 'U1';
    platform.state.exchangeTeamId = 'T2';
    const wrongTeam = await connectUser(service, 'U1', 'T1');
    expect(wrongTeam.status).toBe(403);
    expect(service.status('U1').connected).toBe(false);
    expect(platform.state.exchangeRequests).toHaveLength(2);
  });

  test('disconnect revokes access and refresh tokens and clears local state', async () => {
    const platform = makePlatform();
    const { service, agentStateDir } = makeService(platform);
    expect((await connectUser(service)).status).toBe(200);
    expect(service.status('U1').connected).toBe(true);

    await service.disconnect('U1');
    expect(platform.state.revokeTokens).toEqual(['xoxp-access-1', 'xoxe-refresh-1']);
    expect(service.status('U1').connected).toBe(false);
    const raw = existsSync(tokenFile(agentStateDir))
      ? readFileSync(tokenFile(agentStateDir), 'utf8')
      : '{}';
    expect(raw).not.toContain('xoxp-access-1');
    expect(raw).not.toContain('xoxe-refresh-1');
    expect(JSON.parse(raw)).toEqual({});
  });

  test('refreshes once for concurrent callers and persists rotated refresh tokens', async () => {
    const platform = makePlatform();
    const { service, agentStateDir } = makeService(platform);
    platform.state.exchangeExpiresIn = 120;
    expect((await connectUser(service)).status).toBe(200);
    platform.state.now += 65_000;
    const gate = Promise.withResolvers<void>();
    platform.state.refreshHold = () => gate.promise;
    platform.state.tools = [makeTool('slack_search_public')];
    const approver = makeApprover(true);
    const ctx = makeCtx();

    const pendingA = service.connectTools({ ctx, approve: approver.approve });
    const pendingB = service.connectTools({ ctx, approve: approver.approve });
    expect(platform.state.refreshRequests).toHaveLength(1);
    gate.resolve();
    const [sessionA, sessionB] = await Promise.all([pendingA, pendingB]);
    expect(sessionA.tools.map((tool) => tool.name)).toEqual(['slack_search_public']);
    expect(sessionB.tools.map((tool) => tool.name)).toEqual(['slack_search_public']);
    expect(platform.state.refreshRequests).toHaveLength(1);
    const refreshBody = platform.state.refreshRequests[0];
    expect(refreshBody?.get('grant_type')).toBe('refresh_token');
    expect(refreshBody?.get('refresh_token')).toBe('xoxe-refresh-1');
    expect(refreshBody?.get('client_id')).toBe(CLIENT_ID);
    expect(refreshBody?.get('client_secret')).toBe(CLIENT_SECRET);
    expect(platform.state.mcpAuthHeaders.length).toBeGreaterThan(0);
    expect(
      platform.state.mcpAuthHeaders.every((header) => header === 'Bearer xoxp-refreshed-1'),
    ).toBe(true);
    const raw = readFileSync(tokenFile(agentStateDir), 'utf8');
    expect(raw).not.toContain('xoxp-refreshed-1');
    expect(raw).not.toContain('xoxe-rotated-1');

    await sessionA.close();
    await sessionB.close();

    platform.state.now += 43_200_000 - 30_000;
    const sessionC = await service.connectTools({ ctx, approve: approver.approve });
    expect(sessionC.tools).toHaveLength(1);
    expect(platform.state.refreshRequests).toHaveLength(2);
    expect(platform.state.refreshRequests[1]?.get('refresh_token')).toBe('xoxe-rotated-1');
    expect(platform.state.mcpAuthHeaders.at(-1)).toBe('Bearer xoxp-refreshed-2');
    await sessionC.close();
    platform.state.refreshHold = undefined;
  });

  test('removes credentials and reports when refresh is rejected as revoked', async () => {
    const platform = makePlatform();
    const { service } = makeService(platform);
    platform.state.exchangeExpiresIn = 120;
    expect((await connectUser(service)).status).toBe(200);
    platform.state.now += 65_000;
    platform.state.refreshOverride = async () => ({
      ok: false,
      error: 'invalid_refresh_token',
    });
    const session = await service.connectTools({
      ctx: makeCtx(),
      approve: makeApprover(true).approve,
    });
    expect(session.tools).toEqual([]);
    expect(session.notices.join('\n')).toContain('reconnect');
    expect(service.status('U1').connected).toBe(false);
  });

  test('callback pages are static, reject non-GET, and never reflect input', async () => {
    const platform = makePlatform();
    const { service } = makeService(platform);
    const post = await service.handleCallback(
      new Request(REDIRECT_URL, { method: 'POST', body: 'code=evil<script>' }),
    );
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET');
    expect(post.headers.get('content-security-policy')).toContain("default-src 'none'");
    const postText = await post.text();
    expect(postText).not.toContain('evil');
    expect(postText).not.toContain('<script>');

    const bad = await service.handleCallback(
      new Request(
        `${REDIRECT_URL}?state=%3Cscript%3Ealert(1)%3C%2Fscript%3E&code=%3Cimg%20src%3Dx%3E`,
        { method: 'GET' },
      ),
    );
    expect(bad.status).toBe(400);
    expect(bad.headers.get('cache-control')).toBe('no-store');
    const badText = await bad.text();
    expect(badText).not.toContain('script');
    expect(badText).not.toContain('img');
    expect(badText).not.toContain('alert');
  });

  test('disabled service is inert when configuration is missing', async () => {
    const root = makeTempDir('slack-account-disabled-');
    const service = createSlackAccountService({
      encryptionKeys: [TEST_KEY],
      agentStateDir: root,
      clientId: CLIENT_ID,
      clientSecret: '',
      redirectUrl: REDIRECT_URL,
    });
    expect(() => service.connectUrl({ userId: 'U1', teamId: 'T1' })).toThrow();
    expect(service.status('U1').connected).toBe(false);
    await expect(service.disconnect('U1')).resolves.toBeUndefined();
    const response = await service.handleCallback(new Request(REDIRECT_URL));
    expect(response.status).toBe(404);
    const session = await service.connectTools({
      ctx: makeCtx(),
      approve: makeApprover(true).approve,
    });
    expect(session.tools).toEqual([]);
    await session.close();
  });
});

describe('slack account MCP tools policy', () => {
  test('only public search and channels verified as public are readable outside the bot DM', async () => {
    const platform = makePlatform();
    platform.state.channels.set('C_PUBLIC', {
      id: 'C_PUBLIC',
      is_channel: true,
      is_private: false,
      is_im: false,
      is_mpim: false,
      is_group: false,
    });
    platform.state.channels.set('C_PRIVATE', {
      id: 'C_PRIVATE',
      is_channel: true,
      is_private: true,
      is_im: false,
      is_mpim: false,
      is_group: false,
    });
    platform.state.channels.set('C_GROUP', {
      id: 'C_GROUP',
      is_channel: false,
      is_private: true,
      is_im: false,
      is_mpim: false,
      is_group: true,
    });
    platform.state.tools = [
      makeTool('slack_read_channel'),
      makeTool('slack_search_public'),
      makeTool('slack_search_public_and_private'),
      makeTool('slack_read_file'),
    ];
    const { service } = makeService(platform);
    expect((await connectUser(service)).status).toBe(200);
    const approver = makeApprover(true);
    const session = await service.connectTools({
      ctx: makeCtx(),
      approve: approver.approve,
    });
    const readChannel = toolByName(session.tools, 'slack_read_channel');
    const searchPublic = toolByName(session.tools, 'slack_search_public');
    const searchAll = toolByName(session.tools, 'slack_search_public_and_private');
    const readFile = toolByName(session.tools, 'slack_read_file');
    const outside = makeCtx({ isDm: false });
    expect(readChannel.readOnly).toBe(true);

    const privateDenied = await readChannel.run({ channel_id: 'C_PRIVATE' }, outside);
    expect(privateDenied.isError).toBe(true);
    expect(privateDenied.text).toContain('verified as public');
    expect(platform.state.mcpCalls).toHaveLength(0);
    expect((await readChannel.run({ channel_id: 'C_GROUP' }, outside)).isError).toBe(true);
    expect((await readChannel.run({ channel_id: 'C_UNKNOWN' }, outside)).isError).toBe(true);
    expect((await readChannel.run({ channel_id: 'not an id' }, outside)).isError).toBe(true);
    expect(platform.state.mcpCalls).toHaveLength(0);

    const publicAllowed = await readChannel.run({ channel_id: 'C_PUBLIC' }, outside);
    expect(publicAllowed.isError).toBeUndefined();
    expect(publicAllowed.text).toContain(SLACK_UNTRUSTED_LABEL);
    expect(platform.state.mcpCalls).toHaveLength(1);
    expect(platform.state.mcpCalls[0]?.name).toBe('slack_read_channel');

    const publicSearch = await searchPublic.run({ query: 'hello' }, outside);
    expect(publicSearch.isError).toBeUndefined();
    expect(platform.state.mcpCalls).toHaveLength(2);

    const allSearchDenied = await searchAll.run({ query: 'hello' }, outside);
    expect(allSearchDenied.isError).toBe(true);
    const fileDenied = await readFile.run({ file_id: 'F1' }, outside);
    expect(fileDenied.isError).toBe(true);
    expect(platform.state.mcpCalls).toHaveLength(2);

    const dm = makeCtx({ isDm: true });
    const callsBeforeDm = platform.state.conversationCalls.length;
    const privateInDm = await readChannel.run({ channel_id: 'C_PRIVATE' }, dm);
    expect(privateInDm.isError).toBeUndefined();
    expect(platform.state.conversationCalls).toHaveLength(callsBeforeDm);
    const allSearchInDm = await searchAll.run({ query: 'hello' }, dm);
    expect(allSearchInDm.isError).toBeUndefined();
    expect(platform.state.mcpCalls).toHaveLength(4);
    expect(approver.requests).toHaveLength(0);
    await session.close();
  });

  test('unknown tools are writes, require approval every time, and ignore server read-only claims', async () => {
    const platform = makePlatform();
    platform.state.tools = [
      makeTool('slack_custom_action', 'Custom action', { readOnlyHint: true }),
      makeTool('slack_send_message', 'Send message'),
    ];
    const { service } = makeService(platform);
    expect((await connectUser(service)).status).toBe(200);
    const approver = makeApprover(true);
    const session = await service.connectTools({
      ctx: makeCtx(),
      approve: approver.approve,
    });
    const custom = toolByName(session.tools, 'slack_custom_action');
    const send = toolByName(session.tools, 'slack_send_message');
    expect(custom.readOnly).toBe(false);
    expect(send.readOnly).toBe(false);
    expect(custom.description).toContain('approval');
    expect(platform.state.tools.find((tool) => tool.name === 'slack_custom_action')?.annotations?.readOnlyHint).toBe(true);

    const ctx = makeCtx();
    const first = await custom.run({ foo: 'one' }, ctx);
    expect(first.isError).toBeUndefined();
    const second = await custom.run({ foo: 'two' }, ctx);
    expect(second.isError).toBeUndefined();
    expect(approver.requests).toHaveLength(2);
    expect(approver.requests[0]).toMatchObject({
      server: 'Slack',
      tool: 'slack_custom_action',
      args: { foo: 'one' },
      readOnlyHint: false,
    });
    expect(platform.state.mcpCalls).toHaveLength(2);

    const sent = await send.run({ channel_id: 'C1', message: 'hi' }, ctx);
    expect(sent.isError).toBeUndefined();
    expect(approver.requests).toHaveLength(3);
    expect(platform.state.mcpCalls).toHaveLength(3);

    approver.setAllow(false);
    const denied = await send.run({ channel_id: 'C1', message: 'blocked' }, ctx);
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain('not approved');
    expect(approver.requests).toHaveLength(4);
    expect(platform.state.mcpCalls).toHaveLength(3);
    await session.close();
  });

  test('scheduled runs never write, including unknown tools', async () => {
    const platform = makePlatform();
    platform.state.channels.set('C_PUBLIC', {
      id: 'C_PUBLIC',
      is_channel: true,
      is_private: false,
      is_im: false,
      is_mpim: false,
      is_group: false,
    });
    platform.state.tools = [
      makeTool('slack_send_message'),
      makeTool('slack_new_write_tool'),
      makeTool('slack_read_channel'),
    ];
    const { service } = makeService(platform);
    expect((await connectUser(service)).status).toBe(200);
    const approver = makeApprover(true);
    const session = await service.connectTools({
      ctx: makeCtx({ scheduled: true }),
      approve: approver.approve,
    });
    const send = toolByName(session.tools, 'slack_send_message');
    const unknown = toolByName(session.tools, 'slack_new_write_tool');
    const read = toolByName(session.tools, 'slack_read_channel');
    const scheduledOutside = makeCtx({ scheduled: true, isDm: false });
    const scheduledDm = makeCtx({ scheduled: true, isDm: true });

    const deniedSend = await send.run({ channel_id: 'C1', message: 'hi' }, scheduledOutside);
    expect(deniedSend.isError).toBe(true);
    expect(deniedSend.text).toContain('scheduled');
    const deniedUnknown = await unknown.run({ x: 1 }, scheduledDm);
    expect(deniedUnknown.isError).toBe(true);
    expect(deniedUnknown.text).toContain('scheduled');
    expect(approver.requests).toHaveLength(0);
    expect(platform.state.mcpCalls).toHaveLength(0);

    const allowedRead = await read.run({ channel_id: 'C_PUBLIC' }, scheduledOutside);
    expect(allowedRead.isError).toBeUndefined();
    expect(platform.state.mcpCalls).toHaveLength(1);
    await session.close();
  });

  test('a dropped write is not retried and is reported as unknown', async () => {
    const platform = makePlatform();
    platform.state.tools = [makeTool('slack_send_message')];
    platform.state.onCall = () => {
      throw new TypeError('fetch failed: socket hang up');
    };
    const { service } = makeService(platform);
    expect((await connectUser(service)).status).toBe(200);
    const approver = makeApprover(true);
    const session = await service.connectTools({
      ctx: makeCtx(),
      approve: approver.approve,
    });
    const send = toolByName(session.tools, 'slack_send_message');
    const result = await send.run(
      { channel_id: 'C1', message: 'hello' },
      makeCtx(),
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain('unknown');
    expect(result.text).toContain('not retried');
    expect(approver.requests).toHaveLength(1);
    expect(platform.state.mcpCalls).toHaveLength(1);
    await session.close();
  });

  test('returned content is neutralised and labelled untrusted, and close is idempotent', async () => {
    const platform = makePlatform();
    platform.state.tools = [makeTool('slack_search_public')];
    platform.state.onCall = () => ({
      content: [
        {
          type: 'text',
          text: '<!channel> ping <@U1> \u0000 hidden',
        },
      ],
    });
    const { service } = makeService(platform);
    expect((await connectUser(service)).status).toBe(200);
    const session = await service.connectTools({
      ctx: makeCtx(),
      approve: makeApprover(true).approve,
    });
    const search = toolByName(session.tools, 'slack_search_public');
    const outside = makeCtx({ isDm: false });
    const result = await search.run({ query: 'hello' }, outside);
    expect(result.isError).toBeUndefined();
    expect(result.text.startsWith(SLACK_UNTRUSTED_LABEL)).toBe(true);
    expect(result.text).toContain('<\u200b!channel>');
    expect(result.text).not.toContain('<!channel>');
    expect(result.text).not.toContain('\u0000');

    await session.close();
    await session.close();
    const afterClose = await search.run({ query: 'again' }, outside);
    expect(afterClose.isError).toBe(true);
    expect(afterClose.text).toContain('closed');
  });

  test('policy classifies unknown tools as writes and fails closed on verifier errors', async () => {
    expect(classifySlackMcpTool('slack_search_public')).toBe('read');
    expect(classifySlackMcpTool('slack_brand_new_tool')).toBe('write');

    const unknownDecision = await evaluateSlackMcpToolPolicy({
      toolName: 'slack_brand_new_tool',
      input: {},
      isDm: false,
      scheduled: false,
      verifyPublicChannel: async () => true,
    });
    expect(unknownDecision).toEqual({ action: 'approve', kind: 'write' });

    const scheduledDecision = await evaluateSlackMcpToolPolicy({
      toolName: 'slack_brand_new_tool',
      input: {},
      isDm: true,
      scheduled: true,
      verifyPublicChannel: async () => true,
    });
    expect(scheduledDecision.action).toBe('deny');

    const verifierError = await evaluateSlackMcpToolPolicy({
      toolName: 'slack_read_channel',
      input: { channel_id: 'C_PUBLIC' },
      isDm: false,
      scheduled: false,
      verifyPublicChannel: async () => {
        throw new Error('Slack unavailable');
      },
    });
    expect(verifierError.action).toBe('deny');
  });
});
