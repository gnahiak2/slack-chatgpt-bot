import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/**
 * Minimal fetch surface used by the relay. Injected for tests; defaults to the
 * runtime's global fetch.
 */
export type RelayFetch = (
  input: string | URL | Request,
  init?: RequestInit & { duplex?: 'half' },
) => Promise<Response>;

export type RelayUsageReport =
  | {
      kind: 'usage';
      model: string;
      inputTokens: number;
      cachedInputTokens: number;
      outputTokens: number;
    }
  | {
      kind: 'unknown';
      model: string;
      reason: 'interrupted' | 'missing_usage' | 'unparsed';
    };

export type RelayRequestRefusal = {
  status: number;
  type: string;
  message: string;
};

export type RelayRequestContext = {
  route: '/responses' | '/models';
  model: string | undefined;
  requestIndex: number;
};

export type RelayRequestCheck = (
  context: RelayRequestContext,
) => RelayRequestRefusal | null | Promise<RelayRequestRefusal | null>;

export type ModelRelayOptions = {
  /**
   * Upstream OpenAI API base URL including the version segment, e.g.
   * `https://api.openai.com/v1`. Incoming `/v1/responses` is forwarded to
   * `${upstreamBaseUrl}/responses` and `/v1/models` to `${upstreamBaseUrl}/models`.
   */
  upstreamBaseUrl?: string;
  fetch?: RelayFetch;
  /** Maximum request body size in bytes. */
  maxBodyBytes?: number;
  /** Maximum simultaneous in-flight requests per issued token. */
  maxConcurrentPerToken?: number;
  /** Maximum total requests accepted per issued token. */
  maxRequestsPerToken?: number;
  /** Upper bound on bytes buffered while parsing usage from a response. */
  maxUsageParseBytes?: number;
};

export type IssueRequest = {
  runId: string;
  userId: string;
  /**
   * Resolves the user's real upstream credential at request time (an API key
   * or a ChatGPT plan access token).
   */
  resolveKey: () => string | Promise<string>;
  /**
   * Optionally resolves a replacement credential after an upstream 401. Called
   * at most once per request, and only before any response bytes are sent.
   */
  refreshKey?: () => string | Promise<string>;
  signal?: AbortSignal;
  /** Reports usage for each Responses API request on this lease. */
  onUsage?: (report: RelayUsageReport) => void | Promise<void>;
  /** Called before forwarding a request; returning a refusal blocks it. */
  checkRequest?: RelayRequestCheck;
};

export type RelayLease = {
  /** Loopback base URL to configure as the Codex model provider base URL. */
  baseUrl: string;
  /** Bearer token Codex must use for this run. */
  token: string;
  revoke(): void;
  /** Resolves after every usage report for this lease has been processed. */
  flushUsage(): Promise<void>;
};

export const DEFAULT_UPSTREAM_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_MAX_BODY_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_CONCURRENT_PER_TOKEN = 4;
export const DEFAULT_MAX_REQUESTS_PER_TOKEN = 256;
export const DEFAULT_MAX_USAGE_PARSE_BYTES = 1024 * 1024;

// Codex 0.180.0 only needs these two endpoints with a custom responses
// provider (responses; models for catalog checks). Compaction uses /responses.
const ROUTES = [
  { method: 'POST', path: '/v1/responses', upstreamPath: '/responses' },
  { method: 'GET', path: '/v1/models', upstreamPath: '/models' },
] as const;

type Route = (typeof ROUTES)[number];

const UPSTREAM_REQUEST_HEADERS = [
  'accept',
  'content-type',
  'openai-beta',
  'openai-organization',
  'openai-project',
  'originator',
  'session-id',
  'thread-id',
  'user-agent',
  'x-client-request-id',
  'x-codex-beta-features',
  'x-codex-exclude',
  'x-codex-exclude-stream-fields',
  'x-codex-installation-id',
  'x-codex-turn-metadata',
  'x-codex-turn-state',
  'x-openai-subagent',
] as const;

const DOWNSTREAM_RESPONSE_HEADERS = [
  'cache-control',
  'content-type',
  'openai-processing-ms',
  'openai-version',
  'retry-after',
  'x-request-id',
] as const;

const TOKEN_PATTERN = /^Bearer ([A-Za-z0-9_-]{1,256})$/i;

class BodyTooLargeError extends Error {}

type ActiveRequest = {
  controller: AbortController;
  response: ServerResponse;
  done: Promise<void>;
  resolveDone: () => void;
};

type RunRecord = {
  runId: string;
  userId: string;
  tokenHash: Buffer;
  resolveKey: () => string | Promise<string>;
  refreshKey?: () => string | Promise<string>;
  active: Set<ActiveRequest>;
  revoked: boolean;
  requests: number;
  pendingUsage: Promise<void>;
  onUsage?: (report: RelayUsageReport) => void | Promise<void>;
  checkRequest?: RelayRequestCheck;
  removeSignalListener?: () => void;
};

function sendJson(
  res: ServerResponse,
  status: number,
  body: { error: { type: string; message: string } },
  extraHeaders: Record<string, string> = {},
): void {
  if (res.destroyed || res.writableEnded || res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(Buffer.byteLength(payload)),
    ...extraHeaders,
  });
  res.end(payload);
}

function parseTarget(raw: string | undefined): { path: string; query: string } | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (!raw.startsWith('/') || raw.startsWith('//')) return null;
  if (raw.includes('\\') || raw.includes('\0') || raw.includes('#')) return null;

  const queryIndex = raw.indexOf('?');
  const path = queryIndex === -1 ? raw : raw.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : raw.slice(queryIndex + 1);

  if (path.includes('%')) return null;
  if (path.split('/').some((segment) => segment === '.' || segment === '..')) return null;

  return { path, query };
}

function normalizeUpstreamBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid upstream base URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Invalid upstream base URL');
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new Error('Invalid upstream base URL');
  }
  return url.toString().replace(/\/+$/, '');
}

function waitForReadable(req: IncomingMessage): Promise<void> {
  if (req.readableEnded || req.destroyed) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  const finish = () => {
    req.off('readable', finish);
    req.off('end', finish);
    req.off('error', finish);
    req.off('aborted', finish);
    req.off('close', finish);
    resolve();
  };
  req.once('readable', finish);
  req.once('end', finish);
  req.once('error', finish);
  req.once('aborted', finish);
  req.once('close', finish);
  return promise;
}

function createLimitedBody(
  req: IncomingMessage,
  limit: number,
  onExceed: () => void,
): ReadableStream<Uint8Array> {
  let total = 0;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (true) {
        if (req.destroyed && !req.readableEnded) {
          controller.error(new Error('Request aborted'));
          return;
        }
        const chunk = req.read();
        if (chunk !== null) {
          const bytes = Buffer.isBuffer(chunk)
            ? chunk
            : typeof chunk === 'string'
              ? Buffer.from(chunk)
              : Buffer.from(chunk as Uint8Array);
          total += bytes.byteLength;
          if (total > limit) {
            onExceed();
            controller.error(new BodyTooLargeError('Request body too large'));
            return;
          }
          controller.enqueue(bytes);
          return;
        }
        if (req.readableEnded) {
          controller.close();
          return;
        }
        await waitForReadable(req);
      }
    },
    cancel() {
      // Drain rather than destroy: the upstream may have answered early while
      // the client response still needs to be written.
      if (!req.destroyed) req.resume();
    },
  });
}

function waitForDrain(res: ServerResponse, signal: AbortSignal): Promise<void> {
  if (res.destroyed || res.writableEnded || signal.aborted) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  const finish = () => {
    res.off('drain', finish);
    res.off('close', finish);
    signal.removeEventListener('abort', finish);
    resolve();
  };
  res.once('drain', finish);
  res.once('close', finish);
  signal.addEventListener('abort', finish, { once: true });
  return promise;
}
type ParsedTokenUsage = {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
};

type ParsedResponsesPayload = {
  model?: string;
  usage?: ParsedTokenUsage;
};

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function childObject(
  value: Record<string, unknown> | undefined,
  key: string,
): Record<string, unknown> | undefined {
  return value ? objectValue(value[key]) : undefined;
}

function nonEmptyStringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function nonNegativeTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined;
}

function parseResponsesPayload(value: unknown): ParsedResponsesPayload | undefined {
  const top = objectValue(value);
  if (!top) return undefined;
  const response = childObject(top, 'response') ?? top;
  const parsed: ParsedResponsesPayload = {};
  const model = nonEmptyStringValue(response.model) ?? nonEmptyStringValue(top.model);
  if (model) parsed.model = model;
  const usage = childObject(response, 'usage') ?? childObject(top, 'usage');
  if (usage) {
    const input =
      nonNegativeTokenCount(usage.input_tokens) ??
      nonNegativeTokenCount(usage.prompt_tokens);
    const output =
      nonNegativeTokenCount(usage.output_tokens) ??
      nonNegativeTokenCount(usage.completion_tokens);
    if (input !== undefined && output !== undefined) {
      const details =
        childObject(usage, 'input_tokens_details') ??
        childObject(usage, 'prompt_tokens_details');
      const cached = nonNegativeTokenCount(details?.cached_tokens) ?? 0;
      parsed.usage = {
        inputTokens: input,
        cachedInputTokens: Math.min(cached, input),
        outputTokens: output,
      };
    }
  }
  return parsed.model !== undefined || parsed.usage !== undefined ? parsed : undefined;
}

function extractRequestModel(body: Buffer | undefined): string | undefined {
  if (!body || body.byteLength === 0) return undefined;
  try {
    const parsed = objectValue(JSON.parse(body.toString('utf8')));
    return nonEmptyStringValue(parsed?.model);
  } catch {
    return undefined;
  }
}

class UsageBodyParser {
  private readonly sse: boolean;
  private readonly maxBytes: number;
  private readonly decoder: TextDecoder | undefined;
  private lineBuffer = '';
  private skipLine = false;
  private eventBuffer = '';
  private discardEvent = false;
  private jsonChunks: Uint8Array[] = [];
  private jsonBytes = 0;
  private overflow = false;
  private model: string | undefined;
  private usage: ParsedTokenUsage | undefined;

  constructor(contentType: string | null, maxBytes: number) {
    this.sse = (contentType ?? '').toLowerCase().includes('text/event-stream');
    this.maxBytes = maxBytes;
    this.decoder = this.sse ? new TextDecoder() : undefined;
  }

  push(chunk: Uint8Array): void {
    if (this.sse) {
      if (!this.decoder) return;
      this.processText(this.decoder.decode(chunk, { stream: true }));
      return;
    }
    if (this.overflow || this.usage) return;
    if (this.jsonBytes + chunk.byteLength > this.maxBytes) {
      this.overflow = true;
      this.jsonChunks = [];
      this.jsonBytes = 0;
      return;
    }
    // Copy each chunk so parser state never aliases caller-owned buffers.
    this.jsonChunks.push(chunk.slice());
    this.jsonBytes += chunk.byteLength;
  }

  finish(): void {
    if (this.sse) {
      const tail = this.decoder?.decode() ?? '';
      if (tail.length > 0) this.processText(tail);
      if (this.lineBuffer.length > 0) this.handleLine();
      this.dispatchEvent();
      return;
    }
    if (this.overflow || this.usage) return;
    const body = Buffer.concat(this.jsonChunks, this.jsonBytes).toString('utf8');
    try {
      const parsed = parseResponsesPayload(JSON.parse(body));
      if (parsed?.model) this.model = parsed.model;
      if (parsed?.usage) this.usage = parsed.usage;
    } catch {
      this.overflow = true;
    }
  }

  result(): { usage?: ParsedTokenUsage; model?: string; overflow: boolean } {
    return {
      ...(this.usage ? { usage: this.usage } : {}),
      ...(this.model ? { model: this.model } : {}),
      overflow: this.overflow,
    };
  }

  private processText(text: string): void {
    if (this.usage) return;
    let pos = 0;
    while (pos < text.length) {
      const nl = text.indexOf('\n', pos);
      if (nl === -1) {
        this.appendLine(text.slice(pos));
        return;
      }
      this.appendLine(text.slice(pos, nl));
      this.handleLine();
      pos = nl + 1;
    }
  }

  private appendLine(piece: string): void {
    if (this.skipLine || piece.length === 0) return;
    if (this.lineBuffer.length + piece.length > this.maxBytes) {
      this.lineBuffer = '';
      this.skipLine = true;
      this.overflow = true;
      return;
    }
    this.lineBuffer += piece;
  }

  private handleLine(): void {
    if (this.skipLine) {
      this.skipLine = false;
      this.lineBuffer = '';
      return;
    }
    let line = this.lineBuffer;
    this.lineBuffer = '';
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line === '') {
      this.dispatchEvent();
      return;
    }
    if (!line.startsWith('data:')) return;
    const data = line.startsWith('data: ') ? line.slice(6) : line.slice(5);
    if (this.eventBuffer.length + data.length + 1 > this.maxBytes) {
      this.eventBuffer = '';
      this.discardEvent = true;
      this.overflow = true;
      return;
    }
    this.eventBuffer =
      this.eventBuffer.length > 0 ? `${this.eventBuffer}\n${data}` : data;
  }

  private dispatchEvent(): void {
    const discarded = this.discardEvent;
    const data = this.eventBuffer;
    this.discardEvent = false;
    this.eventBuffer = '';
    if (discarded || data.length === 0 || this.usage) return;
    if (data.trim() === '[DONE]') return;
    try {
      const parsed = parseResponsesPayload(JSON.parse(data));
      if (parsed?.model) this.model = parsed.model;
      if (parsed?.usage) this.usage = parsed.usage;
    } catch {
      // Ignore non-JSON or malformed events; memory stays bounded.
    }
  }
}

async function collectLimitedRequestBody(
  req: IncomingMessage,
  limit: number,
  onExceed: () => void,
): Promise<Buffer> {
  const body = createLimitedBody(req, limit, onExceed);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(Buffer.from(value));
        total += value.byteLength;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Reader already released.
    }
  }
  return Buffer.concat(chunks, total);
}

/**
 * Loopback HTTP relay that swaps a per-run random token for the user's real
 * OpenAI API key. Bound to 127.0.0.1 on an ephemeral port.
 */
export class ModelRelay {
  private readonly fetchImpl: RelayFetch;
  private readonly upstreamBaseUrl: string;
  private readonly maxBodyBytes: number;
  private readonly maxConcurrentPerToken: number;
  private readonly maxRequestsPerToken: number;
  private readonly maxUsageParseBytes: number;
  private readonly runs = new Map<string, RunRecord>();
  private server: Server | undefined;
  private listeningPort: number | undefined;
  private closed = false;
  private closing: Promise<void> | undefined;
  private starting: Promise<number> | undefined;

  constructor(options: ModelRelayOptions = {}) {
    this.upstreamBaseUrl = normalizeUpstreamBaseUrl(
      options.upstreamBaseUrl ?? DEFAULT_UPSTREAM_BASE_URL,
    );
    const fetchOption = options.fetch;
    this.fetchImpl =
      fetchOption ?? ((input, init) => globalThis.fetch(input, init as RequestInit));

    const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1) {
      throw new Error('maxBodyBytes must be a positive integer');
    }
    this.maxBodyBytes = maxBodyBytes;

    const maxConcurrent = options.maxConcurrentPerToken ?? DEFAULT_MAX_CONCURRENT_PER_TOKEN;
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new Error('maxConcurrentPerToken must be a positive integer');
    }
    this.maxConcurrentPerToken = maxConcurrent;

    const maxRequests = options.maxRequestsPerToken ?? DEFAULT_MAX_REQUESTS_PER_TOKEN;
    if (!Number.isInteger(maxRequests) || maxRequests < 1) {
      throw new Error('maxRequestsPerToken must be a positive integer');
    }
    this.maxRequestsPerToken = maxRequests;

    const maxUsageParseBytes =
      options.maxUsageParseBytes ?? DEFAULT_MAX_USAGE_PARSE_BYTES;
    if (!Number.isInteger(maxUsageParseBytes) || maxUsageParseBytes < 1) {
      throw new Error('maxUsageParseBytes must be a positive integer');
    }
    this.maxUsageParseBytes = maxUsageParseBytes;
  }

  /** Ephemeral port once started. */
  get port(): number | undefined {
    return this.listeningPort;
  }

  /** Loopback base URL for Codex once started, e.g. `http://127.0.0.1:1234/v1`. */
  get baseUrl(): string | undefined {
    return this.listeningPort === undefined
      ? undefined
      : `http://127.0.0.1:${this.listeningPort}/v1`;
  }

  async start(): Promise<number> {
    if (this.closed) throw new Error('Relay is closed');
    if (this.starting) return this.starting;
    this.starting = this.doStart();
    try {
      return await this.starting;
    } catch (error) {
      this.starting = undefined;
      throw error;
    }
  }

  private async doStart(): Promise<number> {
    const server = createServer((req, res) => {
      void this.handle(req, res).catch(() => {
        if (!res.destroyed) res.destroy();
      });
    });
    server.on('clientError', (_error, socket) => {
      if (socket.writable) {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      } else {
        socket.destroy();
      }
    });
    server.on('error', () => {
      // Errors after startup must not crash the process or log request data.
    });
    this.server = server;

    const listening = Promise.withResolvers<void>();
    const onError = (error: Error) => {
      server.off('listening', onListening);
      listening.reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      listening.resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
    await listening.promise;

    const address = server.address();
    if (address === null || typeof address === 'string') {
      await this.close();
      throw new Error('Relay failed to bind an ephemeral port');
    }
    this.listeningPort = address.port;
    return address.port;
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    for (const record of [...this.runs.values()]) {
      this.revokeRecord(record);
    }
    this.runs.clear();

    const server = this.server;
    this.server = undefined;
    this.listeningPort = undefined;
    if (server) {
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      server.closeAllConnections?.();
      this.closing = closed.promise;
    } else {
      this.closing = Promise.resolve();
    }
    return this.closing;
  }

  /** Issue a single-run token bound to one user's key resolver. */
  issue(request: IssueRequest): RelayLease {
    if (this.closed) throw new Error('Relay is closed');
    if (this.listeningPort === undefined) throw new Error('Relay is not started');
    if (typeof request.runId !== 'string' || request.runId.length === 0) {
      throw new Error('Invalid run id');
    }
    if (typeof request.userId !== 'string' || request.userId.length === 0) {
      throw new Error('Invalid user id');
    }
    if (typeof request.resolveKey !== 'function') {
      throw new Error('resolveKey must be a function');
    }
    if (request.signal?.aborted) {
      throw new Error('Cannot issue relay token for an aborted run');
    }
    if (request.onUsage !== undefined && typeof request.onUsage !== 'function') {
      throw new Error('onUsage must be a function');
    }
    if (request.checkRequest !== undefined && typeof request.checkRequest !== 'function') {
      throw new Error('checkRequest must be a function');
    }
    if (request.refreshKey !== undefined && typeof request.refreshKey !== 'function') {
      throw new Error('refreshKey must be a function');
    }

    let token: string;
    let tokenHash: Buffer;
    let tokenKey: string;
    do {
      token = randomBytes(32).toString('base64url');
      tokenHash = createHash('sha256').update(token, 'utf8').digest();
      tokenKey = tokenHash.toString('hex');
    } while (this.runs.has(tokenKey));

    const record: RunRecord = {
      runId: request.runId,
      userId: request.userId,
      tokenHash,
      resolveKey: request.resolveKey,
      ...(request.refreshKey === undefined ? {} : { refreshKey: request.refreshKey }),
      active: new Set(),
      revoked: false,
      requests: 0,
      pendingUsage: Promise.resolve(),
      ...(request.onUsage === undefined ? {} : { onUsage: request.onUsage }),
      ...(request.checkRequest === undefined ? {} : { checkRequest: request.checkRequest }),
    };

    const onAbort = () => this.revokeRecord(record);
    if (request.signal) {
      request.signal.addEventListener('abort', onAbort, { once: true });
      record.removeSignalListener = () => request.signal?.removeEventListener('abort', onAbort);
    }
    this.runs.set(tokenKey, record);

    const baseUrl = this.baseUrl;
    if (!baseUrl) throw new Error('Relay is not started');

    return {
      baseUrl,
      token,
      revoke: () => this.revokeRecord(record),
      flushUsage: async () => {
        await Promise.allSettled([...record.active].map((active) => active.done));
        await record.pendingUsage;
      },
    };
  }

  private reportUsage(record: RunRecord, report: RelayUsageReport): Promise<void> {
    const callback = record.onUsage;
    if (!callback) return Promise.resolve();
    const next = record.pendingUsage.then(async () => {
      try {
        await callback(report);
      } catch {
        // Usage reporting failures must not break the proxied response stream.
      }
    });
    record.pendingUsage = next;
    return next;
  }

  private revokeRecord(record: RunRecord): void {
    if (record.revoked) return;
    record.revoked = true;
    this.runs.delete(record.tokenHash.toString('hex'));
    record.removeSignalListener?.();
    record.removeSignalListener = undefined;
    for (const active of record.active) {
      try {
        active.controller.abort();
      } catch {
        // Ignore abort listener failures.
      }
      if (!active.response.destroyed) active.response.destroy();
    }
    record.active.clear();
  }

  private authenticate(header: string | undefined): RunRecord | undefined {
    if (typeof header !== 'string') return undefined;
    const match = TOKEN_PATTERN.exec(header);
    if (!match) return undefined;
    const token = match[1];
    if (token === undefined) return undefined;
    const digest = createHash('sha256').update(token, 'utf8').digest();
    let found: RunRecord | undefined;
    for (const record of this.runs.values()) {
      const equal =
        record.tokenHash.length === digest.length && timingSafeEqual(record.tokenHash, digest);
      if (equal && found === undefined) found = record;
    }
    return found;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const target = parseTarget(req.url);
    if (!target) {
      sendJson(res, 400, { error: { type: 'invalid_request_error', message: 'Bad request' } });
      return;
    }

    const route = ROUTES.find((candidate) => candidate.path === target.path);
    if (!route) {
      sendJson(res, 404, { error: { type: 'invalid_request_error', message: 'Not found' } });
      return;
    }
    if (req.method !== route.method) {
      sendJson(
        res,
        405,
        { error: { type: 'invalid_request_error', message: 'Method not allowed' } },
        { allow: route.method },
      );
      return;
    }

    const authorization = req.headers.authorization;
    const record = this.authenticate(
      Array.isArray(authorization) ? authorization.join(', ') : authorization,
    );
    if (!record || record.revoked) {
      sendJson(
        res,
        401,
        { error: { type: 'invalid_request_error', message: 'Unauthorized' } },
        { 'www-authenticate': 'Bearer' },
      );
      return;
    }

    if (record.active.size >= this.maxConcurrentPerToken) {
      req.resume();
      sendJson(
        res,
        429,
        { error: { type: 'rate_limit_error', message: 'Too many concurrent requests' } },
        { 'retry-after': '1' },
      );
      return;
    }

    const declaredLength = req.headers['content-length'];
    if (declaredLength !== undefined) {
      const parsed = Number(declaredLength);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > this.maxBodyBytes) {
        req.resume();
        sendJson(
          res,
          413,
          { error: { type: 'invalid_request_error', message: 'Request body too large' } },
        );
        return;
      }
    }
    if (
      route.method === 'GET' &&
      ((declaredLength !== undefined && Number(declaredLength) > 0) ||
        req.headers['transfer-encoding'] !== undefined)
    ) {
      req.resume();
      sendJson(res, 400, {
        error: { type: 'invalid_request_error', message: 'Request body not allowed' },
      });
      return;
    }

    if (record.requests >= this.maxRequestsPerToken) {
      req.resume();
      sendJson(
        res,
        429,
        { error: { type: 'rate_limit_error', message: 'Request limit reached for this run' } },
        { 'retry-after': '1' },
      );
      return;
    }
    record.requests += 1;
    const requestIndex = record.requests;

    const finished = Promise.withResolvers<void>();
    const active: ActiveRequest = {
      controller: new AbortController(),
      response: res,
      done: finished.promise,
      resolveDone: () => finished.resolve(),
    };
    record.active.add(active);

    let cleaned = false;
    let clientGone = false;
    let bodyTooLarge = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      record.active.delete(active);
      active.resolveDone();
    };

    res.once('close', () => {
      if (!res.writableEnded) {
        clientGone = true;
        active.controller.abort();
      }
    });
    req.once('aborted', () => {
      clientGone = true;
      active.controller.abort();
    });

    const isResponses = route.path === '/v1/responses';
    let forwarded = false;
    let usageReported = false;
    let responseModel: string | undefined;
    let requestModel: string | undefined;

    const reportOnce = async (report: RelayUsageReport): Promise<void> => {
      if (usageReported) return;
      usageReported = true;
      await this.reportUsage(record, report);
    };
    const reportUnknown = async (
      reason: 'interrupted' | 'missing_usage' | 'unparsed',
    ): Promise<void> => {
      if (!isResponses || !forwarded) return;
      await reportOnce({
        kind: 'unknown',
        model: responseModel ?? requestModel ?? 'unknown',
        reason,
      });
    };

    try {
      let bodyBytes: Buffer | undefined;
      if (route.method === 'POST') {
        try {
          bodyBytes = await collectLimitedRequestBody(req, this.maxBodyBytes, () => {
            bodyTooLarge = true;
            active.controller.abort();
          });
        } catch {
          if (bodyTooLarge) {
            req.resume();
            sendJson(
              res,
              413,
              { error: { type: 'invalid_request_error', message: 'Request body too large' } },
            );
          }
          return;
        }
      } else {
        req.resume();
      }

      if (isResponses) requestModel = extractRequestModel(bodyBytes);

      await record.pendingUsage;
      if (record.revoked || active.controller.signal.aborted) {
        if (!res.headersSent && !res.destroyed) {
          sendJson(res, 401, {
            error: { type: 'invalid_request_error', message: 'Unauthorized' },
          });
        }
        return;
      }
      if (record.checkRequest) {
        let refusal: RelayRequestRefusal | null;
        try {
          refusal = await record.checkRequest({
            route: route.path === '/v1/responses' ? '/responses' : '/models',
            model: requestModel,
            requestIndex,
          });
        } catch {
          if (!res.headersSent && !res.destroyed) {
            sendJson(res, 503, {
              error: { type: 'server_error', message: 'Usage guard unavailable' },
            });
          }
          return;
        }
        if (refusal) {
          sendJson(res, refusal.status, {
            error: { type: refusal.type, message: refusal.message },
          });
          return;
        }
      }

      const resolveCredential = async (
        resolver: () => string | Promise<string>,
      ): Promise<string> => {
        const resolved = await resolver();
        if (
          typeof resolved !== 'string' ||
          resolved.length === 0 ||
          resolved.length > 4096 ||
          /[\r\n]/.test(resolved)
        ) {
          throw new Error('invalid credential');
        }
        return resolved;
      };

      let credential: string;
      try {
        credential = await resolveCredential(record.resolveKey);
      } catch {
        if (!res.headersSent && !res.destroyed) {
          sendJson(res, 503, {
            error: { type: 'server_error', message: 'Upstream credentials unavailable' },
          });
        }
        return;
      }

      if (record.revoked || active.controller.signal.aborted) {
        if (!res.headersSent && !res.destroyed) {
          sendJson(res, 401, {
            error: { type: 'invalid_request_error', message: 'Unauthorized' },
          });
        }
        return;
      }

      const baseUpstreamHeaders = new Headers();
      for (const name of UPSTREAM_REQUEST_HEADERS) {
        const rawValue = req.headers[name];
        const value = Array.isArray(rawValue) ? rawValue.join(', ') : rawValue;
        if (value !== undefined && value.length > 0) {
          baseUpstreamHeaders.set(name, value);
        }
      }

      const upstreamUrl = `${this.upstreamBaseUrl}${route.upstreamPath}${
        target.query.length > 0 ? `?${target.query}` : ''
      }`;

      const fetchUpstream = async (token: string): Promise<Response> => {
        const upstreamHeaders = new Headers(baseUpstreamHeaders);
        upstreamHeaders.set('authorization', `Bearer ${token}`);
        const init: RequestInit = {
          method: route.method,
          headers: upstreamHeaders,
          signal: active.controller.signal,
          redirect: 'manual',
        };
        if (bodyBytes) {
          init.body = bodyBytes as unknown as NonNullable<RequestInit['body']>;
        }
        forwarded = true;
        return await this.fetchImpl(upstreamUrl, init);
      };

      let upstreamResponse: Response;
      try {
        upstreamResponse = await fetchUpstream(credential);
      } catch {
        await reportUnknown('interrupted');
        if (clientGone || record.revoked || res.destroyed) return;
        if (!res.headersSent) {
          sendJson(res, 502, {
            error: { type: 'server_error', message: 'Upstream request failed' },
          });
        }
        return;
      }

      // A ChatGPT plan token can expire or be revoked mid-run. Refresh once on
      // 401 and retry only when no response bytes have been sent downstream.
      if (
        upstreamResponse.status === 401 &&
        record.refreshKey &&
        !res.headersSent &&
        !res.destroyed &&
        !clientGone &&
        !record.revoked &&
        !active.controller.signal.aborted
      ) {
        let refreshed: string | undefined;
        try {
          refreshed = await resolveCredential(record.refreshKey);
        } catch {
          refreshed = undefined;
        }
        if (
          refreshed !== undefined &&
          !res.headersSent &&
          !res.destroyed &&
          !clientGone &&
          !record.revoked &&
          !active.controller.signal.aborted
        ) {
          try {
            await upstreamResponse.body?.cancel();
          } catch {
            // Ignore cancellation errors before retrying.
          }
          try {
            upstreamResponse = await fetchUpstream(refreshed);
          } catch {
            await reportUnknown('interrupted');
            if (clientGone || record.revoked || res.destroyed) return;
            if (!res.headersSent) {
              sendJson(res, 502, {
                error: { type: 'server_error', message: 'Upstream request failed' },
              });
            }
            return;
          }
        }
      }

      if (upstreamResponse.status >= 300 && upstreamResponse.status < 400) {
        try {
          await upstreamResponse.body?.cancel();
        } catch {
          // Ignore cancellation errors.
        }
        await reportUnknown('interrupted');
        if (!res.headersSent && !res.destroyed) {
          sendJson(res, 502, {
            error: { type: 'server_error', message: 'Upstream redirect rejected' },
          });
        }
        return;
      }

      if (res.destroyed || clientGone || record.revoked) {
        try {
          await upstreamResponse.body?.cancel();
        } catch {
          // Ignore cancellation errors.
        }
        await reportUnknown('interrupted');
        return;
      }

      const responseHeaders: Record<string, string> = {};
      for (const name of DOWNSTREAM_RESPONSE_HEADERS) {
        const value = upstreamResponse.headers.get(name);
        if (value !== null) responseHeaders[name] = value;
      }

      try {
        res.writeHead(upstreamResponse.status, responseHeaders);
        res.flushHeaders?.();
      } catch {
        active.controller.abort();
        try {
          await upstreamResponse.body?.cancel();
        } catch {
          // Ignore cancellation errors.
        }
        await reportUnknown('interrupted');
        return;
      }

      const parser = isResponses
        ? new UsageBodyParser(
            upstreamResponse.headers.get('content-type'),
            this.maxUsageParseBytes,
          )
        : undefined;
      let interrupted = false;
      const upstreamBody = upstreamResponse.body;
      if (upstreamBody) {
        const reader = upstreamBody.getReader();
        const onAbort = () => {
          void reader.cancel().catch(() => undefined);
        };
        active.controller.signal.addEventListener('abort', onAbort, { once: true });
        try {
          while (true) {
            if (res.destroyed || active.controller.signal.aborted) {
              interrupted = true;
              await reader.cancel().catch(() => undefined);
              break;
            }
            const { done, value } = await reader.read();
            if (done) break;
            if (res.destroyed) {
              interrupted = true;
              await reader.cancel().catch(() => undefined);
              break;
            }
            if (value && value.byteLength > 0) {
              parser?.push(value);
              if (!res.write(value)) {
                await waitForDrain(res, active.controller.signal);
                if (res.destroyed || active.controller.signal.aborted) {
                  interrupted = true;
                  await reader.cancel().catch(() => undefined);
                  break;
                }
              }
            }
          }
        } catch {
          interrupted = true;
          if (!res.destroyed) res.destroy();
        } finally {
          active.controller.signal.removeEventListener('abort', onAbort);
          try {
            reader.releaseLock();
          } catch {
            // Reader already released.
          }
        }
      }

      if (parser) {
        parser.finish();
        const parsed = parser.result();
        if (parsed.model) responseModel = parsed.model;
        if (parsed.usage) {
          await reportOnce({
            kind: 'usage',
            model: responseModel ?? requestModel ?? 'unknown',
            inputTokens: parsed.usage.inputTokens,
            cachedInputTokens: parsed.usage.cachedInputTokens,
            outputTokens: parsed.usage.outputTokens,
          });
        } else {
          await reportUnknown(
            interrupted ? 'interrupted' : parsed.overflow ? 'unparsed' : 'missing_usage',
          );
        }
      } else {
        await reportUnknown('interrupted');
      }

      if (!res.destroyed && !res.writableEnded) res.end();
    } finally {
      cleanup();
    }
  }
}
