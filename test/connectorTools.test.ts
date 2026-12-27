import { describe, expect, test } from 'bun:test';
import type { CallToolResult, Tool as McpTool } from '@modelcontextprotocol/sdk/types.js';
import { connectConnectorTools } from '../src/connectorTools';
import {
  createConnectorService,
  type ConnectorPermission,
  type ConnectorPermissionBinding,
  type ConnectorPermissionStore,
  type ConnectorRecord,
  type ConnectorService,
  type ConnectorStore,
  type PinnedFetch,
  type PinnedFetchRequest,
  type PinnedFetchResponse,
} from '../src/connectors';
import type { ApprovalRequest, ToolContext, ToolDef } from '../src/contracts';

type FakeServer = {
  name: string;
  tools: McpTool[];
  calls: Array<{ name: string; arguments: Record<string, unknown>; headers: Record<string, string> }>;
  forwards: Array<{ method: string; path: string; headers: Record<string, string> }>;
  deletes: Array<Record<string, string>>;
  initializeStatus?: number;
  listError?: string;
  callError?: string;
  hangCalls?: boolean;
  onCall?: (name: string, args: Record<string, unknown>) => CallToolResult | Promise<CallToolResult>;
};

type Harness = {
  service: ConnectorService;
  servers: Map<string, FakeServer>;
  permissionMap: Map<string, ConnectorPermission>;
};

function makeServer(name: string, tools: McpTool[] = []): FakeServer {
  return { name, tools, calls: [], forwards: [], deletes: [] };
}

function connectorRecord(id: string, userId: string, name: string, url: string): ConnectorRecord {
  return {
    id,
    userId,
    name,
    url,
    headers: { Authorization: `Bearer secret-${id}`, 'X-Connector': name },
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeHarness(input: {
  userId?: string;
  connectors: Array<{ record: ConnectorRecord; server: FakeServer }>;
}): Harness {
  const userId = input.userId ?? 'U1';
  const records = new Map<string, ConnectorRecord>();
  const servers = new Map<string, FakeServer>();
  for (const { record, server } of input.connectors) {
    records.set(JSON.stringify([record.userId, record.id]), record);
    servers.set(new URL(record.url).origin, server);
  }
  const store: ConnectorStore = {
    async list(ownerId) {
      return [...records.values()]
        .filter((record) => record.userId === ownerId)
        .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
    },
    async get(ownerId, id) {
      return records.get(JSON.stringify([ownerId, id]));
    },
    async put(record) {
      records.set(JSON.stringify([record.userId, record.id]), record);
    },
    async delete(ownerId, id) {
      return records.delete(JSON.stringify([ownerId, id]));
    },
  };
  const permissionMap = new Map<string, ConnectorPermission>();
  const permissionKey = (binding: ConnectorPermissionBinding): string =>
    JSON.stringify([binding.userId, binding.connectorId, binding.url, binding.toolName]);
  const permissions: ConnectorPermissionStore = {
    async get(binding) {
      return permissionMap.get(permissionKey(binding)) ?? 'ask';
    },
    async set(binding, permission) {
      if (permission === 'ask') permissionMap.delete(permissionKey(binding));
      else permissionMap.set(permissionKey(binding), permission);
    },
    async resetConnector(ownerId, connectorId) {
      for (const key of [...permissionMap.keys()]) {
        const parsed = JSON.parse(key) as [string, string, string, string];
        if (parsed[0] === ownerId && parsed[1] === connectorId) permissionMap.delete(key);
      }
    },
  };

  const pinnedFetch: PinnedFetch = async (request: PinnedFetchRequest): Promise<PinnedFetchResponse> => {
    const server = servers.get(request.url.origin);
    if (!server) {
      return { status: 404, headers: {}, body: new Uint8Array() };
    }
    const lowerHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) {
      lowerHeaders[name.toLowerCase()] = value;
    }
    server.forwards.push({
      method: request.method,
      path: `${request.url.pathname}${request.url.search}`,
      headers: lowerHeaders,
    });

    if (request.method === 'GET') {
      return { status: 405, headers: {}, body: new Uint8Array() };
    }
    if (request.method === 'DELETE') {
      server.deletes.push(lowerHeaders);
      return { status: 405, headers: {}, body: new Uint8Array() };
    }
    if (request.method !== 'POST' || request.body === undefined) {
      return { status: 405, headers: {}, body: new Uint8Array() };
    }

    const message = JSON.parse(new TextDecoder().decode(request.body)) as {
      id?: string | number;
      method?: string;
      params?: Record<string, unknown>;
    };
    const respondJson = (payload: unknown, status = 200, extraHeaders: Record<string, string> = {}): PinnedFetchResponse => ({
      status,
      headers: { 'content-type': 'application/json', ...extraHeaders },
      body: new TextEncoder().encode(JSON.stringify(payload)),
    });

    if (message.id === undefined) {
      return { status: 202, headers: { 'mcp-session-id': `session-${server.name}` }, body: new Uint8Array() };
    }
    const id = message.id;
    if (message.method === 'initialize') {
      if (server.initializeStatus !== undefined) {
        return { status: server.initializeStatus, headers: {}, body: new TextEncoder().encode('initialize failed') };
      }
      const requestedVersion =
        typeof message.params?.protocolVersion === 'string'
          ? message.params.protocolVersion
          : '2025-06-18';
      return respondJson(
        {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: requestedVersion,
            capabilities: { tools: {} },
            serverInfo: { name: server.name, version: '1.0.0' },
          },
        },
        200,
        { 'mcp-session-id': `session-${server.name}` },
      );
    }
    if (message.method === 'tools/list') {
      if (server.listError !== undefined) {
        return respondJson({ jsonrpc: '2.0', id, error: { code: -32000, message: server.listError } });
      }
      return respondJson({ jsonrpc: '2.0', id, result: { tools: server.tools } });
    }
    if (message.method === 'tools/call') {
      const name = typeof message.params?.name === 'string' ? message.params.name : '';
      const args =
        message.params?.arguments !== null &&
        typeof message.params?.arguments === 'object' &&
        !Array.isArray(message.params?.arguments)
          ? (message.params.arguments as Record<string, unknown>)
          : {};
      if (server.hangCalls === true) {
        return await new Promise<PinnedFetchResponse>((_resolve, reject) => {
          if (request.signal?.aborted) {
            reject(new Error('aborted'));
            return;
          }
          request.signal?.addEventListener(
            'abort',
            () => reject(new Error('aborted')),
            { once: true },
          );
        });
      }
      server.calls.push({ name, arguments: args, headers: lowerHeaders });
      if (server.callError !== undefined) {
        return respondJson({ jsonrpc: '2.0', id, error: { code: -32000, message: server.callError } });
      }
      const result = server.onCall
        ? await server.onCall(name, args)
        : { content: [{ type: 'text' as const, text: `called ${name}` }] };
      return respondJson({ jsonrpc: '2.0', id, result });
    }
    return respondJson({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `unknown method ${String(message.method)}` },
    });
  };

  const service = createConnectorService({
    store,
    permissions,
    now: () => 1_000,
    dns: async () => [{ address: '93.184.216.34', family: 4 }],
    fetch: pinnedFetch,
  });
  return { service, servers, permissionMap };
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

const ALPHA_TOOL: McpTool = {
  name: 'search',
  description: 'Search docs',
  inputSchema: {
    type: 'object',
    properties: { query: { type: 'string' } },
    required: ['query'],
  },
};

describe('connectorTools', () => {
  test('lists tools with JSON schemas and unique valid names on collisions', async () => {
    const serverA = makeServer('A', [
      ALPHA_TOOL,
      {
        name: 'a.b',
        description: 'dotted',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'a b',
        description: 'spaced',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'read.only',
        description: 'reader',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true },
      },
    ]);
    const serverB = makeServer('B', [
      {
        name: 'search',
        description: 'Search more',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'number' } },
        },
      },
      {
        name: 'a.b',
        description: 'dotted again',
        inputSchema: { type: 'object', properties: {} },
      },
    ]);
    const harness = makeHarness({
      connectors: [
        {
          record: connectorRecord('c1', 'U1', 'Team / One', 'https://alpha.example/mcp'),
          server: serverA,
        },
        {
          record: connectorRecord('c2', 'U1', 'Team One', 'https://beta.example/mcp'),
          server: serverB,
        },
      ],
    });
    const approved: ApprovalRequest[] = [];
    const session = await connectConnectorTools({
      connectors: harness.service,
      userId: 'U1',
      approve: async (request) => {
        approved.push(request);
        return true;
      },
    });

    expect(session.notices).toEqual([]);
    expect(session.tools).toHaveLength(6);
    const names = session.tools.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) {
      expect(name).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    }

    const searchA = session.tools.find(
      (tool) => tool.description === 'Search docs',
    );
    expect(searchA).toBeDefined();
    expect(searchA!.inputJsonSchema).toEqual(ALPHA_TOOL.inputSchema);
    expect(searchA!.readOnly).toBe(false);

    const readOnly = session.tools.find((tool) => tool.description.includes('reader'));
    expect(readOnly).toBeDefined();
    expect(readOnly!.readOnly).toBe(true);
    expect(readOnly!.description).toContain('Server claims this tool is read-only');
    expect(readOnly!.description).toContain('unverified');

    const result = await searchA!.run({ query: 'hello' }, makeCtx());
    expect(result).toEqual({ text: 'called search' });
    expect(serverA.calls).toHaveLength(1);
    expect(serverA.calls[0]!.name).toBe('search');
    expect(serverA.calls[0]!.arguments).toEqual({ query: 'hello' });
    expect(serverA.calls[0]!.headers['authorization']).toBe('Bearer secret-c1');
    expect(serverA.calls[0]!.headers['x-connector']).toBe('Team / One');
    expect(serverA.forwards[0]!.path).toBe('/mcp');
    expect(approved).toHaveLength(1);
    expect(approved[0]).toMatchObject({
      title: 'Run search on Team / One',
      server: 'Team / One',
      tool: 'search',
      args: { query: 'hello' },
    });

    await session.close();
  });

  test('requires approval unless always allowed, even when the server claims read-only', async () => {
    const server = makeServer('Permissions', [
      { ...ALPHA_TOOL, name: 'ask_tool' },
      { ...ALPHA_TOOL, name: 'always_tool' },
      { ...ALPHA_TOOL, name: 'readonly_tool', annotations: { readOnlyHint: true } },
    ]);
    const harness = makeHarness({
      connectors: [
        {
          record: connectorRecord('c1', 'U1', 'Perms', 'https://perms.example/mcp'),
          server,
        },
      ],
    });
    await harness.service.setToolPermission('U1', 'c1', 'always_tool', 'always_allow');

    const approvals: ApprovalRequest[] = [];
    let decision: boolean | Error = true;
    const session = await connectConnectorTools({
      connectors: harness.service,
      userId: 'U1',
      approve: async (request) => {
        approvals.push(request);
        if (decision instanceof Error) throw decision;
        return decision;
      },
    });

    const askTool = toolByName(session.tools, 'connector_perms__ask_tool');
    const alwaysTool = toolByName(session.tools, 'connector_perms__always_tool');
    const readonlyTool = toolByName(session.tools, 'connector_perms__readonly_tool');

    // Approved ask tool.
    expect(await askTool.run({ query: 'a' }, makeCtx())).toEqual({ text: 'called ask_tool' });
    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.tool).toBe('ask_tool');
    expect(approvals[0]!.readOnlyHint).toBeUndefined();

    // Denied ask tool.
    decision = false;
    const denied = await askTool.run({ query: 'b' }, makeCtx());
    expect(denied.isError).toBe(true);
    expect(denied.text).toMatch(/not approved/i);
    expect(approvals).toHaveLength(2);
    expect(server.calls.map((call) => call.name)).toEqual(['ask_tool']);

    // Approval throwing denies the call.
    decision = new Error('slack down');
    const thrown = await askTool.run({ query: 'c' }, makeCtx());
    expect(thrown.isError).toBe(true);
    expect(thrown.text).toMatch(/approval failed/i);
    expect(approvals).toHaveLength(3);
    expect(server.calls.map((call) => call.name)).toEqual(['ask_tool']);

    // always_allow skips approval.
    decision = true;
    expect(await alwaysTool.run({ query: 'd' }, makeCtx())).toEqual({ text: 'called always_tool' });
    expect(approvals).toHaveLength(3);

    // Server-claimed read-only still needs approval and shows the unverified claim.
    expect(await readonlyTool.run({ query: 'e' }, makeCtx())).toEqual({
      text: 'called readonly_tool',
    });
    expect(approvals).toHaveLength(4);
    expect(approvals[3]!.tool).toBe('readonly_tool');
    expect(approvals[3]!.readOnlyHint).toBe(true);
    expect(server.calls.map((call) => call.name)).toEqual([
      'ask_tool',
      'always_tool',
      'readonly_tool',
    ]);

    // Denying the claim-backed tool prevents the call.
    decision = false;
    const readonlyDenied = await readonlyTool.run({ query: 'f' }, makeCtx());
    expect(readonlyDenied.isError).toBe(true);
    expect(readonlyDenied.text).toMatch(/not approved/i);
    expect(approvals).toHaveLength(5);
    expect(server.calls.map((call) => call.name)).toEqual([
      'ask_tool',
      'always_tool',
      'readonly_tool',
    ]);

    await session.close();
  });

  test('scheduled runs expose and use only always-allowed tools, not server read-only claims', async () => {
    const server = makeServer('Scheduled', [
      { ...ALPHA_TOOL, name: 'ask_tool' },
      { ...ALPHA_TOOL, name: 'always_tool' },
      { ...ALPHA_TOOL, name: 'readonly_tool', annotations: { readOnlyHint: true } },
    ]);
    const harness = makeHarness({
      connectors: [
        {
          record: connectorRecord('c1', 'U1', 'Sched', 'https://sched.example/mcp'),
          server,
        },
      ],
    });
    await harness.service.setToolPermission('U1', 'c1', 'always_tool', 'always_allow');

    const approvals: ApprovalRequest[] = [];
    const scheduledSession = await connectConnectorTools({
      connectors: harness.service,
      userId: 'U1',
      scheduled: true,
      approve: async (request) => {
        approvals.push(request);
        return true;
      },
    });
    const scheduledNames = scheduledSession.tools.map((tool) => tool.name).sort();
    expect(scheduledNames).toEqual(['connector_sched__always_tool']);

    const alwaysTool = toolByName(scheduledSession.tools, 'connector_sched__always_tool');
    expect(await alwaysTool.run({ query: 'y' }, makeCtx({ scheduled: true }))).toEqual({
      text: 'called always_tool',
    });
    expect(approvals).toHaveLength(0);
    await scheduledSession.close();

    // Even a non-scheduled connector list denies ask and read-only-claimed tools
    // when the context is scheduled.
    const normalSession = await connectConnectorTools({
      connectors: harness.service,
      userId: 'U1',
      approve: async (request) => {
        approvals.push(request);
        return true;
      },
    });
    const askTool = toolByName(normalSession.tools, 'connector_sched__ask_tool');
    const denied = await askTool.run({ query: 'z' }, makeCtx({ scheduled: true }));
    expect(denied.isError).toBe(true);
    expect(denied.text).toMatch(/scheduled runs/i);
    const readonlyTool = toolByName(normalSession.tools, 'connector_sched__readonly_tool');
    const deniedReadonly = await readonlyTool.run({ query: 'x' }, makeCtx({ scheduled: true }));
    expect(deniedReadonly.isError).toBe(true);
    expect(deniedReadonly.text).toMatch(/scheduled runs/i);
    expect(approvals).toHaveLength(0);
    expect(server.calls.map((call) => call.name)).toEqual(['always_tool']);
    await normalSession.close();
  });

  test('a broken connector produces a notice without failing the run', async () => {
    const broken = makeServer('Broken');
    broken.listError = 'tools/list exploded';
    const unreachable = makeServer('Unreachable');
    unreachable.initializeStatus = 503;
    const working = makeServer('Working', [ALPHA_TOOL]);
    const harness = makeHarness({
      connectors: [
        {
          record: connectorRecord('c1', 'U1', 'Broken', 'https://broken.example/mcp'),
          server: broken,
        },
        {
          record: connectorRecord('c2', 'U1', 'Unreachable', 'https://down.example/mcp'),
          server: unreachable,
        },
        {
          record: connectorRecord('c3', 'U1', 'Working', 'https://working.example/mcp'),
          server: working,
        },
      ],
    });
    const session = await connectConnectorTools({
      connectors: harness.service,
      userId: 'U1',
      approve: async () => true,
    });
    expect(session.tools).toHaveLength(1);
    expect(session.tools[0]!.name).toBe('connector_working__search');
    expect(session.notices).toHaveLength(2);
    expect(session.notices.some((notice) => notice.includes('Connector "Broken" is unavailable'))).toBe(true);
    expect(session.notices.some((notice) => notice.includes('Connector "Unreachable" is unavailable'))).toBe(true);

    const result = await toolByName(session.tools, 'connector_working__search').run(
      { query: 'still works' },
      makeCtx(),
    );
    expect(result).toEqual({ text: 'called search' });
    await session.close();
  });

  test('bounds tool count, schema size, result size, response body and time', async () => {
    const bigSchemaTool: McpTool = {
      name: 'big_schema',
      description: 'too big schema',
      inputSchema: {
        type: 'object',
        properties: {
          data: { type: 'string', description: 'x'.repeat(400) },
        },
      },
    };
    const server = makeServer('Bounds', [
      ALPHA_TOOL,
      bigSchemaTool,
      { ...ALPHA_TOOL, name: 'third' },
    ]);
    server.onCall = (name) => {
      if (name === 'search') {
        return { content: [{ type: 'text', text: 'a'.repeat(2000) }] };
      }
      return { content: [{ type: 'text', text: 'ok' }] };
    };
    const harness = makeHarness({
      connectors: [
        {
          record: connectorRecord('c1', 'U1', 'Bounds', 'https://bounds.example/mcp'),
          server,
        },
      ],
    });
    const session = await connectConnectorTools({
      connectors: harness.service,
      userId: 'U1',
      approve: async () => true,
      maxTools: 2,
      maxToolSchemaBytes: 150,
      maxToolResultBytes: 120,
    });
    expect(session.tools).toHaveLength(2);
    expect(session.tools.map((tool) => tool.name)).not.toContain('connector_bounds__big_schema');
    expect(
      session.notices.some((notice) => notice.includes('input schema is invalid or too large')),
    ).toBe(true);

    const searchTool = toolByName(session.tools, 'connector_bounds__search');
    const truncated = await searchTool.run({ query: 'q' }, makeCtx());
    expect(truncated.isError).toBeUndefined();
    expect(new TextEncoder().encode(truncated.text).byteLength).toBeLessThanOrEqual(120);
    expect(truncated.text).toContain('[truncated]');
    await session.close();

    // Oversized response body makes that connector unavailable.
    const huge = makeServer('Huge', [
      {
        name: 'huge',
        description: 'h'.repeat(1000),
        inputSchema: { type: 'object', properties: {} },
      },
    ]);
    const hugeHarness = makeHarness({
      connectors: [
        {
          record: connectorRecord('c1', 'U1', 'Huge', 'https://huge.example/mcp'),
          server: huge,
        },
      ],
    });
    const hugeSession = await connectConnectorTools({
      connectors: hugeHarness.service,
      userId: 'U1',
      approve: async () => true,
      maxResponseBodyBytes: 300,
    });
    expect(hugeSession.tools).toHaveLength(0);
    expect(hugeSession.notices[0]).toContain('Connector "Huge" is unavailable');
    expect(hugeSession.notices[0]).toContain('byte limit');
    await hugeSession.close();

    // Hanging calls are bounded by the timeout.
    const hanging = makeServer('Hanging', [ALPHA_TOOL]);
    hanging.hangCalls = true;
    const hangingHarness = makeHarness({
      connectors: [
        {
          record: connectorRecord('c1', 'U1', 'Hanging', 'https://hang.example/mcp'),
          server: hanging,
        },
      ],
    });
    const hangingSession = await connectConnectorTools({
      connectors: hangingHarness.service,
      userId: 'U1',
      approve: async () => true,
      timeoutMs: 40,
    });
    const started = Date.now();
    const timedOut = await toolByName(hangingSession.tools, 'connector_hanging__search').run(
      { query: 'slow' },
      makeCtx(),
    );
    expect(timedOut.isError).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(timedOut.text.toLowerCase()).toMatch(/timed out|timeout/);
    await hangingSession.close();
  });

  test('closes every session and fails closed after close', async () => {
    const serverA = makeServer('A', [ALPHA_TOOL]);
    const serverB = makeServer('B', [ALPHA_TOOL]);
    const harness = makeHarness({
      connectors: [
        {
          record: connectorRecord('c1', 'U1', 'A', 'https://a.example/mcp'),
          server: serverA,
        },
        {
          record: connectorRecord('c2', 'U1', 'B', 'https://b.example/mcp'),
          server: serverB,
        },
      ],
    });
    const session = await connectConnectorTools({
      connectors: harness.service,
      userId: 'U1',
      approve: async () => true,
    });
    expect(session.tools).toHaveLength(2);
    const tool = session.tools[0]!;
    await session.close();
    await session.close();
    expect(serverA.deletes).toHaveLength(1);
    expect(serverB.deletes).toHaveLength(1);
    expect(serverA.deletes[0]!['mcp-session-id']).toBe('session-A');
    expect(serverB.deletes[0]!['mcp-session-id']).toBe('session-B');

    const afterClose = await tool.run({ query: 'x' }, makeCtx());
    expect(afterClose.isError).toBe(true);
    expect(afterClose.text).toMatch(/closed/i);
    expect(serverA.calls).toHaveLength(0);
  });

  test('reports server tool errors as tool errors', async () => {
    const server = makeServer('Errors', [ALPHA_TOOL]);
    server.callError = 'upstream blew up';
    const harness = makeHarness({
      connectors: [
        {
          record: connectorRecord('c1', 'U1', 'Errors', 'https://errors.example/mcp'),
          server,
        },
      ],
    });
    const session = await connectConnectorTools({
      connectors: harness.service,
      userId: 'U1',
      approve: async () => true,
    });
    const tool = toolByName(session.tools, 'connector_errors__search');
    const failed = await tool.run({ query: 'x' }, makeCtx());
    expect(failed.isError).toBe(true);
    expect(failed.text).toMatch(/connector tool call failed/i);
    await session.close();
  });
});
