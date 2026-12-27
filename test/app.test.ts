import { afterEach, describe, expect, test } from 'bun:test';
import { createHmac, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentBackend, AgentEvent, RunRequest, ToolContext } from '../src/contracts';
import { ASK_USER_ACTION_ID, createAskUserService } from '../src/askUser';
import { createSlackBotApp, type SlackBotApp, type SlackBotAppOptions } from '../src/app';
import type { RelayFetch } from '../src/backend/relay';
import {
  CONFIGURE_ACTION_IDS,
  CONFIGURE_BLOCK_IDS,
  CONFIGURE_CARD_ACTION_ID,
  CONFIGURE_MODAL_CALLBACK_ID,
} from '../src/channels';
import {
  CHATGPT_LOGIN_CALLBACK_ACTION_ID,
  CHATGPT_LOGIN_CALLBACK_BLOCK_ID,
  CHATGPT_LOGIN_MODAL_CALLBACK_ID,
  LOGIN_CHATGPT_ACTION_ID,
  LOGIN_MODAL_CALLBACK_ID,
  MODEL_MODAL_CALLBACK_ID,
} from '../src/commands';
import {
  CONNECTOR_HEADERS_ACTION_ID,
  CONNECTOR_HEADERS_BLOCK_ID,
  CONNECTOR_NAME_ACTION_ID,
  CONNECTOR_NAME_BLOCK_ID,
  CONNECTOR_URL_ACTION_ID,
  CONNECTOR_URL_BLOCK_ID,
  CONNECTORS_ADD_MODAL_CALLBACK_ID,
} from '../src/connectorViews';
import type { DnsResolver } from '../src/connectors';
import { loadConfig, type Config } from '../src/config';
import { CredentialStore } from '../src/credentials';
import {
  HOME_MEMORY_FORGET_ACTION_ID,
  HOME_RESET_ACTION_ID,
  HOME_SLACK_CONNECT_ACTION_ID,
  HOME_SLACK_CONNECT_MODAL_CALLBACK_ID,
  HOME_SLACK_DISCONNECT_ACTION_ID,
  HOME_SLACK_DISCONNECT_MODAL_CALLBACK_ID,
} from '../src/home';
import { createSlackHttpHandler, verifySlackSignature } from '../src/http';
import { createScheduleService, type ScheduleService } from '../src/schedules';

const SIGNING_SECRET = 'signing-secret';
const BOT_TOKEN = 'xoxb-test-token';
const KEY_A = 'a'.repeat(64);
const OPENAI_KEY = 'sk-testSECRET1234567890abcdef';

type SlackCall = {
  method: string;
  args: Record<string, unknown>;
  ts?: string;
};

type FakeSlack = {
  url: string;
  calls: SlackCall[];
  clearCalls(): void;
  waitForCall(
    predicate: (call: SlackCall) => boolean,
    timeoutMs?: number,
  ): Promise<SlackCall>;
  stop(): Promise<void>;
  failUsersInfo?: boolean;
  setMethodDelay(method: string, ms: number): void;
};

function startFakeSlack(): FakeSlack {
  const calls: SlackCall[] = [];
  const waiters = new Set<() => void>();
  const delays = new Map<string, number>();
  let counter = 0;
  let viewCounter = 0;
  const fake: FakeSlack = {
    url: '',
    calls,
    clearCalls() {
      calls.length = 0;
    },
    waitForCall(predicate, timeoutMs = 5000) {
      const existing = calls.find(predicate);
      if (existing) return Promise.resolve(existing);
      const { promise, resolve, reject } = Promise.withResolvers<SlackCall>();
      const check = (): void => {
        const found = calls.find(predicate);
        if (!found) return;
        clearTimeout(timer);
        waiters.delete(check);
        resolve(found);
      };
      const timer = setTimeout(() => {
        waiters.delete(check);
        reject(new Error('Timed out waiting for a Slack API call'));
      }, timeoutMs);
      waiters.add(check);
      return promise;
    },
    async stop() {
      await server.stop(true);
    },
    setMethodDelay(method, ms) {
      if (ms > 0) delays.set(method, ms);
      else delays.delete(method);
    },
  };

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const url = new URL(request.url);
      const method = url.pathname.replace(/^\/+/, '');
      const args: Record<string, unknown> = Object.fromEntries(url.searchParams.entries());
      const raw = await request.text();
      if (raw.length > 0) {
        const contentType = (request.headers.get('content-type') ?? '').toLowerCase();
        if (contentType.includes('application/json')) {
          const parsed: unknown = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            Object.assign(args, parsed as Record<string, unknown>);
          }
        } else if (contentType.includes('application/x-www-form-urlencoded')) {
          for (const [key, value] of new URLSearchParams(raw)) args[key] = value;
        }
      }
      const call: SlackCall = { method, args };
      const record = (): SlackCall => {
        calls.push(call);
        for (const waiter of [...waiters]) waiter();
        return call;
      };
      const delay = delays.get(method);
      if (delay && delay > 0) await wait(delay);
      let response: Record<string, unknown> = { ok: true };
      switch (method) {
        case 'auth.test':
          response = {
            ok: true,
            user_id: 'UBOT',
            bot_id: 'BBOT',
            team_id: 'T1',
          };
          break;
        case 'users.info': {
          if (fake.failUsersInfo) {
            response = { ok: false, error: 'user_not_found' };
            break;
          }
          const userId = typeof args.user === 'string' ? args.user : 'U1';
          response = {
            ok: true,
            user: {
              id: userId,
              team_id: 'T1',
              is_admin: true,
              profile: { display_name: userId, real_name: userId },
            },
          };
          break;
        }
        case 'conversations.members': {
          const channel = typeof args.channel === 'string' ? args.channel : 'C1';
          response = {
            ok: true,
            members: channel.startsWith('D') ? ['U1', 'UBOT'] : ['U1', 'U2', 'UBOT'],
          };
          break;
        }
        case 'conversations.info': {
          const channel = typeof args.channel === 'string' ? args.channel : 'C1';
          response = {
            ok: true,
            channel: {
              id: channel,
              name: 'test',
              is_channel: true,
              is_private: false,
              is_im: false,
              is_group: false,
              is_mpim: false,
              is_archived: false,
            },
          };
          break;
        }
        case 'conversations.history':
        case 'conversations.replies':
          response = { ok: true, messages: [], has_more: false };
          break;
        case 'conversations.list':
          response = { ok: true, channels: [] };
          break;
        case 'chat.postMessage': {
          counter += 1;
          const ts = `1700000000.${String(counter).padStart(6, '0')}`;
          call.ts = ts;
          response = {
            ok: true,
            channel: typeof args.channel === 'string' ? args.channel : 'C1',
            ts,
          };
          break;
        }
        case 'chat.postEphemeral':
          response = { ok: true, message_ts: '1700000000.999999' };
          break;
        case 'chat.update':
          response = { ok: true, channel: args.channel, ts: args.ts };
          break;
        case 'views.open': {
          let view: unknown = args.view;
          if (typeof view === 'string') {
            try {
              view = JSON.parse(view);
            } catch {
              view = undefined;
            }
          }
          viewCounter += 1;
          response = {
            ok: true,
            view:
              view && typeof view === 'object'
                ? { ...(view as Record<string, unknown>), id: `V${viewCounter}` }
                : { id: `V${viewCounter}` },
          };
          break;
        }
        case 'views.update':
          response = { ok: true, view: { id: args.view_id ?? `V${viewCounter}` } };
          break;
        case 'views.publish':
        case 'reactions.add':
        case 'files.uploadV2':
        case 'auth.revoke':
          response = { ok: true };
          break;
        default:
          response = { ok: true };
          break;
      }
      record();
      return new Response(JSON.stringify(response), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const port = server.port;
  if (port === undefined) throw new Error('fake Slack server did not bind');
  fake.url = `http://127.0.0.1:${port}`;
  return fake;
}

type BackendRun = {
  req: RunRequest;
  signal: AbortSignal;
};

type BackendScript = (
  req: RunRequest,
  signal: AbortSignal,
  state: { classifyResponses: string[] },
) => AsyncGenerator<AgentEvent>;

type FakeBackend = {
  backend: AgentBackend;
  runs: BackendRun[];
  setScript(script: BackendScript): void;
  setListModelsDelay(ms: number): void;
  classifyQueue: string[];
  waitForRun(
    predicate?: (run: BackendRun) => boolean,
    timeoutMs?: number,
  ): Promise<BackendRun>;
};

function defaultScript(): AsyncGenerator<AgentEvent> {
  return (async function* () {
    yield { type: 'status', text: 'Working' };
    yield { type: 'text_delta', text: 'Hello from fake' };
    yield { type: 'done', finalText: 'Hello from fake' };
  })();
}

function createFakeBackend(): FakeBackend {
  const runs: BackendRun[] = [];
  const waiters = new Set<() => void>();
  let script: BackendScript = () => defaultScript();
  let listModelsDelayMs = 0;
  const classifyResponses: string[] = [];
  const backend: AgentBackend = {
    run(req, signal) {
      const run = { req, signal };
      runs.push(run);
      for (const waiter of [...waiters]) waiter();
      return script(req, signal, { classifyResponses });
    },
    async listModels() {
      if (listModelsDelayMs > 0) await wait(listModelsDelayMs);
      return [{ id: 'gpt-test', label: 'GPT Test', efforts: ['medium'], isDefault: true }];
    },
    async classify() {
      return classifyResponses.shift() ?? 'no';
    },
  };
  return {
    backend,
    runs,
    setScript(next) {
      script = next;
    },
    setListModelsDelay(ms) {
      listModelsDelayMs = ms;
    },
    classifyQueue: classifyResponses,
    waitForRun(predicate = () => true, timeoutMs = 5000) {
      const existing = runs.find(predicate);
      if (existing) return Promise.resolve(existing);
      const { promise, resolve, reject } = Promise.withResolvers<BackendRun>();
      const check = (): void => {
        const found = runs.find(predicate);
        if (!found) return;
        clearTimeout(timer);
        waiters.delete(check);
        resolve(found);
      };
      const timer = setTimeout(() => {
        waiters.delete(check);
        reject(new Error('Timed out waiting for a backend run'));
      }, timeoutMs);
      waiters.add(check);
      return promise;
    },
  };
}

function parseBlocks(arg: unknown): unknown[] {
  if (typeof arg !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(arg);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseView(arg: unknown): Record<string, unknown> {
  if (typeof arg !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(arg);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function findStringStartingWith(value: unknown, prefix: string): string | undefined {
  if (typeof value === 'string') {
    return value.startsWith(prefix) ? value : undefined;
  }
  if (Array.isArray(value)) {
    for (const child of value) {
      const found = findStringStartingWith(child, prefix);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (value && typeof value === 'object') {
    for (const child of Object.values(value as Record<string, unknown>)) {
      const found = findStringStartingWith(child, prefix);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function findActionValue(value: unknown, actionId: string): string | undefined {
  if (Array.isArray(value)) {
    for (const child of value) {
      const found = findActionValue(child, actionId);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (record.action_id === actionId && typeof record.value === 'string') {
      return record.value;
    }
    for (const child of Object.values(record)) {
      const found = findActionValue(child, actionId);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

const cleanup: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const item of cleanup.splice(0).reverse()) {
    try {
      await item();
    } catch {
      // Best effort test cleanup.
    }
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'slack-app-test-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseEnv(dirs: { data: string; workspaces: string; state: string }): Record<string, string> {
  return {
    SLACK_BOT_TOKEN: BOT_TOKEN,
    SLACK_SIGNING_SECRET: SIGNING_SECRET,
    ENCRYPTION_KEYS: `k1:${KEY_A}`,
    DATA_DIR: dirs.data,
    WORKSPACES_DIR: dirs.workspaces,
    AGENT_STATE_DIR: dirs.state,
  };
}

async function startApp(options: {
  env?: Record<string, string>;
  dirs?: { data: string; workspaces: string; state: string };
  backend?: FakeBackend;
  fetch?: typeof fetch;
  modelRelayFetch?: RelayFetch;
  schedulerPollIntervalMs?: number;
  schedulerEnabled?: boolean;
  seedCredential?: boolean;
  connectorDns?: DnsResolver;
} = {}): Promise<{
  app: SlackBotApp;
  slack: FakeSlack;
  fakeBackend: FakeBackend;
  baseUrl: string;
  dirs: { data: string; workspaces: string; state: string };
  config: Config;
}> {
  const root = tempDir();
  const dirs = options.dirs ?? {
    data: join(root, 'data'),
    workspaces: join(root, 'workspaces'),
    state: join(root, 'agent-state'),
  };
  const config = loadConfig({ ...baseEnv(dirs), ...(options.env ?? {}) });
  if (options.seedCredential !== false) {
    const credentials = new CredentialStore({
      filePath: join(dirs.data, 'credentials.json'),
      keys: config.encryptionKeys,
    });
    await credentials.save('U1', OPENAI_KEY);
  }
  const slack = startFakeSlack();
  cleanup.push(() => slack.stop());
  const fakeBackend = options.backend ?? createFakeBackend();
  const app = await createSlackBotApp({
    config,
    backend: fakeBackend.backend,
    slackApiUrl: slack.url,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.modelRelayFetch === undefined
      ? {}
      : { modelRelayFetch: options.modelRelayFetch }),
    ...(options.schedulerPollIntervalMs === undefined
      ? {}
      : { schedulerPollIntervalMs: options.schedulerPollIntervalMs }),
     ...(options.schedulerEnabled === undefined
       ? {}
       : { schedulerEnabled: options.schedulerEnabled }),
     ...(options.connectorDns === undefined
       ? {}
       : { connectorDns: options.connectorDns }),
   });
  cleanup.push(() => app.stop());
  const started = await app.start({ port: 0, hostname: '127.0.0.1' });
  return { app, slack, fakeBackend, baseUrl: started.url, dirs, config };
}

function signRaw(
  rawBody: string,
  options: { secret?: string; timestamp?: number } = {},
): Record<string, string> {
  const secret = options.secret ?? SIGNING_SECRET;
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  const signature = `v0=${createHmac('sha256', secret)
    .update(`v0:${timestamp}:${rawBody}`)
    .digest('hex')}`;
  return {
    'x-slack-signature': signature,
    'x-slack-request-timestamp': String(timestamp),
  };
}

async function postJson(
  baseUrl: string,
  body: unknown,
  options: { secret?: string; timestamp?: number } = {},
): Promise<Response> {
  const raw = JSON.stringify(body);
  return fetch(`${baseUrl}/slack/events`, {
    method: 'POST',
    headers: {
      ...signRaw(raw, options),
      'content-type': 'application/json',
    },
    body: raw,
  });
}

async function postForm(
  baseUrl: string,
  form: Record<string, string>,
): Promise<Response> {
  const raw = new URLSearchParams(form).toString();
  return fetch(`${baseUrl}/slack/events`, {
    method: 'POST',
    headers: {
      ...signRaw(raw),
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: raw,
  });
}

function mentionBody(options: {
  userId?: string;
  channel?: string;
  channelType?: string;
  text?: string;
  ts?: string;
  eventId?: string;
  eventType?: string;
  teamId?: string;
  threadTs?: string;
  files?: unknown[];
}): Record<string, unknown> {
  const event: Record<string, unknown> = {
    type: options.eventType ?? 'app_mention',
    user: options.userId ?? 'U1',
    channel: options.channel ?? 'C1',
    ts: options.ts ?? '1700000100.000100',
    text: options.text ?? '<@UBOT> hello',
  };
  if (options.channelType !== undefined) event.channel_type = options.channelType;
  if (options.threadTs !== undefined) event.thread_ts = options.threadTs;
  if (options.files !== undefined) event.files = options.files;
  return {
    type: 'event_callback',
    team_id: options.teamId ?? 'T1',
    event_id: options.eventId ?? 'Ev-default',
    event,
  };
}

function actionBody(options: {
  actionId: string;
  value?: string;
  userId?: string;
  channelId?: string;
  messageTs?: string;
  triggerId?: string;
  teamId?: string;
  selected?: string;
}): Record<string, unknown> {
  const action: Record<string, unknown> = {
    type: 'button',
    action_id: options.actionId,
    ...(options.value === undefined ? {} : { value: options.value }),
  };
  if (options.selected !== undefined) {
    action.selected_option = { value: options.selected };
  }
  return {
    type: 'block_actions',
    team: { id: options.teamId ?? 'T1' },
    user: { id: options.userId ?? 'U1', team_id: options.teamId ?? 'T1' },
    channel: { id: options.channelId ?? 'C1' },
    ...(options.messageTs ? { message: { ts: options.messageTs } } : {}),
    ...(options.triggerId ? { trigger_id: options.triggerId } : {}),
    actions: [action],
  };
}

function viewSubmissionBody(options: {
  callbackId: string;
  userId?: string;
  teamId?: string;
  privateMetadata?: string;
  values?: Record<string, Record<string, unknown>>;
}): Record<string, unknown> {
  return {
    type: 'view_submission',
    team: { id: options.teamId ?? 'T1' },
    user: { id: options.userId ?? 'U1', team_id: options.teamId ?? 'T1' },
    view: {
      id: 'V1',
      callback_id: options.callbackId,
      ...(options.privateMetadata === undefined
        ? {}
        : { private_metadata: options.privateMetadata }),
      state: { values: options.values ?? {} },
    },
  };
}

function wait(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

async function waitForFile(path: string): Promise<string> {
  for (;;) {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      // The file is written asynchronously after a run finishes.
    }
    const tick = Promise.withResolvers<void>();
    setImmediate(tick.resolve);
    await tick.promise;
  }
}

describe('Slack HTTP layer', () => {
  test('verifies signatures on the raw body and enforces the body limit', async () => {
    const secret = 'secret';
    const raw = JSON.stringify({ type: 'event_callback', event: {} });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = `v0=${createHmac('sha256', secret)
      .update(`v0:${timestamp}:${raw}`)
      .digest('hex')}`;
    expect(() =>
      verifySlackSignature({
        signingSecret: secret,
        rawBody: new TextEncoder().encode(raw),
        signature,
        timestamp: String(timestamp),
      }),
    ).not.toThrow();
    expect(() =>
      verifySlackSignature({
        signingSecret: secret,
        rawBody: new TextEncoder().encode(`${raw} `),
        signature,
        timestamp: String(timestamp),
      }),
    ).toThrow();
    expect(() =>
      verifySlackSignature({
        signingSecret: secret,
        rawBody: new TextEncoder().encode(raw),
        signature,
        timestamp: String(timestamp - 600),
      }),
    ).toThrow();

    let dispatched = 0;
    const handler = createSlackHttpHandler({
      signingSecret: secret,
      maxBodyBytes: raw.length + 4,
      dispatch() {
        dispatched += 1;
        return { status: 200 };
      },
    });
    const oversizedBody = `${raw}${' '.repeat(16)}`;
    const oversized = await handler.fetch(
      new Request('http://localhost/slack/events', {
        method: 'POST',
        headers: {
          ...signRaw(oversizedBody, { secret, timestamp }),
          'content-type': 'application/json',
        },
        body: oversizedBody,
      }),
    );
    expect(oversized.status).toBe(413);
    expect(dispatched).toBe(0);

    const health = await handler.fetch(new Request('http://localhost/healthz'));
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });

    const bad = await handler.fetch(
      new Request('http://localhost/slack/events', {
        method: 'POST',
        headers: { ...signRaw(raw, { secret, timestamp: timestamp - 600 }), 'content-type': 'application/json' },
        body: raw,
      }),
    );
    expect(bad.status).toBe(401);

    const verified = await handler.fetch(
      new Request('http://localhost/slack/events', {
        method: 'POST',
        headers: { ...signRaw(raw, { secret, timestamp }), 'content-type': 'application/json' },
        body: raw,
      }),
    );
    expect(verified.status).toBe(200);
    expect(dispatched).toBe(1);
  });

  test('answers url_verification with the challenge and routes the OAuth callback', async () => {
    let callbackRequest: Request | undefined;
    const handler = createSlackHttpHandler({
      signingSecret: SIGNING_SECRET,
      dispatch() {
        return { status: 400 };
      },
      async handleOAuthCallback(request) {
        callbackRequest = request;
        return new Response('callback page', { status: 200, headers: { 'content-type': 'text/html' } });
      },
    });
    const raw = JSON.stringify({ type: 'url_verification', challenge: 'challenge-value' });
    const verified = await handler.fetch(
      new Request('http://localhost/slack/events', {
        method: 'POST',
        headers: { ...signRaw(raw), 'content-type': 'application/json' },
        body: raw,
      }),
    );
    expect(await verified.json()).toEqual({ challenge: 'challenge-value' });

    const callback = await handler.fetch(
      new Request('http://localhost/slack/oauth/callback?code=abc&state=def'),
    );
    expect(callback.status).toBe(200);
    expect(await callback.text()).toBe('callback page');
    expect(callbackRequest?.url).toContain('/slack/oauth/callback');
  });

  test('rejects bad signatures and old timestamps before dispatch', async () => {
    const { baseUrl, fakeBackend } = await startApp();
    const body = mentionBody({ eventId: 'Ev-bad' });
    const badSignature = await postJson(baseUrl, body, { secret: 'wrong' });
    expect(badSignature.status).toBe(401);
    const oldTimestamp = await postJson(baseUrl, body, {
      timestamp: Math.floor(Date.now() / 1000) - 600,
    });
    expect(oldTimestamp.status).toBe(401);
    expect(fakeBackend.runs).toHaveLength(0);
  });
});

describe('Slack bot app', () => {
  test('handles a mention, posts the reply and records the run', async () => {
    const { baseUrl, slack, fakeBackend } = await startApp();
    const response = await postJson(baseUrl, mentionBody({ eventId: 'Ev-mention', text: '<@UBOT> hello there' }));
    expect(response.status).toBe(200);
    const run = await fakeBackend.waitForRun();
    expect(run.req.prompt).toBe('hello there');
    expect(run.req.ctx.userId).toBe('U1');
    expect(run.req.ctx.channelId).toBe('C1');
    expect(run.req.ctx.isDm).toBe(false);
    await slack.waitForCall((call) => call.method === 'chat.postMessage' && call.args.channel === 'C1');
    const update = await slack.waitForCall((call) => call.method === 'chat.update');
    expect(String(update.args.text)).toContain('Hello from fake');
  });

  test('handles a DM message', async () => {
    const { baseUrl, slack, fakeBackend } = await startApp();
    const response = await postJson(
      baseUrl,
      mentionBody({
        eventId: 'Ev-dm',
        eventType: 'message',
        channel: 'D1',
        channelType: 'im',
        text: 'hello in dm',
        ts: '1700000200.000200',
      }),
    );
    expect(response.status).toBe(200);
    const run = await fakeBackend.waitForRun();
    expect(run.req.ctx.isDm).toBe(true);
    expect(run.req.ctx.channelId).toBe('D1');
    expect(run.req.prompt).toBe('hello in dm');
    await slack.waitForCall((call) => call.method === 'chat.postMessage' && call.args.channel === 'D1');
    const update = await slack.waitForCall((call) => call.method === 'chat.update');
    expect(String(update.args.text)).toContain('Hello from fake');
  });

  test('deduplicates app_mention and message events for the same message durably', async () => {
    const root = tempDir();
    const dirs = {
      data: join(root, 'data'),
      workspaces: join(root, 'workspaces'),
      state: join(root, 'agent-state'),
    };
    const first = await startApp({ dirs });
    const ts = '1700000300.000300';
    const mention = mentionBody({ eventId: 'Ev-d1', ts, text: '<@UBOT> duplicate' });
    await postJson(first.baseUrl, mention);
    const message = mentionBody({
      eventId: 'Ev-d2',
      eventType: 'message',
      ts,
      channelType: 'channel',
      text: '<@UBOT> duplicate',
    });
    await postJson(first.baseUrl, message);
    await postJson(first.baseUrl, mention);
    await first.fakeBackend.waitForRun();
    await wait(100);
    expect(first.fakeBackend.runs).toHaveLength(1);
    await first.app.stop();

    // A fresh app on the same state must still remember the event/message keys.
    const second = await startApp({ dirs });
    await postJson(second.baseUrl, mentionBody({ eventId: 'Ev-d3', eventType: 'message', ts, text: 'retry' }));
    await wait(150);
    expect(second.fakeBackend.runs).toHaveLength(0);
  });

  test('ignores bots, edits and other workspaces', async () => {
    const { baseUrl, fakeBackend } = await startApp();
    await postJson(baseUrl, {
      type: 'event_callback',
      team_id: 'T2',
      event_id: 'Ev-other-team',
      event: { type: 'app_mention', user: 'U1', channel: 'C1', ts: '1700000400.000400', text: '<@UBOT> hi' },
    });
    await postJson(baseUrl, {
      type: 'event_callback',
      team_id: 'T1',
      event_id: 'Ev-bot',
      event: { type: 'app_mention', bot_id: 'BBOT', channel: 'C1', ts: '1700000401.000400', text: '<@UBOT> hi' },
    });
    await postJson(baseUrl, {
      type: 'event_callback',
      team_id: 'T1',
      event_id: 'Ev-edit',
      event: {
        type: 'message',
        subtype: 'message_changed',
        user: 'U1',
        channel: 'C1',
        ts: '1700000402.000400',
        text: 'edited',
      },
    });
    await postJson(baseUrl, {
      type: 'event_callback',
      team_id: 'T1',
      event_id: 'Ev-edited',
      event: {
        type: 'message',
        user: 'U1',
        channel: 'C1',
        ts: '1700000403.000400',
        edited: { ts: '1700000404' },
        text: 'edited',
      },
    });
    await wait(150);
    expect(fakeBackend.runs).toHaveLength(0);
  });

  test('blocks allowlisted-out users on every surface', async () => {
    const { baseUrl, slack, fakeBackend, app } = await startApp({
      env: { ALLOWED_SLACK_USER_IDS: 'U1' },
    });
    slack.clearCalls();
    // Message event / DM mention.
    await postJson(baseUrl, mentionBody({ eventId: 'Ev-blocked-msg', userId: 'U2', ts: '1700000500.000500' }));
    await postJson(
      baseUrl,
      mentionBody({
        eventId: 'Ev-blocked-dm',
        userId: 'U2',
        eventType: 'message',
        channel: 'D2',
        channelType: 'im',
        ts: '1700000501.000500',
        text: 'hello',
      }),
    );
    // Slash command.
    const slash = await postForm(baseUrl, {
      command: '/chatgpt-login',
      text: '',
      user_id: 'U2',
      team_id: 'T1',
      channel_id: 'C1',
      trigger_id: 'trig-blocked',
    });
    expect(slash.status).toBe(200);
    // Action and view submission.
    await postJson(baseUrl, actionBody({ actionId: 'chatgpt_stop', value: 'run-x', userId: 'U2' }));
    await postJson(baseUrl, actionBody({ actionId: 'chatgpt_home_reset', userId: 'U2' }));
    const view = await postJson(
      baseUrl,
      viewSubmissionBody({
        callbackId: 'chatgpt_login_modal',
        userId: 'U2',
        privateMetadata: JSON.stringify({ v: 1, userId: 'U2' }),
        values: {
          chatgpt_login_api_key: {
            chatgpt_login_api_key_input: { type: 'plain_text_input', value: OPENAI_KEY },
          },
        },
      }),
    );
    expect(view.status).toBe(200);
    expect(await view.json()).toEqual({ response_action: 'clear' });
    // Home opened.
    await postJson(baseUrl, {
      type: 'event_callback',
      team_id: 'T1',
      event_id: 'Ev-blocked-home',
      event: { type: 'app_home_opened', user: 'U2', tab: 'home' },
    });
    await wait(200);
    expect(fakeBackend.runs).toHaveLength(0);
    expect(slack.calls.filter((call) => call.method !== 'auth.test')).toHaveLength(0);
    expect(app.botUserId).toBe('UBOT');
  });

  test('stops a running run from the Stop button and refuses other users', async () => {
    const { baseUrl, slack, fakeBackend } = await startApp();
    fakeBackend.setScript((_req, signal) =>
      (async function* () {
        yield { type: 'status', text: 'Working' };
        yield { type: 'text_delta', text: 'partial' };
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        yield { type: 'error', code: 'cancelled', message: 'Run cancelled' };
      })(),
    );
    const ts = '1700000600.000600';
    await postJson(baseUrl, mentionBody({ eventId: 'Ev-stop', ts, text: '<@UBOT> long task' }));
    const run = await fakeBackend.waitForRun();
    const placeholder = await slack.waitForCall(
      (call) => call.method === 'chat.postMessage' && call.args.channel === 'C1',
    );
    // Another user cannot stop someone else's run.
    await postJson(
      baseUrl,
      actionBody({
        actionId: 'chatgpt_stop',
        value: run.req.ctx.runId,
        userId: 'U2',
        messageTs: placeholder.ts,
      }),
    );
    await wait(50);
    expect(run.signal.aborted).toBe(false);

    await postJson(
      baseUrl,
      actionBody({
        actionId: 'chatgpt_stop',
        value: run.req.ctx.runId,
        userId: 'U1',
        messageTs: placeholder.ts,
      }),
    );
    await slack.waitForCall((call) => call.method === 'chat.update');
    expect(run.signal.aborted).toBe(true);
  });

  test('posts approval cards and completes after approval', async () => {
    const { baseUrl, slack, fakeBackend } = await startApp();
    fakeBackend.setScript((req) =>
      (async function* () {
        const approved = await req.approve({
          title: 'Run send_message',
          server: 'Demo Server',
          tool: 'send_message',
          args: { channel_id: 'C1', text: 'hi' },
        });
        yield { type: 'text_delta', text: `approved:${approved}` };
        yield { type: 'done', finalText: `approved:${approved}` };
      })(),
    );
    await postJson(baseUrl, mentionBody({ eventId: 'Ev-approval', ts: '1700000700.000700', text: '<@UBOT> send it' }));
    const card = await slack.waitForCall(
      (call) =>
        call.method === 'chat.postMessage' &&
        findActionValue(parseBlocks(call.args.blocks), 'chatgpt_approval_approve') !== undefined,
    );
    const cardBlocks = parseBlocks(card.args.blocks);
    const approvalId = findActionValue(cardBlocks, 'chatgpt_approval_approve');
    expect(approvalId).toBeTruthy();
    expect(findActionValue(cardBlocks, 'chatgpt_approval_always')).toBeUndefined();
    await wait(50);
    await postJson(
      baseUrl,
      actionBody({
        actionId: 'chatgpt_approval_approve',
        value: approvalId,
        userId: 'U1',
        channelId: 'C1',
        messageTs: card.ts,
      }),
    );
    const update = await slack.waitForCall(
      (call) => call.method === 'chat.update' && String(call.args.text).includes('approved:true'),
    );
    expect(String(update.args.text)).toContain('approved:true');
  });

  test('shows a private pre-run refusal, then accepts a run after the login modal', async () => {
    const { baseUrl, slack, fakeBackend } = await startApp({ seedCredential: false });
    await postJson(baseUrl, mentionBody({ eventId: 'Ev-nokey', ts: '1700000800.000800', text: '<@UBOT> hello' }));
    const refusal = await slack.waitForCall(
      (call) => call.method === 'chat.postEphemeral' && String(call.args.text).includes('API key'),
    );
    expect(refusal.args.user).toBe('U1');
    expect(fakeBackend.runs).toHaveLength(0);

    const slash = await postForm(baseUrl, {
      command: '/chatgpt-login',
      text: '',
      user_id: 'U1',
      team_id: 'T1',
      channel_id: 'C1',
      trigger_id: 'trig-login',
    });
    expect(slash.status).toBe(200);
    const opened = await slack.waitForCall((call) => call.method === 'views.open');
    const view = JSON.parse(String(opened.args.view)) as Record<string, unknown>;
    expect(view.callback_id).toBe('chatgpt_login_modal');
    expect(String(view.private_metadata)).toContain('U1');

    const submission = await postJson(
      baseUrl,
      viewSubmissionBody({
        callbackId: 'chatgpt_login_modal',
        privateMetadata: JSON.stringify({ v: 1, userId: 'U1' }),
        values: {
          chatgpt_login_api_key: {
            chatgpt_login_api_key_input: { type: 'plain_text_input', value: OPENAI_KEY },
          },
        },
      }),
    );
    expect(await submission.json()).toEqual({ response_action: 'clear' });
    await slack.waitForCall(
      (call) => call.method === 'chat.postMessage' && call.args.channel === 'U1' && String(call.args.text).includes('Connected'),
    );

    await postJson(baseUrl, mentionBody({ eventId: 'Ev-afterlogin', ts: '1700000801.000800', text: '<@UBOT> now run' }));
    const run = await fakeBackend.waitForRun();
    expect(run.req.prompt).toBe('now run');
    const update = await slack.waitForCall(
      (call) => call.method === 'chat.update' && String(call.args.text).includes('Hello from fake'),
    );
    expect(String(update.args.text)).toContain('Hello from fake');
  });

  test('offers Continue with ChatGPT only to users allowed by CHATGPT_LOGIN_USERS', async () => {
    const disabled = await startApp();
    await postForm(disabled.baseUrl, {
      command: '/chatgpt-login',
      text: '',
      user_id: 'U1',
      team_id: 'T1',
      channel_id: 'C1',
      trigger_id: 'trig-disabled',
    });
    const disabledOpen = await disabled.slack.waitForCall(
      (call) => call.method === 'views.open',
    );
    expect(JSON.stringify(disabledOpen.args.view)).not.toContain(LOGIN_CHATGPT_ACTION_ID);

    const listed = await startApp({ env: { CHATGPT_LOGIN_USERS: 'U1' } });
    await postForm(listed.baseUrl, {
      command: '/chatgpt-login',
      text: '',
      user_id: 'U1',
      team_id: 'T1',
      channel_id: 'C1',
      trigger_id: 'trig-allowed',
    });
    const allowedOpen = await listed.slack.waitForCall(
      (call) => call.method === 'views.open',
    );
    expect(JSON.stringify(allowedOpen.args.view)).toContain(LOGIN_CHATGPT_ACTION_ID);

    listed.slack.clearCalls();
    await postForm(listed.baseUrl, {
      command: '/chatgpt-login',
      text: '',
      user_id: 'U2',
      team_id: 'T1',
      channel_id: 'C1',
      trigger_id: 'trig-unlisted',
    });
    const unlistedOpen = await listed.slack.waitForCall(
      (call) => call.method === 'views.open',
    );
    expect(JSON.stringify(unlistedOpen.args.view)).not.toContain(LOGIN_CHATGPT_ACTION_ID);

    const everyone = await startApp({ env: { CHATGPT_LOGIN_USERS: 'all' } });
    everyone.slack.clearCalls();
    await postForm(everyone.baseUrl, {
      command: '/chatgpt-login',
      text: '',
      user_id: 'U2',
      team_id: 'T1',
      channel_id: 'C1',
      trigger_id: 'trig-all',
    });
    const allOpen = await everyone.slack.waitForCall(
      (call) => call.method === 'views.open',
    );
    expect(JSON.stringify(allOpen.args.view)).toContain(LOGIN_CHATGPT_ACTION_ID);
  });

  test('completes Sign in with ChatGPT, runs with the user token upstream and keeps tokens out of Slack and logs', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const exportedKey = publicKey.export({ format: 'jwk' });
    if (typeof exportedKey === 'string' || !exportedKey.n || !exportedKey.e) {
      throw new Error('Failed to export JWK');
    }
    const jwk = {
      kty: exportedKey.kty ?? 'RSA',
      n: exportedKey.n,
      e: exportedKey.e,
    };
    const accessToken = 'chatgpt-access-token-SECRET-123';
    const refreshToken = 'chatgpt-refresh-token-SECRET-456';
    let currentNonce = '';
    let currentClientId = '';
    let idTokenValue = '';
    const tokenRequestStarted = Promise.withResolvers<void>();
    const releaseToken = Promise.withResolvers<void>();
    const b64url = (value: unknown): string =>
      Buffer.from(JSON.stringify(value)).toString('base64url');
    const buildIdToken = (): string => {
      const header = b64url({ alg: 'RS256', kid: 'test-kid', typ: 'JWT' });
      const payload = b64url({
        iss: 'https://auth.openai.com',
        aud: currentClientId,
        exp: Math.floor(Date.now() / 1000) + 3600,
        iat: Math.floor(Date.now() / 1000),
        nonce: currentNonce,
        sub: 'subject-alice',
        email: 'alice@example.com',
      });
      const signingInput = `${header}.${payload}`;
      const signature = createSign('RSA-SHA256')
        .update(signingInput)
        .sign(privateKey)
        .toString('base64url');
      return `${signingInput}.${signature}`;
    };
    const authFetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url === 'https://auth.openai.com/.well-known/jwks.json') {
        return new Response(
          JSON.stringify({ keys: [{ kty: jwk.kty, kid: 'test-kid', n: jwk.n, e: jwk.e, use: 'sig', alg: 'RS256' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'https://auth.openai.com/api/accounts/oauth/token') {
        const form = new URLSearchParams(String(init?.body ?? ''));
        expect(form.get('grant_type')).toBe('authorization_code');
        currentClientId = form.get('client_id') ?? '';
        idTokenValue = buildIdToken();
        tokenRequestStarted.resolve();
        await releaseToken.promise;
        return new Response(
          JSON.stringify({
            access_token: accessToken,
            refresh_token: refreshToken,
            id_token: idTokenValue,
            token_type: 'Bearer',
            expires_in: 3600,
            scope:
              'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return await fetch(input, init);
    }, { preconnect: fetch.preconnect });
    const upstreamAuthorizations: string[] = [];
    const modelRelayFetch: RelayFetch = async (_input, init) => {
      upstreamAuthorizations.push(new Headers(init?.headers).get('authorization') ?? '');
      return new Response(
        JSON.stringify({
          model: 'gpt-test',
          usage: { input_tokens: 100, output_tokens: 20 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const { baseUrl, slack, fakeBackend, dirs } = await startApp({
      env: {
        CHATGPT_LOGIN_USERS: 'U1',
        MODEL_PRICES: JSON.stringify({
          'gpt-test': { inputPerMillionUsd: 1, outputPerMillionUsd: 2 },
        }),
      },
      seedCredential: false,
      fetch: authFetch,
      modelRelayFetch,
    });
    const originalLog = console.log;
    const originalError = console.error;
    const originalWarn = console.warn;
    const logs: string[] = [];
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    };
    console.error = (...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    };
    console.warn = (...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    };
    try {
      slack.clearCalls();
      await postJson(baseUrl, {
        type: 'block_actions',
        team: { id: 'T1' },
        user: { id: 'U1', team_id: 'T1' },
        trigger_id: 'trig-chatgpt-start',
        view: {
          id: 'V-login',
          callback_id: LOGIN_MODAL_CALLBACK_ID,
          private_metadata: JSON.stringify({ v: 1, userId: 'U1' }),
        },
        actions: [
          {
            type: 'button',
            action_id: LOGIN_CHATGPT_ACTION_ID,
            value: JSON.stringify({ v: 1, userId: 'U1' }),
          },
        ],
      });
      const updated = await slack.waitForCall((call) => call.method === 'views.update');
      const rawView = updated.args.view;
      const view = (
        typeof rawView === 'string' ? JSON.parse(rawView) : rawView
      ) as Record<string, unknown>;
      expect(view.callback_id).toBe(CHATGPT_LOGIN_MODAL_CALLBACK_ID);
      const serializedView = JSON.stringify(view);
      const warningIndex = serializedView.indexOf('stored encrypted on this bot');
      const linkIndex = serializedView.indexOf('https://auth.openai.com/api/accounts/authorize');
      expect(warningIndex).toBeGreaterThan(-1);
      expect(linkIndex).toBeGreaterThan(warningIndex);
      expect(serializedView).toContain('may be against those terms');
      expect(serializedView).toContain('will fail to load after approval');
      expect(serializedView).toContain(CHATGPT_LOGIN_CALLBACK_BLOCK_ID);
      expect(serializedView).not.toContain('id_token_hint');

      const viewBlocks = view.blocks as Array<Record<string, unknown>>;
      const linkSection = viewBlocks.find((block) => {
        const text = block.text;
        return (
          typeof text === 'object' &&
          text !== null &&
          'text' in text &&
          typeof text.text === 'string' &&
          text.text.includes('auth.openai.com/api/accounts/authorize')
        );
      });
      const linkText = (linkSection?.text as { text: string }).text;
      const match = /<(https:\/\/auth\.openai\.com\/api\/accounts\/authorize\?[^|]+)\|Continue with ChatGPT>/.exec(
        linkText,
      );
      expect(match).not.toBeNull();
      const authorizeUrl = new URL(match![1]!.replace(/&amp;/g, '&'));
      const state = authorizeUrl.searchParams.get('state') ?? '';
      currentNonce = authorizeUrl.searchParams.get('nonce') ?? '';
      expect(state.length).toBeGreaterThan(0);
      expect(currentNonce.length).toBeGreaterThan(0);
      expect(authorizeUrl.searchParams.get('client_id')).toBe('dynamic_agent_client');
      expect(authorizeUrl.searchParams.get('agent_name_hint')).toBe('slack_chatgpt_bot');

      const callbackUrl =
        `http://127.0.0.1:1455/auth/callback?code=${encodeURIComponent('secret-auth-code-XYZ')}` +
        `&state=${encodeURIComponent(state)}&client_id=oaiapp_alice`;
      const submissionResponsePromise = postJson(baseUrl, {
        type: 'view_submission',
        team: { id: 'T1' },
        user: { id: 'U1', team_id: 'T1' },
        view: {
          id: 'V-chatgpt',
          callback_id: CHATGPT_LOGIN_MODAL_CALLBACK_ID,
          private_metadata: JSON.stringify({ v: 1, userId: 'U1' }),
          state: {
            values: {
              [CHATGPT_LOGIN_CALLBACK_BLOCK_ID]: {
                [CHATGPT_LOGIN_CALLBACK_ACTION_ID]: {
                  type: 'plain_text_input',
                  value: callbackUrl,
                },
              },
            },
          },
        },
      });
      // The submission must be acknowledged before the slow token exchange completes.
      await tokenRequestStarted.promise;
      const submissionResponse = await submissionResponsePromise;
      expect(await submissionResponse.json()).toEqual({ response_action: 'clear' });
      releaseToken.resolve();
      await slack.waitForCall(
        (call) =>
          call.method === 'chat.postMessage' &&
          call.args.channel === 'U1' &&
          String(call.args.text).includes('Connected your ChatGPT account'),
      );

      fakeBackend.setScript((req) =>
        (async function* () {
          const response = await fetch(`${req.provider.baseUrl}/responses`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${req.provider.token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ model: 'gpt-test', input: [] }),
          });
          yield { type: 'done', finalText: `status:${response.status}` };
        })(),
      );
      await postJson(
        baseUrl,
        mentionBody({
          eventId: 'Ev-chatgpt-run',
          ts: '1700000900.000900',
          text: '<@UBOT> use plan',
        }),
      );
      const run = await fakeBackend.waitForRun();
      expect(run.req.provider.token).not.toBe(accessToken);
      expect(run.req.provider.token).not.toContain(accessToken);
      const update = await slack.waitForCall(
        (call) =>
          call.method === 'chat.update' &&
          String(call.args.text).includes('status:200'),
      );
      expect(String(update.args.text)).toContain('status:200');
      expect(upstreamAuthorizations).toEqual([`Bearer ${accessToken}`]);

      const usageJson = await waitForFile(join(dirs.data, 'usage-records.json'));
      const usageParsed = JSON.parse(usageJson) as Record<
        string,
        { credentialKind: string; estimatedUsd: number | null; model: string }
      >;
      const firstRecord = Object.values(usageParsed)[0]!;
      expect(firstRecord.credentialKind).toBe('chatgpt');
      expect(firstRecord.model).toBe('gpt-test');
      expect(firstRecord.estimatedUsd).toBeCloseTo(0.00014, 10);

      const allSlackText = JSON.stringify(slack.calls);
      const allLogs = logs.join('\n');
      for (const secret of [
        accessToken,
        refreshToken,
        idTokenValue,
        'secret-auth-code-XYZ',
        'secret-auth-code',
      ]) {
        expect(allSlackText).not.toContain(secret);
        expect(allLogs).not.toContain(secret);
      }
    } finally {
      console.log = originalLog;
      console.error = originalError;
      console.warn = originalWarn;
    }
  }, 15000);

  test('runs a scheduled task as a new top-level message answered in its thread', async () => {
    const root = tempDir();
    const dirs = {
      data: join(root, 'data'),
      workspaces: join(root, 'workspaces'),
      state: join(root, 'agent-state'),
    };
    const keys = [{ id: 'k1', key: Buffer.from(KEY_A, 'hex') }];
    const scheduleService: ScheduleService = createScheduleService({
      filePath: join(dirs.data, 'schedules.json'),
      keys,
      now: Date.now,
      requestApproval: async () => true,
    });
    const tool = scheduleService.tools().find((candidate) => candidate.name === 'create_schedule');
    expect(tool).toBeDefined();
    const ctx: ToolContext = {
      runId: 'seed-run',
      userId: 'U1',
      teamId: 'T1',
      channelId: 'C1',
      threadTs: '',
      messageTs: '1700000900.000900',
      isDm: false,
      scheduled: false,
      signal: new AbortController().signal,
    };
    const created = await tool!.run(
      {
        kind: 'once',
        prompt: 'scheduled prompt',
        timezone: 'UTC',
        runAt: new Date(Date.now() + 250).toISOString(),
      },
      ctx,
    );
    expect(created.isError).toBeUndefined();

    const { baseUrl, slack, fakeBackend } = await startApp({
      dirs,
      schedulerPollIntervalMs: 20,
    });
    const top = await slack.waitForCall(
      (call) => call.method === 'chat.postMessage' && String(call.args.text).startsWith('Scheduled task:'),
      6000,
    );
    expect(top.args.thread_ts).toBeUndefined();
    const topTs = top.ts;
    expect(topTs).toBeTruthy();
    if (!topTs) throw new Error('top-level scheduled message had no ts');
    const run = await fakeBackend.waitForRun((entry) => entry.req.ctx.scheduled === true, 6000);
    expect(run.req.prompt).toBe('scheduled prompt');
    expect(run.req.ctx.threadTs).toBe(topTs);
    expect(run.req.ctx.channelId).toBe('C1');
    const threadReply = await slack.waitForCall(
      (call) =>
        call.method === 'chat.postMessage' &&
        call.args.thread_ts === topTs &&
        String(call.args.text).length > 0,
      6000,
    );
    expect(threadReply.args.thread_ts).toBe(topTs);
    await slack.waitForCall(
      (call) => call.method === 'chat.update' && String(call.args.text).includes('Hello from fake'),
      6000,
    );
    expect(baseUrl).toContain('127.0.0.1');
  });

  test('enforces channel and personal budgets and posts warnings', async () => {
    const { app, baseUrl, slack, fakeBackend } = await startApp({
      env: {
        DEFAULT_MODEL: 'gpt-test',
        MODEL_PRICES: JSON.stringify({
          'gpt-test': { inputPerMillionUsd: 1000, outputPerMillionUsd: 0 },
        }),
      },
    });
    fakeBackend.setScript(() =>
      (async function* () {
        yield { type: 'usage', inputTokens: 800, cachedInputTokens: 0, outputTokens: 0 };
        yield { type: 'text_delta', text: 'done' };
        yield { type: 'done', finalText: 'done' };
      })(),
    );
    await app.channels.set('C1', {
      instructions: '',
      participation: 'mention',
      monthlyBudgetUsd: 1,
    });
    await app.personalBudgets.set('U1', 1);
    await postJson(baseUrl, mentionBody({ eventId: 'Ev-budget', ts: '1700001000.001000', text: '<@UBOT> spend' }));
    await fakeBackend.waitForRun();
    const channelWarning = await slack.waitForCall(
      (call) =>
        call.method === 'chat.postMessage' &&
        call.args.channel === 'C1' &&
        String(call.args.text).toLowerCase().includes('budget'),
    );
    expect(String(channelWarning.args.text)).toContain('75%');
    const personalWarning = await slack.waitForCall(
      (call) =>
        call.method === 'chat.postEphemeral' &&
        call.args.user === 'U1' &&
        String(call.args.text).toLowerCase().includes('budget'),
    );
    expect(String(personalWarning.args.text)).toContain('75%');

    // A second run is blocked before reaching the backend.
    await app.personalBudgets.set('U1', 0.1);
    await slack.clearCalls();
    await postJson(baseUrl, mentionBody({ eventId: 'Ev-budget-blocked', ts: '1700001001.001000', text: '<@UBOT> more' }));
    const blocked = await slack.waitForCall(
      (call) => call.method === 'chat.postEphemeral' && String(call.args.text).includes('budget'),
    );
    expect(String(blocked.args.text)).toContain('budget');
    expect(fakeBackend.runs).toHaveLength(1);
  });

  test('charges classification usage through the relay', async () => {
    let relayRequests = 0;
    const relayFetch: RelayFetch = async () => {
      relayRequests += 1;
      return new Response(
        JSON.stringify({
          model: 'gpt-classify',
          usage: {
            input_tokens: 1_000_000,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 0,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const fakeBackend = createFakeBackend();
    fakeBackend.backend.classify = async (req) => {
      const response = await fetch(`${req.provider.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${req.provider.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model: 'gpt-classify' }),
      });
      const text = await response.text();
      expect(response.status).toBe(200);
      expect(text).toContain('usage');
      return 'yes';
    };
    const { app, baseUrl, dirs, slack } = await startApp({
      env: {
        MODEL_PRICES: JSON.stringify({
          'gpt-classify': {
            inputPerMillionUsd: 1,
            outputPerMillionUsd: 0,
          },
        }),
      },
      backend: fakeBackend,
      modelRelayFetch: relayFetch,
    });
    await app.channels.set('C1', { instructions: '', participation: 'auto' });
    await app.personalBudgets.set('U1', 1);
    await postJson(
      baseUrl,
      mentionBody({
        eventId: 'Ev-classify-charge',
        eventType: 'message',
        ts: '1700001200.001200',
        text: 'hello there',
      }),
    );
    const blocked = await slack.waitForCall(
      (call) =>
        call.method === 'chat.postEphemeral' &&
        String(call.args.text).includes('Monthly personal budget reached'),
    );
    expect(String(blocked.args.text)).toContain('budget');
    expect(fakeBackend.runs).toHaveLength(0);
    expect(relayRequests).toBe(1);
    const records = JSON.parse(
      readFileSync(join(dirs.data, 'usage-records.json'), 'utf8'),
    ) as Record<string, Record<string, unknown>>;
    const record = Object.values(records).find(
      (entry) => entry.model === 'gpt-classify',
    );
    expect(record).toMatchObject({
      userId: 'U1',
      channelId: 'C1',
      model: 'gpt-classify',
      inputTokens: 1_000_000,
      outputTokens: 0,
      estimatedUsd: 1,
    });
  });

  test('refuses unpriced models only when a budget applies', async () => {
    const env = {
      DEFAULT_MODEL: 'gpt-unpriced',
      MODEL_PRICES: JSON.stringify({
        'gpt-other': { inputPerMillionUsd: 1, outputPerMillionUsd: 1 },
      }),
    };
    const budgeted = await startApp({ env });
    await budgeted.app.personalBudgets.set('U1', 5);
    await postJson(
      budgeted.baseUrl,
      mentionBody({
        eventId: 'Ev-unpriced-budget',
        ts: '1700001300.001300',
        text: '<@UBOT> hello',
      }),
    );
    const refused = await budgeted.slack.waitForCall(
      (call) =>
        call.method === 'chat.postEphemeral' &&
        String(call.args.text).includes('MODEL_PRICES'),
    );
    expect(String(refused.args.text)).toContain('gpt-unpriced');
    expect(String(refused.args.text)).toContain('MODEL_PRICES');
    expect(budgeted.fakeBackend.runs).toHaveLength(0);

    const unbudgeted = await startApp({ env });
    await postJson(
      unbudgeted.baseUrl,
      mentionBody({
        eventId: 'Ev-unpriced-no-budget',
        ts: '1700001301.001301',
        text: '<@UBOT> hello',
      }),
    );
    const run = await unbudgeted.fakeBackend.waitForRun();
    expect(run.req.model).toBe('gpt-unpriced');
  });

  test('uses the classifier for automatic channel participation', async () => {
    const root = tempDir();
    const dirs = {
      data: join(root, 'data'),
      workspaces: join(root, 'workspaces'),
      state: join(root, 'agent-state'),
    };
    const keys = [{ id: 'k1', key: Buffer.from(KEY_A, 'hex') }];
    const credentials = new CredentialStore({
      filePath: join(dirs.data, 'credentials.json'),
      keys,
    });
    await credentials.save('U1', OPENAI_KEY);
    const { app, baseUrl, fakeBackend } = await startApp({ dirs });
    await app.channels.set('C1', { instructions: '', participation: 'auto' });
    fakeBackend.classifyQueue.push('yes');
    await postJson(
      baseUrl,
      mentionBody({
        eventId: 'Ev-auto-yes',
        eventType: 'message',
        ts: '1700001100.001100',
        text: 'can you help with this?',
      }),
    );
    const run = await fakeBackend.waitForRun();
    expect(run.req.prompt).toBe('can you help with this?');
    fakeBackend.classifyQueue.push('no');
    await postJson(
      baseUrl,
      mentionBody({
        eventId: 'Ev-auto-no',
        eventType: 'message',
        ts: '1700001101.001100',
        text: 'just chatting',
      }),
    );
    await wait(150);
    expect(fakeBackend.runs).toHaveLength(1);
  });

  test('hides the Slack account Home section when OAuth is not configured', async () => {
    const { baseUrl, slack } = await startApp();
    await postJson(baseUrl, {
      type: 'event_callback',
      team_id: 'T1',
      event_id: 'Ev-home-no-slack',
      event: { type: 'app_home_opened', user: 'U1', tab: 'home' },
    });
    const published = await slack.waitForCall((call) => call.method === 'views.publish');
    const view = parseView(published.args.view);
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain('Your Slack account');
    expect(serialized).not.toContain(HOME_SLACK_CONNECT_ACTION_ID);
    expect(serialized).not.toContain(HOME_SLACK_DISCONNECT_ACTION_ID);
    expect(serialized).not.toContain('slack.com/oauth/v2_user/authorize');
  });

  test('connects and disconnects Slack account from Home and refreshes after callback', async () => {
    const tokenRequests: URLSearchParams[] = [];
    let revokeRequests = 0;
    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://slack.com/api/oauth.v2.user.access') {
        tokenRequests.push(new URLSearchParams(String(init?.body ?? '')));
        return new Response(
          JSON.stringify({
            ok: true,
            access_token: 'xoxp-test-access-token',
            token_type: 'user',
            scope: 'search:read,channels:read',
            refresh_token: 'xoxe-test-refresh-token',
            expires_in: 3600,
            user_id: 'U1',
            team: { id: 'T1', name: 'Test' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'https://slack.com/api/auth.revoke') {
        revokeRequests += 1;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return fetch(input, init);
    }) as unknown as typeof fetch;
    const { baseUrl, slack } = await startApp({
      env: {
        SLACK_CLIENT_ID: 'client-id',
        SLACK_CLIENT_SECRET: 'client-secret',
        SLACK_OAUTH_REDIRECT_URL: 'https://example.com/slack/oauth/callback',
      },
      fetch: fetchImpl,
    });

    await postJson(baseUrl, {
      type: 'event_callback',
      team_id: 'T1',
      event_id: 'Ev-home-slack',
      event: { type: 'app_home_opened', user: 'U1', tab: 'home' },
    });
    const initial = await slack.waitForCall(
      (call) => call.method === 'views.publish' && call.args.user_id === 'U1',
    );
    const initialJson = JSON.stringify(parseView(initial.args.view));
    expect(initialJson).toContain('Your Slack account');
    expect(initialJson).toContain('Not connected');
    expect(initialJson).toContain('search your own Slack in your DM with the bot');
    expect(initialJson).toContain('public content only in channels');
    expect(initialJson).toContain('approval for every write');
    expect(initialJson).toContain(HOME_SLACK_CONNECT_ACTION_ID);
    expect(initialJson).not.toContain('slack.com/oauth/v2_user/authorize');

    slack.clearCalls();
    await postJson(
      baseUrl,
      actionBody({
        actionId: HOME_SLACK_CONNECT_ACTION_ID,
        userId: 'U1',
        triggerId: 'trig-connect',
      }),
    );
    const opened = await slack.waitForCall((call) => call.method === 'views.open');
    const connectModalJson = JSON.stringify(parseView(opened.args.view));
    expect(connectModalJson).toContain(HOME_SLACK_CONNECT_MODAL_CALLBACK_ID);
    const authorizeUrl = findStringStartingWith(
      parseView(opened.args.view),
      'https://slack.com/oauth/v2_user/authorize',
    );
    expect(authorizeUrl).toBeDefined();
    const state = new URL(authorizeUrl!).searchParams.get('state');
    expect(state).toBeTruthy();
    const payload = JSON.parse(
      Buffer.from(state!.split('.')[0]!, 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    expect(payload.userId).toBe('U1');
    expect(payload.teamId).toBe('T1');

    slack.clearCalls();
    const callback = await fetch(
      `${baseUrl}/slack/oauth/callback?code=oauth-code&state=${encodeURIComponent(state!)}`,
    );
    expect(callback.status).toBe(200);
    const afterCallback = await slack.waitForCall(
      (call) => call.method === 'views.publish' && call.args.user_id === 'U1',
    );
    const afterCallbackJson = JSON.stringify(parseView(afterCallback.args.view));
    expect(afterCallbackJson).toContain('Connected');
    expect(afterCallbackJson).toContain(HOME_SLACK_DISCONNECT_ACTION_ID);
    expect(tokenRequests).toHaveLength(1);

    slack.clearCalls();
    await postJson(
      baseUrl,
      actionBody({
        actionId: HOME_SLACK_DISCONNECT_ACTION_ID,
        userId: 'U1',
        triggerId: 'trig-disconnect',
      }),
    );
    const confirm = await slack.waitForCall((call) => call.method === 'views.open');
    const confirmJson = JSON.stringify(parseView(confirm.args.view));
    expect(confirmJson).toContain(HOME_SLACK_DISCONNECT_MODAL_CALLBACK_ID);
    expect(confirmJson).toContain('Disconnect');
    expect(slack.calls.some((call) => call.method === 'views.publish')).toBe(false);
    expect(revokeRequests).toBe(0);

    await postJson(
      baseUrl,
      viewSubmissionBody({
        callbackId: HOME_SLACK_DISCONNECT_MODAL_CALLBACK_ID,
        userId: 'U1',
      }),
    );
    const afterDisconnect = await slack.waitForCall(
      (call) => call.method === 'views.publish' && call.args.user_id === 'U1',
    );
    const afterDisconnectJson = JSON.stringify(parseView(afterDisconnect.args.view));
    expect(afterDisconnectJson).toContain(HOME_SLACK_CONNECT_ACTION_ID);
    expect(afterDisconnectJson).toContain('Not connected');
    expect(revokeRequests).toBeGreaterThan(0);
  });

  test('applies workspace and allowlist checks to Home Slack account actions and callbacks', async () => {
    const { baseUrl, slack } = await startApp({
      env: {
        ALLOWED_SLACK_USER_IDS: 'U1',
        SLACK_CLIENT_ID: 'client-id',
        SLACK_CLIENT_SECRET: 'client-secret',
        SLACK_OAUTH_REDIRECT_URL: 'https://example.com/slack/oauth/callback',
      },
    });
    slack.clearCalls();
    await postJson(
      baseUrl,
      actionBody({
        actionId: HOME_SLACK_CONNECT_ACTION_ID,
        userId: 'U2',
        triggerId: 'trig-blocked-connect',
      }),
    );
    await postJson(
      baseUrl,
      actionBody({
        actionId: HOME_SLACK_DISCONNECT_ACTION_ID,
        userId: 'U2',
        triggerId: 'trig-blocked-disconnect',
      }),
    );
    await postJson(
      baseUrl,
      actionBody({
        actionId: HOME_SLACK_CONNECT_ACTION_ID,
        userId: 'U1',
        triggerId: 'trig-other-team',
        teamId: 'T2',
      }),
    );
    await postJson(
      baseUrl,
      actionBody({
        actionId: HOME_SLACK_DISCONNECT_ACTION_ID,
        userId: 'U1',
        triggerId: 'trig-other-team-disconnect',
        teamId: 'T2',
      }),
    );
    await postJson(
      baseUrl,
      viewSubmissionBody({
        callbackId: HOME_SLACK_DISCONNECT_MODAL_CALLBACK_ID,
        userId: 'U2',
      }),
    );
    await wait(150);
    expect(
      slack.calls.filter((call) => call.method !== 'auth.test' && call.method !== 'users.info'),
    ).toHaveLength(0);

    const foreignUserState = `${Buffer.from(
      JSON.stringify({
        v: 1,
        id: 'blocked',
        userId: 'U2',
        teamId: 'T1',
        exp: Date.now() + 60_000,
      }),
    ).toString('base64url')}.${'A'.repeat(43)}`;
    const blockedCallback = await fetch(
      `${baseUrl}/slack/oauth/callback?code=oauth-code&state=${encodeURIComponent(foreignUserState)}`,
    );
    expect(blockedCallback.status).toBe(403);

    const foreignTeamState = `${Buffer.from(
      JSON.stringify({
        v: 1,
        id: 'blocked-team',
        userId: 'U1',
        teamId: 'T2',
        exp: Date.now() + 60_000,
      }),
    ).toString('base64url')}.${'A'.repeat(43)}`;
    const teamCallback = await fetch(
      `${baseUrl}/slack/oauth/callback?code=oauth-code&state=${encodeURIComponent(foreignTeamState)}`,
    );
    expect(teamCallback.status).toBe(403);
  });

  test('handles !slack status/connect/disconnect privately', async () => {
    const { baseUrl, slack, fakeBackend } = await startApp({
      env: {
        SLACK_CLIENT_ID: 'client-id',
        SLACK_CLIENT_SECRET: 'client-secret',
        SLACK_OAUTH_REDIRECT_URL: 'https://example.com/slack/oauth/callback',
      },
    });
    await postJson(
      baseUrl,
      mentionBody({
        eventId: 'Ev-slack-connect',
        eventType: 'message',
        channel: 'D1',
        channelType: 'im',
        ts: '1700001200.001200',
        text: '!slack connect',
      }),
    );
    const reply = await slack.waitForCall(
      (call) => call.method === 'chat.postMessage' && call.args.channel === 'D1',
    );
    const blocks = parseBlocks(reply.args.blocks);
    expect(JSON.stringify(blocks)).toContain('slack.com/oauth/v2_user/authorize');
    expect(JSON.stringify(blocks)).toContain('client-id');
    expect(JSON.stringify(blocks)).toContain('state=');
    expect(fakeBackend.runs).toHaveLength(0);
  });

  test('adds an attached file with !knowledge add', async () => {
    const root = tempDir();
    const dirs = {
      data: join(root, 'data'),
      workspaces: join(root, 'workspaces'),
      state: join(root, 'agent-state'),
    };
    const fileBytes = new TextEncoder().encode('channel notes');
    const baseFetch = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://files.slack.com/files-pri/T1-F1/download') {
        return new Response(fileBytes, { status: 200, headers: { 'content-type': 'text/plain' } });
      }
      return fetch(input, init);
    };
    const fetchImpl = baseFetch as unknown as typeof fetch;
    const { baseUrl, slack } = await startApp({ dirs, fetch: fetchImpl });
    await postJson(
      baseUrl,
      mentionBody({
        eventId: 'Ev-knowledge-file',
        ts: '1700001300.001300',
        text: '<@UBOT> !knowledge add notes.txt',
        files: [
          {
            id: 'F1',
            name: 'notes.txt',
            mimetype: 'text/plain',
            url_private_download: 'https://files.slack.com/files-pri/T1-F1/download',
          },
        ],
      }),
    );
    const reply = await slack.waitForCall(
      (call) => call.method === 'chat.postEphemeral' && String(call.args.text).includes('Added reference file'),
    );
    expect(String(reply.args.text)).toContain('notes.txt');
    const stored = JSON.parse(readFileSync(join(dirs.data, 'knowledge.json'), 'utf8')) as Record<
      string,
      { files: Array<{ name: string; size: number }> }
    >;
    expect(stored.C1?.files[0]?.name).toBe('notes.txt');
    expect(stored.C1?.files[0]?.size).toBe(fileBytes.byteLength);
  });

  test('greets Home with a view and disconnects cleanly', async () => {
    const { app, baseUrl, slack, fakeBackend } = await startApp();
    await postJson(baseUrl, {
      type: 'event_callback',
      team_id: 'T1',
      event_id: 'Ev-home',
      event: { type: 'app_home_opened', user: 'U1', tab: 'home' },
    });
    const published = await slack.waitForCall((call) => call.method === 'views.publish');
    expect(published.args.user_id).toBe('U1');
    const view = JSON.parse(String(published.args.view)) as { type?: string };
    expect(view.type).toBe('home');

    fakeBackend.setScript((_req, signal) =>
      (async function* () {
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        yield { type: 'error', code: 'cancelled', message: 'cancelled' };
      })(),
    );
    await postJson(baseUrl, mentionBody({ eventId: 'Ev-shutdown', ts: '1700001400.001400', text: '<@UBOT> wait' }));
    const run = await fakeBackend.waitForRun();
    await app.stop();
    expect(run.signal.aborted).toBe(true);
    await expect(fetch(`${baseUrl}/healthz`)).rejects.toThrow();
    const after = await app.runService.start({
      teamId: 'T1',
      userId: 'U1',
      channelId: 'C1',
      threadTs: '1700001401.001400',
      messageTs: '1700001401.001400',
      isDm: false,
      prompt: 'after stop',
    });
    expect(after.status).toBe('error');
    expect(after.errorCode).toBe('shutdown');
  });

  test('acknowledges /chatgpt-model before a slow model list and updates the loading modal', async () => {
    const { baseUrl, slack, fakeBackend } = await startApp();
    fakeBackend.setListModelsDelay(2800);
    const started = Date.now();
    const response = await postForm(baseUrl, {
      command: '/chatgpt-model',
      text: '',
      user_id: 'U1',
      team_id: 'T1',
      channel_id: 'C1',
      trigger_id: 'trig-model-slow',
    });
    expect(response.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(1500);

    const opened = await slack.waitForCall((call) => call.method === 'views.open');
    const loading = (
      typeof opened.args.view === 'string'
        ? JSON.parse(opened.args.view)
        : opened.args.view
    ) as Record<string, unknown>;
    expect(loading.callback_id).toBe(MODEL_MODAL_CALLBACK_ID);
    expect(JSON.stringify(loading)).toContain('Loading');
    expect(opened.args.trigger_id).toBe('trig-model-slow');

    const updated = await slack.waitForCall(
      (call) => call.method === 'views.update',
      8000,
    );
    expect(typeof updated.args.view_id).toBe('string');
    const view = (
      typeof updated.args.view === 'string'
        ? JSON.parse(updated.args.view)
        : updated.args.view
    ) as Record<string, unknown>;
    expect(view.callback_id).toBe(MODEL_MODAL_CALLBACK_ID);
    expect(JSON.stringify(view)).toContain('gpt-test');
  }, 15000);

  test('acknowledges /chatgpt-login before a slow views.open call', async () => {
    const { baseUrl, slack } = await startApp();
    slack.setMethodDelay('views.open', 2800);
    const started = Date.now();
    const response = await postForm(baseUrl, {
      command: '/chatgpt-login',
      text: '',
      user_id: 'U1',
      team_id: 'T1',
      channel_id: 'C1',
      trigger_id: 'trig-login-slow',
    });
    expect(response.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(1500);
    const opened = await slack.waitForCall(
      (call) => call.method === 'views.open',
      6000,
    );
    expect(opened.args.trigger_id).toBe('trig-login-slow');
  }, 12000);

  test('acknowledges channel configure submissions before a slow Slack users.info call', async () => {
    const { baseUrl, slack, app } = await startApp();
    slack.setMethodDelay('users.info', 2800);

    const invalidStarted = Date.now();
    const invalid = await postJson(
      baseUrl,
      viewSubmissionBody({
        callbackId: CONFIGURE_MODAL_CALLBACK_ID,
        privateMetadata: 'C1',
        values: {
          [CONFIGURE_BLOCK_IDS.budget]: {
            [CONFIGURE_ACTION_IDS.budget]: { type: 'number_input', value: 'abc' },
          },
        },
      }),
    );
    expect(invalid.status).toBe(200);
    expect(Date.now() - invalidStarted).toBeLessThan(1500);
    const invalidBody = (await invalid.json()) as {
      response_action?: string;
      errors?: Record<string, string>;
    };
    expect(invalidBody.response_action).toBe('errors');
    expect(invalidBody.errors?.[CONFIGURE_BLOCK_IDS.budget]).toBeDefined();
    expect(slack.calls.filter((call) => call.method === 'users.info')).toHaveLength(0);

    const started = Date.now();
    const response = await postJson(
      baseUrl,
      viewSubmissionBody({
        callbackId: CONFIGURE_MODAL_CALLBACK_ID,
        privateMetadata: 'C1',
        values: {
          [CONFIGURE_BLOCK_IDS.model]: {
            [CONFIGURE_ACTION_IDS.model]: {
              type: 'static_select',
              selected_option: { value: 'gpt-test' },
            },
          },
          [CONFIGURE_BLOCK_IDS.effort]: {
            [CONFIGURE_ACTION_IDS.effort]: {
              type: 'static_select',
              selected_option: { value: '__workspace_default__' },
            },
          },
          [CONFIGURE_BLOCK_IDS.participation]: {
            [CONFIGURE_ACTION_IDS.participation]: {
              type: 'static_select',
              selected_option: { value: 'mention' },
            },
          },
        },
      }),
    );
    expect(response.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(await response.json()).toEqual({ response_action: 'clear' });

    const announcement = await slack.waitForCall(
      (call) =>
        call.method === 'chat.postMessage' &&
        call.args.channel === 'C1' &&
        JSON.stringify(call.args.blocks ?? '').includes('gpt-test'),
      8000,
    );
    expect(announcement.args.channel).toBe('C1');
    expect(app.channels.get('C1').model).toBe('gpt-test');
  }, 15000);

  test('acknowledges connector additions before slow DNS and reports post-ack failures privately', async () => {
    const dns: DnsResolver = async (host) => {
      await wait(2800);
      if (host === 'fail.example') throw new Error('dns down');
      return [{ address: '93.184.216.34', family: 4 }];
    };
    const { baseUrl, slack } = await startApp({ connectorDns: dns });
    const addValues = (name: string, url: string) => ({
      [CONNECTOR_NAME_BLOCK_ID]: {
        [CONNECTOR_NAME_ACTION_ID]: { type: 'plain_text_input', value: name },
      },
      [CONNECTOR_URL_BLOCK_ID]: {
        [CONNECTOR_URL_ACTION_ID]: { type: 'plain_text_input', value: url },
      },
      [CONNECTOR_HEADERS_BLOCK_ID]: {
        [CONNECTOR_HEADERS_ACTION_ID]: { type: 'plain_text_input', value: '' },
      },
    });

    const started = Date.now();
    const response = await postJson(
      baseUrl,
      viewSubmissionBody({
        callbackId: CONNECTORS_ADD_MODAL_CALLBACK_ID,
        values: addValues('Slow Connector', 'https://mcp.example.com/mcp'),
      }),
    );
    expect(response.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(await response.json()).toEqual({ response_action: 'clear' });

    await slack.waitForCall(
      (call) =>
        call.method === 'views.publish' &&
        JSON.stringify(call.args.view ?? '').includes('Slow Connector'),
      8000,
    );

    const failedStarted = Date.now();
    const failed = await postJson(
      baseUrl,
      viewSubmissionBody({
        callbackId: CONNECTORS_ADD_MODAL_CALLBACK_ID,
        values: addValues('Failed Connector', 'https://fail.example/mcp'),
      }),
    );
    expect(failed.status).toBe(200);
    expect(Date.now() - failedStarted).toBeLessThan(1500);
    expect(await failed.json()).toEqual({ response_action: 'clear' });

    const notice = await slack.waitForCall(
      (call) =>
        call.method === 'chat.postMessage' &&
        call.args.channel === 'U1' &&
        String(call.args.text).includes('Could not resolve fail.example'),
      8000,
    );
    expect(notice.args.channel).toBe('U1');
    expect(
      slack.calls.some(
        (call) =>
          call.method === 'views.publish' &&
          JSON.stringify(call.args.view ?? '').includes('Failed Connector'),
      ),
    ).toBe(false);
  }, 20000);

  test('opens channel settings with a loading modal and updates it with real models', async () => {
    const { baseUrl, slack } = await startApp();
    await postJson(
      baseUrl,
      actionBody({
        actionId: CONFIGURE_CARD_ACTION_ID,
        value: 'C1',
        channelId: 'C1',
        triggerId: 'trig-configure',
      }),
    );
    const opened = await slack.waitForCall((call) => call.method === 'views.open');
    const loading = (
      typeof opened.args.view === 'string'
        ? JSON.parse(opened.args.view)
        : opened.args.view
    ) as Record<string, unknown>;
    expect(loading.callback_id).toBe(CONFIGURE_MODAL_CALLBACK_ID);
    expect(JSON.stringify(loading)).toContain('Loading');

    const updated = await slack.waitForCall(
      (call) => call.method === 'views.update',
      8000,
    );
    const view = (
      typeof updated.args.view === 'string'
        ? JSON.parse(updated.args.view)
        : updated.args.view
    ) as Record<string, unknown>;
    expect(view.callback_id).toBe(CONFIGURE_MODAL_CALLBACK_ID);
    expect(JSON.stringify(view)).toContain('gpt-test');
  }, 10000);

  test('delivers Home action success and failure messages to the acting user', async () => {
    const { baseUrl, slack } = await startApp();
    await postJson(
      baseUrl,
      actionBody({ actionId: HOME_RESET_ACTION_ID, userId: 'U1' }),
    );
    await slack.waitForCall(
      (call) =>
        call.method === 'chat.postMessage' &&
        call.args.channel === 'U1' &&
        String(call.args.text).includes('Session reset'),
    );
    await postJson(
      baseUrl,
      actionBody({
        actionId: HOME_MEMORY_FORGET_ACTION_ID,
        value: 'missing-note',
        userId: 'U1',
      }),
    );
    await slack.waitForCall(
      (call) =>
        call.method === 'chat.postMessage' &&
        call.args.channel === 'U1' &&
        String(call.args.text).includes('note could not be found'),
    );
  });
});
describe('ask_user action payloads', () => {
  test('accepts Slack block_actions payloads', async () => {
    const service = createAskUserService({
      client: {
        chat: {
          async postMessage() {
            return { ok: true, ts: '1' };
          },
          async update() {
            return { ok: true };
          },
        },
        views: {
          async open() {
            return { ok: true };
          },
        },
      },
      now: Date.now,
    });
    const outcome = await service.handleAction({
      type: 'block_actions',
      user: { id: 'U1' },
      actions: [{ action_id: ASK_USER_ACTION_ID, value: 'missing-request' }],
    });
    expect(outcome.status).toBe('denied');
    if (outcome.status === 'denied') expect(outcome.reason).toBe('unknown_request');
  });
});
