import { afterEach, describe, expect, test } from 'bun:test';
import {
  createHash,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ChatGptAuthError,
  createChatGptAuth,
  type ChatGptAuth,
  type ChatGptAuthDeps,
  type ChatGptAuthErrorCode,
} from '../src/chatgptAuth';
import type { EncryptionKey } from '../src/crypto';

const TEST_KEY: EncryptionKey = {
  id: 'test-key',
  key: Buffer.alloc(32, 9),
};
const ISSUER = 'https://auth.openai.com';
const FULL_SCOPE = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

type SigningKey = {
  kid: string;
  privateKey: KeyObject;
  jwk: Record<string, unknown>;
};

function generateSigningKey(kid: string): SigningKey {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const exported = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  return {
    kid,
    privateKey,
    jwk: { ...exported, kid, alg: 'RS256', use: 'sig' },
  };
}

const KEY = generateSigningKey('kid-1');
const OTHER_KEY = generateSigningKey('kid-2');

type CodeEntry = {
  nonce: string;
  clientId: string;
  subject?: string;
  email?: string;
  scope?: string;
  accessToken?: string;
  refreshToken?: string | null;
  expiresIn?: number;
  tokenType?: string;
  idToken?: string;
  signKey?: KeyObject;
  header?: Record<string, unknown>;
  payload?: Record<string, unknown>;
};

function buildIdToken(entry: CodeEntry, now: () => number): string {
  if (entry.idToken !== undefined) return entry.idToken;
  const header = { alg: 'RS256', kid: KEY.kid, typ: 'JWT', ...(entry.header ?? {}) };
  const seconds = Math.floor(now() / 1000);
  const payload = {
    iss: ISSUER,
    aud: entry.clientId,
    exp: seconds + 3600,
    iat: seconds,
    sub: entry.subject ?? 'sub-1',
    email: entry.email ?? 'user@example.com',
    nonce: entry.nonce,
    ...(entry.payload ?? {}),
  };
  const headerPart = Buffer.from(JSON.stringify(header)).toString('base64url');
  const payloadPart = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signingInput = `${headerPart}.${payloadPart}`;
  const signature =
    header.alg === 'none'
      ? Buffer.alloc(0)
      : sign('RSA-SHA256', Buffer.from(signingInput), entry.signKey ?? KEY.privateKey);
  return `${signingInput}.${signature.toString('base64url')}`;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createFakeOpenAi(key: SigningKey, now: () => number) {
  const state = {
    jwksKeys: [key.jwk] as Record<string, unknown>[],
    codes: new Map<string, CodeEntry>(),
    tokenRequests: [] as URLSearchParams[],
    refreshRequests: [] as URLSearchParams[],
    revokeRequests: [] as URLSearchParams[],
    jwksRequests: 0,
    exchangeOverride: undefined as
      | ((params: URLSearchParams, entry: CodeEntry | undefined) => Response | Promise<Response>)
      | undefined,
    refreshOverride: undefined as
      | ((params: URLSearchParams) => Response | Promise<Response>)
      | undefined,
    refreshGate: undefined as Promise<void> | undefined,
    refreshStarted: undefined as (() => void) | undefined,
    revokeResponses: [] as Array<Response | 'network'>,
    tokenCounter: 0,
    refreshCounter: 0,
  };
  const fetchImpl = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const raw =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    const params = new URLSearchParams(bodyText);
    if (url.origin !== 'https://auth.openai.com') {
      throw new Error(`unexpected origin ${url.origin}`);
    }
    if (url.pathname === '/.well-known/jwks.json') {
      state.jwksRequests += 1;
      return jsonResponse({ keys: state.jwksKeys });
    }
    if (url.pathname === '/api/accounts/oauth/token') {
      if (params.get('grant_type') === 'refresh_token') {
        state.refreshRequests.push(new URLSearchParams(params));
        state.refreshStarted?.();
        if (state.refreshGate) await state.refreshGate;
        if (state.refreshOverride) return state.refreshOverride(params);
        state.refreshCounter += 1;
        return jsonResponse({
          access_token: `access-refreshed-${state.refreshCounter}`,
          refresh_token: `refresh-rotated-${state.refreshCounter}`,
          token_type: 'Bearer',
          expires_in: 3600,
          scope: FULL_SCOPE,
        });
      }
      state.tokenRequests.push(new URLSearchParams(params));
      const code = params.get('code') ?? '';
      const entry = state.codes.get(code);
      if (state.exchangeOverride) return state.exchangeOverride(params, entry);
      if (!entry) return jsonResponse({ error: 'invalid_grant' }, 400);
      state.tokenCounter += 1;
      return jsonResponse({
        access_token: entry.accessToken ?? `access-${state.tokenCounter}`,
        ...(entry.refreshToken === null
          ? {}
          : { refresh_token: entry.refreshToken ?? `refresh-${state.tokenCounter}` }),
        id_token: buildIdToken(entry, now),
        token_type: entry.tokenType ?? 'Bearer',
        expires_in: entry.expiresIn ?? 3600,
        scope: entry.scope ?? FULL_SCOPE,
      });
    }
    if (url.pathname === '/api/accounts/oauth/revoke') {
      state.revokeRequests.push(new URLSearchParams(params));
      const next = state.revokeResponses.shift();
      if (next === 'network') throw new Error('network down');
      if (next instanceof Response) return next;
      return new Response(null, { status: 200 });
    }
    throw new Error(`unexpected path ${url.pathname}`);
  };
  return {
    state,
    fetch: fetchImpl,
    registerCode(code: string, entry: CodeEntry): void {
      state.codes.set(code, entry);
    },
  };
}

type ParsedAttempt = {
  authorizeUrl: URL;
  clientId: string;
  state: string;
  nonce: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  resource: string;
  hostId: string;
};

function parseAuthorize(authorizeUrl: string): ParsedAttempt {
  const url = new URL(authorizeUrl);
  return {
    authorizeUrl: url,
    clientId: url.searchParams.get('client_id') ?? '',
    state: url.searchParams.get('state') ?? '',
    nonce: url.searchParams.get('nonce') ?? '',
    redirectUri: url.searchParams.get('redirect_uri') ?? '',
    codeChallenge: url.searchParams.get('code_challenge') ?? '',
    codeChallengeMethod: url.searchParams.get('code_challenge_method') ?? '',
    scope: url.searchParams.get('scope') ?? '',
    resource: url.searchParams.get('resource') ?? '',
    hostId: url.searchParams.get('ext_agent_host_id') ?? '',
  };
}

function makeCallback(
  attempt: ParsedAttempt,
  options: {
    url?: string;
    code?: string | null;
    state?: string | null;
    clientId?: string | null;
    error?: string;
    extra?: Record<string, string>;
  } = {},
): string {
  const url = new URL(options.url ?? attempt.redirectUri);
  if (options.error !== undefined) url.searchParams.set('error', options.error);
  if (options.code !== null) url.searchParams.set('code', options.code ?? 'code');
  if (options.state !== null) url.searchParams.set('state', options.state ?? attempt.state);
  if (options.clientId !== undefined && options.clientId !== null) {
    url.searchParams.set('client_id', options.clientId);
  }
  for (const [name, value] of Object.entries(options.extra ?? {})) {
    url.searchParams.set(name, value);
  }
  return url.toString();
}

let codeCounter = 0;
let clientCounter = 0;

function nextCode(): string {
  codeCounter += 1;
  return `code-${codeCounter}`;
}

function nextClientId(): string {
  clientCounter += 1;
  return `oaiapp_test_${clientCounter}`;
}

function createEnv(overrides: Partial<ChatGptAuthDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'chatgpt-auth-test-'));
  tempDirs.push(dir);
  const filePath = join(dir, 'chatgpt-auth.json');
  let nowMs = 1_800_000_000_000;
  const now = (): number => nowMs;
  const fake = createFakeOpenAi(KEY, now);
  const deps: ChatGptAuthDeps = {
    isAllowed: () => true,
    filePath,
    keys: [TEST_KEY],
    fetch: fake.fetch,
    now,
    sleep: async () => undefined,
    ...overrides,
  };
  const auth = createChatGptAuth(deps);
  return {
    dir,
    filePath,
    now,
    setNow(value: number): void {
      nowMs = value;
    },
    advance(ms: number): void {
      nowMs += ms;
    },
    fake,
    auth,
    another(extra: Partial<ChatGptAuthDeps> = {}): ChatGptAuth {
      return createChatGptAuth({ ...deps, ...extra });
    },
  };
}

type Env = ReturnType<typeof createEnv>;

type LoginOptions = {
  code?: string;
  clientId?: string;
  subject?: string;
  email?: string;
  includeClientId?: boolean;
  entry?: Partial<CodeEntry>;
  callback?: Parameters<typeof makeCallback>[1];
};

async function signIn(env: Env, auth: ChatGptAuth, userId: string, options: LoginOptions = {}) {
  const begin = await auth.begin(userId);
  const attempt = parseAuthorize(begin.authorizeUrl);
  const dynamic = attempt.clientId === 'dynamic_agent_client';
  const issuedClientId = options.clientId ?? (dynamic ? nextClientId() : attempt.clientId);
  const code = options.code ?? nextCode();
  env.fake.registerCode(code, {
    nonce: attempt.nonce,
    clientId: issuedClientId,
    subject: options.subject ?? 'sub-1',
    email: options.email ?? 'user@example.com',
    ...(options.entry ?? {}),
  });
  const includeClientId = options.includeClientId ?? dynamic;
  const callbackUrl = makeCallback(attempt, {
    code,
    state: attempt.state,
    ...(includeClientId ? { clientId: issuedClientId } : {}),
    ...(options.callback ?? {}),
  });
  const result = await auth.complete(userId, callbackUrl);
  return {
    begin,
    attempt,
    code,
    issuedClientId,
    callbackUrl,
    result,
  };
}

async function expectCode(
  promise: Promise<unknown>,
  code: ChatGptAuthErrorCode,
  secrets: readonly string[] = [],
): Promise<ChatGptAuthError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ChatGptAuthError);
    const authError = error as ChatGptAuthError;
    expect(authError.code).toBe(code);
    for (const secret of secrets) {
      expect(authError.message).not.toContain(secret);
      expect(String(authError.stack ?? '')).not.toContain(secret);
    }
    return authError;
  }
  throw new Error(`expected ChatGptAuthError(${code})`);
}

function expectCodeSync(
  action: () => unknown,
  code: ChatGptAuthErrorCode,
): ChatGptAuthError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(ChatGptAuthError);
    const authError = error as ChatGptAuthError;
    expect(authError.code).toBe(code);
    return authError;
  }
  throw new Error(`expected ChatGptAuthError(${code})`);
}

describe('ChatGPT auth authorization', () => {
  test('rejects users not allowed at begin, complete and token use, but allows cancel and remove', async () => {
    const env = createEnv({
      isAllowed: (userId) => userId === 'UALICE',
    });
    await expectCode(env.auth.begin('UBOB'), 'not_allowed');
    await expectCode(env.auth.complete('UBOB', 'http://127.0.0.1:1455/auth/callback?state=x'), 'not_allowed');
    await expectCode(env.auth.getAccessToken('UBOB'), 'not_allowed');
    await env.auth.remove('UBOB');
    expect(() => env.auth.cancel('UBOB')).not.toThrow();
    expect(env.auth.status('UBOB')).toEqual({ connected: false, label: 'Not connected' });

    const signedIn = await signIn(env, env.auth, 'UALICE', { subject: 'sub-alice' });
    expect(env.auth.status('UALICE').connected).toBe(true);
    expect(await env.auth.getAccessToken('UALICE')).toBe('access-1');

    const restricted = createEnv({
      isAllowed: (userId) => userId === 'UBOB',
    });
    await expectCode(restricted.auth.begin('UALICE'), 'not_allowed');
    expect(restricted.auth.status('UALICE')).toEqual({ connected: false, label: 'Not connected' });

    expect(signedIn.issuedClientId).toBeTruthy();

    const disabled = createEnv({ isAllowed: undefined });
    await expectCode(disabled.auth.begin('UALICE'), 'not_allowed');
    await expectCode(disabled.auth.getAccessToken('UALICE'), 'not_allowed');
    await disabled.auth.remove('UALICE');
    expect(() => disabled.auth.cancel('UALICE')).not.toThrow();
  });

  test('gate is re-evaluated on every token use', async () => {
    let allowed = true;
    const env = createEnv({ isAllowed: () => allowed });
    await signIn(env, env.auth, 'UALICE', { subject: 'sub-alice' });
    expect(await env.auth.getAccessToken('UALICE')).toBe('access-1');
    allowed = false;
    await expectCode(env.auth.getAccessToken('UALICE'), 'not_allowed');
    await expectCode(env.auth.begin('UALICE'), 'not_allowed');
    await env.auth.remove('UALICE');
    allowed = true;
    expect(env.auth.status('UALICE')).toEqual({ connected: false, label: 'Not connected' });
    await expectCode(env.auth.getAccessToken('UALICE'), 'missing');
    const fileText = readFileSync(env.filePath, 'utf8');
    expect(fileText).not.toContain('access-1');
    expect(fileText).not.toContain('refresh-1');
  });

  test('begin creates a PKCE request and persists one opaque host id for the server', async () => {
    const env = createEnv();
    const first = await env.auth.begin('UALICE');
    const attempt = parseAuthorize(first.authorizeUrl);
    expect(attempt.authorizeUrl.origin + attempt.authorizeUrl.pathname).toBe(
      'https://auth.openai.com/api/accounts/authorize',
    );
    expect(attempt.clientId).toBe('dynamic_agent_client');
    expect(attempt.authorizeUrl.searchParams.get('agent_name_hint')).toBe('slack_chatgpt_bot');
    expect(attempt.hostId).toMatch(
      /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(attempt.authorizeUrl.searchParams.get('response_type')).toBe('code');
    expect(attempt.redirectUri).toBe('http://127.0.0.1:1455/auth/callback');
    expect(attempt.scope).toBe(FULL_SCOPE);
    expect(attempt.resource).toBe('https://api.openai.com/v1');
    expect(attempt.state.length).toBeGreaterThanOrEqual(32);
    expect(attempt.nonce.length).toBeGreaterThanOrEqual(32);
    expect(attempt.codeChallengeMethod).toBe('S256');
    expect(attempt.codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(attempt.authorizeUrl.searchParams.get('id_token_hint')).toBeNull();
    expect(attempt.authorizeUrl.searchParams.get('login_hint')).toBeNull();
    expect(first.expiresAt).toBe(env.now() + 10 * 60_000);

    const second = await env.auth.begin('UBOB');
    const secondAttempt = parseAuthorize(second.authorizeUrl);
    expect(secondAttempt.hostId).toBe(attempt.hostId);
    expect(secondAttempt.state).not.toBe(attempt.state);
    expect(secondAttempt.nonce).not.toBe(attempt.nonce);
    expect(secondAttempt.codeChallenge).not.toBe(attempt.codeChallenge);

    const restarted = env.another();
    const third = await restarted.begin('UALICE');
    expect(parseAuthorize(third.authorizeUrl).hostId).toBe(attempt.hostId);
  });

  test('completes the exchange with the PKCE verifier and exact callback URI', async () => {
    const env = createEnv();
    const signedIn = await signIn(env, env.auth, 'UALICE', {
      clientId: 'oaiapp_issued_1',
      subject: 'sub-alice',
      email: 'alice@example.com',
    });
    expect(env.fake.state.tokenRequests).toHaveLength(1);
    const exchange = env.fake.state.tokenRequests[0]!;
    expect(exchange.get('grant_type')).toBe('authorization_code');
    expect(exchange.get('client_id')).toBe('oaiapp_issued_1');
    expect(exchange.get('code')).toBe(signedIn.code);
    expect(exchange.get('redirect_uri')).toBe('http://127.0.0.1:1455/auth/callback');
    expect(exchange.get('resource')).toBe('https://api.openai.com/v1');
    expect(exchange.get('client_secret')).toBeNull();
    const verifier = exchange.get('code_verifier') ?? '';
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    const expectedChallenge = createHash('sha256').update(verifier).digest('base64url');
    expect(expectedChallenge).toBe(signedIn.attempt.codeChallenge);
    expect(signedIn.result.label).toBe('alice@example.com');
    expect(env.auth.status('UALICE')).toEqual({
      connected: true,
      label: 'alice@example.com',
    });

    const fileText = readFileSync(env.filePath, 'utf8');
    expect(fileText).not.toContain('access-1');
    expect(fileText).not.toContain('refresh-1');
    expect(fileText).not.toContain('eyJ');
    expect(fileText).not.toContain('alice@example.com');

    const reloaded = env.another();
    expect(reloaded.status('UALICE')).toEqual({
      connected: true,
      label: 'alice@example.com',
    });
    expect(await reloaded.getAccessToken('UALICE')).toBe('access-1');
  });

  test('returning sign-in reuses the issued client id and retains hints', async () => {
    const env = createEnv();
    const first = await signIn(env, env.auth, 'UALICE', {
      clientId: 'oaiapp_returning_1',
      subject: 'sub-alice',
      email: 'alice@example.com',
    });
    const storedIdToken = buildIdToken(env.fake.state.codes.get(first.code)!, env.now);

    const secondBegin = await env.auth.begin('UALICE');
    const attempt = parseAuthorize(secondBegin.authorizeUrl);
    expect(attempt.clientId).toBe('oaiapp_returning_1');
    expect(attempt.authorizeUrl.searchParams.get('agent_name_hint')).toBeNull();
    expect(attempt.hostId).toBe(first.attempt.hostId);
    expect(attempt.authorizeUrl.searchParams.get('id_token_hint')).toBeNull();
    expect(secondBegin.authorizeUrl).not.toContain(storedIdToken);
    expect(attempt.authorizeUrl.searchParams.get('login_hint')).toBe('alice@example.com');

    const code = nextCode();
    env.fake.registerCode(code, {
      nonce: attempt.nonce,
      clientId: 'oaiapp_returning_1',
      subject: 'sub-alice',
      email: 'alice@example.com',
    });
    const callbackUrl = makeCallback(attempt, { code, state: attempt.state });
    const result = await env.auth.complete('UALICE', callbackUrl);
    expect(result.label).toBe('alice@example.com');

    // The callback may also include the same client id.
    const anotherBegin = await env.auth.begin('UALICE');
    const anotherAttempt = parseAuthorize(anotherBegin.authorizeUrl);
    const secondCode = nextCode();
    env.fake.registerCode(secondCode, {
      nonce: anotherAttempt.nonce,
      clientId: 'oaiapp_returning_1',
      subject: 'sub-alice',
      email: 'alice@example.com',
    });
    const withClientId = makeCallback(anotherAttempt, {
      code: secondCode,
      state: anotherAttempt.state,
      clientId: 'oaiapp_returning_1',
    });
    await expect(env.auth.complete('UALICE', withClientId)).resolves.toMatchObject({
      label: 'alice@example.com',
    });

    // A different callback client id is refused before exchange.
    const thirdBegin = await env.auth.begin('UALICE');
    const thirdAttempt = parseAuthorize(thirdBegin.authorizeUrl);
    const requestsBefore = env.fake.state.tokenRequests.length;
    await expectCode(
      env.auth.complete(
        'UALICE',
        makeCallback(thirdAttempt, {
          code: nextCode(),
          state: thirdAttempt.state,
          clientId: 'oaiapp_other',
        }),
      ),
      'invalid_callback',
    );
    expect(env.fake.state.tokenRequests).toHaveLength(requestsBefore);
  });

  test('cancels attempts per user and expires attempts after ten minutes', async () => {
    const env = createEnv();
    const cancelled = await env.auth.begin('UALICE');
    const cancelledAttempt = parseAuthorize(cancelled.authorizeUrl);
    env.auth.cancel('UALICE');
    await expectCode(
      env.auth.complete(
        'UALICE',
        makeCallback(cancelledAttempt, {
          code: 'code',
          clientId: 'oaiapp_x',
        }),
      ),
      'invalid_callback',
    );

    const begin = await env.auth.begin('UALICE');
    const attempt = parseAuthorize(begin.authorizeUrl);
    env.advance(10 * 60_000);
    const code = nextCode();
    env.fake.registerCode(code, {
      nonce: attempt.nonce,
      clientId: 'oaiapp_expired',
    });
    await expectCode(
      env.auth.complete(
        'UALICE',
        makeCallback(attempt, {
          code,
          clientId: 'oaiapp_expired',
        }),
      ),
      'expired',
    );
    expect(env.fake.state.tokenRequests).toHaveLength(0);
  });
});

describe('ChatGPT auth callback validation', () => {
  test('validates state before error/code and makes attempts single-use', async () => {
    const env = createEnv();
    const begin = await env.auth.begin('UALICE');
    const attempt = parseAuthorize(begin.authorizeUrl);

    const wrongState = makeCallback(attempt, {
      error: 'access_denied',
      state: 'wrong-state',
      clientId: 'oaiapp_1',
    });
    await expectCode(env.auth.complete('UALICE', wrongState), 'invalid_callback', [
      wrongState,
      attempt.state,
    ]);
    expect(env.fake.state.tokenRequests).toHaveLength(0);

    // Wrong state did not consume the legitimate attempt.
    const code = nextCode();
    env.fake.registerCode(code, {
      nonce: attempt.nonce,
      clientId: 'oaiapp_1',
    });
    const validCallback = makeCallback(attempt, { code, clientId: 'oaiapp_1' });
    await expect(env.auth.complete('UALICE', validCallback)).resolves.toEqual({
      label: 'user@example.com',
    });
    expect(env.fake.state.tokenRequests).toHaveLength(1);

    await expectCode(env.auth.complete('UALICE', validCallback), 'invalid_callback', [
      validCallback,
      code,
    ]);
    expect(env.fake.state.tokenRequests).toHaveLength(1);
  });

  test('does not let one Slack user complete another user attempt with a swapped callback', async () => {
    const env = createEnv();
    const beginAlice = await env.auth.begin('UALICE');
    const aliceAttempt = parseAuthorize(beginAlice.authorizeUrl);
    const beginBob = await env.auth.begin('UBOB');
    const bobAttempt = parseAuthorize(beginBob.authorizeUrl);

    const aliceCode = nextCode();
    env.fake.registerCode(aliceCode, {
      nonce: aliceAttempt.nonce,
      clientId: 'oaiapp_alice',
      subject: 'sub-alice',
      email: 'alice@example.com',
    });
    const aliceCallback = makeCallback(aliceAttempt, {
      code: aliceCode,
      clientId: 'oaiapp_alice',
    });

    await expectCode(env.auth.complete('UBOB', aliceCallback), 'invalid_callback', [
      aliceCallback,
      aliceCode,
    ]);
    expect(env.fake.state.tokenRequests).toHaveLength(0);
    expect(env.auth.status('UBOB')).toEqual({ connected: false, label: 'Not connected' });

    // Alice's attempt still completes and Bob's own callback cannot complete it.
    await expect(env.auth.complete('UALICE', aliceCallback)).resolves.toEqual({
      label: 'alice@example.com',
    });
    const bobCode = nextCode();
    env.fake.registerCode(bobCode, {
      nonce: bobAttempt.nonce,
      clientId: 'oaiapp_bob',
      subject: 'sub-bob',
      email: 'bob@example.com',
    });
    const bobCallback = makeCallback(bobAttempt, {
      code: bobCode,
      clientId: 'oaiapp_bob',
    });
    await expect(env.auth.complete('UALICE', bobCallback)).rejects.toMatchObject({
      code: 'invalid_callback',
    });
    await expect(env.auth.complete('UBOB', bobCallback)).resolves.toEqual({
      label: 'bob@example.com',
    });
  });

  test('accepts only the exact loopback callback address and path', async () => {
    const env = createEnv();
    const badUrls: Array<(attempt: ParsedAttempt) => string> = [
      (attempt) => attempt.redirectUri.replace('127.0.0.1', 'localhost') + '?code=x&state=' + attempt.state + '&client_id=oaiapp_x',
      (attempt) => attempt.redirectUri.replace('127.0.0.1', '127.0.0.2') + '?code=x&state=' + attempt.state + '&client_id=oaiapp_x',
      (attempt) => attempt.redirectUri.replace('http://', 'https://') + '?code=x&state=' + attempt.state + '&client_id=oaiapp_x',
      (attempt) => attempt.redirectUri.replace(':1455', ':1456') + '?code=x&state=' + attempt.state + '&client_id=oaiapp_x',
      (attempt) => attempt.redirectUri.replace('/auth/callback', '/callback') + '?code=x&state=' + attempt.state + '&client_id=oaiapp_x',
      (attempt) => attempt.redirectUri + '/?code=x&state=' + attempt.state + '&client_id=oaiapp_x',
      (attempt) => attempt.redirectUri + '?code=x&state=' + attempt.state + '&client_id=oaiapp_x#frag',
      (attempt) => attempt.redirectUri.replace('http://', 'http://user@') + '?code=x&state=' + attempt.state + '&client_id=oaiapp_x',
    ];
    for (const makeUrl of badUrls) {
      const begin = await env.auth.begin('UALICE');
      const attempt = parseAuthorize(begin.authorizeUrl);
      const url = makeUrl(attempt);
      await expectCode(env.auth.complete('UALICE', url), 'invalid_callback', [url]);
    }
    expect(env.fake.state.tokenRequests).toHaveLength(0);

    // A custom port is accepted only when it matches the attempt URI.
    const portEnv = createEnv({ redirectPort: 54321 });
    const signedIn = await signIn(portEnv, portEnv.auth, 'UALICE', {
      clientId: 'oaiapp_port',
      subject: 'sub-port',
    });
    expect(signedIn.attempt.redirectUri).toBe('http://127.0.0.1:54321/auth/callback');
  });

  test('rejects denied consent as plan_not_granted without exchanging a code', async () => {
    const env = createEnv();
    const begin = await env.auth.begin('UALICE');
    const attempt = parseAuthorize(begin.authorizeUrl);
    const denied = makeCallback(attempt, {
      error: 'access_denied',
      code: null,
      clientId: 'oaiapp_denied',
    });
    await expectCode(env.auth.complete('UALICE', denied), 'plan_not_granted', [
      denied,
      attempt.state,
    ]);
    expect(env.fake.state.tokenRequests).toHaveLength(0);
    expect(env.auth.status('UALICE').connected).toBe(false);

    // The attempt was consumed by the denial.
    const code = nextCode();
    env.fake.registerCode(code, {
      nonce: attempt.nonce,
      clientId: 'oaiapp_denied',
    });
    await expectCode(
      env.auth.complete(
        'UALICE',
        makeCallback(attempt, { code, clientId: 'oaiapp_denied' }),
      ),
      'invalid_callback',
    );
  });

  test('requires the ChatGPT plan usage scope and registration client id', async () => {
    const env = createEnv();
    const begin = await env.auth.begin('UALICE');
    const attempt = parseAuthorize(begin.authorizeUrl);

    // Missing issued client id on first registration.
    const code1 = nextCode();
    env.fake.registerCode(code1, {
      nonce: attempt.nonce,
      clientId: 'oaiapp_missing',
      scope: FULL_SCOPE,
    });
    await expectCode(
      env.auth.complete('UALICE', makeCallback(attempt, { code: code1 })),
      'invalid_callback',
    );

    const begin2 = await env.auth.begin('UALICE');
    const attempt2 = parseAuthorize(begin2.authorizeUrl);
    await expectCode(
      env.auth.complete(
        'UALICE',
        makeCallback(attempt2, { code: 'code', clientId: 'dynamic_agent_client' }),
      ),
      'invalid_callback',
    );

    const begin3 = await env.auth.begin('UALICE');
    const attempt3 = parseAuthorize(begin3.authorizeUrl);
    const code3 = nextCode();
    env.fake.registerCode(code3, {
      nonce: attempt3.nonce,
      clientId: 'oaiapp_noscope',
      scope: 'openid profile email offline_access resource.invoke',
    });
    await expectCode(
      env.auth.complete(
        'UALICE',
        makeCallback(attempt3, { code: code3, clientId: 'oaiapp_noscope' }),
      ),
      'plan_not_granted',
    );
    expect(env.auth.status('UALICE').connected).toBe(false);
  });

  test('refuses invalid ID tokens: nonce, audience, issuer, expiry, signature and algorithm', async () => {
    const env = createEnv();
    const cases: Array<{ name: string; entry: Partial<CodeEntry>; extraTokens?: number }> = [
      { name: 'nonce', entry: { payload: { nonce: 'different-nonce' } } },
      { name: 'audience', entry: { payload: { aud: 'oaiapp_someone_else' } } },
      { name: 'issuer', entry: { payload: { iss: 'https://evil.example' } } },
      { name: 'expiry', entry: { payload: { exp: Math.floor(env.now() / 1000) - 5 } } },
      { name: 'signature', entry: { signKey: OTHER_KEY.privateKey } },
      { name: 'HS256 algorithm', entry: { header: { alg: 'HS256' } } },
      { name: 'none algorithm', entry: { header: { alg: 'none' } } },
      { name: 'unknown kid', entry: { header: { kid: 'unknown-kid' } } },
    ];
    for (const [index, testCase] of cases.entries()) {
      const begin = await env.auth.begin('UALICE');
      const attempt = parseAuthorize(begin.authorizeUrl);
      const code = `bad-token-code-${index}`;
      const tokenValue = `secret-token-${index}`;
      env.fake.registerCode(code, {
        nonce: attempt.nonce,
        clientId: `oaiapp_bad_${index}`,
        subject: `sub-bad-${index}`,
        accessToken: tokenValue,
        refreshToken: `secret-refresh-${index}`,
        ...testCase.entry,
      });
      const callbackUrl = makeCallback(attempt, {
        code,
        clientId: `oaiapp_bad_${index}`,
      });
      const error = await expectCode(
        env.auth.complete('UALICE', callbackUrl),
        'invalid_callback',
        [callbackUrl, code, tokenValue, `secret-refresh-${index}`, attempt.nonce],
      );
      expect(error.message).toBe('ChatGPT sign-in callback is invalid');
      expect(env.auth.status('UALICE').connected).toBe(false);
      if (existsSync(env.filePath)) {
        expect(readFileSync(env.filePath, 'utf8')).not.toContain(tokenValue);
      }
    }
    // The unknown kid caused a second JWKS fetch after the cached miss.
    expect(env.fake.state.jwksRequests).toBeGreaterThanOrEqual(2);
  });

  test('rejects a returning account whose verified subject changed', async () => {
    const env = createEnv();
    const first = await signIn(env, env.auth, 'UALICE', {
      clientId: 'oaiapp_identity',
      subject: 'sub-original',
      email: 'alice@example.com',
    });
    const secondBegin = await env.auth.begin('UALICE');
    const attempt = parseAuthorize(secondBegin.authorizeUrl);
    expect(attempt.clientId).toBe('oaiapp_identity');
    const code = nextCode();
    env.fake.registerCode(code, {
      nonce: attempt.nonce,
      clientId: 'oaiapp_identity',
      subject: 'sub-different',
      email: 'other@example.com',
    });
    await expectCode(
      env.auth.complete(
        'UALICE',
        makeCallback(attempt, { code, state: attempt.state }),
      ),
      'invalid_callback',
    );
    // Old credentials remain usable.
    expect(await env.auth.getAccessToken('UALICE')).toBe('access-1');
    expect(env.auth.status('UALICE').label).toBe('alice@example.com');
    expect(first.result.label).toBe('alice@example.com');
  });

  test('maps token endpoint failures to typed secret-free errors', async () => {
    const env = createEnv();
    const begin = await env.auth.begin('UALICE');
    const attempt = parseAuthorize(begin.authorizeUrl);
    const code = nextCode();
    env.fake.registerCode(code, { nonce: attempt.nonce, clientId: 'oaiapp_err' });
    const callbackUrl = makeCallback(attempt, { code, clientId: 'oaiapp_err' });

    env.fake.state.exchangeOverride = () =>
      jsonResponse({ error: 'invalid_grant', error_description: 'secret-error-body' }, 400);
    const invalid = await expectCode(
      env.auth.complete('UALICE', callbackUrl),
      'invalid_callback',
      [callbackUrl, code, 'secret-error-body'],
    );
    expect(invalid.message).not.toContain('invalid_grant');

    const begin2 = await env.auth.begin('UALICE');
    const attempt2 = parseAuthorize(begin2.authorizeUrl);
    const code2 = nextCode();
    env.fake.registerCode(code2, { nonce: attempt2.nonce, clientId: 'oaiapp_err2' });
    const callbackUrl2 = makeCallback(attempt2, { code: code2, clientId: 'oaiapp_err2' });
    env.fake.state.exchangeOverride = () =>
      jsonResponse({ error: 'server_error', leaked: 'secret-server-body' }, 503);
    await expectCode(env.auth.complete('UALICE', callbackUrl2), 'unavailable', [
      callbackUrl2,
      code2,
      'secret-server-body',
    ]);

    const begin3 = await env.auth.begin('UALICE');
    const attempt3 = parseAuthorize(begin3.authorizeUrl);
    const code3 = nextCode();
    env.fake.registerCode(code3, { nonce: attempt3.nonce, clientId: 'oaiapp_err3' });
    const callbackUrl3 = makeCallback(attempt3, { code: code3, clientId: 'oaiapp_err3' });
    env.fake.state.exchangeOverride = () => {
      throw new Error(`network failed for ${callbackUrl3}`);
    };
    await expectCode(env.auth.complete('UALICE', callbackUrl3), 'unavailable', [
      callbackUrl3,
      code3,
    ]);
  });
});

describe('ChatGPT auth refresh and removal', () => {
  test('refreshes before expiry, rotates tokens durably, and supports forced refresh', async () => {
    const env = createEnv();
    const signedIn = await signIn(env, env.auth, 'UALICE', {
      clientId: 'oaiapp_refresh',
      subject: 'sub-refresh',
      entry: { expiresIn: 3600 },
    });
    expect(await env.auth.getAccessToken('UALICE')).toBe('access-1');
    expect(env.fake.state.refreshRequests).toHaveLength(0);

    // Still fresh just before the skew window.
    env.advance(3600 * 1000 - 60_000 - 1);
    expect(await env.auth.getAccessToken('UALICE')).toBe('access-1');
    expect(env.fake.state.refreshRequests).toHaveLength(0);

    // Inside the refresh skew window.
    env.advance(1);
    expect(await env.auth.getAccessToken('UALICE')).toBe('access-refreshed-1');
    expect(env.fake.state.refreshRequests).toHaveLength(1);
    const firstRefresh = env.fake.state.refreshRequests[0]!;
    expect(firstRefresh.get('grant_type')).toBe('refresh_token');
    expect(firstRefresh.get('client_id')).toBe('oaiapp_refresh');
    expect(firstRefresh.get('refresh_token')).toBe('refresh-1');
    expect(firstRefresh.get('resource')).toBe('https://api.openai.com/v1');
    expect(firstRefresh.get('scope')).toBeNull();
    expect(firstRefresh.get('client_secret')).toBeNull();

    // Rotated token is stored before the call returns.
    const fileAfterRotate = readFileSync(env.filePath, 'utf8');
    expect(fileAfterRotate).not.toContain('access-refreshed-1');
    expect(fileAfterRotate).not.toContain('refresh-rotated-1');

    const reloaded = env.another();
    expect(await reloaded.getAccessToken('UALICE')).toBe('access-refreshed-1');

    env.advance(3600 * 1000 - 60_000);
    expect(await reloaded.getAccessToken('UALICE')).toBe('access-refreshed-2');
    expect(env.fake.state.refreshRequests).toHaveLength(2);
    expect(env.fake.state.refreshRequests[1]!.get('refresh_token')).toBe(
      'refresh-rotated-1',
    );

    // Forced refresh bypasses freshness.
    expect(await reloaded.getAccessToken('UALICE', { forceRefresh: true })).toBe(
      'access-refreshed-3',
    );
    expect(env.fake.state.refreshRequests).toHaveLength(3);
    expect(signedIn.result.label).toBe('user@example.com');
  });

  test('serializes concurrent refreshes into a single token request', async () => {
    const env = createEnv();
    await signIn(env, env.auth, 'UALICE', {
      clientId: 'oaiapp_concurrent',
      subject: 'sub-concurrent',
    });
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    env.fake.state.refreshGate = gate.promise;
    env.fake.state.refreshStarted = () => started.resolve();

    const first = env.auth.getAccessToken('UALICE', { forceRefresh: true });
    const second = env.auth.getAccessToken('UALICE', { forceRefresh: true });
    const third = env.auth.getAccessToken('UALICE', { forceRefresh: true });
    await started.promise;
    expect(env.fake.state.refreshRequests).toHaveLength(1);
    gate.resolve();
    const tokens = await Promise.all([first, second, third]);
    expect(tokens).toEqual([
      'access-refreshed-1',
      'access-refreshed-1',
      'access-refreshed-1',
    ]);
    expect(env.fake.state.refreshRequests).toHaveLength(1);
    expect(await env.auth.getAccessToken('UALICE')).toBe('access-refreshed-1');
  });

  test('permanent refresh rejection requires reauth and clears tokens; temporary failure keeps login', async () => {
    const env = createEnv();
    await signIn(env, env.auth, 'UALICE', {
      clientId: 'oaiapp_fatal',
      subject: 'sub-fatal',
    });
    const leakedRefresh = 'refresh-1';
    env.fake.state.refreshOverride = () =>
      jsonResponse(
        { error: 'invalid_grant', error_description: `revoked ${leakedRefresh}` },
        400,
      );
    const reauth = await expectCode(
      env.auth.getAccessToken('UALICE', { forceRefresh: true }),
      'reauth',
      [leakedRefresh, 'invalid_grant'],
    );
    expect(reauth.message).toBe('ChatGPT sign-in must be repeated');
    expect(env.auth.status('UALICE')).toEqual({ connected: false, label: 'Not connected' });
    await expectCode(env.auth.getAccessToken('UALICE'), 'missing');
    // Registration is retained for reauthorization.
    const nextBegin = await env.auth.begin('UALICE');
    const nextAttempt = parseAuthorize(nextBegin.authorizeUrl);
    expect(nextAttempt.clientId).toBe('oaiapp_fatal');
    expect(nextAttempt.authorizeUrl.searchParams.get('id_token_hint')).toBeNull();
    expect(nextAttempt.authorizeUrl.searchParams.get('login_hint')).toBe('user@example.com');

    const env2 = createEnv();
    await signIn(env2, env2.auth, 'UALICE', {
      clientId: 'oaiapp_temp',
      subject: 'sub-temp',
    });
    env2.fake.state.refreshOverride = () =>
      jsonResponse({ error: 'server_error', detail: 'secret-detail' }, 503);
    await expectCode(
      env2.auth.getAccessToken('UALICE', { forceRefresh: true }),
      'unavailable',
      ['secret-detail', 'refresh-1'],
    );
    expect(env2.auth.status('UALICE')).toEqual({
      connected: true,
      label: 'user@example.com',
    });
    expect(await env2.auth.getAccessToken('UALICE')).toBe('access-1');

    env2.fake.state.refreshOverride = () => {
      throw new Error('network down');
    };
    await expectCode(
      env2.auth.getAccessToken('UALICE', { forceRefresh: true }),
      'unavailable',
    );
    expect(env2.auth.status('UALICE').connected).toBe(true);

    env2.fake.state.refreshOverride = undefined;
    expect(await env2.auth.getAccessToken('UALICE', { forceRefresh: true })).toBe(
      'access-refreshed-1',
    );
  });

  test('remove revokes the renewable session with retries and clears tokens but keeps registration', async () => {
    const env = createEnv();
    await signIn(env, env.auth, 'UALICE', {
      clientId: 'oaiapp_remove',
      subject: 'sub-remove',
    });
    env.fake.state.revokeResponses = [
      jsonResponse({}, 503),
      'network',
      new Response(null, { status: 200 }),
    ];
    await env.auth.remove('UALICE');
    expect(env.fake.state.revokeRequests).toHaveLength(3);
    for (const request of env.fake.state.revokeRequests) {
      expect(request.get('token')).toBe('refresh-1');
      expect(request.get('token_type_hint')).toBe('refresh_token');
      expect(request.get('client_id')).toBe('oaiapp_remove');
    }
    expect(env.auth.status('UALICE')).toEqual({ connected: false, label: 'Not connected' });
    await expectCode(env.auth.getAccessToken('UALICE'), 'missing', ['refresh-1', 'access-1']);

    const reloaded = env.another();
    expect(reloaded.status('UALICE').connected).toBe(false);
    const reloadedFile = readFileSync(env.filePath, 'utf8');
    expect(reloadedFile).not.toContain('refresh-1');
    expect(reloadedFile).not.toContain('access-1');

    // Retry exhaustion still clears locally and does not throw.
    await signIn(env, env.auth, 'UALICE', {
      subject: 'sub-remove',
      code: nextCode(),
      callback: {},
    });
    env.fake.state.revokeResponses = [
      jsonResponse({}, 500),
      jsonResponse({}, 500),
      jsonResponse({}, 500),
    ];
    await env.auth.remove('UALICE');
    expect(env.fake.state.revokeRequests).toHaveLength(6);
    expect(env.auth.status('UALICE').connected).toBe(false);
    await expectCode(env.auth.getAccessToken('UALICE'), 'missing');

    // Registration retained for later sign-in; removing again without tokens is a no-op.
    const requestsBefore = env.fake.state.revokeRequests.length;
    await env.auth.remove('UALICE');
    expect(env.fake.state.revokeRequests).toHaveLength(requestsBefore);
    const begin = await env.auth.begin('UALICE');
    expect(parseAuthorize(begin.authorizeUrl).clientId).toBe('oaiapp_remove');
  });

  test('remove during a refresh wins over the refresh result', async () => {
    const env = createEnv();
    await signIn(env, env.auth, 'UALICE', {
      clientId: 'oaiapp_remove_race',
      subject: 'sub-race',
    });
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    env.fake.state.refreshGate = gate.promise;
    env.fake.state.refreshStarted = () => started.resolve();

    const refreshPromise = env.auth.getAccessToken('UALICE', { forceRefresh: true });
    await started.promise;
    await env.auth.remove('UALICE');
    gate.resolve();
    await expectCode(refreshPromise, 'missing');
    expect(env.auth.status('UALICE')).toEqual({ connected: false, label: 'Not connected' });
    const reloaded = env.another();
    expect(reloaded.status('UALICE').connected).toBe(false);
    await expectCode(reloaded.getAccessToken('UALICE'), 'missing');
    expect(env.fake.state.refreshRequests).toHaveLength(1);
  });

  test('a new login during a refresh wins over the refresh result', async () => {
    const env = createEnv();
    await signIn(env, env.auth, 'UALICE', {
      clientId: 'oaiapp_new_login',
      subject: 'sub-new-login',
    });
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    env.fake.state.refreshGate = gate.promise;
    env.fake.state.refreshStarted = () => started.resolve();

    const oldRefresh = env.auth.getAccessToken('UALICE', { forceRefresh: true });
    await started.promise;
    const fresh = await signIn(env, env.auth, 'UALICE', {
      subject: 'sub-new-login',
      code: 'code-new-login',
      entry: {
        accessToken: 'access-new-login',
        refreshToken: 'refresh-new-login',
      },
    });
    gate.resolve();
    const oldResult = await oldRefresh;
    expect(oldResult).toBe('access-new-login');
    expect(fresh.result.label).toBe('user@example.com');

    // The old refresh result was not stored; the next refresh uses the new login token.
    env.fake.state.refreshGate = undefined;
    env.fake.state.refreshStarted = undefined;
    env.fake.state.refreshOverride = undefined;
    expect(await env.auth.getAccessToken('UALICE', { forceRefresh: true })).toBe(
      'access-refreshed-2',
    );
    expect(env.fake.state.refreshRequests).toHaveLength(2);
    expect(env.fake.state.refreshRequests[1]!.get('refresh_token')).toBe(
      'refresh-new-login',
    );
  });
});

describe('ChatGPT auth multi-user behavior', () => {
  test('two users sign in and refresh concurrently with isolated credentials', async () => {
    const env = createEnv();
    const [alice, bob] = await Promise.all([
      signIn(env, env.auth, 'UALICE', {
        clientId: 'oaiapp_alice',
        subject: 'sub-alice',
        email: 'alice@example.com',
      }),
      signIn(env, env.auth, 'UBOB', {
        clientId: 'oaiapp_bob',
        subject: 'sub-bob',
        email: 'bob@example.com',
      }),
    ]);
    expect(alice.attempt.hostId).toBe(bob.attempt.hostId);
    expect(env.auth.status('UALICE')).toEqual({
      connected: true,
      label: 'alice@example.com',
    });
    expect(env.auth.status('UBOB')).toEqual({
      connected: true,
      label: 'bob@example.com',
    });
    const aliceInitial = await env.auth.getAccessToken('UALICE');
    const bobInitial = await env.auth.getAccessToken('UBOB');
    expect(aliceInitial).not.toBe(bobInitial);

    const gate = Promise.withResolvers<void>();
    let startedCount = 0;
    const bothStarted = Promise.withResolvers<void>();
    env.fake.state.refreshGate = gate.promise;
    env.fake.state.refreshStarted = () => {
      startedCount += 1;
      if (startedCount === 2) bothStarted.resolve();
    };
    const aliceRefresh = env.auth.getAccessToken('UALICE', { forceRefresh: true });
    const bobRefresh = env.auth.getAccessToken('UBOB', { forceRefresh: true });
    await bothStarted.promise;
    expect(env.fake.state.refreshRequests).toHaveLength(2);
    gate.resolve();
    const [aliceToken, bobToken] = await Promise.all([aliceRefresh, bobRefresh]);
    expect(aliceToken).not.toBe(bobToken);
    const requestsByClient = new Map(
      env.fake.state.refreshRequests.map((request) => [
        request.get('client_id'),
        request,
      ]),
    );
    const initialRefreshTokens = [
      requestsByClient.get('oaiapp_alice')?.get('refresh_token'),
      requestsByClient.get('oaiapp_bob')?.get('refresh_token'),
    ];
    expect(new Set(initialRefreshTokens)).toEqual(new Set(['refresh-1', 'refresh-2']));

    const reloaded = env.another();
    expect(await reloaded.getAccessToken('UALICE')).toBe(aliceToken);
    expect(await reloaded.getAccessToken('UBOB')).toBe(bobToken);
    expect(reloaded.status('UALICE').label).toBe('alice@example.com');
    expect(reloaded.status('UBOB').label).toBe('bob@example.com');
  });

  test('refuses the same ChatGPT identity connected to another Slack user', async () => {
    const env = createEnv();
    await signIn(env, env.auth, 'UALICE', {
      clientId: 'oaiapp_shared',
      subject: 'sub-shared',
      email: 'shared@example.com',
    });

    const beginBob = await env.auth.begin('UBOB');
    const bobAttempt = parseAuthorize(beginBob.authorizeUrl);
    const code = nextCode();
    env.fake.registerCode(code, {
      nonce: bobAttempt.nonce,
      clientId: 'oaiapp_shared_bob_first',
      subject: 'sub-shared',
      email: 'shared@example.com',
    });
    const bobCallback = makeCallback(bobAttempt, {
      code,
      clientId: 'oaiapp_shared_bob_first',
    });
    await expectCode(env.auth.complete('UBOB', bobCallback), 'not_allowed', [
      bobCallback,
      code,
      'shared@example.com',
    ]);
    expect(env.auth.status('UBOB')).toEqual({ connected: false, label: 'Not connected' });
    await expectCode(env.auth.getAccessToken('UBOB'), 'missing');
    // Alice's login is untouched.
    expect(await env.auth.getAccessToken('UALICE')).toBe('access-1');

    // After Alice signs out, the identity is no longer connected elsewhere.
    await env.auth.remove('UALICE');
    const beginBobAgain = await env.auth.begin('UBOB');
    const bobAttemptAgain = parseAuthorize(beginBobAgain.authorizeUrl);
    const codeAgain = nextCode();
    env.fake.registerCode(codeAgain, {
      nonce: bobAttemptAgain.nonce,
      clientId: 'oaiapp_shared_bob',
      subject: 'sub-shared',
      email: 'shared@example.com',
    });
    await expect(
      env.auth.complete(
        'UBOB',
        makeCallback(bobAttemptAgain, {
          code: codeAgain,
          clientId: 'oaiapp_shared_bob',
        }),
      ),
    ).resolves.toEqual({ label: 'shared@example.com' });
    expect(env.auth.status('UBOB').connected).toBe(true);
  });

  test('allows the same user to reconnect their own account', async () => {
    const env = createEnv();
    const first = await signIn(env, env.auth, 'UALICE', {
      clientId: 'oaiapp_own_reconnect',
      subject: 'sub-own',
      email: 'own@example.com',
    });
    const again = await signIn(env, env.auth, 'UALICE', {
      subject: 'sub-own',
      email: 'own@example.com',
    });
    expect(again.result.label).toBe('own@example.com');
    expect(again.issuedClientId).toBe(first.issuedClientId);
    expect(env.auth.status('UALICE')).toEqual({
      connected: true,
      label: 'own@example.com',
    });
  });

  test('allows cancel and remove after the user is no longer allowed', async () => {
    let allowed = true;
    const env = createEnv({ isAllowed: () => allowed });
    const signedIn = await signIn(env, env.auth, 'UALICE', {
      clientId: 'oaiapp_revoked',
      subject: 'sub-revoked',
      email: 'revoked@example.com',
    });
    const pending = parseAuthorize((await env.auth.begin('UALICE')).authorizeUrl);
    allowed = false;
    await expectCode(env.auth.begin('UALICE'), 'not_allowed');
    await expectCode(env.auth.getAccessToken('UALICE'), 'not_allowed');
    expect(() => env.auth.cancel('UALICE')).not.toThrow();
    await env.auth.remove('UALICE');
    expect(env.fake.state.revokeRequests).toHaveLength(1);
    const fileText = readFileSync(env.filePath, 'utf8');
    expect(fileText).not.toContain('access-1');
    expect(fileText).not.toContain('refresh-1');

    allowed = true;
    expect(env.auth.status('UALICE')).toEqual({ connected: false, label: 'Not connected' });
    await expectCode(env.auth.getAccessToken('UALICE'), 'missing');
    const code = nextCode();
    env.fake.registerCode(code, {
      nonce: pending.nonce,
      clientId: signedIn.issuedClientId,
      subject: 'sub-revoked',
      email: 'revoked@example.com',
    });
    await expectCode(
      env.auth.complete(
        'UALICE',
        makeCallback(pending, { code, clientId: signedIn.issuedClientId }),
      ),
      'invalid_callback',
    );
  });

  test('concurrent completion of the same ChatGPT account has exactly one winner', async () => {
    const env = createEnv();
    const aliceAttempt = parseAuthorize((await env.auth.begin('UALICE')).authorizeUrl);
    const bobAttempt = parseAuthorize((await env.auth.begin('UBOB')).authorizeUrl);
    const aliceCode = nextCode();
    const bobCode = nextCode();
    env.fake.registerCode(aliceCode, {
      nonce: aliceAttempt.nonce,
      clientId: 'oaiapp_race_alice',
      subject: 'sub-race-shared',
      email: 'race@example.com',
    });
    env.fake.registerCode(bobCode, {
      nonce: bobAttempt.nonce,
      clientId: 'oaiapp_race_bob',
      subject: 'sub-race-shared',
      email: 'race@example.com',
    });
    const release = Promise.withResolvers<void>();
    const bothExchanged = Promise.withResolvers<void>();
    let exchanges = 0;
    env.fake.state.exchangeOverride = async (_params, entry) => {
      if (!entry) return jsonResponse({ error: 'invalid_grant' }, 400);
      exchanges += 1;
      if (exchanges === 2) bothExchanged.resolve();
      await release.promise;
      return jsonResponse({
        access_token: `access-${entry.clientId}`,
        refresh_token: `refresh-${entry.clientId}`,
        id_token: buildIdToken(entry, env.now),
        token_type: 'Bearer',
        expires_in: 3600,
        scope: FULL_SCOPE,
      });
    };
    const settled = Promise.allSettled([
      env.auth.complete(
        'UALICE',
        makeCallback(aliceAttempt, { code: aliceCode, clientId: 'oaiapp_race_alice' }),
      ),
      env.auth.complete(
        'UBOB',
        makeCallback(bobAttempt, { code: bobCode, clientId: 'oaiapp_race_bob' }),
      ),
    ]);
    await bothExchanged.promise;
    release.resolve();
    const results = await settled;
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const failure = (rejected[0] as PromiseRejectedResult).reason as ChatGptAuthError;
    expect(failure).toBeInstanceOf(ChatGptAuthError);
    expect(failure.code).toBe('not_allowed');
    const connectedUsers = ['UALICE', 'UBOB'].filter(
      (userId) => env.auth.status(userId).connected,
    );
    expect(connectedUsers).toHaveLength(1);
  });
});
