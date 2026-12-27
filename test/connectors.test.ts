import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildConnectorApprovalRequest,
  ConnectorError,
  CONNECTOR_SECRET_MASK,
  createConnectorPermissionStore,
  createConnectorService,
  createConnectorStore,
  createPinnedFetch,
  isBlockedAddress,
  maskConnectorHeaders,
  mergeConnectorHeaders,
  parseConnectorUrl,
  validateConnectorUrl,
  type ConnectorErrorCode,
  type ConnectorService,
  type ConnectorStore,
  type ConnectorPermissionStore,
  type ConnectorSummary,
  type DnsResolver,
  type PinnedFetch,
  type PinnedFetchRequest,
  type PinnedFetchResponse,
} from '../src/connectors';
import {
  buildAddConnectorModal,
  buildConnectorsCard,
  buildEditConnectorModal,
  buildRemoveConnectorModal,
  CONNECTOR_HEADERS_ACTION_ID,
  CONNECTOR_HEADERS_BLOCK_ID,
  CONNECTOR_NAME_ACTION_ID,
  CONNECTOR_NAME_BLOCK_ID,
  CONNECTOR_URL_ACTION_ID,
  CONNECTOR_URL_BLOCK_ID,
  CONNECTORS_ADD_ACTION_ID,
  CONNECTORS_ADD_MODAL_CALLBACK_ID,
  CONNECTORS_EDIT_ACTION_ID,
  CONNECTORS_EDIT_MODAL_CALLBACK_ID,
  CONNECTORS_REMOVE_ACTION_ID,
  CONNECTORS_REMOVE_MODAL_CALLBACK_ID,
  ConnectorFormError,
  parseConnectorFormSubmission,
  parseConnectorHeadersInput,
  parseConnectorIdSubmission,
  parseRemoveConnectorSubmission,
  type SlackViewState,
} from '../src/connectorViews';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function key() {
  return [{ id: 'k1', key: randomBytes(32) }];
}

type Harness = {
  dir: string;
  service: ConnectorService;
  store: ConnectorStore;
  permissions: ConnectorPermissionStore;
  connectorsPath: string;
  permissionsPath: string;
  requests: PinnedFetchRequest[];
  setDns: (resolver: DnsResolver) => void;
  setFetch: (fetch: PinnedFetch) => void;
  setNow: (now: () => number) => void;
};

async function createHarness(initial: {
  dns?: DnsResolver;
  fetch?: PinnedFetch;
  now?: () => number;
} = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'connectors-test-'));
  tempDirs.push(dir);
  const connectorsPath = join(dir, 'connectors.json');
  const permissionsPath = join(dir, 'permissions.json');
  const encryptionKeys = key();
  const store = createConnectorStore({ filePath: connectorsPath, keys: encryptionKeys });
  const permissions = createConnectorPermissionStore({ filePath: permissionsPath });
  const requests: PinnedFetchRequest[] = [];
  let dns: DnsResolver =
    initial.dns ?? (async () => [{ address: '93.184.216.34', family: 4 }]);
  let fetchImpl: PinnedFetch =
    initial.fetch ??
    (async () => ({
      status: 200,
      headers: { 'content-type': 'text/plain' },
      body: new TextEncoder().encode('ok'),
    }));
  const wrappedFetch: PinnedFetch = async (request) => {
    requests.push(request);
    return await fetchImpl(request);
  };
  let now = initial.now ?? (() => 1_000);
  let idCounter = 0;
  const service = createConnectorService({
    store,
    permissions,
    now: () => now(),
    dns: (hostname) => dns(hostname),
    fetch: wrappedFetch,
    newId: () => `conn-${++idCounter}`,
  });
  return {
    dir,
    service,
    store,
    permissions,
    connectorsPath,
    permissionsPath,
    requests,
    setDns: (resolver) => {
      dns = resolver;
    },
    setFetch: (fetch) => {
      fetchImpl = fetch;
    },
    setNow: (next) => {
      now = next;
    },
  };
}

const publicDns: DnsResolver = async () => [{ address: '93.184.216.34', family: 4 }];

function expectConnectorError(error: unknown, code?: ConnectorErrorCode): ConnectorError {
  expect(error).toBeInstanceOf(ConnectorError);
  const connectorError = error as ConnectorError;
  if (code !== undefined) expect(connectorError.code).toBe(code);
  return connectorError;
}

async function expectRejects(promise: Promise<unknown>, code?: ConnectorErrorCode): Promise<ConnectorError> {
  try {
    await promise;
  } catch (error) {
    return expectConnectorError(error, code);
  }
  throw new Error('Expected promise to reject');
}

describe('connector URL validation', () => {
  test('blocks every forbidden address form', async () => {
    const blocked = [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '100.100.100.200',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.169.254',
      '169.254.169.253',
      '172.16.0.1',
      '172.31.255.255',
      '192.0.0.192',
      '192.0.2.1',
      '192.88.99.1',
      '192.168.1.1',
      '198.18.0.1',
      '198.19.255.254',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '239.255.255.255',
      '240.0.0.1',
      '255.255.255.255',
      '168.63.129.16',
      '::',
      '::1',
      'fc00::1',
      'fd00:ec2::254',
      'fe80::1',
      'fec0::1',
      'ff02::1',
      '2001:db8::1',
      '2001::1',
      '2001:2::1',
      '2002:c000:0201::1',
      '64:ff9b::a00:1',
      '100::1',
      '3fff::1',
      '5f00::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:8.8.8.8',
      '::192.168.1.1',
    ];
    for (const address of blocked) {
      expect(isBlockedAddress(address)).toBe(true);
      const dns: DnsResolver = async () => [{ address, family: address.includes(':') ? 6 : 4 }];
      await expectRejects(
        validateConnectorUrl('https://mcp.example.com/mcp', { dns }),
        'blocked_address',
      );
    }
  });

  test('allows public IPv4 and IPv6 addresses', async () => {
    const allowed = [
      '8.8.8.8',
      '1.1.1.1',
      '93.184.216.34',
      '100.128.0.1',
      '172.15.255.255',
      '172.32.0.1',
      '2606:4700:4700::1111',
      '2001:4860:4860::8888',
    ];
    for (const address of allowed) {
      expect(isBlockedAddress(address)).toBe(false);
      const dns: DnsResolver = async () => [{ address, family: address.includes(':') ? 6 : 4 }];
      const result = await validateConnectorUrl('https://mcp.example.com/mcp', { dns });
      expect(result.addresses[0]?.address).toBe(address);
      expect(result.url.href).toBe('https://mcp.example.com/mcp');
    }
  });

  test('rejects non-HTTPS, userinfo, localhost and blocked literal IPs without DNS', async () => {
    const neverDns: DnsResolver = async () => {
      throw new Error('DNS must not be called');
    };
    const invalid = [
      'http://mcp.example.com/mcp',
      'https://user:pass@mcp.example.com/mcp',
      'https://user@mcp.example.com/mcp',
      'https://@mcp.example.com/mcp',
      'https:example.com',
      'https:///mcp',
      'https://localhost/mcp',
      'https://sub.localhost/mcp',
      'https://127.0.0.1/mcp',
      'https://127.1/mcp',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/mcp',
      'https://[::ffff:127.0.0.1]/mcp',
      'https://example.com\\@evil.example.com/mcp',
    ];
    for (const url of invalid) {
      await expectRejects(validateConnectorUrl(url, { dns: neverDns }));
      expect(() => parseConnectorUrl(url)).toThrow();
    }
    expect(parseConnectorUrl('https://mcp.example.com:8443/a/b?x=1#frag').href).toBe(
      'https://mcp.example.com:8443/a/b?x=1',
    );
  });

  test('fails closed when any DNS answer is blocked (mixed public/private)', async () => {
    for (const answers of [
      [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ],
      [
        { address: '10.0.0.5', family: 4 },
        { address: '93.184.216.34', family: 4 },
      ],
      [
        { address: '93.184.216.34', family: 4 },
        { address: 'fd00::1', family: 6 },
      ],
      [{ address: 'not-an-ip', family: 4 }],
    ]) {
      await expectRejects(
        validateConnectorUrl('https://mcp.example.com/mcp', {
          dns: async () => answers,
        }),
        'blocked_address',
      );
    }
    await expectRejects(
      validateConnectorUrl('https://mcp.example.com/mcp', { dns: async () => [] }),
      'dns_failure',
    );
    await expectRejects(
      validateConnectorUrl('https://mcp.example.com/mcp', {
        dns: async () => {
          throw new Error('boom');
        },
      }),
      'dns_failure',
    );
  });
});

describe('connector store and service', () => {
  test('encrypts URL and headers at rest and exposes masked summaries', async () => {
    const harness = await createHarness();
    const summary = await harness.service.addConnector('U1', {
      name: 'Example',
      url: 'https://mcp.example.com/mcp',
      headers: { Authorization: 'Bearer super-secret-token', 'X-API-Key': 'top-secret-key' },
    });
    expect(summary.headerNames).toEqual(['Authorization', 'X-API-Key']);
    expect(JSON.stringify(summary)).not.toContain('super-secret-token');
    expect(JSON.stringify(summary)).not.toContain('top-secret-key');

    const listed = await harness.service.list('U1');
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain('super-secret-token');
    expect(await harness.service.list('U2')).toEqual([]);

    const raw = await readFile(harness.connectorsPath, 'utf8');
    expect(raw).not.toContain('mcp.example.com');
    expect(raw).not.toContain('super-secret-token');
    expect(raw).not.toContain('top-secret-key');
    expect(raw).not.toContain('Authorization');

    const record = await harness.store.get('U1', summary.id);
    expect(record?.url).toBe('https://mcp.example.com/mcp');
    expect(record?.headers).toEqual({
      Authorization: 'Bearer super-secret-token',
      'X-API-Key': 'top-secret-key',
    });
  });

  test('reloads sealed records with the same keys and rejects wrong keys', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'connectors-reload-'));
    tempDirs.push(dir);
    const keys = key();
    const filePath = join(dir, 'connectors.json');
    const store = createConnectorStore({ filePath, keys });
    const now = () => 42;
    const service = createConnectorService({
      store,
      permissions: createConnectorPermissionStore({ filePath: join(dir, 'permissions.json') }),
      now,
      dns: publicDns,
      newId: () => 'conn-1',
    });
    const summary = await service.addConnector('U1', {
      name: 'Example',
      url: 'https://mcp.example.com/mcp',
      headers: { Authorization: 'Bearer secret' },
    });
    expect(summary.id).toBe('conn-1');

    const reloadedStore = createConnectorStore({ filePath, keys });
    const record = await reloadedStore.get('U1', 'conn-1');
    expect(record?.headers.Authorization).toBe('Bearer secret');

    expect(() =>
      createConnectorStore({
        filePath,
        keys: [{ id: 'k1', key: randomBytes(32) }],
      }),
    ).toThrow();
  });

  test('validates headers and URLs on add and update', async () => {
    const harness = await createHarness();
    await expectRejects(
      harness.service.addConnector('U1', { name: 'Bad', url: 'http://mcp.example.com/mcp' }),
      'invalid_url',
    );
    await expectRejects(
      harness.service.addConnector('U1', {
        name: 'Bad',
        url: 'https://mcp.example.com/mcp',
        headers: { Host: 'evil.example.com' },
      }),
      'invalid_header',
    );
    await expectRejects(
      harness.service.addConnector('U1', {
        name: 'Bad',
        url: 'https://mcp.example.com/mcp',
        headers: { Authorization: 'Bearer secret\r\nX-Evil: 1' },
      }),
      'invalid_header',
    );
    await expectRejects(
      harness.service.addConnector('U1', {
        name: 'Bad',
        url: 'https://mcp.example.com/mcp',
        headers: { Authorization: 'a', authorization: 'b' },
      }),
      'invalid_header',
    );
    expect(await harness.service.list('U1')).toEqual([]);

    const mixedDns: DnsResolver = async () => [
      { address: '8.8.8.8', family: 4 },
      { address: '192.168.0.10', family: 4 },
    ];
    harness.setDns(mixedDns);
    await expectRejects(
      harness.service.addConnector('U1', {
        name: 'Mixed',
        url: 'https://mixed.example.com/mcp',
      }),
      'blocked_address',
    );
    expect(await harness.service.list('U1')).toEqual([]);
  });

  test('updates headers by keeping existing secrets, replacing and removing', async () => {
    const harness = await createHarness();
    const created = await harness.service.addConnector('U1', {
      name: 'Example',
      url: 'https://mcp.example.com/mcp',
      headers: { Authorization: 'Bearer old', 'X-Old': 'remove-me' },
    });
    const updated = await harness.service.updateConnector('U1', created.id, {
      name: 'Renamed',
      url: 'https://mcp.example.com/mcp',
      headers: {
        set: { Authorization: 'Bearer new', 'X-New': 'added' },
        keep: [],
      },
    });
    expect(updated.name).toBe('Renamed');
    expect(updated.headerNames.sort()).toEqual(['Authorization', 'X-New']);
    const record = await harness.store.get('U1', created.id);
    expect(record?.headers).toEqual({ Authorization: 'Bearer new', 'X-New': 'added' });

    const kept = await harness.service.updateConnector('U1', created.id, {
      name: 'Renamed again',
      url: 'https://mcp.example.com/mcp',
      headers: { set: {}, keep: ['Authorization'] },
    });
    expect(kept.headerNames).toEqual(['Authorization']);
    expect((await harness.store.get('U1', created.id))?.headers.Authorization).toBe('Bearer new');
  });
});

describe('guarded forwarder', () => {
  async function setup() {
    const harness = await createHarness({ dns: publicDns });
    const summary = await harness.service.addConnector('U1', {
      name: 'Example',
      url: 'https://mcp.example.com/mcp',
      headers: { Authorization: 'Bearer connector-secret', 'X-API-Key': 'api-key-secret' },
    });
    harness.requests.length = 0;
    return { harness, summary };
  }

  test('adds secret headers itself and cannot be overridden by caller headers', async () => {
    const { harness, summary } = await setup();
    const response = await harness.service.forward({
      userId: 'U1',
      connectorId: summary.id,
      method: 'POST',
      path: '/mcp',
      headers: {
        authorization: 'Bearer caller',
        'x-api-key': 'caller-key',
        Host: 'evil.example.com',
        'Content-Length': '999',
        'Content-Type': 'application/json',
        'X-Trace': 'abc',
      },
      body: new TextEncoder().encode('{"jsonrpc":"2.0"}'),
    });
    expect(response.status).toBe(200);
    expect(harness.requests).toHaveLength(1);
    const sent = harness.requests[0]!;
    expect(sent.url.href).toBe('https://mcp.example.com/mcp');
    expect(sent.address).toEqual({ address: '93.184.216.34', family: 4 });
    const headers = new Map(Object.entries(sent.headers).map(([name, value]) => [name.toLowerCase(), value]));
    expect(headers.get('authorization')).toBe('Bearer connector-secret');
    expect(headers.get('x-api-key')).toBe('api-key-secret');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('x-trace')).toBe('abc');
    expect(headers.has('host')).toBe(false);
    expect(headers.has('content-length')).toBe(false);
    expect(Array.from(headers.keys()).filter((name) => name === 'authorization')).toHaveLength(1);
  });

  test('re-resolves before every run and blocks DNS rebinding to private addresses', async () => {
    const { harness, summary } = await setup();
    let answers = [{ address: '93.184.216.34', family: 4 }];
    let dnsCalls = 0;
    harness.setDns(async () => {
      dnsCalls += 1;
      return answers;
    });

    await harness.service.forward({
      userId: 'U1',
      connectorId: summary.id,
      method: 'POST',
    });
    expect(dnsCalls).toBe(1);
    expect(harness.requests).toHaveLength(1);
    expect(harness.requests[0]?.address.address).toBe('93.184.216.34');

    // DNS now rebinds to a private address. The next run must fail before connecting.
    answers = [{ address: '10.1.2.3', family: 4 }];
    await expectRejects(
      harness.service.forward({ userId: 'U1', connectorId: summary.id, method: 'POST' }),
      'blocked_address',
    );
    expect(dnsCalls).toBe(2);
    expect(harness.requests).toHaveLength(1);

    // Mixed answers on a later run also fail closed.
    answers = [
      { address: '93.184.216.34', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ];
    await expectRejects(
      harness.service.forward({ userId: 'U1', connectorId: summary.id, method: 'POST' }),
      'blocked_address',
    );
    expect(harness.requests).toHaveLength(1);
  });

  test('pins the validated address so a check/connect rebinding cannot take effect', async () => {
    const { harness, summary } = await setup();
    let answers = [{ address: '93.184.216.34', family: 4 }];
    harness.setDns(async () => answers);
    harness.setFetch(async (request) => {
      // Simulate the DNS answer changing between validation and connect.
      answers = [{ address: '127.0.0.1', family: 4 }];
      expect(request.address).toEqual({ address: '93.184.216.34', family: 4 });
      return { status: 200, headers: {}, body: new Uint8Array() };
    });
    await harness.service.forward({ userId: 'U1', connectorId: summary.id, method: 'POST' });
    expect(harness.requests[0]?.address.address).toBe('93.184.216.34');

    // A subsequent run sees the rebound answer and is refused.
    await expectRejects(
      harness.service.forward({ userId: 'U1', connectorId: summary.id, method: 'POST' }),
      'blocked_address',
    );
  });

  test('refuses redirects to other origins and follows same-origin redirects', async () => {
    const { harness, summary } = await setup();
    harness.setFetch(async (request): Promise<PinnedFetchResponse> => {
      if (request.url.pathname === '/redirect-out') {
        return {
          status: 302,
          headers: { Location: 'https://evil.example.com/steal' },
          body: new Uint8Array(),
        };
      }
      if (request.url.pathname === '/redirect-in') {
        return {
          status: 307,
          headers: { location: '/after' },
          body: new Uint8Array(),
        };
      }
      if (request.url.pathname === '/redirect-userinfo') {
        return {
          status: 307,
          headers: { location: 'https://user@mcp.example.com/after' },
          body: new Uint8Array(),
        };
      }
      return { status: 200, headers: {}, body: new TextEncoder().encode('done') };
    });

    await expectRejects(
      harness.service.forward({
        userId: 'U1',
        connectorId: summary.id,
        method: 'POST',
        path: '/redirect-out',
      }),
      'redirect_blocked',
    );
    expect(harness.requests).toHaveLength(1);
    expect(harness.requests[0]?.url.hostname).toBe('mcp.example.com');

    harness.requests.length = 0;
    const followed = await harness.service.forward({
      userId: 'U1',
      connectorId: summary.id,
      method: 'POST',
      path: '/redirect-in',
    });
    expect(followed.status).toBe(200);
    expect(harness.requests).toHaveLength(2);
    expect(harness.requests[0]?.url.pathname).toBe('/redirect-in');
    expect(harness.requests[1]?.url.pathname).toBe('/after');
    expect(harness.requests[1]?.address.address).toBe('93.184.216.34');
    expect(harness.requests[1]?.headers.Authorization).toBe('Bearer connector-secret');

    harness.requests.length = 0;
    await expectRejects(
      harness.service.forward({
        userId: 'U1',
        connectorId: summary.id,
        method: 'POST',
        path: '/redirect-userinfo',
      }),
      'invalid_url',
    );
    await expectRejects(
      harness.service.forward({
        userId: 'U1',
        connectorId: summary.id,
        method: 'POST',
        path: '//evil.example.com/x',
      }),
      'invalid_request',
    );
  });

  test('enforces per-user ownership', async () => {
    const { harness, summary } = await setup();
    await expectRejects(
      harness.service.forward({ userId: 'U2', connectorId: summary.id, method: 'POST' }),
      'not_found',
    );
    expect(await harness.service.removeConnector('U2', summary.id)).toBe(false);
    expect(await harness.service.get('U2', summary.id)).toBeUndefined();
    expect(await harness.service.get('U1', summary.id)).toBeDefined();
  });

  test('enforces the response byte cap on headers, bodies and redirect hops', async () => {
    const { harness, summary } = await setup();

    harness.setFetch(async () => ({
      status: 200,
      headers: { 'content-length': '11' },
      body: new Uint8Array(0),
    }));
    await expectRejects(
      harness.service.forward({
        userId: 'U1',
        connectorId: summary.id,
        method: 'POST',
        maxResponseBytes: 10,
      }),
      'upstream_failure',
    );

    harness.setFetch(async () => ({
      status: 200,
      headers: {},
      body: new Uint8Array(11),
    }));
    await expectRejects(
      harness.service.forward({
        userId: 'U1',
        connectorId: summary.id,
        method: 'POST',
        maxResponseBytes: 10,
      }),
      'upstream_failure',
    );

    let hops = 0;
    harness.setFetch(async () => {
      hops += 1;
      return {
        status: 307,
        headers: { location: '/after' },
        body: new Uint8Array(11),
      };
    });
    const tooLarge = await expectRejects(
      harness.service.forward({
        userId: 'U1',
        connectorId: summary.id,
        method: 'POST',
        path: '/start',
        maxResponseBytes: 10,
      }),
      'upstream_failure',
    );
    expect(tooLarge.message).toContain('byte limit');
    expect(hops).toBe(1);
  });

  test('default pinned fetch caps Content-Length and streamed bytes, destroying the connection', async () => {
    function streamedFetch(options: {
      headers?: Record<string, string>;
      chunks?: Uint8Array[];
      end?: boolean;
    }) {
      const state = { destroyedResponse: false, destroyedRequest: false };
      const fetch = createPinnedFetch((_options, callback) => {
        const request = {
          on() {
            return request;
          },
          write() {},
          end() {},
          destroy() {
            state.destroyedRequest = true;
            return request;
          },
        };
        queueMicrotask(() => {
          const response = new EventEmitter() as EventEmitter & {
            statusCode: number;
            headers: Record<string, string>;
            destroy(): void;
          };
          response.statusCode = 200;
          response.headers = options.headers ?? {};
          response.destroy = () => {
            state.destroyedResponse = true;
          };
          callback(response as unknown as IncomingMessage);
          if (options.chunks !== undefined) {
            queueMicrotask(() => {
              for (const chunk of options.chunks ?? []) {
                if (!state.destroyedResponse) response.emit('data', Buffer.from(chunk));
              }
              if (options.end === true && !state.destroyedResponse) response.emit('end');
            });
          }
        });
        return request as unknown as ClientRequest;
      });
      return { fetch, state };
    }

    const request = {
      url: new URL('https://mcp.example.com/mcp'),
      address: { address: '93.184.216.34', family: 4 as const },
      method: 'POST',
      headers: {},
      body: undefined,
      signal: undefined,
      maxResponseBytes: 10,
    };

    const declared = streamedFetch({ headers: { 'content-length': '11' } });
    await expect(declared.fetch(request)).rejects.toThrow(/byte limit/);
    expect(declared.state.destroyedResponse).toBe(true);
    expect(declared.state.destroyedRequest).toBe(true);

    const streamed = streamedFetch({
      chunks: [new Uint8Array(6), new Uint8Array(6)],
    });
    await expect(streamed.fetch(request)).rejects.toThrow(/byte limit/);
    expect(streamed.state.destroyedResponse).toBe(true);
    expect(streamed.state.destroyedRequest).toBe(true);

    const ok = streamedFetch({ chunks: [new Uint8Array(4), new Uint8Array(6)], end: true });
    const response = await ok.fetch(request);
    expect(response.status).toBe(200);
    expect(response.body.byteLength).toBe(10);
    expect(ok.state.destroyedResponse).toBe(false);
  });
});

describe('per-tool permissions', () => {
  test('defaults to ask, persists always_allow, and treats readOnlyHint as a claim', async () => {
    const harness = await createHarness({ dns: publicDns });
    const summary = await harness.service.addConnector('U1', {
      name: 'Example',
      url: 'https://mcp.example.com/mcp',
    });
    expect(await harness.service.getToolPermission('U1', summary.id, 'search')).toBe('ask');
    expect(
      await harness.service.requiresApproval('U1', summary.id, 'search', { readOnlyHint: true }),
    ).toBe(true);

    await harness.service.setToolPermission('U1', summary.id, 'search', 'always_allow');
    expect(await harness.service.getToolPermission('U1', summary.id, 'search')).toBe('always_allow');
    expect(
      await harness.service.requiresApproval('U1', summary.id, 'search', { readOnlyHint: false }),
    ).toBe(false);
    expect(await harness.service.getToolPermission('U1', summary.id, 'write')).toBe('ask');
    await expectRejects(
      harness.service.getToolPermission('U2', summary.id, 'search'),
      'not_found',
    );

    await harness.service.setToolPermission('U1', summary.id, 'search', 'ask');
    expect(await harness.service.getToolPermission('U1', summary.id, 'search')).toBe('ask');

    const approval = buildConnectorApprovalRequest({
      connectorName: 'Example',
      toolName: 'search',
      args: { query: 'x' },
      readOnlyHint: true,
    });
    expect(approval.readOnlyHint).toBe(true);
    expect(
      buildConnectorApprovalRequest({
        connectorName: 'Example',
        toolName: 'search',
        args: {},
        readOnlyHint: 'true',
      }).readOnlyHint,
    ).toBeUndefined();
  });

  test('binds permissions to connector URL and resets when the URL changes', async () => {
    const harness = await createHarness({ dns: publicDns });
    const summary = await harness.service.addConnector('U1', {
      name: 'Example',
      url: 'https://mcp.example.com/mcp',
    });
    await harness.service.setToolPermission('U1', summary.id, 'search', 'always_allow');

    // Same URL update keeps permissions.
    await harness.service.updateConnector('U1', summary.id, {
      name: 'Example 2',
      url: 'https://mcp.example.com/mcp',
      headers: { set: {}, keep: [] },
    });
    expect(await harness.service.getToolPermission('U1', summary.id, 'search')).toBe('always_allow');

    // A changed URL resets permissions for the connector.
    await harness.service.updateConnector('U1', summary.id, {
      name: 'Example 2',
      url: 'https://mcp2.example.com/mcp',
      headers: { set: {}, keep: [] },
    });
    expect(await harness.service.getToolPermission('U1', summary.id, 'search')).toBe('ask');
    const permissionsRaw = await readFile(harness.permissionsPath, 'utf8');
    expect(permissionsRaw).not.toContain('mcp.example.com/mcp');

    // Direct permission store binding also checks the URL.
    await harness.permissions.set(
      {
        userId: 'U1',
        connectorId: summary.id,
        url: 'https://mcp2.example.com/mcp',
        toolName: 'search',
      },
      'always_allow',
    );
    expect(
      await harness.permissions.get({
        userId: 'U1',
        connectorId: summary.id,
        url: 'https://mcp.example.com/mcp',
        toolName: 'search',
      }),
    ).toBe('ask');

    // Removing a connector clears its permissions.
    expect(await harness.service.removeConnector('U1', summary.id)).toBe(true);
    expect(
      await harness.permissions.get({
        userId: 'U1',
        connectorId: summary.id,
        url: 'https://mcp2.example.com/mcp',
        toolName: 'search',
      }),
    ).toBe('ask');
  });
});

function formView(input: {
  name?: string;
  url?: string;
  headers?: string | null;
  connectorId?: string;
}): SlackViewState {
  const values: NonNullable<NonNullable<SlackViewState['state']>['values']> = {};
  if (input.name !== undefined) {
    values[CONNECTOR_NAME_BLOCK_ID] = {
      [CONNECTOR_NAME_ACTION_ID]: { type: 'plain_text_input', value: input.name },
    };
  }
  if (input.url !== undefined) {
    values[CONNECTOR_URL_BLOCK_ID] = {
      [CONNECTOR_URL_ACTION_ID]: { type: 'plain_text_input', value: input.url },
    };
  }
  if (input.headers !== undefined) {
    values[CONNECTOR_HEADERS_BLOCK_ID] = {
      [CONNECTOR_HEADERS_ACTION_ID]: { type: 'plain_text_input', value: input.headers },
    };
  }
  return {
    private_metadata:
      input.connectorId === undefined
        ? undefined
        : JSON.stringify({ v: 1, connectorId: input.connectorId }),
    state: { values },
  };
}

describe('connector views', () => {
  const summary: ConnectorSummary = {
    id: 'conn-1',
    userId: 'U1',
    name: 'Example <!channel> server',
    url: 'https://mcp.example.com/mcp',
    headerNames: ['Authorization', 'X-API-Key'],
    createdAt: 1,
    updatedAt: 2,
  };

  test('masks secrets and escapes mentions in the connectors card', () => {
    const card = buildConnectorsCard([summary]);
    const serialized = JSON.stringify(card);
    expect(serialized).not.toContain('<!channel>');
    expect(serialized).toContain('&lt;!channel&gt;');
    expect(serialized).toContain(CONNECTOR_SECRET_MASK);
    expect(card.blocks.length).toBeLessThanOrEqual(50);
    const actionIds = JSON.stringify(card);
    expect(actionIds).toContain(CONNECTORS_ADD_ACTION_ID);
    expect(actionIds).toContain(CONNECTORS_EDIT_ACTION_ID);
    expect(actionIds).toContain(CONNECTORS_REMOVE_ACTION_ID);
    for (const block of card.blocks) {
      if (block.type === 'section' && block.text && 'text' in block.text) {
        expect(block.text.text.length).toBeLessThanOrEqual(3000);
      }
    }

    const many: ConnectorSummary[] = Array.from({ length: 30 }, (_, index) => ({
      ...summary,
      id: `conn-${index}`,
      name: `Server ${index}`,
    }));
    const bigCard = buildConnectorsCard(many);
    expect(bigCard.blocks.length).toBeLessThanOrEqual(50);
    expect(JSON.stringify(bigCard)).toContain('more connectors are hidden');
  });

  test('masks header values helper and never puts secrets in summaries/modals', async () => {
    const harness = await createHarness({ dns: publicDns });
    const created = await harness.service.addConnector('U1', {
      name: 'Secret Server',
      url: 'https://mcp.example.com/mcp',
      headers: { Authorization: 'Bearer super-secret-token' },
    });
    expect(maskConnectorHeaders({ Authorization: 'Bearer super-secret-token' })).toEqual({
      Authorization: CONNECTOR_SECRET_MASK,
    });
    const editModal = buildEditConnectorModal(created);
    const editSerialized = JSON.stringify(editModal);
    expect(editSerialized).not.toContain('super-secret-token');
    expect(editSerialized).toContain('Authorization:');
    expect(editModal.callback_id).toBe(CONNECTORS_EDIT_MODAL_CALLBACK_ID);
    expect(editModal.blocks.length).toBeLessThanOrEqual(100);
    expect(parseConnectorIdSubmission({ private_metadata: editModal.private_metadata })).toBe(
      created.id,
    );

    const addModal = buildAddConnectorModal();
    expect(addModal.callback_id).toBe(CONNECTORS_ADD_MODAL_CALLBACK_ID);
    expect(addModal.blocks.length).toBeLessThanOrEqual(100);
    expect(JSON.stringify(addModal)).not.toContain('super-secret-token');

    const removeModal = buildRemoveConnectorModal(created);
    expect(removeModal.callback_id).toBe(CONNECTORS_REMOVE_MODAL_CALLBACK_ID);
    expect(removeModal.blocks.length).toBeLessThanOrEqual(100);
    expect(parseRemoveConnectorSubmission({ private_metadata: removeModal.private_metadata })).toEqual(
      { connectorId: created.id },
    );
  });

  test('parses add/edit submissions and keeps blank existing secrets', () => {
    const parsed = parseConnectorFormSubmission(
      formView({
        name: '  Example  ',
        url: ' https://mcp.example.com/mcp ',
        headers: 'Authorization: Bearer new-token\nX-API-Key:\nX-New: value\n',
      }),
      { existingHeaderNames: ['X-API-Key', 'X-Old'] },
    );
    expect(parsed).toEqual({
      name: 'Example',
      url: 'https://mcp.example.com/mcp',
      headers: {
        set: { Authorization: 'Bearer new-token', 'X-New': 'value' },
        keep: ['X-API-Key'],
      },
    });
    const merged = mergeConnectorHeaders(
      { 'X-API-Key': 'stored-secret', 'X-Old': 'old' },
      parsed.headers,
    );
    expect(merged).toEqual({
      'X-API-Key': 'stored-secret',
      Authorization: 'Bearer new-token',
      'X-New': 'value',
    });

    const emptyHeaders = parseConnectorHeadersInput('', ['Authorization']);
    expect(emptyHeaders).toEqual({ set: {}, keep: [] });

    // Slack sends value: null for an optional plain_text_input left blank.
    const nullHeaders = parseConnectorFormSubmission(
      formView({
        name: 'No headers',
        url: 'https://mcp.example.com/mcp',
        headers: null,
      }),
    );
    expect(nullHeaders).toEqual({
      name: 'No headers',
      url: 'https://mcp.example.com/mcp',
      headers: { set: {}, keep: [] },
    });

    const missingValue = parseConnectorFormSubmission({
      state: {
        values: {
          [CONNECTOR_NAME_BLOCK_ID]: {
            [CONNECTOR_NAME_ACTION_ID]: { type: 'plain_text_input', value: 'Missing header value' },
          },
          [CONNECTOR_URL_BLOCK_ID]: {
            [CONNECTOR_URL_ACTION_ID]: {
              type: 'plain_text_input',
              value: 'https://mcp.example.com/mcp',
            },
          },
          [CONNECTOR_HEADERS_BLOCK_ID]: {
            [CONNECTOR_HEADERS_ACTION_ID]: { type: 'plain_text_input' },
          },
        },
      },
    });
    expect(missingValue.headers).toEqual({ set: {}, keep: [] });

    const missingBlock = parseConnectorFormSubmission({
      state: {
        values: {
          [CONNECTOR_NAME_BLOCK_ID]: {
            [CONNECTOR_NAME_ACTION_ID]: { type: 'plain_text_input', value: 'No header block' },
          },
          [CONNECTOR_URL_BLOCK_ID]: {
            [CONNECTOR_URL_ACTION_ID]: {
              type: 'plain_text_input',
              value: 'https://mcp.example.com/mcp',
            },
          },
        },
      },
    });
    expect(missingBlock.headers).toEqual({ set: {}, keep: [] });

    expect(() =>
      parseConnectorFormSubmission(
        formView({ name: null as unknown as string, url: 'https://mcp.example.com/mcp', headers: '' }),
      ),
    ).toThrow(ConnectorFormError);

    const errors = [
      () => parseConnectorFormSubmission(formView({ name: ' ', url: 'https://mcp.example.com/mcp', headers: '' })),
      () => parseConnectorFormSubmission(formView({ name: 'A', url: 'http://mcp.example.com/mcp', headers: '' })),
      () => parseConnectorFormSubmission(formView({ name: 'A', url: 'https://127.0.0.1/mcp', headers: '' })),
      () =>
        parseConnectorFormSubmission(
          formView({ name: 'A', url: 'https://mcp.example.com/mcp', headers: 'X-New:' }),
          { existingHeaderNames: [] },
        ),
      () =>
        parseConnectorFormSubmission(
          formView({
            name: 'A',
            url: 'https://mcp.example.com/mcp',
            headers: 'Authorization: a\nauthorization: b',
          }),
        ),
      () =>
        parseConnectorFormSubmission(
          formView({
            name: 'A',
            url: 'https://mcp.example.com/mcp',
            headers: 'Not a header line',
          }),
        ),
      () =>
        parseConnectorFormSubmission(
          formView({
            name: 'A',
            url: 'https://mcp.example.com/mcp',
            headers: 'Host: evil.example.com',
          }),
        ),
    ];
    for (const run of errors) {
      expect(run).toThrow(ConnectorFormError);
    }
    expect(() => parseConnectorIdSubmission({ private_metadata: 'not json' })).toThrow(
      ConnectorFormError,
    );
    expect(() => parseConnectorIdSubmission({})).toThrow(ConnectorFormError);
  });
});
