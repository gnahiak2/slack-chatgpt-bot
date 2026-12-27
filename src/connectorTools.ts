import { Buffer } from 'node:buffer';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Tool as McpTool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { ApprovalRequest, ToolContext, ToolDef, ToolResult } from './contracts';
import {
  buildConnectorApprovalRequest,
  normalizeToolReadOnlyClaim,
  type ConnectorPermission,
  type ConnectorService,
  type ConnectorSummary,
  type ConnectorForwardResponse,
} from './connectors';

export const DEFAULT_MAX_CONNECTORS = 20;
export const DEFAULT_MAX_CONNECTOR_TOOLS = 64;
export const DEFAULT_MAX_TOOL_SCHEMA_BYTES = 32 * 1024;
export const DEFAULT_MAX_TOOL_RESULT_BYTES = 32 * 1024;
export const DEFAULT_MAX_CONNECTOR_RESPONSE_BYTES = 1024 * 1024;
export const DEFAULT_CONNECTOR_TOOL_TIMEOUT_MS = 30_000;

export const MAX_CONNECTOR_TOOL_NAME_LENGTH = 64;
const MAX_TOOL_DESCRIPTION_CHARS = 4000;
const MAX_NOTICES = 32;
const MAX_LIST_PAGES = 100;

export type ConnectorToolsOptions = {
  connectors: ConnectorService;
  userId: string;
  approve(request: ApprovalRequest): Promise<boolean>;
  scheduled?: boolean;
  signal?: AbortSignal;
  maxConnectors?: number;
  maxTools?: number;
  maxToolSchemaBytes?: number;
  maxToolResultBytes?: number;
  maxResponseBodyBytes?: number;
  timeoutMs?: number;
  clientInfo?: { name: string; version: string };
};

export type ConnectorTools = {
  tools: ToolDef[];
  /** User-facing notices about connectors or tools that could not be used. */
  notices: string[];
  /** Closes every connector session. Safe to call more than once. */
  close(): Promise<void>;
};

type RequestGuard = {
  signal: AbortSignal;
  timedOut(): boolean;
  cleanup(): void;
};

function guardRequest(
  baseSignal: AbortSignal | undefined,
  extraSignal: AbortSignal | undefined,
  timeoutMs: number,
): RequestGuard {
  const controller = new AbortController();
  let timedOut = false;
  const abort = (reason: unknown): void => {
    if (!controller.signal.aborted) controller.abort(reason);
  };
  const onBaseAbort = (): void => abort(baseSignal?.reason);
  const onExtraAbort = (): void => abort(extraSignal?.reason);

  if (baseSignal?.aborted) abort(baseSignal.reason);
  else baseSignal?.addEventListener('abort', onBaseAbort, { once: true });
  if (extraSignal?.aborted) abort(extraSignal.reason);
  else extraSignal?.addEventListener('abort', onExtraAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    abort(new Error('Connector request timed out'));
  }, timeoutMs);
  (timer as unknown as { unref?: () => void }).unref?.();

  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup() {
      clearTimeout(timer);
      baseSignal?.removeEventListener('abort', onBaseAbort);
      extraSignal?.removeEventListener('abort', onExtraAbort);
    },
  };
}

function encodeRequestBody(body: RequestInit['body']): Uint8Array | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  throw new Error('Unsupported connector request body');
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const truncated = Math.trunc(value);
  return Math.min(max, Math.max(min, truncated));
}

function sanitizeText(text: string, maxChars: number): string {
  const cleaned = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd() + '…';
}

function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : 'unknown error';
  return sanitizeText(raw, 200) || 'unknown error';
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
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

function sanitizeNamePart(value: string, fallback: string, maxLength: number): string {
  const cleaned = value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '');
  const usable = cleaned.length > 0 ? cleaned : fallback;
  return usable.slice(0, maxLength) || fallback;
}

function makeUniqueToolName(
  connectorName: string,
  toolName: string,
  used: Set<string>,
): string {
  const prefix = sanitizeNamePart(connectorName, 'connector', 20);
  const suffix = sanitizeNamePart(toolName, 'tool', 30);
  const base =
    `connector_${prefix}__${suffix}`.slice(0, MAX_CONNECTOR_TOOL_NAME_LENGTH) ||
    'connector_tool';
  let candidate = base;
  let counter = 2;
  while (used.has(candidate)) {
    const tag = `_${counter}`;
    candidate = `${base.slice(0, MAX_CONNECTOR_TOOL_NAME_LENGTH - tag.length)}${tag}`;
    counter += 1;
  }
  used.add(candidate);
  return candidate;
}

function formatToolResult(raw: unknown): { text: string; isError: boolean } {
  if (raw === null || typeof raw !== 'object') {
    return { text: '[connector tool returned an invalid result]', isError: true };
  }
  const record = raw as Record<string, unknown>;
  if ('toolResult' in record && !('content' in record)) {
    try {
      return { text: JSON.stringify(record.toolResult) ?? '[no content]', isError: false };
    } catch {
      return { text: '[connector tool returned unserializable content]', isError: true };
    }
  }
  const parts: string[] = [];
  if (Array.isArray(record.content)) {
    for (const item of record.content) {
      if (item === null || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      if (entry.type === 'text' && typeof entry.text === 'string') {
        parts.push(entry.text);
      } else if (entry.type === 'resource' && entry.resource && typeof entry.resource === 'object') {
        const resource = entry.resource as Record<string, unknown>;
        if (typeof resource.text === 'string') parts.push(resource.text);
        else parts.push('[resource content omitted]');
      } else if (typeof entry.type === 'string') {
        parts.push(`[${entry.type} content omitted]`);
      }
    }
  }
  if (parts.length === 0 && record.structuredContent !== undefined) {
    try {
      parts.push(JSON.stringify(record.structuredContent) ?? '[no content]');
    } catch {
      parts.push('[unserializable structured content]');
    }
  }
  if (parts.length === 0) parts.push('[connector tool returned no content]');
  return { text: parts.join('\n'), isError: record.isError === true };
}

function makeConnectorFetch(input: {
  connectors: ConnectorService;
  userId: string;
  connectorId: string;
  connectorOrigin: string;
  maxResponseBodyBytes: number;
  timeoutMs: number;
  sessionSignal: AbortSignal | undefined;
}): (url: string | URL, init?: RequestInit) => Promise<Response> {
  return async (url, init) => {
    const rawUrl = typeof url === 'string' ? url : url.href;
    let target: URL;
    try {
      target = new URL(rawUrl, input.connectorOrigin);
    } catch {
      throw new Error('Connector request URL is invalid');
    }
    if (target.protocol !== 'https:' || target.origin !== input.connectorOrigin) {
      throw new Error('Connector request must stay on the connector origin');
    }

    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET') {
      // The optional server-to-client SSE stream is not used; declining it keeps
      // every request bounded and avoids holding an upstream connection open.
      return new Response(null, { status: 405 });
    }
    const headers: Record<string, string> = {};
    const normalizedHeaders = new Headers(init?.headers);
    normalizedHeaders.forEach((value, name) => {
      headers[name] = value;
    });
    if (headers['accept-encoding'] === undefined) headers['accept-encoding'] = 'identity';
    const body = encodeRequestBody(init?.body);

    const guard = guardRequest(input.sessionSignal, init?.signal ?? undefined, input.timeoutMs);
    let response: ConnectorForwardResponse;
    try {
      response = await input.connectors.forward({
        userId: input.userId,
        connectorId: input.connectorId,
        method,
        path: `${target.pathname}${target.search}`,
        headers,
        ...(body === undefined ? {} : { body }),
        signal: guard.signal,
        maxResponseBytes: input.maxResponseBodyBytes,
      });
    } catch (error) {
      if (guard.timedOut()) throw new Error('Connector request timed out');
      throw error;
    } finally {
      guard.cleanup();
    }

    if (
      !Number.isInteger(response.status) ||
      response.status < 200 ||
      response.status > 599
    ) {
      throw new Error('Connector returned an invalid HTTP status');
    }
    if (response.body.byteLength > input.maxResponseBodyBytes) {
      throw new Error(
        `Connector response exceeded the ${input.maxResponseBodyBytes}-byte limit`,
      );
    }

    const responseHeaders = new Headers();
    for (const [name, value] of Object.entries(response.headers)) {
      const lower = name.toLowerCase();
      if (lower === 'content-length' || lower === 'content-encoding') continue;
      try {
        responseHeaders.set(name, value);
      } catch {
        // Ignore malformed upstream header names or values.
      }
    }
    const emptyBody = response.status === 204 || response.status === 205 || response.status === 304;
    return new Response(emptyBody ? null : response.body, {
      status: response.status,
      headers: responseHeaders,
    });
  };
}

type ConnectionOutcome =
  | { ok: true; connector: ConnectorSummary; client: Client; transport: StreamableHTTPClientTransport; rawTools: McpTool[]; notice?: string }
  | { ok: false; notice: string };

async function closeConnection(connection: {
  client: Client;
  transport: StreamableHTTPClientTransport;
}): Promise<void> {
  try {
    await connection.transport.terminateSession();
  } catch {
    // Terminating the remote session is best effort.
  }
  try {
    await connection.client.close();
  } catch {
    // Closing the local client is best effort.
  }
}

export async function connectConnectorTools(
  options: ConnectorToolsOptions,
): Promise<ConnectorTools> {
  const maxConnectors = clampInt(options.maxConnectors, DEFAULT_MAX_CONNECTORS, 1, 100);
  const maxTools = clampInt(options.maxTools, DEFAULT_MAX_CONNECTOR_TOOLS, 1, 500);
  const maxToolSchemaBytes = clampInt(
    options.maxToolSchemaBytes,
    DEFAULT_MAX_TOOL_SCHEMA_BYTES,
    1,
    1024 * 1024,
  );
  const maxToolResultBytes = clampInt(
    options.maxToolResultBytes,
    DEFAULT_MAX_TOOL_RESULT_BYTES,
    1,
    4 * 1024 * 1024,
  );
  const maxResponseBodyBytes = clampInt(
    options.maxResponseBodyBytes,
    DEFAULT_MAX_CONNECTOR_RESPONSE_BYTES,
    1,
    16 * 1024 * 1024,
  );
  const timeoutMs = clampInt(
    options.timeoutMs,
    DEFAULT_CONNECTOR_TOOL_TIMEOUT_MS,
    1,
    5 * 60_000,
  );
  const clientInfo = options.clientInfo ?? { name: 'slack-chatgpt-bot', version: '0.1.0' };
  const userId = options.userId;

  const notices: string[] = [];
  const addNotice = (notice: string): void => {
    if (notices.length < MAX_NOTICES) notices.push(notice);
  };
  const connections: Array<{
    connector: ConnectorSummary;
    client: Client;
    transport: StreamableHTTPClientTransport;
    rawTools: McpTool[];
  }> = [];
  let closed = false;

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await Promise.allSettled(connections.map((connection) => closeConnection(connection)));
  };

  let summaries: ConnectorSummary[];
  try {
    summaries = await options.connectors.list(userId);
  } catch (error) {
    addNotice(`Connectors could not be loaded: ${errorText(error)}`);
    return { tools: [], notices, close };
  }

  const selected = summaries.slice(0, maxConnectors);
  if (summaries.length > selected.length) {
    addNotice(
      `Only the first ${maxConnectors} connectors were used; ${summaries.length - selected.length} more were skipped.`,
    );
  }

  const connectOne = async (connector: ConnectorSummary): Promise<ConnectionOutcome> => {
    let client: Client | undefined;
    let transport: StreamableHTTPClientTransport | undefined;
    const startupGuard = guardRequest(options.signal, undefined, timeoutMs);
    try {
      const connectorUrl = new URL(connector.url);
      if (connectorUrl.protocol !== 'https:') {
        throw new Error('connector URL must use https');
      }
      const fetchBridge = makeConnectorFetch({
        connectors: options.connectors,
        userId,
        connectorId: connector.id,
        connectorOrigin: connectorUrl.origin,
        maxResponseBodyBytes,
        timeoutMs,
        sessionSignal: options.signal,
      });
      transport = new StreamableHTTPClientTransport(connectorUrl, { fetch: fetchBridge });
      client = new Client(clientInfo);
      await client.connect(transport, {
        timeout: timeoutMs,
        signal: startupGuard.signal,
      });

      const rawTools: McpTool[] = [];
      const rawToolLimit = Math.min(500, maxTools * 2);
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      let truncated = false;
      for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
        const listed = await client.listTools(cursor === undefined ? undefined : { cursor }, {
          timeout: timeoutMs,
          signal: startupGuard.signal,
        });
        const batch = Array.isArray(listed.tools) ? listed.tools : [];
        for (const tool of batch) {
          if (rawTools.length >= rawToolLimit) {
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
        if (rawTools.length >= rawToolLimit || seenCursors.has(next)) {
          truncated = true;
          break;
        }
        if (page === MAX_LIST_PAGES - 1) {
          truncated = true;
          break;
        }
        seenCursors.add(next);
        cursor = next;
      }
      if (truncated) {
        return {
          ok: true,
          connector,
          client,
          transport,
          rawTools,
          notice: `Connector "${connector.name}" has more tools than the ${maxTools}-tool limit; some were omitted.`,
        };
      }
      return { ok: true, connector, client, transport, rawTools };
    } catch (error) {
      if (client !== undefined || transport !== undefined) {
        try {
          await transport?.terminateSession();
        } catch {
          // Best effort.
        }
        try {
          await client?.close();
        } catch {
          // Best effort.
        }
      }
      return {
        ok: false,
        notice: `Connector "${connector.name}" is unavailable: ${
          startupGuard.timedOut() ? 'connector timed out' : errorText(error)
        }`,
      };
    } finally {
      startupGuard.cleanup();
    }
  };

  const outcomes = await Promise.all(selected.map((connector) => connectOne(connector)));

  const activeConnections: Array<{
    connector: ConnectorSummary;
    client: Client;
    transport: StreamableHTTPClientTransport;
    rawTools: McpTool[];
  }> = [];
  for (const outcome of outcomes) {
    if (!outcome.ok) {
      addNotice(outcome.notice);
      continue;
    }
    activeConnections.push({
      connector: outcome.connector,
      client: outcome.client,
      transport: outcome.transport,
      rawTools: outcome.rawTools,
    });
    connections.push({
      connector: outcome.connector,
      client: outcome.client,
      transport: outcome.transport,
      rawTools: outcome.rawTools,
    });
    if (outcome.notice !== undefined) addNotice(outcome.notice);
  }

  const tools: ToolDef[] = [];
  const usedNames = new Set<string>();
  const inputSchemaZod = z.object({}).catchall(z.unknown());
  let omittedForLimit = 0;

  try {
    for (const connection of activeConnections) {
      const { connector, client, rawTools } = connection;
      for (const rawTool of rawTools) {
        if (tools.length >= maxTools) {
          omittedForLimit += 1;
          continue;
        }
        const rawName = typeof rawTool.name === 'string' ? rawTool.name : '';
        if (rawName.trim().length === 0) {
          addNotice(`Connector "${connector.name}" exposes a tool without a name; it was skipped.`);
          continue;
        }
        const readOnlyClaim = normalizeToolReadOnlyClaim(rawTool.annotations?.readOnlyHint) === true;

        if (options.scheduled === true) {
          let permission: ConnectorPermission;
          try {
            permission = await options.connectors.getToolPermission(userId, connector.id, rawName);
          } catch {
            addNotice(
              `Connector "${connector.name}" tool "${sanitizeText(rawName, 80)}" was skipped because its permission could not be checked.`,
            );
            continue;
          }
          if (permission !== 'always_allow') {
            continue;
          }
        }

        const inputJsonSchema =
          rawTool.inputSchema === undefined
            ? { type: 'object', properties: {} }
            : prepareInputSchema(rawTool.inputSchema, maxToolSchemaBytes);
        if (inputJsonSchema === null) {
          addNotice(
            `Connector "${connector.name}" tool "${sanitizeText(rawName, 80)}" was skipped because its input schema is invalid or too large.`,
          );
          continue;
        }

        const advertisedName = makeUniqueToolName(connector.name, rawName, usedNames);
        const baseDescription =
          typeof rawTool.description === 'string' && rawTool.description.trim().length > 0
            ? rawTool.description.trim()
            : `Tool ${rawName} from connector ${connector.name}`;
        // readOnlyHint is a server-supplied claim, never an authorization decision.
        const description = truncateText(
          readOnlyClaim
            ? `${baseDescription}\n[Server claims this tool is read-only (unverified); approval is still required.]`
            : baseDescription,
          MAX_TOOL_DESCRIPTION_CHARS,
        );

        const toolDef: ToolDef = {
          name: advertisedName,
          description,
          input: inputSchemaZod,
          inputJsonSchema,
          readOnly: readOnlyClaim,
          async run(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
            if (closed) {
              return { text: 'Error: connector session is closed', isError: true };
            }
            if (ctx.signal.aborted) {
              return { text: 'Error: the run was stopped before the connector tool was called', isError: true };
            }
            if (input === null || typeof input !== 'object' || Array.isArray(input)) {
              return { text: 'Error: connector tool arguments must be an object', isError: true };
            }

            let permission: ConnectorPermission;
            try {
              permission = await options.connectors.getToolPermission(userId, connector.id, rawName);
            } catch {
              return { text: 'Error: connector tool permission could not be checked', isError: true };
            }
            if (permission !== 'ask' && permission !== 'always_allow') {
              return { text: 'Error: connector tool permission is invalid', isError: true };
            }

            const scheduled = options.scheduled === true || ctx.scheduled === true;
            if (scheduled && permission !== 'always_allow') {
              return {
                text: `Error: "${rawName}" on connector "${connector.name}" is not available in scheduled runs unless it is always allowed`,
                isError: true,
              };
            }

            if (permission !== 'always_allow') {
              let approved = false;
              try {
                approved = await options.approve(
                  buildConnectorApprovalRequest({
                    connectorName: connector.name,
                    toolName: rawName,
                    args: input,
                    readOnlyHint: readOnlyClaim,
                  }),
                );
              } catch {
                return { text: 'Error: approval failed; connector tool was not called', isError: true };
              }
              if (approved !== true) {
                return { text: 'Error: connector tool call was not approved', isError: true };
              }
            }

            let rawResult: unknown;
            try {
              rawResult = await client.callTool(
                { name: rawName, arguments: input },
                undefined,
                {
                  timeout: timeoutMs,
                  signal: ctx.signal,
                },
              );
            } catch (error) {
              return {
                text: `Error: connector tool call failed: ${errorText(error)}`,
                isError: true,
              };
            }

            const formatted = formatToolResult(rawResult);
            return {
              text: truncateUtf8(formatted.text, maxToolResultBytes),
              ...(formatted.isError ? { isError: true } : {}),
            };
          },
        };
        tools.push(toolDef);
      }
    }
  } catch (error) {
    await close();
    throw error;
  }

  if (omittedForLimit > 0) {
    addNotice(`Connector tools were limited to ${maxTools}; ${omittedForLimit} more were omitted.`);
  }

  return { tools, notices, close };
}
