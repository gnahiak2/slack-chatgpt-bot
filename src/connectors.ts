import { createHash, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { z } from 'zod';
import type { ApprovalRequest } from './contracts';
import type { EncryptionKey } from './crypto';
import { JsonStore, SealedJsonStore } from './store';

export const MAX_CONNECTOR_NAME_LENGTH = 80;
export const MAX_CONNECTOR_HEADERS = 16;
export const MAX_HEADER_NAME_LENGTH = 128;
export const MAX_HEADER_VALUE_LENGTH = 2048;
export const CONNECTOR_SECRET_MASK = '••••••••';

export type ConnectorErrorCode =
  | 'invalid_url'
  | 'invalid_header'
  | 'invalid_request'
  | 'dns_failure'
  | 'blocked_address'
  | 'not_found'
  | 'redirect_blocked'
  | 'upstream_failure';

export class ConnectorError extends Error {
  readonly code: ConnectorErrorCode;

  constructor(code: ConnectorErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ConnectorError';
    this.code = code;
  }
}

export type DnsAddress = {
  address: string;
  family: number;
};

export type DnsResolver = (hostname: string) => Promise<readonly DnsAddress[]>;

const systemDns: DnsResolver = async (hostname) => {
  const results = await lookup(hostname, { all: true, verbatim: true });
  return results.map(({ address, family }) => ({ address, family }));
};

export type PinnedAddress = {
  address: string;
  family: 4 | 6;
};

type ParsedIp = {
  family: 4 | 6;
  bytes: Uint8Array;
};

function parseIpv4Bytes(text: string): Uint8Array | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const bytes = new Uint8Array(4);
  for (let index = 0; index < 4; index += 1) {
    const part = parts[index]!;
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    bytes[index] = value;
  }
  return bytes;
}

function parseIpv6Bytes(input: string): Uint8Array | null {
  if (input.length === 0 || input.includes('%')) return null;
  let text = input;
  if (text.includes('.')) {
    const lastColon = text.lastIndexOf(':');
    if (lastColon < 0) return null;
    const v4 = parseIpv4Bytes(text.slice(lastColon + 1));
    if (!v4) return null;
    const high = (((v4[0]! << 8) | v4[1]!) >>> 0).toString(16);
    const low = (((v4[2]! << 8) | v4[3]!) >>> 0).toString(16);
    text = `${text.slice(0, lastColon)}:${high}:${low}`;
  }

  const firstDouble = text.indexOf('::');
  if (firstDouble !== -1 && text.indexOf('::', firstDouble + 2) !== -1) return null;

  let groups: string[];
  if (firstDouble !== -1) {
    const left = text.slice(0, firstDouble);
    const right = text.slice(firstDouble + 2);
    const leftGroups = left === '' ? [] : left.split(':');
    const rightGroups = right === '' ? [] : right.split(':');
    if (leftGroups.includes('') || rightGroups.includes('')) return null;
    const missing = 8 - leftGroups.length - rightGroups.length;
    if (missing < 1) return null;
    groups = [...leftGroups, ...Array.from({ length: missing }, () => '0'), ...rightGroups];
  } else {
    groups = text.split(':');
    if (groups.length !== 8) return null;
  }
  if (groups.length !== 8) return null;

  const bytes = new Uint8Array(16);
  for (let index = 0; index < 8; index += 1) {
    const group = groups[index]!;
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    const value = parseInt(group, 16);
    bytes[index * 2] = (value >>> 8) & 0xff;
    bytes[index * 2 + 1] = value & 0xff;
  }
  return bytes;
}

function parseIpAddress(input: string): ParsedIp | null {
  const v4 = parseIpv4Bytes(input);
  if (v4) return { family: 4, bytes: v4 };
  if (input.includes(':')) {
    const v6 = parseIpv6Bytes(input);
    if (v6) return { family: 6, bytes: v6 };
  }
  return null;
}

function isBlockedIpv4(bytes: Uint8Array): boolean {
  const a = bytes[0]!;
  const b = bytes[1]!;
  const c = bytes[2]!;
  const d = bytes[3]!;

  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT (incl. 100.100.100.200)
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local (incl. 169.254.169.254)
  if (a === 168 && b === 63 && c === 129 && d === 16) return true; // 168.63.129.16 metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (incl. 192.0.0.192)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 documentation
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 6to4 relay
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 documentation
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 documentation
  if (a >= 224) return true; // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved/broadcast
  return false;
}

function isBlockedIpv6(bytes: Uint8Array): boolean {
  const b0 = bytes[0]!;
  const b1 = bytes[1]!;
  const b2 = bytes[2]!;
  const b3 = bytes[3]!;

  // ::/96 covers unspecified, loopback, and IPv4-compatible addresses.
  if (bytes.slice(0, 12).every((byte) => byte === 0)) return true;
  // ::ffff:0:0/96 IPv4-mapped addresses, including public mapped addresses.
  if (
    bytes.slice(0, 10).every((byte) => byte === 0) &&
    bytes[10] === 0xff &&
    bytes[11] === 0xff
  ) {
    return true;
  }
  // ::ffff:0:0:0/96 IPv4-translatable addresses.
  if (
    bytes.slice(0, 8).every((byte) => byte === 0) &&
    bytes[8] === 0xff &&
    bytes[9] === 0xff
  ) {
    return true;
  }
  if ((b0 & 0xfe) === 0xfc) return true; // fc00::/7 unique local
  if (b0 === 0xfe && (b1 & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (b0 === 0xfe && (b1 & 0xc0) === 0xc0) return true; // fec0::/10 site-local
  if (b0 === 0xff) return true; // ff00::/8 multicast
  if (b0 === 0x20 && b1 === 0x01 && b2 <= 0x01) return true; // 2001::/23 IETF/Teredo/ORCHID/benchmarking
  if (b0 === 0x20 && b1 === 0x01 && b2 === 0x0d && b3 === 0xb8) return true; // 2001:db8::/32 documentation
  if (b0 === 0x20 && b1 === 0x02) return true; // 2002::/16 6to4
  if (b0 === 0x3f && b1 === 0xff && (b2 & 0xf0) === 0x00) return true; // 3fff::/20 documentation
  if (b0 === 0x00 && b1 === 0x64 && b2 === 0xff && b3 === 0x9b) return true; // 64:ff9b::/96 NAT64
  if (b0 === 0x01 && b1 === 0x00 && bytes.slice(2, 8).every((byte) => byte === 0)) return true; // 100::/64 discard
  if (b0 === 0x5f && b1 === 0x00) return true; // 5f00::/16 SRv6
  return false;
}

function isBlockedParsedIp(parsed: ParsedIp): boolean {
  return parsed.family === 4 ? isBlockedIpv4(parsed.bytes) : isBlockedIpv6(parsed.bytes);
}

/** Fails closed: malformed addresses count as blocked. */
export function isBlockedAddress(address: string): boolean {
  const parsed = parseIpAddress(address);
  return parsed === null || isBlockedParsedIp(parsed);
}

export function assertAllowedAddress(address: string): PinnedAddress {
  const parsed = parseIpAddress(address);
  if (!parsed) {
    throw new ConnectorError('blocked_address', 'Address is not a valid IP address');
  }
  if (isBlockedParsedIp(parsed)) {
    throw new ConnectorError('blocked_address', `Address is not allowed: ${address}`);
  }
  return { address, family: parsed.family };
}

function normalizeHostname(hostname: string): string {
  let host = hostname.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  while (host.endsWith('.')) host = host.slice(0, -1);
  return host;
}

function isLocalhostHost(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost');
}

/**
 * Synchronous URL validation: HTTPS only, no userinfo, no blocked literal IPs
 * and no localhost. Hostname resolution is validated by `validateConnectorUrl`.
 */
export function parseConnectorUrl(raw: string): URL {
  if (typeof raw !== 'string') {
    throw new ConnectorError('invalid_url', 'Connector URL must be a string');
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new ConnectorError('invalid_url', 'Connector URL is required');
  }
  if (trimmed.length > 2048) {
    throw new ConnectorError('invalid_url', 'Connector URL is too long');
  }
  if (/[\u0000-\u001f\u007f\\]/.test(trimmed)) {
    throw new ConnectorError('invalid_url', 'Connector URL contains invalid characters');
  }
  if (!/^https:\/\//i.test(trimmed)) {
    throw new ConnectorError('invalid_url', 'Connector URL must start with https://');
  }
  const authority = trimmed.slice('https://'.length).split(/[/?#]/, 1)[0] ?? '';
  if (authority.length === 0) {
    throw new ConnectorError('invalid_url', 'Connector URL must include a host');
  }
  if (authority.includes('@')) {
    throw new ConnectorError('invalid_url', 'Connector URL must not include user info');
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch (error) {
    throw new ConnectorError('invalid_url', 'Connector URL is not valid', { cause: error });
  }
  if (url.protocol !== 'https:') {
    throw new ConnectorError('invalid_url', 'Connector URL must use https');
  }
  if (url.username !== '' || url.password !== '') {
    throw new ConnectorError('invalid_url', 'Connector URL must not include user info');
  }
  if (url.hostname === '') {
    throw new ConnectorError('invalid_url', 'Connector URL must include a host');
  }
  url.hash = '';

  const host = normalizeHostname(url.hostname);
  if (host.length === 0) {
    throw new ConnectorError('invalid_url', 'Connector URL must include a host');
  }
  if (isLocalhostHost(host)) {
    throw new ConnectorError('blocked_address', 'Localhost connector URLs are not allowed');
  }
  const literal = parseIpAddress(host);
  if (literal) {
    if (isBlockedParsedIp(literal)) {
      throw new ConnectorError('blocked_address', `Connector URL address is not allowed: ${host}`);
    }
    return url;
  }
  if (host.includes(':') || host.includes('[') || host.includes(']')) {
    throw new ConnectorError('invalid_url', 'Connector URL host is not valid');
  }
  return url;
}

export type ValidatedConnectorUrl = {
  url: URL;
  addresses: PinnedAddress[];
};

/**
 * Validate URL syntax and resolve it through `dns` (injectable for tests).
 * Every returned address must be public; a mixed answer fails closed.
 */
export async function validateConnectorUrl(
  raw: string,
  options: { dns?: DnsResolver } = {},
): Promise<ValidatedConnectorUrl> {
  const url = parseConnectorUrl(raw);
  const host = normalizeHostname(url.hostname);
  const literal = parseIpAddress(host);
  if (literal) {
    return { url, addresses: [assertAllowedAddress(host)] };
  }

  const dns = options.dns ?? systemDns;
  let answers: readonly DnsAddress[];
  try {
    answers = await dns(host);
  } catch (error) {
    throw new ConnectorError('dns_failure', `Could not resolve ${host}`, { cause: error });
  }
  if (!Array.isArray(answers) || answers.length === 0) {
    throw new ConnectorError('dns_failure', `No addresses were resolved for ${host}`);
  }
  const addresses: PinnedAddress[] = [];
  for (const answer of answers) {
    if (!answer || typeof answer.address !== 'string') {
      throw new ConnectorError('dns_failure', `Invalid DNS answer for ${host}`);
    }
    addresses.push(assertAllowedAddress(answer.address));
  }
  return { url, addresses };
}

const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const PROTECTED_HEADER_NAMES = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'upgrade',
  'keep-alive',
  'te',
  'trailer',
  'expect',
  'proxy-authorization',
  'proxy-authenticate',
  'proxy-connection',
]);

function isHeaderNameToken(name: string): boolean {
  return name.length > 0 && HEADER_NAME_PATTERN.test(name);
}

export function validateHeaderName(name: string): void {
  if (typeof name !== 'string' || name.length === 0) {
    throw new ConnectorError('invalid_header', 'Header name is required');
  }
  if (name.length > MAX_HEADER_NAME_LENGTH) {
    throw new ConnectorError('invalid_header', 'Header name is too long');
  }
  if (!isHeaderNameToken(name)) {
    throw new ConnectorError('invalid_header', 'Header name contains invalid characters');
  }
  if (PROTECTED_HEADER_NAMES.has(name.toLowerCase())) {
    throw new ConnectorError(
      'invalid_header',
      `Header "${name}" is managed by the connector proxy and cannot be set`,
    );
  }
}

export function validateHeaderValue(value: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ConnectorError('invalid_header', 'Header value is required');
  }
  if (value.length > MAX_HEADER_VALUE_LENGTH) {
    throw new ConnectorError('invalid_header', 'Header value is too long');
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new ConnectorError('invalid_header', 'Header value contains control characters');
  }
  if (value.trim() !== value) {
    throw new ConnectorError(
      'invalid_header',
      'Header value must not start or end with whitespace',
    );
  }
}

export function validateHeaders(headers: Record<string, string>): Record<string, string> {
  if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) {
    throw new ConnectorError('invalid_header', 'Headers must be an object');
  }
  const entries = Object.entries(headers);
  if (entries.length > MAX_CONNECTOR_HEADERS) {
    throw new ConnectorError('invalid_header', 'Too many headers');
  }
  const seen = new Set<string>();
  const result: Record<string, string> = {};
  for (const [name, value] of entries) {
    validateHeaderName(name);
    if (typeof value !== 'string') {
      throw new ConnectorError('invalid_header', 'Header values must be strings');
    }
    validateHeaderValue(value);
    const lower = name.toLowerCase();
    if (seen.has(lower)) {
      throw new ConnectorError('invalid_header', `Duplicate header "${name}"`);
    }
    seen.add(lower);
    result[name] = value;
  }
  return result;
}

export function validateConnectorName(raw: string): string {
  if (typeof raw !== 'string') {
    throw new ConnectorError('invalid_request', 'Connector name is required');
  }
  const name = raw.trim();
  if (name.length === 0) {
    throw new ConnectorError('invalid_request', 'Connector name is required');
  }
  if (name.length > MAX_CONNECTOR_NAME_LENGTH) {
    throw new ConnectorError('invalid_request', 'Connector name is too long');
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw new ConnectorError('invalid_request', 'Connector name contains control characters');
  }
  return name;
}

export type ConnectorHeaderUpdate = {
  /** Header values to set or replace (existing names match case-insensitively). */
  set: Record<string, string>;
  /** Existing header names whose stored values are retained unchanged. */
  keep: readonly string[];
};

export function mergeConnectorHeaders(
  existing: Record<string, string>,
  update: ConnectorHeaderUpdate,
): Record<string, string> {
  if (!update || typeof update !== 'object' || Array.isArray(update)) {
    throw new ConnectorError('invalid_header', 'Invalid header update');
  }
  const existingByLower = new Map<string, string>();
  for (const name of Object.keys(existing)) {
    existingByLower.set(name.toLowerCase(), name);
  }
  const result: Record<string, string> = {};
  const seen = new Set<string>();

  if (!Array.isArray(update.keep)) {
    throw new ConnectorError('invalid_header', 'Invalid header update');
  }
  for (const requestedName of update.keep) {
    if (typeof requestedName !== 'string') {
      throw new ConnectorError('invalid_header', 'Invalid header update');
    }
    const lower = requestedName.toLowerCase();
    const original = existingByLower.get(lower);
    if (!original) {
      throw new ConnectorError('invalid_header', `Unknown existing header "${requestedName}"`);
    }
    if (seen.has(lower)) {
      throw new ConnectorError('invalid_header', `Duplicate header "${requestedName}"`);
    }
    seen.add(lower);
    result[original] = existing[original]!;
  }

  if (update.set === null || typeof update.set !== 'object' || Array.isArray(update.set)) {
    throw new ConnectorError('invalid_header', 'Invalid header update');
  }
  for (const [name, value] of Object.entries(update.set)) {
    validateHeaderName(name);
    if (typeof value !== 'string') {
      throw new ConnectorError('invalid_header', 'Header values must be strings');
    }
    validateHeaderValue(value);
    const lower = name.toLowerCase();
    if (seen.has(lower)) {
      throw new ConnectorError('invalid_header', `Duplicate header "${name}"`);
    }
    seen.add(lower);
    result[name] = value;
  }

  return validateHeaders(result);
}

export function maskConnectorHeaders(headers: Record<string, string>): Record<string, string> {
  const masked: Record<string, string> = {};
  for (const name of Object.keys(headers)) masked[name] = CONNECTOR_SECRET_MASK;
  return masked;
}

const connectorRecordSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  name: z.string().min(1),
  url: z.string().min(1),
  headers: z.record(z.string(), z.string()),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export type ConnectorRecord = z.infer<typeof connectorRecordSchema>;

export type ConnectorSummary = {
  id: string;
  userId: string;
  name: string;
  url: string;
  headerNames: string[];
  createdAt: number;
  updatedAt: number;
};

export function toConnectorSummary(record: ConnectorRecord): ConnectorSummary {
  return {
    id: record.id,
    userId: record.userId,
    name: record.name,
    url: record.url,
    headerNames: Object.keys(record.headers),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export type ConnectorStoreOptions = {
  filePath: string;
  keys: readonly EncryptionKey[];
  name?: string;
};

export interface ConnectorStore {
  list(userId: string): Promise<ConnectorRecord[]>;
  get(userId: string, id: string): Promise<ConnectorRecord | undefined>;
  put(record: ConnectorRecord): Promise<void>;
  delete(userId: string, id: string): Promise<boolean>;
}

function connectorStoreKey(userId: string, id: string): string {
  return JSON.stringify([userId, id]);
}

/**
 * Sealed connector store: every record, including the URL and secret headers,
 * is encrypted with the supplied keys.
 */
export function createConnectorStore(options: ConnectorStoreOptions): ConnectorStore {
  const store = new SealedJsonStore<ConnectorRecord>({
    name: options.name ?? 'connectors',
    filePath: options.filePath,
    keys: options.keys,
    schema: connectorRecordSchema,
  });

  return {
    async list(userId) {
      if (userId.length === 0) return [];
      return Object.values(store.snapshot())
        .filter((record) => record.userId === userId)
        .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
    },
    async get(userId, id) {
      if (userId.length === 0 || id.length === 0) return undefined;
      const record = store.get(connectorStoreKey(userId, id));
      if (!record || record.userId !== userId || record.id !== id) return undefined;
      return record;
    },
    async put(record) {
      await store.set(connectorStoreKey(record.userId, record.id), record);
    },
    async delete(userId, id) {
      if (userId.length === 0 || id.length === 0) return false;
      return store.delete(connectorStoreKey(userId, id));
    },
  };
}

export type ConnectorPermission = 'ask' | 'always_allow';

export type ConnectorPermissionBinding = {
  userId: string;
  connectorId: string;
  url: string;
  toolName: string;
};

export interface ConnectorPermissionStore {
  get(binding: ConnectorPermissionBinding): Promise<ConnectorPermission>;
  set(binding: ConnectorPermissionBinding, permission: ConnectorPermission): Promise<void>;
  resetConnector(userId: string, connectorId: string): Promise<void>;
}

const permissionRecordSchema = z.object({
  userId: z.string().min(1),
  connectorId: z.string().min(1),
  url: z.string().min(1),
  toolName: z.string().min(1),
  permission: z.enum(['ask', 'always_allow']),
});

type PermissionRecord = z.infer<typeof permissionRecordSchema>;

function permissionKey(binding: ConnectorPermissionBinding): string {
  return createHash('sha256')
    .update(JSON.stringify([binding.userId, binding.connectorId, binding.url, binding.toolName]))
    .digest('hex');
}

export type ConnectorPermissionStoreOptions = {
  filePath: string;
  name?: string;
};

/**
 * Per-tool permissions bound to user + connector id + URL + tool name.
 * A connector URL change simply stops matching the old binding and the service
 * also clears the connector's entries explicitly.
 */
export function createConnectorPermissionStore(
  options: ConnectorPermissionStoreOptions,
): ConnectorPermissionStore {
  const store = new JsonStore<PermissionRecord>({
    name: options.name ?? 'connector-permissions',
    filePath: options.filePath,
    schema: permissionRecordSchema,
  });

  return {
    async get(binding) {
      const key = permissionKey(binding);
      const record = store.get(key);
      if (!record) return 'ask';
      if (
        record.userId !== binding.userId ||
        record.connectorId !== binding.connectorId ||
        record.url !== binding.url ||
        record.toolName !== binding.toolName
      ) {
        return 'ask';
      }
      return record.permission;
    },
    async set(binding, permission) {
      if (permission !== 'ask' && permission !== 'always_allow') {
        throw new ConnectorError('invalid_request', 'Invalid permission value');
      }
      const key = permissionKey(binding);
      if (permission === 'ask') {
        await store.delete(key);
        return;
      }
      await store.set(key, {
        userId: binding.userId,
        connectorId: binding.connectorId,
        url: binding.url,
        toolName: binding.toolName,
        permission,
      });
    },
    async resetConnector(userId, connectorId) {
      await store.mutate((records) => {
        for (const [key, record] of Object.entries(records)) {
          if (record.userId === userId && record.connectorId === connectorId) {
            delete records[key];
          }
        }
      });
    },
  };
}

export type PinnedFetchRequest = {
  url: URL;
  address: PinnedAddress;
  method: string;
  headers: Record<string, string>;
  body: Uint8Array | undefined;
  signal: AbortSignal | undefined;
  maxResponseBytes: number;
};

export type PinnedFetchResponse = {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
};

export type PinnedFetch = (request: PinnedFetchRequest) => Promise<PinnedFetchResponse>;

type HttpsRequestFn = (
  options: RequestOptions,
  callback: (response: IncomingMessage) => void,
) => ClientRequest;

function responseTooLarge(maxResponseBytes: number): ConnectorError {
  return new ConnectorError(
    'upstream_failure',
    `Connector response exceeded the ${maxResponseBytes}-byte limit`,
  );
}

export function createPinnedFetch(requestImpl: HttpsRequestFn): PinnedFetch {
  return async ({ url, address, method, headers, body, signal, maxResponseBytes }) => {
  const host = normalizeHostname(url.hostname);
  const isIpLiteral = parseIpAddress(host) !== null;
  const lookupFn = ((
    _hostname: string,
    options: { all?: boolean } | number | undefined,
    callback: (...args: unknown[]) => void,
  ) => {
    if (options !== null && typeof options === 'object' && options.all === true) {
      (callback as (error: null, addresses: PinnedAddress[]) => void)(null, [
        { address: address.address, family: address.family },
      ]);
    } else {
      (callback as (error: null, pinned: string, family: number) => void)(
        null,
        address.address,
        address.family,
      );
    }
  }) as unknown as NonNullable<RequestOptions['lookup']>;

  const { promise, resolve, reject } = Promise.withResolvers<PinnedFetchResponse>();
  if (signal?.aborted) {
    reject(new ConnectorError('upstream_failure', 'Request was aborted'));
    return promise;
  }
  let settled = false;
  let outgoing: ClientRequest | undefined;
  const fail = (error: ConnectorError): void => {
    if (settled) return;
    settled = true;
    reject(error);
  };
  const destroyAtCap = (response?: IncomingMessage): void => {
    response?.destroy();
    outgoing?.destroy();
    fail(responseTooLarge(maxResponseBytes));
  };
  const requestOptions: RequestOptions = {
    protocol: 'https:',
    hostname: host,
    port: url.port ? Number(url.port) : 443,
    path: `${url.pathname}${url.search}`,
    method,
    headers,
    lookup: lookupFn,
    // One connection per forward so the pinned lookup cannot be bypassed by a pooled socket.
    agent: false,
    ...(isIpLiteral ? {} : { servername: host }),
  };
  if (signal) requestOptions.signal = signal;

  outgoing = requestImpl(requestOptions, (response) => {
    const declaredHeader = response.headers['content-length'];
    const declared = Array.isArray(declaredHeader) ? declaredHeader[0] : declaredHeader;
    if (declared !== undefined) {
      const trimmed = declared.trim();
      if (/^\d+$/.test(trimmed) && Number(trimmed) > maxResponseBytes) {
        destroyAtCap(response);
        return;
      }
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    response.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      totalBytes += buffer.byteLength;
      if (totalBytes > maxResponseBytes) {
        chunks.length = 0;
        destroyAtCap(response);
        return;
      }
      chunks.push(buffer);
    });
    response.on('error', (error) => {
      fail(new ConnectorError('upstream_failure', 'Upstream response failed', { cause: error }));
    });
    response.on('end', () => {
      if (settled) return;
      settled = true;
      const responseHeaders: Record<string, string> = {};
      for (const [name, value] of Object.entries(response.headers)) {
        if (value === undefined) continue;
        responseHeaders[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
      }
      resolve({
        status: response.statusCode ?? 0,
        headers: responseHeaders,
        body: new Uint8Array(Buffer.concat(chunks)),
      });
    });
  });
  outgoing.on('error', (error) => {
    fail(new ConnectorError('upstream_failure', 'Upstream request failed', { cause: error }));
  });
  if (body && body.length > 0) outgoing.write(body);
  outgoing.end();
  return promise;
  };
}

const defaultPinnedFetch: PinnedFetch = createPinnedFetch((options, callback) =>
  httpsRequest(options, callback),
);

export type ConnectorForwardRequest = {
  userId: string;
  connectorId: string;
  method: string;
  /** Maximum response body size in bytes; enforced before following redirects. */
  maxResponseBytes?: number;
  /**
   * Path and query on the connector's origin. Omit to use the stored connector
   * URL's path and query unchanged.
   */
  path?: string;
  headers?: Record<string, string>;
  body?: Uint8Array;
  signal?: AbortSignal;
};

export type ConnectorForwardResponse = {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
};

export type ConnectorDraft = {
  name: string;
  url: string;
  headers?: Record<string, string>;
};

export type ConnectorUpdate = {
  name: string;
  url: string;
  headers: ConnectorHeaderUpdate;
};

export type ConnectorServiceOptions = {
  store: ConnectorStore;
  permissions: ConnectorPermissionStore;
  now: () => number;
  dns?: DnsResolver;
  fetch?: PinnedFetch;
  newId?: () => string;
  maxRedirects?: number;
};

export interface ConnectorService {
  list(userId: string): Promise<ConnectorSummary[]>;
  get(userId: string, id: string): Promise<ConnectorSummary | undefined>;
  addConnector(userId: string, draft: ConnectorDraft): Promise<ConnectorSummary>;
  updateConnector(userId: string, id: string, update: ConnectorUpdate): Promise<ConnectorSummary>;
  removeConnector(userId: string, id: string): Promise<boolean>;
  getToolPermission(
    userId: string,
    connectorId: string,
    toolName: string,
  ): Promise<ConnectorPermission>;
  setToolPermission(
    userId: string,
    connectorId: string,
    toolName: string,
    permission: ConnectorPermission,
  ): Promise<void>;
  requiresApproval(
    userId: string,
    connectorId: string,
    toolName: string,
    toolClaim?: { readOnlyHint?: unknown },
  ): Promise<boolean>;
  forward(request: ConnectorForwardRequest): Promise<ConnectorForwardResponse>;
}

function validateToolName(toolName: string): string {
  if (typeof toolName !== 'string' || toolName.trim().length === 0) {
    throw new ConnectorError('invalid_request', 'Tool name is required');
  }
  if (toolName.length > 512 || /[\u0000-\u001f\u007f]/.test(toolName)) {
    throw new ConnectorError('invalid_request', 'Invalid tool name');
  }
  return toolName;
}

function normalizeMethod(method: string): string {
  if (typeof method !== 'string') {
    throw new ConnectorError('invalid_request', 'HTTP method is required');
  }
  const upper = method.trim().toUpperCase();
  if (!/^[A-Z]{1,16}$/.test(upper)) {
    throw new ConnectorError('invalid_request', 'Invalid HTTP method');
  }
  return upper;
}

function buildTargetUrl(base: URL, path: string | undefined): URL {
  if (path === undefined) return new URL(base.href);
  if (typeof path !== 'string' || path.length === 0 || path.length > 4096) {
    throw new ConnectorError('invalid_request', 'Invalid request path');
  }
  if (!path.startsWith('/') || path.startsWith('//')) {
    throw new ConnectorError('invalid_request', 'Request path must stay on the connector origin');
  }
  if (/[\\\u0000-\u001f\u007f]/.test(path)) {
    throw new ConnectorError('invalid_request', 'Request path contains invalid characters');
  }
  let target: URL;
  try {
    target = new URL(path, base.origin);
  } catch (error) {
    throw new ConnectorError('invalid_request', 'Invalid request path', { cause: error });
  }
  if (target.origin !== base.origin || target.protocol !== 'https:') {
    throw new ConnectorError('invalid_request', 'Request path must stay on the connector origin');
  }
  target.hash = '';
  return target;
}

function buildOutgoingHeaders(
  callerHeaders: Record<string, string> | undefined,
  connectorHeaders: Record<string, string>,
): Record<string, string> {
  const merged = new Map<string, { name: string; value: string }>();
  if (callerHeaders !== undefined) {
    if (callerHeaders === null || typeof callerHeaders !== 'object' || Array.isArray(callerHeaders)) {
      throw new ConnectorError('invalid_header', 'Request headers must be an object');
    }
    for (const [name, value] of Object.entries(callerHeaders)) {
      if (!isHeaderNameToken(name) || name.length > MAX_HEADER_NAME_LENGTH) {
        throw new ConnectorError('invalid_header', 'Request header name is invalid');
      }
      if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) {
        throw new ConnectorError('invalid_header', 'Request header value is invalid');
      }
      const lower = name.toLowerCase();
      if (PROTECTED_HEADER_NAMES.has(lower)) continue;
      merged.set(lower, { name, value });
    }
  }

  const secretHeaders = validateHeaders(connectorHeaders);
  for (const [name, value] of Object.entries(secretHeaders)) {
    // The forwarder owns connector secret headers and always overrides caller values.
    merged.set(name.toLowerCase(), { name, value });
  }

  const result: Record<string, string> = {};
  for (const { name, value } of merged.values()) result[name] = value;
  return result;
}

function getResponseHeader(headers: Record<string, string>, wanted: string): string | undefined {
  const lower = wanted.toLowerCase();
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === lower) return value;
  }
  return undefined;
}

function stripBodyHeaders(headers: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower === 'content-type' || lower === 'content-length' || lower === 'content-encoding') {
      continue;
    }
    result[name] = value;
  }
  return result;
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/** `readOnlyHint` is a server-supplied claim, never an authorization decision. */
export function normalizeToolReadOnlyClaim(value: unknown): boolean | undefined {
  return value === true ? true : undefined;
}

export function buildConnectorApprovalRequest(input: {
  connectorName: string;
  toolName: string;
  args: unknown;
  readOnlyHint?: unknown;
}): ApprovalRequest {
  const readOnlyHint = normalizeToolReadOnlyClaim(input.readOnlyHint);
  return {
    title: `Run ${input.toolName} on ${input.connectorName}`,
    server: input.connectorName,
    tool: input.toolName,
    args: input.args,
    ...(readOnlyHint === undefined ? {} : { readOnlyHint }),
  };
}

export function createConnectorService(options: ConnectorServiceOptions): ConnectorService {
  const { store, permissions, now } = options;
  const dns = options.dns ?? systemDns;
  const pinnedFetch = options.fetch ?? defaultPinnedFetch;
  const newId = options.newId ?? randomUUID;
  const maxRedirects = options.maxRedirects ?? 5;
  if (!Number.isInteger(maxRedirects) || maxRedirects < 0 || maxRedirects > 20) {
    throw new ConnectorError('invalid_request', 'Invalid redirect limit');
  }

  async function loadOwnedRecord(userId: string, id: string): Promise<ConnectorRecord> {
    if (typeof userId !== 'string' || userId.length === 0) {
      throw new ConnectorError('not_found', 'Connector not found');
    }
    if (typeof id !== 'string' || id.length === 0) {
      throw new ConnectorError('not_found', 'Connector not found');
    }
    const record = await store.get(userId, id);
    if (!record || record.userId !== userId || record.id !== id) {
      throw new ConnectorError('not_found', 'Connector not found');
    }
    return record;
  }

  async function serviceGet(userId: string, id: string): Promise<ConnectorSummary | undefined> {
    if (!userId || !id) return undefined;
    const record = await store.get(userId, id);
    if (!record || record.userId !== userId || record.id !== id) return undefined;
    return toConnectorSummary(record);
  }

  async function serviceList(userId: string): Promise<ConnectorSummary[]> {
    if (!userId) return [];
    const records = await store.list(userId);
    return records.filter((record) => record.userId === userId).map(toConnectorSummary);
  }

  async function serviceAdd(userId: string, draft: ConnectorDraft): Promise<ConnectorSummary> {
    if (!userId) throw new ConnectorError('not_found', 'User is required');
    const name = validateConnectorName(draft.name);
    const headers = validateHeaders(draft.headers ?? {});
    const validated = await validateConnectorUrl(draft.url, { dns });
    const id = newId();
    if (typeof id !== 'string' || id.length === 0 || id.length > 128 || /[\u0000-\u001f\u007f]/.test(id)) {
      throw new ConnectorError('invalid_request', 'Invalid connector id');
    }
    if (await store.get(userId, id)) {
      throw new ConnectorError('invalid_request', 'Connector id collision');
    }
    const timestamp = now();
    const record: ConnectorRecord = {
      id,
      userId,
      name,
      url: validated.url.href,
      headers,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    await store.put(record);
    return toConnectorSummary(record);
  }

  async function serviceUpdate(
    userId: string,
    id: string,
    update: ConnectorUpdate,
  ): Promise<ConnectorSummary> {
    const existing = await loadOwnedRecord(userId, id);
    const name = validateConnectorName(update.name);
    const headers = mergeConnectorHeaders(existing.headers, update.headers);
    const validated = await validateConnectorUrl(update.url, { dns });
    const url = validated.url.href;
    if (url !== existing.url) {
      await permissions.resetConnector(userId, id);
    }
    const record: ConnectorRecord = {
      id: existing.id,
      userId: existing.userId,
      name,
      url,
      headers,
      createdAt: existing.createdAt,
      updatedAt: now(),
    };
    await store.put(record);
    return toConnectorSummary(record);
  }

  async function serviceRemove(userId: string, id: string): Promise<boolean> {
    if (!userId || !id) return false;
    const deleted = await store.delete(userId, id);
    if (deleted) await permissions.resetConnector(userId, id);
    return deleted;
  }

  async function getToolPermission(
    userId: string,
    connectorId: string,
    toolName: string,
  ): Promise<ConnectorPermission> {
    const record = await loadOwnedRecord(userId, connectorId);
    const tool = validateToolName(toolName);
    return await permissions.get({
      userId,
      connectorId: record.id,
      url: record.url,
      toolName: tool,
    });
  }

  async function setToolPermission(
    userId: string,
    connectorId: string,
    toolName: string,
    permission: ConnectorPermission,
  ): Promise<void> {
    if (permission !== 'ask' && permission !== 'always_allow') {
      throw new ConnectorError('invalid_request', 'Invalid permission value');
    }
    const record = await loadOwnedRecord(userId, connectorId);
    const tool = validateToolName(toolName);
    await permissions.set(
      { userId, connectorId: record.id, url: record.url, toolName: tool },
      permission,
    );
  }

  async function requiresApproval(
    userId: string,
    connectorId: string,
    toolName: string,
    _toolClaim: { readOnlyHint?: unknown } = {},
  ): Promise<boolean> {
    // readOnlyHint is a server claim only: it never bypasses explicit approval.
    const permission = await getToolPermission(userId, connectorId, toolName);
    return permission !== 'always_allow';
  }

  async function forward(request: ConnectorForwardRequest): Promise<ConnectorForwardResponse> {
    if (!request || typeof request !== 'object') {
      throw new ConnectorError('invalid_request', 'Forward request is required');
    }
    const maxResponseBytes = request.maxResponseBytes ?? 1024 * 1024;
    if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1) {
      throw new ConnectorError('invalid_request', 'Invalid response size limit');
    }
    const method = normalizeMethod(request.method);
    const record = await loadOwnedRecord(request.userId, request.connectorId);

    // Revalidate syntax and every resolved address before every run.
    const validated = await validateConnectorUrl(record.url, { dns });
    const baseUrl = validated.url;
    const pinnedAddress = validated.addresses[0]!;
    let currentUrl = buildTargetUrl(baseUrl, request.path);
    let currentMethod = method;
    let currentBody = request.body;
    if (currentBody !== undefined) {
      if (!(currentBody instanceof Uint8Array)) {
        throw new ConnectorError('invalid_request', 'Request body must be a Uint8Array');
      }
      if (currentMethod === 'GET' || currentMethod === 'HEAD') currentBody = undefined;
    }
    let currentHeaders = buildOutgoingHeaders(request.headers, record.headers);

    for (let hop = 0; ; hop += 1) {
      const response = await pinnedFetch({
        url: currentUrl,
        address: pinnedAddress,
        method: currentMethod,
        headers: currentHeaders,
        body: currentBody,
        signal: request.signal,
        maxResponseBytes,
      });

      const declaredLength = getResponseHeader(response.headers, 'content-length');
      if (declaredLength !== undefined) {
        const trimmed = declaredLength.trim();
        if (/^\d+$/.test(trimmed) && Number(trimmed) > maxResponseBytes) {
          throw responseTooLarge(maxResponseBytes);
        }
      }
      if (response.body.byteLength > maxResponseBytes) {
        throw responseTooLarge(maxResponseBytes);
      }

      if (!isRedirectStatus(response.status)) {
        return {
          status: response.status,
          headers: response.headers,
          body: response.body,
        };
      }

      const location = getResponseHeader(response.headers, 'location');
      if (location === undefined || location.length === 0) {
        return {
          status: response.status,
          headers: response.headers,
          body: response.body,
        };
      }

      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch (error) {
        throw new ConnectorError('redirect_blocked', 'Redirect location is invalid', {
          cause: error,
        });
      }
      nextUrl.hash = '';
      if (nextUrl.protocol !== 'https:' || nextUrl.origin !== baseUrl.origin) {
        throw new ConnectorError('redirect_blocked', 'Refusing redirect to another origin');
      }
      // Re-check userinfo and URL syntax on the redirect target; origin stays pinned.
      const nextParsed = parseConnectorUrl(nextUrl.href);
      if (nextParsed.origin !== baseUrl.origin) {
        throw new ConnectorError('redirect_blocked', 'Refusing redirect to another origin');
      }
      if (hop >= maxRedirects) {
        throw new ConnectorError('redirect_blocked', 'Too many redirects');
      }

      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && currentMethod === 'POST')
      ) {
        currentMethod = currentMethod === 'HEAD' ? 'HEAD' : 'GET';
        currentBody = undefined;
        currentHeaders = stripBodyHeaders(currentHeaders);
      }
      currentUrl = nextParsed;
    }
  }

  return {
    list: serviceList,
    get: serviceGet,
    addConnector: serviceAdd,
    updateConnector: serviceUpdate,
    removeConnector: serviceRemove,
    getToolPermission,
    setToolPermission,
    requiresApproval,
    forward,
  };
}
