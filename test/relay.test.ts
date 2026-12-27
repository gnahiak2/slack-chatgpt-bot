import { afterEach, describe, expect, test, vi } from 'bun:test';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ModelRelay,
  type ModelRelayOptions,
  type RelayFetch,
  type RelayLease,
  type RelayUsageReport,
} from '../src/backend/relay';
import {
  UsageTracker,
  type BudgetWarningRecord,
  type UsageRecord,
} from '../src/usage';
import {
  CredentialFormatError,
  CredentialStore,
  isValidOpenAiApiKey,
  maskApiKey,
  type StoredCredential,
} from '../src/credentials';
import type { EncryptionKey } from '../src/crypto';

const encoder = new TextEncoder();

const relays: ModelRelay[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (relays.length > 0) {
    const relay = relays.pop();
    if (relay) await relay.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function deferred<T = void>() {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  return { promise, resolve, reject };
}

async function withTimeout<T>(promise: Promise<T>, ms = 2000, label = 'operation'): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function startRelay(options: ModelRelayOptions = {}): Promise<ModelRelay> {
  const relay = new ModelRelay(options);
  relays.push(relay);
  await relay.start();
  return relay;
}

type RawResponse = {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
};

function rawRequest(
  port: number,
  options: {
    method?: string;
    path: string;
    headers?: http.OutgoingHttpHeaders;
    body?: string;
    chunks?: string[];
  },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method: options.method ?? 'POST',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
      },
    );
    req.on('error', reject);
    if (options.chunks) {
      for (const chunk of options.chunks) req.write(chunk);
      req.end();
    } else {
      if (options.body !== undefined) req.write(options.body);
      req.end();
    }
  });
}

async function readInitBody(body: RequestInit['body']): Promise<string> {
  if (body === null || body === undefined) return '';
  if (typeof body === 'string') return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ReadableStream) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  }
  return String(body);
}

type RecordedCall = {
  url: string;
  method: string | undefined;
  headers: Headers;
  body: string;
  redirect: RequestInit['redirect'];
};

type RecordingFetch = {
  fetch: RelayFetch;
  calls: RecordedCall[];
};

function recordingFetch(
  handler: (url: string, init: RequestInit & { duplex?: 'half' }) => Promise<Response>,
): RecordingFetch {
  const calls: RecordedCall[] = [];
  const fetch: RelayFetch = async (input, init = {}) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const body = await readInitBody(init.body);
    calls.push({
      url,
      method: init.method,
      headers: new Headers(init.headers),
      body,
      redirect: init.redirect,
    });
    return handler(url, { ...init, body });
  };
  return { fetch, calls };
}

function issueRun(
  relay: ModelRelay,
  key: string | (() => string | Promise<string>),
  extra: { runId?: string; userId?: string; signal?: AbortSignal } = {},
): RelayLease {
  return relay.issue({
    runId: extra.runId ?? 'run-1',
    userId: extra.userId ?? 'U123',
    resolveKey: typeof key === 'string' ? () => key : key,
    signal: extra.signal,
  });
}

function authPost(port: number, lease: RelayLease, body = '{"model":"gpt-test"}') {
  return rawRequest(port, {
    method: 'POST',
    path: '/v1/responses',
    headers: {
      authorization: `Bearer ${lease.token}`,
      'content-type': 'application/json',
      accept: 'text/event-stream',
    },
    body,
  });
}

describe('ModelRelay', () => {
  test('binds loopback ephemeral port and swaps the run token for the real key', async () => {
    const recorded = recordingFetch(async () => {
      return new Response('{"ok":true}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const relay = await startRelay({
      upstreamBaseUrl: 'https://upstream.example/v1',
      fetch: recorded.fetch,
    });

    expect(relay.port).toBeGreaterThan(0);
    expect(relay.baseUrl).toBe(`http://127.0.0.1:${relay.port}/v1`);

    const lease = issueRun(relay, 'sk-real-key-1111');
    expect(relay.baseUrl).toBe(lease.baseUrl);
    expect(lease.token.length).toBeGreaterThan(20);

    const response = await authPost(relay.port as number, lease);
    expect(response.status).toBe(200);
    expect(recorded.calls).toHaveLength(1);
    const call = recorded.calls[0] as RecordedCall;
    expect(call.url).toBe('https://upstream.example/v1/responses');
    expect(call.method).toBe('POST');
    expect(call.headers.get('authorization')).toBe('Bearer sk-real-key-1111');
    expect(call.headers.get('authorization')).not.toContain(lease.token);
    expect(call.body).toBe('{"model":"gpt-test"}');
    expect(call.redirect).toBe('manual');
  });

  test('rejects missing, wrong, and revoked tokens; tokens stay bound to their run', async () => {
    const recorded = recordingFetch(async () => new Response('ok', { status: 200 }));
    const relay = await startRelay({ fetch: recorded.fetch });
    const port = relay.port as number;

    const leaseA = issueRun(relay, 'sk-key-aaaa-1111', { runId: 'run-a', userId: 'UA' });
    const leaseB = issueRun(relay, 'sk-key-bbbb-2222', { runId: 'run-b', userId: 'UB' });

    expect((await authPost(port, leaseA)).status).toBe(200);
    expect(recorded.calls[0]?.headers.get('authorization')).toBe('Bearer sk-key-aaaa-1111');

    expect((await authPost(port, leaseB)).status).toBe(200);
    expect(recorded.calls[1]?.headers.get('authorization')).toBe('Bearer sk-key-bbbb-2222');

    const missing = await rawRequest(port, {
      method: 'POST',
      path: '/v1/responses',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(missing.status).toBe(401);

    const wrong = await rawRequest(port, {
      method: 'POST',
      path: '/v1/responses',
      headers: {
        authorization: `Bearer ${'A'.repeat(43)}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(wrong.status).toBe(401);

    leaseA.revoke();
    expect((await authPost(port, leaseA)).status).toBe(401);
    expect((await authPost(port, leaseB)).status).toBe(200);
    expect(recorded.calls).toHaveLength(3);

    // Revoking twice is a no-op.
    leaseA.revoke();

    const controller = new AbortController();
    const leaseC = issueRun(relay, 'sk-key-cccc-3333', {
      runId: 'run-c',
      signal: controller.signal,
    });
    expect((await authPost(port, leaseC)).status).toBe(200);
    controller.abort();
    expect((await authPost(port, leaseC)).status).toBe(401);
  });

  test('rejects path tricks, absolute URLs, unknown routes and wrong methods', async () => {
    const recorded = recordingFetch(async () => new Response('ok', { status: 200 }));
    const relay = await startRelay({
      upstreamBaseUrl: 'https://upstream.example/v1',
      fetch: recorded.fetch,
    });
    const port = relay.port as number;
    const lease = issueRun(relay, 'sk-path-test-1111');
    const headers = {
      authorization: `Bearer ${lease.token}`,
      'content-type': 'application/json',
    };

    const tricks = [
      '/%76%31/responses',
      '/v1%2Fresponses',
      '/v1%2fresponses',
      '/v1/../v1/responses',
      '/v1/./responses',
      '/v1/responses/..',
      '/v1/models/../responses',
      'http://evil.example/v1/responses',
      'https://evil.example/v1/responses',
      '//evil.example/v1/responses',
      '/v1/responses/',
      '/v1/chat/completions',
      '/v1/responses%00',
      '/v1\\responses',
    ];
    for (const path of tricks) {
      const response = await rawRequest(port, {
        method: 'POST',
        path,
        headers,
        body: '{}',
      });
      expect([400, 404, 405]).toContain(response.status);
    }
    expect(recorded.calls).toHaveLength(0);

    const wrongMethods = await Promise.all([
      rawRequest(port, { method: 'GET', path: '/v1/responses', headers }),
      rawRequest(port, { method: 'DELETE', path: '/v1/responses', headers }),
      rawRequest(port, { method: 'POST', path: '/v1/models', headers, body: '{}' }),
    ]);
    expect(wrongMethods.map((r) => r.status)).toEqual([405, 405, 405]);
    expect(recorded.calls).toHaveLength(0);

    const models = await rawRequest(port, {
      method: 'GET',
      path: '/v1/models?client_version=0.180.0',
      headers: { authorization: `Bearer ${lease.token}` },
    });
    expect(models.status).toBe(200);
    expect(recorded.calls).toHaveLength(1);
    expect(recorded.calls[0]?.url).toBe(
      'https://upstream.example/v1/models?client_version=0.180.0',
    );
    expect(recorded.calls[0]?.method).toBe('GET');
  });

  test('streams SSE chunks through without buffering and allowlists response headers', async () => {
    const release = deferred();
    const firstSent = deferred();
    const recorded = recordingFetch(async (_url, init) => {
      await readInitBody(init.body);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"delta":"one"}\n\n'));
          firstSent.resolve();
          void release.promise.then(() => {
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          'x-request-id': 'req-sse-1',
          'x-secret': 'leak-me',
          'set-cookie': 'sid=secret',
        },
      });
    });
    const relay = await startRelay({ fetch: recorded.fetch });
    const lease = issueRun(relay, 'sk-sse-key-1111');

    const response = await fetch(`${lease.baseUrl}/responses`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${lease.token}`,
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: '{"stream":true}',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(response.headers.get('x-request-id')).toBe('req-sse-1');
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(response.headers.get('x-secret')).toBeNull();
    expect(response.headers.get('set-cookie')).toBeNull();

    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    await withTimeout(firstSent.promise, 1000, 'first upstream chunk');
    const first = await withTimeout(reader!.read(), 1000, 'first relayed chunk');
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toBe('data: {"delta":"one"}\n\n');

    release.resolve();
    const rest = await withTimeout(reader!.read(), 1000, 'second relayed chunk');
    expect(rest.done).toBe(false);
    expect(new TextDecoder().decode(rest.value)).toBe('data: [DONE]\n\n');
    const end = await withTimeout(reader!.read(), 1000, 'stream end');
    expect(end.done).toBe(true);
  });

  test('strips inbound and outbound headers with an allowlist', async () => {
    const recorded = recordingFetch(async () => {
      return new Response('hello', {
        status: 200,
        headers: {
          'content-type': 'text/plain',
          'cache-control': 'no-cache',
          'x-request-id': 'req-headers',
          'x-secret': 'upstream-secret',
          'set-cookie': 'session=upstream',
          location: 'https://evil.example/redirect',
        },
      });
    });
    const relay = await startRelay({ fetch: recorded.fetch });
    const port = relay.port as number;
    const lease = issueRun(relay, 'sk-header-key-1111');

    const response = await rawRequest(port, {
      method: 'POST',
      path: '/v1/responses',
      headers: {
        authorization: `Bearer ${lease.token}`,
        'content-type': 'application/json',
        accept: 'text/event-stream',
        cookie: 'session=client-secret',
        'x-custom': 'evil',
        'x-forwarded-for': '203.0.113.9',
        'proxy-authorization': 'Basic abc',
        originator: 'codex_cli_rs',
        'session-id': 'session-1',
        'thread-id': 'thread-1',
        'user-agent': 'codex-cli-test',
        'openai-project': 'proj-123',
        'x-codex-beta-features': 'feature-a',
        'x-codex-exclude': 'tools',
      },
      body: '{"model":"gpt-test"}',
    });
    expect(response.status).toBe(200);
    expect(recorded.calls).toHaveLength(1);
    const upstream = recorded.calls[0]?.headers as Headers;
    expect(upstream.get('authorization')).toBe('Bearer sk-header-key-1111');
    expect(upstream.get('content-type')).toBe('application/json');
    expect(upstream.get('accept')).toBe('text/event-stream');
    expect(upstream.get('originator')).toBe('codex_cli_rs');
    expect(upstream.get('session-id')).toBe('session-1');
    expect(upstream.get('thread-id')).toBe('thread-1');
    expect(upstream.get('user-agent')).toBe('codex-cli-test');
    expect(upstream.get('openai-project')).toBe('proj-123');
    expect(upstream.get('x-codex-beta-features')).toBe('feature-a');
    expect(upstream.get('x-codex-exclude')).toBe('tools');
    expect(upstream.get('cookie')).toBeNull();
    expect(upstream.get('x-custom')).toBeNull();
    expect(upstream.get('x-forwarded-for')).toBeNull();
    expect(upstream.get('proxy-authorization')).toBeNull();
    expect(upstream.get('host')).toBeNull();
    expect(upstream.get('authorization')).not.toContain(lease.token);

    expect(response.headers['content-type']).toBe('text/plain');
    expect(response.headers['x-request-id']).toBe('req-headers');
    expect(response.headers['cache-control']).toBe('no-cache');
    expect(response.headers['x-secret']).toBeUndefined();
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(response.headers.location).toBeUndefined();
  });

  test('enforces the request body size limit for both content-length and chunked bodies', async () => {
    const recorded = recordingFetch(async (_url, init) => {
      const body = await readInitBody(init.body);
      return new Response(body, { status: 200 });
    });
    const relay = await startRelay({ fetch: recorded.fetch, maxBodyBytes: 16 });
    const port = relay.port as number;
    const lease = issueRun(relay, 'sk-body-key-1111');

    const tooBig = await rawRequest(port, {
      method: 'POST',
      path: '/v1/responses',
      headers: {
        authorization: `Bearer ${lease.token}`,
        'content-type': 'application/json',
        'content-length': '32',
      },
      body: 'x'.repeat(32),
    });
    expect(tooBig.status).toBe(413);
    expect(recorded.calls).toHaveLength(0);

    const chunkedTooBig = await rawRequest(port, {
      method: 'POST',
      path: '/v1/responses',
      headers: {
        authorization: `Bearer ${lease.token}`,
        'content-type': 'application/json',
      },
      chunks: ['0123456789', '0123456789'],
    });
    expect(chunkedTooBig.status).toBe(413);

    const getWithBody = await rawRequest(port, {
      method: 'GET',
      path: '/v1/models',
      headers: {
        authorization: `Bearer ${lease.token}`,
        'content-type': 'application/json',
        'content-length': '2',
      },
      body: '{}',
    });
    expect(getWithBody.status).toBe(400);

    const before = recorded.calls.length;
    const within = await rawRequest(port, {
      method: 'POST',
      path: '/v1/responses',
      headers: {
        authorization: `Bearer ${lease.token}`,
        'content-type': 'application/json',
      },
      body: '0123456789abcdef',
    });
    expect(within.status).toBe(200);
    expect(within.body).toBe('0123456789abcdef');
    expect(recorded.calls).toHaveLength(before + 1);
  });

  test('limits concurrent requests per token without affecting other runs', async () => {
    const release = deferred();
    const started = deferred();
    let callCount = 0;
    const recorded = recordingFetch(async (_url, init) => {
      callCount += 1;
      const body = await readInitBody(init.body);
      if (callCount === 1) {
        started.resolve();
        await release.promise;
      }
      return new Response(body || 'ok', { status: 200 });
    });
    const relay = await startRelay({ fetch: recorded.fetch, maxConcurrentPerToken: 1 });
    const port = relay.port as number;
    const leaseA = issueRun(relay, 'sk-conc-a-1111', { runId: 'a' });
    const leaseB = issueRun(relay, 'sk-conc-b-2222', { runId: 'b' });

    const firstPromise = authPost(port, leaseA, '{"first":true}');
    await withTimeout(started.promise, 1000, 'first upstream call');

    const second = await authPost(port, leaseA, '{"second":true}');
    expect(second.status).toBe(429);
    expect(recorded.calls).toHaveLength(1);

    const otherRun = await authPost(port, leaseB, '{"other":true}');
    expect(otherRun.status).toBe(200);
    expect(recorded.calls).toHaveLength(2);

    release.resolve();
    const first = await withTimeout(firstPromise, 1000, 'first request');
    expect(first.status).toBe(200);
    expect(first.body).toBe('{"first":true}');

    const afterRelease = await authPost(port, leaseA, '{"third":true}');
    expect(afterRelease.status).toBe(200);
  });

  test('aborts upstream requests on revoke', async () => {
    const called = deferred();
    const aborted = deferred();
    const fetch: RelayFetch = async (_input, init) => {
      called.resolve();
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const onAbort = () => {
          aborted.resolve();
          reject(new DOMException('Aborted', 'AbortError'));
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    };
    const relay = await startRelay({ fetch });
    const port = relay.port as number;
    const lease = issueRun(relay, 'sk-revoke-key-1111');

    const pending = authPost(port, lease).catch(() => undefined);
    await withTimeout(called.promise, 1000, 'upstream call');
    lease.revoke();
    await withTimeout(aborted.promise, 1000, 'upstream abort');
    await withTimeout(pending, 1000, 'client request settlement');

    const afterRevoke = await authPost(port, lease);
    expect(afterRevoke.status).toBe(401);
  });

  test('aborts upstream requests on client disconnect and frees the token slot', async () => {
    const upstreamAborted = deferred();
    let calls = 0;
    const fetch: RelayFetch = async (_input, init) => {
      calls += 1;
      if (calls === 1) {
        init?.signal?.addEventListener('abort', () => upstreamAborted.resolve(), { once: true });
        let cancelled = false;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: first\n\n'));
          },
          cancel() {
            cancelled = true;
            void cancelled;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      return new Response('ok', { status: 200 });
    };
    const relay = await startRelay({ fetch, maxConcurrentPerToken: 1 });
    const port = relay.port as number;
    const lease = issueRun(relay, 'sk-disconnect-key-1111');

    const gotData = deferred();
    const client = http.request({
      hostname: '127.0.0.1',
      port,
      method: 'POST',
      path: '/v1/responses',
      headers: {
        authorization: `Bearer ${lease.token}`,
        'content-type': 'application/json',
      },
    });
    client.on('response', (res) => {
      res.once('data', () => gotData.resolve());
    });
    client.on('error', () => undefined);
    client.end('{"stream":true}');

    await withTimeout(gotData.promise, 1000, 'client first chunk');
    client.destroy();
    await withTimeout(upstreamAborted.promise, 1000, 'upstream abort on disconnect');

    const next = await authPost(port, lease, '{}');
    expect(next.status).toBe(200);
    expect(calls).toBe(2);
  });

  test('reports JSON response usage per lease while passing the body through unchanged', async () => {
    const body = JSON.stringify({
      model: 'gpt-json',
      usage: {
        input_tokens: 120,
        input_tokens_details: { cached_tokens: 30 },
        output_tokens: 45,
      },
    });
    const recorded = recordingFetch(
      async () =>
        new Response(body, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const relay = await startRelay({ fetch: recorded.fetch });
    const reports: RelayUsageReport[] = [];
    const lease = relay.issue({
      runId: 'run-json',
      userId: 'U1',
      resolveKey: () => 'sk-test',
      onUsage: (report) => {
        reports.push(report);
      },
    });
    const response = await fetch(`${lease.baseUrl}/responses`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${lease.token}`,
        'content-type': 'application/json',
      },
      body: '{"model":"gpt-json"}',
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(body);
    await lease.flushUsage();
    expect(reports).toEqual([
      {
        kind: 'usage',
        model: 'gpt-json',
        inputTokens: 120,
        cachedInputTokens: 30,
        outputTokens: 45,
      },
    ]);
  });

  test('parses usage from SSE events split across arbitrary chunks without altering the stream', async () => {
    const expected = [
      'event: response.created',
      'data: {"type":"response.created","response":{"model":"gpt-sse"}}',
      '',
      'event: response.output_text.delta',
      'data: {"type":"response.output_text.delta","delta":"héllo"}',
      '',
      'event: response.completed',
      'data: {"type":"response.completed","response":{"model":"gpt-sse","usage":{"input_tokens":1000,"input_tokens_details":{"cached_tokens":200},"output_tokens":300}}}',
      '',
      'data: [DONE]',
      '',
      '',
    ].join('\n');
    const bytes = encoder.encode(expected);
    const pieces = [
      bytes.subarray(0, 19),
      bytes.subarray(19, 137),
      bytes.subarray(137, 283),
      bytes.subarray(283),
    ];
    const recorded = recordingFetch(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const piece of pieces) controller.enqueue(piece);
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    const relay = await startRelay({ fetch: recorded.fetch });
    const reports: RelayUsageReport[] = [];
    const lease = relay.issue({
      runId: 'run-sse-usage',
      userId: 'U1',
      resolveKey: () => 'sk-test',
      onUsage: (report) => {
        reports.push(report);
      },
    });
    const response = await fetch(`${lease.baseUrl}/responses`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${lease.token}`,
        'content-type': 'application/json',
      },
      body: '{"model":"gpt-sse"}',
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(expected);
    await lease.flushUsage();
    expect(reports).toEqual([
      {
        kind: 'usage',
        model: 'gpt-sse',
        inputTokens: 1000,
        cachedInputTokens: 200,
        outputTokens: 300,
      },
    ]);
  });

  test('records interrupted responses without usage as unknown usage', async () => {
    const upstreamStarted = deferred();
    const fetch: RelayFetch = async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"type":"response.output_text.delta","delta":"hi"}\n\n',
            ),
          );
          upstreamStarted.resolve();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    };
    const relay = await startRelay({ fetch });
    const reports: RelayUsageReport[] = [];
    const reportArrived = deferred();
    const lease = relay.issue({
      runId: 'run-interrupted',
      userId: 'U1',
      resolveKey: () => 'sk-test',
      onUsage: (report) => {
        reports.push(report);
        reportArrived.resolve();
      },
    });
    const client = http.request({
      hostname: '127.0.0.1',
      port: relay.port as number,
      method: 'POST',
      path: '/v1/responses',
      headers: {
        authorization: `Bearer ${lease.token}`,
        'content-type': 'application/json',
      },
    });
    client.on('response', (res) => {
      res.once('data', () => client.destroy());
    });
    client.on('error', () => undefined);
    client.end('{"model":"gpt-interrupted"}');
    await withTimeout(upstreamStarted.promise, 1000, 'upstream start');
    await withTimeout(reportArrived.promise, 1000, 'unknown usage report');
    await lease.flushUsage();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      kind: 'unknown',
      model: 'gpt-interrupted',
    });
  });

  test('bounds usage parsing memory and treats oversized replies as unknown usage', async () => {
    const sse = `data: {"type":"response.completed","response":{"model":"gpt-big","usage":{"input_tokens":10,"output_tokens":5},"output":"${'x'.repeat(500)}"}}\n\n`;
    const recorded = recordingFetch(
      async () =>
        new Response(sse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
    );
    const relay = await startRelay({
      fetch: recorded.fetch,
      maxUsageParseBytes: 128,
    });
    const reports: RelayUsageReport[] = [];
    const lease = relay.issue({
      runId: 'run-big',
      userId: 'U1',
      resolveKey: () => 'sk-test',
      onUsage: (report) => {
        reports.push(report);
      },
    });
    const response = await fetch(`${lease.baseUrl}/responses`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${lease.token}`,
        'content-type': 'application/json',
      },
      body: '{"model":"gpt-big"}',
    });
    expect(await response.text()).toBe(sse);
    await lease.flushUsage();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ kind: 'unknown', model: 'gpt-big' });
  });

  test('checks the actual relay request model and stops requests after recorded spend exhausts the budget', async () => {
    const usageMap = new Map<string, UsageRecord>();
    const warningMap = new Map<string, BudgetWarningRecord>();
    const tracker = new UsageTracker({
      store: {
        get: (key) => usageMap.get(key),
        async update(key, updater) {
          const next = await updater(usageMap.get(key));
          usageMap.set(key, next);
          return next;
        },
        snapshot: () => Object.fromEntries(usageMap),
      },
      warningStore: {
        get: (key) => warningMap.get(key),
        async update(key, updater) {
          const next = await updater(warningMap.get(key));
          warningMap.set(key, next);
          return next;
        },
        async delete(key) {
          return warningMap.delete(key);
        },
      },
      prices: {
        'gpt-priced': {
          inputPerMillionUsd: 1,
          cachedInputPerMillionUsd: 1,
          outputPerMillionUsd: 1,
        },
      },
      clock: () => Date.parse('2026-12-10T12:00:00Z'),
      budgets: { personalMonthlyUsd: 1 },
    });
    const recorded = recordingFetch(
      async () =>
        new Response(
          JSON.stringify({
            model: 'gpt-priced',
            usage: { input_tokens: 1_000_000, output_tokens: 0 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    const relay = await startRelay({ fetch: recorded.fetch });
    let seq = 0;
    const lease = relay.issue({
      runId: 'run-budget',
      userId: 'U1',
      resolveKey: () => 'sk-test',
      checkRequest: (context) => {
        const check = tracker.checkRelayRequest({
          userId: 'U1',
          channelId: 'C1',
          route: context.route,
          model: context.model,
        });
        return check.allowed
          ? null
          : { status: check.status, type: check.type, message: check.message };
      },
      onUsage: async (report) => {
        const recordId = seq === 0 ? 'run-budget' : `run-budget:${seq}`;
        seq += 1;
        await tracker.recordUsage({
          runId: 'run-budget',
          recordId,
          userId: 'U1',
          channelId: 'C1',
          threadTs: '',
          model: report.model,
          credentialKind: 'api_key',
          inputTokens: report.kind === 'usage' ? report.inputTokens : 0,
          cachedInputTokens:
            report.kind === 'usage' ? report.cachedInputTokens : 0,
          outputTokens: report.kind === 'usage' ? report.outputTokens : 0,
          ...(report.kind === 'unknown' ? { unknown: true } : {}),
        });
      },
    });
    const unpriced = await authPost(
      relay.port as number,
      lease,
      '{"model":"gpt-unpriced"}',
    );
    expect(unpriced.status).toBe(400);
    expect(unpriced.body).toContain('gpt-unpriced');
    expect(unpriced.body).toContain('MODEL_PRICES');
    expect(recorded.calls).toHaveLength(0);

    const first = await authPost(
      relay.port as number,
      lease,
      '{"model":"gpt-priced"}',
    );
    expect(first.status).toBe(200);
    await lease.flushUsage();
    expect(
      tracker.getBudgetStatus({ userId: 'U1', channelId: 'C1' }).personal
        .spentUsd,
    ).toBeCloseTo(1, 10);

    const second = await authPost(
      relay.port as number,
      lease,
      '{"model":"gpt-priced"}',
    );
    expect(second.status).toBe(402);
    expect(recorded.calls).toHaveLength(1);
  });

  test('enforces a per-lease request cap without affecting other leases', async () => {
    const recorded = recordingFetch(
      async () =>
        new Response('{"model":"gpt-test"}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const relay = await startRelay({
      fetch: recorded.fetch,
      maxRequestsPerToken: 1,
    });
    const lease = issueRun(relay, 'sk-cap-key-1111');
    expect((await authPost(relay.port as number, lease)).status).toBe(200);
    expect((await authPost(relay.port as number, lease)).status).toBe(429);
    expect(recorded.calls).toHaveLength(1);
    const other = issueRun(relay, 'sk-cap-key-2222', { runId: 'run-other' });
    expect((await authPost(relay.port as number, other)).status).toBe(200);
  });

  test('rejects upstream redirects and fails closed when key resolution or upstream fails', async () => {
    const redirectFetch: RelayFetch = async () =>
      new Response(null, { status: 302, headers: { location: 'https://evil.example' } });
    const redirectRelay = await startRelay({ fetch: redirectFetch });
    const redirectLease = issueRun(redirectRelay, 'sk-redirect-key-1111');

    const redirectResponse = await authPost(redirectRelay.port as number, redirectLease);
    expect(redirectResponse.status).toBe(502);
    expect(redirectResponse.headers.location).toBeUndefined();

    const failingFetch: RelayFetch = async () => {
      throw new Error('network down');
    };
    const failingRelay = await startRelay({ fetch: failingFetch });
    const failingLease = issueRun(failingRelay, 'sk-failing-key-1111');
    const failingResponse = await authPost(failingRelay.port as number, failingLease);
    expect(failingResponse.status).toBe(502);

    const throwingKeyRelay = await startRelay({ fetch: failingFetch });
    const throwingKeyLease = issueRun(throwingKeyRelay, () => {
      throw new Error('no key');
    });
    const throwingKeyResponse = await authPost(throwingKeyRelay.port as number, throwingKeyLease);
    expect(throwingKeyResponse.status).toBe(503);

    const emptyKeyLease = issueRun(throwingKeyRelay, () => '');
    const emptyKeyResponse = await authPost(throwingKeyRelay.port as number, emptyKeyLease);
    expect(emptyKeyResponse.status).toBe(503);
  });

  test('refreshes once on a 401 before any response bytes are sent and retries the request', async () => {
    const recorded = recordingFetch(async (_url, init) => {
      const authorization = new Headers(init.headers).get('authorization');
      if (authorization === 'Bearer access-old') {
        return new Response('{"detail":"expired"}', {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{"id":"resp_1","usage":{"input_tokens":3,"output_tokens":2}}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const relay = await startRelay({ fetch: recorded.fetch });
    let refreshes = 0;
    const usage: RelayUsageReport[] = [];
    const lease = relay.issue({
      runId: 'run-refresh',
      userId: 'U1',
      resolveKey: () => 'access-old',
      refreshKey: () => {
        refreshes += 1;
        return 'access-new';
      },
      onUsage: (report) => {
        usage.push(report);
      },
    });

    const response = await authPost(relay.port as number, lease);
    expect(response.status).toBe(200);
    expect(recorded.calls).toHaveLength(2);
    expect(recorded.calls[0]?.headers.get('authorization')).toBe('Bearer access-old');
    expect(recorded.calls[1]?.headers.get('authorization')).toBe('Bearer access-new');
    expect(recorded.calls[1]?.body).toBe('{"model":"gpt-test"}');
    expect(refreshes).toBe(1);
    await lease.flushUsage();
    expect(usage).toEqual([
      {
        kind: 'usage',
        model: 'gpt-test',
        inputTokens: 3,
        cachedInputTokens: 0,
        outputTokens: 2,
      },
    ]);
  });

  test('retries a 401 at most once and passes the second 401 through', async () => {
    const recorded = recordingFetch(async () =>
      new Response('{"detail":"still unauthorized"}', {
        status: 401,
        headers: { 'content-type': 'application/json', 'x-request-id': 'req-401' },
      }),
    );
    const relay = await startRelay({ fetch: recorded.fetch });
    let refreshes = 0;
    const lease = relay.issue({
      runId: 'run-refresh-once',
      userId: 'U1',
      resolveKey: () => 'access-old',
      refreshKey: () => {
        refreshes += 1;
        return `access-${refreshes}`;
      },
    });

    const response = await authPost(relay.port as number, lease);
    expect(response.status).toBe(401);
    expect(response.body).toBe('{"detail":"still unauthorized"}');
    expect(response.headers['x-request-id']).toBe('req-401');
    expect(recorded.calls).toHaveLength(2);
    expect(refreshes).toBe(1);
  });

  test('does not retry a 401 without a refresh resolver and preserves the original response when refresh fails', async () => {
    const recorded = recordingFetch(async () =>
      new Response('{"detail":"original"}', {
        status: 401,
        headers: { 'content-type': 'application/json', 'x-request-id': 'req-original' },
      }),
    );
    const relay = await startRelay({ fetch: recorded.fetch });
    const noRefreshLease = issueRun(relay, 'access-key');
    const noRefresh = await authPost(relay.port as number, noRefreshLease);
    expect(noRefresh.status).toBe(401);
    expect(noRefresh.body).toBe('{"detail":"original"}');
    expect(recorded.calls).toHaveLength(1);

    let refreshCalls = 0;
    const failingRefreshLease = relay.issue({
      runId: 'run-refresh-fail',
      userId: 'U1',
      resolveKey: () => 'access-old',
      refreshKey: () => {
        refreshCalls += 1;
        throw new Error('refresh failed');
      },
    });
    const failed = await authPost(relay.port as number, failingRefreshLease);
    expect(failed.status).toBe(401);
    expect(failed.body).toBe('{"detail":"original"}');
    expect(failed.headers['x-request-id']).toBe('req-original');
    expect(refreshCalls).toBe(1);
    // Only the initial request was sent; a failed refresh does not retry upstream.
    expect(recorded.calls).toHaveLength(2);
  });

  test('does not refresh after the lease is revoked while the upstream request is pending', async () => {
    const pending = deferred<Response>();
    const started = deferred<void>();
    const recorded = recordingFetch(async () => {
      started.resolve();
      return await pending.promise;
    });
    const relay = await startRelay({ fetch: recorded.fetch });
    let refreshes = 0;
    const lease = relay.issue({
      runId: 'run-revoked-401',
      userId: 'U1',
      resolveKey: () => 'access-old',
      refreshKey: () => {
        refreshes += 1;
        return 'access-new';
      },
    });
    const request = authPost(relay.port as number, lease).catch(() => undefined);
    await started.promise;
    lease.revoke();
    pending.resolve(
      new Response('{"detail":"unauthorized"}', {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await request;
    expect(refreshes).toBe(0);
    expect(recorded.calls).toHaveLength(1);
  });
});

const TEST_KEY: EncryptionKey = { id: 'k1', key: Buffer.alloc(32, 7) };

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'relay-credentials-test-'));
  tempDirs.push(dir);
  return dir;
}

function makeCredentialStore(
  options: {
    fileName?: string;
    fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
    baseUrl?: string;
    timeoutMs?: number;
  } = {},
): { store: CredentialStore; filePath: string; dir: string } {
  const dir = makeTempDir();
  const filePath = join(dir, options.fileName ?? 'credentials.json');
  const store = new CredentialStore({
    filePath,
    keys: [TEST_KEY],
    fetch: options.fetch,
    baseUrl: options.baseUrl,
    timeoutMs: options.timeoutMs,
  });
  return { store, filePath, dir };
}

describe('CredentialStore', () => {
  test('validates, seals, masks, reloads and removes per-user API keys', async () => {
    const { store, filePath } = makeCredentialStore();
    const apiKey = 'sk-test-secret-value-1234abcd';

    expect(isValidOpenAiApiKey(apiKey)).toBe(true);
    expect(isValidOpenAiApiKey('not-a-key')).toBe(false);
    expect(isValidOpenAiApiKey('sk-abc')).toBe(false);
    expect(isValidOpenAiApiKey('sk-has space-1234')).toBe(false);
    expect(isValidOpenAiApiKey('sk-has\nnewline-1234')).toBe(false);
    expect(maskApiKey(apiKey)).toBe('****abcd');
    expect(maskApiKey(apiKey)).not.toContain('secret');

    const saved = await store.save('U123', apiKey);
    expect(saved).toEqual({ kind: 'openai_api_key', masked: '****abcd' });
    expect(store.status('U123')).toEqual({ kind: 'openai_api_key', masked: '****abcd' });
    expect(store.getApiKey('U123')).toBe(apiKey);
    expect(store.get('U123')).toEqual({ kind: 'openai_api_key', apiKey } satisfies StoredCredential);

    const rawFile = readFileSync(filePath, 'utf8');
    expect(rawFile).not.toContain(apiKey);
    expect(rawFile).not.toContain('secret-value');
    expect(rawFile).not.toContain('sk-test');

    const reloaded = new CredentialStore({ filePath, keys: [TEST_KEY] });
    expect(reloaded.getApiKey('U123')).toBe(apiKey);
    expect(reloaded.status('U123')).toEqual({ kind: 'openai_api_key', masked: '****abcd' });

    expect(await reloaded.remove('U123')).toBe(true);
    expect(await reloaded.remove('U123')).toBe(false);
    expect(reloaded.status('U123')).toBeUndefined();
    expect(reloaded.getApiKey('U123')).toBeUndefined();

    const reopened = new CredentialStore({ filePath, keys: [TEST_KEY] });
    expect(reopened.status('U123')).toBeUndefined();
  });

  test('rejects invalid key formats and user ids without modifying the store', async () => {
    const { store, filePath } = makeCredentialStore();
    const validKey = 'sk-valid-key-12345678';
    await store.save('U123', validKey);

    for (const bad of ['', 'sk-', 'sk-abc', 'pk-1234567890', 'sk-bad key-1234', 'sk-bad\nkey-1234']) {
      await expect(store.save('U123', bad)).rejects.toBeInstanceOf(CredentialFormatError);
    }
    expect(store.getApiKey('U123')).toBe(validKey);
    await expect(store.save('bad user', 'sk-another-key-1234')).rejects.toThrow(/user id/);
    expect(() => store.status('')).toThrow(/user id/);

    const rawFile = readFileSync(filePath, 'utf8');
    expect(rawFile).not.toContain(validKey);
  });

  test('live check distinguishes ok, invalid, no permission, rate limit, upstream error and unreachable', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    let handler: (url: string, init?: RequestInit) => Promise<Response> = async () =>
      new Response(null, { status: 200 });
    const { store } = makeCredentialStore({
      baseUrl: 'https://api.example/v1',
      fetch: async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        calls.push({ url, init });
        return handler(url, init);
      },
    });
    const apiKey = 'sk-live-check-key-9876';
    await store.save('U123', apiKey);

    handler = async () => new Response('{"data":[]}', { status: 200 });
    expect(await store.check('U123')).toEqual({ ok: true, status: 200 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.example/v1/models');
    expect(calls[0]?.init?.method).toBe('GET');
    expect(calls[0]?.init?.redirect).toBe('manual');
    const sentHeaders = new Headers(calls[0]?.init?.headers);
    expect(sentHeaders.get('authorization')).toBe(`Bearer ${apiKey}`);
    expect(sentHeaders.get('accept')).toBe('application/json');
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);

    handler = async () => new Response(null, { status: 401 });
    expect(await store.check('U123')).toEqual({ ok: false, reason: 'invalid', status: 401 });

    handler = async () => new Response(null, { status: 403 });
    expect(await store.check('U123')).toEqual({
      ok: false,
      reason: 'no_permission',
      status: 403,
    });

    handler = async () => new Response(null, { status: 429 });
    expect(await store.check('U123')).toEqual({
      ok: false,
      reason: 'rate_limited',
      status: 429,
    });

    handler = async () => new Response(null, { status: 500 });
    expect(await store.check('U123')).toEqual({
      ok: false,
      reason: 'upstream_error',
      status: 500,
    });

    handler = async () => new Response(null, { status: 302, headers: { location: 'https://x' } });
    expect(await store.check('U123')).toEqual({
      ok: false,
      reason: 'upstream_error',
      status: 302,
    });

    await expect(store.check('U404')).resolves.toEqual({ ok: false, reason: 'missing' });
    await expect(store.checkApiKey('not-a-key')).resolves.toEqual({
      ok: false,
      reason: 'invalid_format',
    });

    const before = calls.length;
    const aborted = new AbortController();
    aborted.abort();
    await expect(store.check('U123', { signal: aborted.signal })).resolves.toEqual({
      ok: false,
      reason: 'unreachable',
    });
    expect(calls).toHaveLength(before);

    handler = async () => {
      throw new Error('ECONNREFUSED');
    };
    expect(await store.check('U123')).toEqual({ ok: false, reason: 'unreachable' });
  });

  test('live check times out as unreachable', async () => {
    let sawAbort = false;
    const { store } = makeCredentialStore({
      timeoutMs: 20,
      fetch: async (_input, init) => {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              sawAbort = true;
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
        });
      },
    });
    await store.save('U123', 'sk-timeout-key-1234');
    vi.useFakeTimers();
    try {
      const check = store.check('U123');
      vi.advanceTimersByTime(20);
      expect(await check).toEqual({ ok: false, reason: 'unreachable' });
      expect(sawAbort).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
