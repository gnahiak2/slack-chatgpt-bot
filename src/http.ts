import { createHmac, timingSafeEqual } from 'node:crypto';

export const DEFAULT_MAX_SLACK_BODY_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_SLACK_TIMESTAMP_SKEW_SECONDS = 5 * 60;
export const DEFAULT_ACKNOWLEDGE_TIMEOUT_MS = 2_500;

const BASE_HEADERS: Readonly<Record<string, string>> = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

export type SlackHttpDispatchResult =
  | {
      status?: number;
      body?: unknown;
      headers?: Record<string, string>;
    }
  | void;

export type SlackHttpDispatchInput = {
  body: Record<string, unknown>;
  retryNum?: number;
  retryReason?: string;
};

export type SlackHttpDispatch = (
  input: SlackHttpDispatchInput,
) => SlackHttpDispatchResult | Promise<SlackHttpDispatchResult>;

export type SlackHttpHandlerOptions = {
  signingSecret: string;
  dispatch: SlackHttpDispatch;
  handleOAuthCallback?: (request: Request) => Promise<Response>;
  /** Extra GET paths routed to the Slack account OAuth callback. */
  oauthCallbackPaths?: readonly string[];
  now?: () => number;
  maxBodyBytes?: number;
  maxTimestampSkewSeconds?: number;
  acknowledgeTimeoutMs?: number;
};

export type SlackHttpHandler = {
  fetch(request: Request): Promise<Response>;
  /** Reject new Slack/health requests while shutting down. */
  close(): void;
};

export type SlackHttpServerOptions = SlackHttpHandlerOptions & {
  port: number;
  hostname?: string;
};

export type SlackHttpServer = {
  readonly port: number;
  readonly url: string;
  fetch(request: Request): Promise<Response>;
  stop(): Promise<void>;
};

export class SlackSignatureError extends Error {
  readonly reason: 'missing_headers' | 'invalid_timestamp' | 'stale_timestamp' | 'invalid_signature';

  constructor(reason: SlackSignatureError['reason']) {
    super(`Slack request signature verification failed: ${reason}`);
    this.name = 'SlackSignatureError';
    this.reason = reason;
  }
}

export type VerifySlackSignatureInput = {
  signingSecret: string;
  rawBody: Uint8Array;
  signature: string | null;
  timestamp: string | null;
  nowMs?: number;
  maxSkewSeconds?: number;
};

export function verifySlackSignature(input: VerifySlackSignatureInput): void {
  if (!input.signingSecret) {
    throw new SlackSignatureError('missing_headers');
  }
  if (input.signature === null || input.timestamp === null) {
    throw new SlackSignatureError('missing_headers');
  }
  if (!/^\d{1,20}$/.test(input.timestamp)) {
    throw new SlackSignatureError('invalid_timestamp');
  }
  const timestampSeconds = Number(input.timestamp);
  if (!Number.isFinite(timestampSeconds)) {
    throw new SlackSignatureError('invalid_timestamp');
  }
  const nowMs = input.nowMs ?? Date.now();
  const maxSkew = input.maxSkewSeconds ?? DEFAULT_MAX_SLACK_TIMESTAMP_SKEW_SECONDS;
  if (Math.abs(Math.floor(nowMs / 1000) - timestampSeconds) > maxSkew) {
    throw new SlackSignatureError('stale_timestamp');
  }
  const match = /^v0=([0-9a-f]{64})$/i.exec(input.signature.trim());
  if (!match) {
    throw new SlackSignatureError('invalid_signature');
  }
  const hmac = createHmac('sha256', input.signingSecret);
  hmac.update(`v0:${input.timestamp}:`);
  hmac.update(input.rawBody);
  const expected = Buffer.from(hmac.digest('hex'), 'utf8');
  const signatureHex = match[1];
  if (signatureHex === undefined) {
    throw new SlackSignatureError('invalid_signature');
  }
  const provided = Buffer.from(signatureHex.toLowerCase(), 'utf8');
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
    throw new SlackSignatureError('invalid_signature');
  }
}

function asyncResponse(
  status: number,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Response {
  const headers: Record<string, string> = { ...BASE_HEADERS, ...(extraHeaders ?? {}) };
  if (body === undefined || body === null || body === '') {
    return new Response(null, { status, headers });
  }
  if (typeof body === 'string') {
    return new Response(body, { status, headers });
  }
  headers['content-type'] = 'application/json; charset=utf-8';
  return new Response(JSON.stringify(body), { status, headers });
}

async function readLimitedBody(
  request: Request,
  limitBytes: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false }> {
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    if (!/^\d+$/.test(declared) || Number(declared) > limitBytes) {
      return { ok: false };
    }
  }
  if (!request.body) {
    return { ok: true, bytes: new Uint8Array(0) };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limitBytes) {
        try {
          await reader.cancel();
        } catch {
          // Best-effort cancel.
        }
        return { ok: false };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return { ok: true, bytes: new Uint8Array(0) };
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: out };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseSlackPayload(
  rawText: string,
  contentType: string | null,
): { kind: 'ssl_check' } | { kind: 'payload'; body: Record<string, unknown> } | { kind: 'invalid' } {
  const normalizedType = (contentType ?? '').toLowerCase();
  if (normalizedType.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(rawText);
    if (params.get('ssl_check') === '1') return { kind: 'ssl_check' };
    const payload = params.get('payload');
    if (payload !== null) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload);
      } catch {
        return { kind: 'invalid' };
      }
      return isPlainObject(parsed) ? { kind: 'payload', body: parsed } : { kind: 'invalid' };
    }
    const body: Record<string, unknown> = {};
    for (const [key, value] of params.entries()) body[key] = value;
    return Object.keys(body).length > 0 ? { kind: 'payload', body } : { kind: 'invalid' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { kind: 'invalid' };
  }
  return isPlainObject(parsed) ? { kind: 'payload', body: parsed } : { kind: 'invalid' };
}

function dispatchWithDeadline(
  dispatch: SlackHttpDispatch,
  input: SlackHttpDispatchInput,
  timeoutMs: number,
): Promise<SlackHttpDispatchResult> {
  const { promise, resolve } = Promise.withResolvers<SlackHttpDispatchResult>();
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (result: SlackHttpDispatchResult): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve(result);
  };
  timer = setTimeout(() => finish(undefined), Math.max(1, timeoutMs));
  (timer as unknown as { unref?: () => void }).unref?.();
  Promise.resolve()
    .then(() => dispatch(input))
    .then(
      (result) => finish(result),
      () => finish({ status: 500 }),
    );
  return promise;
}

function parseRetryNum(value: string | null): number | undefined {
  if (value === null || !/^\d+$/.test(value)) return undefined;
  return Number(value);
}

export function createSlackHttpHandler(options: SlackHttpHandlerOptions): SlackHttpHandler {
  const now = options.now ?? Date.now;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_SLACK_BODY_BYTES;
  const maxSkewSeconds =
    options.maxTimestampSkewSeconds ?? DEFAULT_MAX_SLACK_TIMESTAMP_SKEW_SECONDS;
  const acknowledgeTimeoutMs = options.acknowledgeTimeoutMs ?? DEFAULT_ACKNOWLEDGE_TIMEOUT_MS;
  const oauthPaths = new Set<string>(['/slack/oauth/callback', ...(options.oauthCallbackPaths ?? [])]);
  let closed = false;

  async function fetch(request: Request): Promise<Response> {
    if (closed) {
      return asyncResponse(503, { ok: false });
    }
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return asyncResponse(400);
    }
    const method = request.method.toUpperCase();

    if (url.pathname === '/healthz') {
      if (method !== 'GET') return asyncResponse(405, undefined, { allow: 'GET' });
      return asyncResponse(200, { ok: true });
    }

    if (url.pathname === '/slack/events') {
      if (method !== 'POST') return asyncResponse(405, undefined, { allow: 'POST' });
      let limited;
      try {
        limited = await readLimitedBody(request, maxBodyBytes);
      } catch {
        return asyncResponse(400);
      }
      if (!limited.ok) return asyncResponse(413);
      const rawBytes = limited.bytes;
      const rawText = new TextDecoder('utf-8').decode(rawBytes);
      const contentType = request.headers.get('content-type');
      if (
        (contentType ?? '').toLowerCase().includes('application/x-www-form-urlencoded') &&
        new URLSearchParams(rawText).get('ssl_check') === '1'
      ) {
        return asyncResponse(200);
      }
      try {
        verifySlackSignature({
          signingSecret: options.signingSecret,
          rawBody: rawBytes,
          signature: request.headers.get('x-slack-signature'),
          timestamp: request.headers.get('x-slack-request-timestamp'),
          nowMs: now(),
          maxSkewSeconds,
        });
      } catch {
        return asyncResponse(401);
      }
      const parsed = parseSlackPayload(rawText, contentType);
      if (parsed.kind === 'ssl_check') return asyncResponse(200);
      if (parsed.kind === 'invalid') return asyncResponse(400);
      const body = parsed.body;
      if (body.type === 'url_verification') {
        if (typeof body.challenge !== 'string') return asyncResponse(400);
        return asyncResponse(200, { challenge: body.challenge });
      }
      const retryNum = parseRetryNum(request.headers.get('x-slack-retry-num'));
      const retryReason = request.headers.get('x-slack-retry-reason') ?? undefined;
      const result = await dispatchWithDeadline(
        options.dispatch,
        {
          body,
          ...(retryNum === undefined ? {} : { retryNum }),
          ...(retryReason === undefined ? {} : { retryReason }),
        },
        acknowledgeTimeoutMs,
      );
      if (!result) return asyncResponse(200);
      const status = result.status ?? 200;
      if (status < 200 || status > 599) return asyncResponse(500);
      return asyncResponse(status, result.body, result.headers);
    }

    if (url.pathname.startsWith('/slack/oauth/') || oauthPaths.has(url.pathname)) {
      if (!oauthPaths.has(url.pathname)) return asyncResponse(404);
      if (method !== 'GET') return asyncResponse(405, undefined, { allow: 'GET' });
      if (!options.handleOAuthCallback) return asyncResponse(404);
      try {
        return await options.handleOAuthCallback(request);
      } catch {
        return asyncResponse(500);
      }
    }

    return asyncResponse(404);
  }

  return {
    fetch,
    close() {
      closed = true;
    },
  };
}

export function createSlackHttpServer(options: SlackHttpServerOptions): SlackHttpServer {
  const handler = createSlackHttpHandler(options);
  const server = Bun.serve({
    port: options.port,
    ...(options.hostname === undefined ? {} : { hostname: options.hostname }),
    fetch: (request) => handler.fetch(request),
  });
  const port = server.port;
  if (port === undefined) {
    throw new Error('HTTP server did not bind to a port');
  }
  let stopped: Promise<void> | undefined;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    fetch: (request) => handler.fetch(request),
    stop() {
      if (stopped) return stopped;
      handler.close();
      stopped = Promise.resolve(server.stop(true)).then(() => undefined);
      return stopped;
    },
  };
}
