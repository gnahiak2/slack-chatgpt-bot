import { z } from 'zod';
import type { EncryptionKey } from './crypto';
import { SealedJsonStore } from './store';

/**
 * OpenAI API keys look like `sk-...` (project and service-account keys add
 * further hyphenated prefixes). Keep validation deliberately narrow: ASCII
 * token characters only, bounded length.
 */
const OPENAI_API_KEY_PATTERN = /^sk-[A-Za-z0-9_-]+$/;
const MIN_API_KEY_LENGTH = 8;
const MAX_API_KEY_LENGTH = 512;

export function isValidOpenAiApiKey(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= MIN_API_KEY_LENGTH &&
    value.length <= MAX_API_KEY_LENGTH &&
    OPENAI_API_KEY_PATTERN.test(value)
  );
}

/** Mask a secret, revealing only its last four characters. */
export function maskApiKey(apiKey: string): string {
  return `****${apiKey.slice(-4)}`;
}

/** Secret-valued user credential. Discriminated so new kinds can be added. */
export const StoredCredentialSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('openai_api_key'),
      apiKey: z.string().refine(isValidOpenAiApiKey, {
        message: 'Invalid OpenAI API key format',
      }),
    })
    .strict(),
]);

export type StoredCredential = z.infer<typeof StoredCredentialSchema>;

export type CredentialStatus = {
  kind: StoredCredential['kind'];
  /** Masked form showing only the last four characters of the secret. */
  masked: string;
};

export type CredentialFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type CredentialStoreOptions = {
  filePath: string;
  /** Encryption keys in priority order; the first entry is the active key. */
  keys: readonly EncryptionKey[];
  /** Logical store name used for associated data binding. */
  storeName?: string;
  /** OpenAI API base URL including `/v1`; defaults to https://api.openai.com/v1. */
  baseUrl?: string;
  /** Injected for tests; defaults to the runtime's global fetch. */
  fetch?: CredentialFetch;
  /** Timeout for the live GET /v1/models check. */
  timeoutMs?: number;
};

export type CredentialCheckOptions = {
  signal?: AbortSignal;
};

export type CredentialCheckFailureReason =
  | 'missing'
  | 'invalid_format'
  | 'invalid'
  | 'no_permission'
  | 'rate_limited'
  | 'unreachable'
  | 'upstream_error';

export type CredentialCheckResult =
  | { ok: true; status: number }
  | { ok: false; reason: CredentialCheckFailureReason; status?: number };

export class CredentialFormatError extends Error {
  constructor(message = 'Invalid credential format') {
    super(message);
    this.name = 'CredentialFormatError';
  }
}

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_TIMEOUT_MS = 10_000;
const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function assertUserId(userId: string): void {
  if (typeof userId !== 'string' || !USER_ID_PATTERN.test(userId)) {
    throw new Error('Invalid user id');
  }
}

function normalizeBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid credential check base URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Invalid credential check base URL');
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new Error('Invalid credential check base URL');
  }
  return url.toString().replace(/\/+$/, '');
}

/**
 * Per-user OpenAI API key store backed by a sealed JSON store, plus a live
 * GET /v1/models check through an injected fetch implementation.
 */
export class CredentialStore {
  private readonly store: SealedJsonStore<StoredCredential>;
  private readonly fetchImpl: CredentialFetch;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(options: CredentialStoreOptions) {
    if (typeof options.filePath !== 'string' || options.filePath.length === 0) {
      throw new Error('filePath is required');
    }
    if (!Array.isArray(options.keys) || options.keys.length === 0) {
      throw new Error('At least one encryption key is required');
    }
    this.store = new SealedJsonStore<StoredCredential>({
      name: options.storeName ?? 'credentials',
      filePath: options.filePath,
      schema: StoredCredentialSchema,
      keys: options.keys,
    });
    const fetchOption = options.fetch;
    this.fetchImpl =
      fetchOption ?? ((input, init) => globalThis.fetch(input, init));
    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error('timeoutMs must be positive');
    }
    this.timeoutMs = timeoutMs;
  }

  /** Validate and persist a user's OpenAI API key. */
  async save(userId: string, apiKey: string): Promise<CredentialStatus> {
    assertUserId(userId);
    if (!isValidOpenAiApiKey(apiKey)) {
      throw new CredentialFormatError('Invalid OpenAI API key format');
    }
    const record: StoredCredential = { kind: 'openai_api_key', apiKey };
    await this.store.set(userId, record);
    return { kind: 'openai_api_key', masked: maskApiKey(apiKey) };
  }

  /** Raw stored credential record (contains the secret). */
  get(userId: string): StoredCredential | undefined {
    assertUserId(userId);
    return this.store.get(userId);
  }

  /** Convenience accessor for the user's stored OpenAI API key. */
  getApiKey(userId: string): string | undefined {
    const record = this.get(userId);
    return record?.kind === 'openai_api_key' ? record.apiKey : undefined;
  }

  /** Remove a user's credential. Returns true if one was present. */
  async remove(userId: string): Promise<boolean> {
    assertUserId(userId);
    return this.store.delete(userId);
  }

  /** Non-secret status for display; exposes only the last four characters. */
  status(userId: string): CredentialStatus | undefined {
    const record = this.get(userId);
    if (!record) return undefined;
    switch (record.kind) {
      case 'openai_api_key':
        return { kind: 'openai_api_key', masked: maskApiKey(record.apiKey) };
    }
  }

  /** Live-check the stored key for a user with GET /v1/models. */
  async check(
    userId: string,
    options: CredentialCheckOptions = {},
  ): Promise<CredentialCheckResult> {
    assertUserId(userId);
    const record = this.store.get(userId);
    if (!record) return { ok: false, reason: 'missing' };
    return this.checkApiKey(record.apiKey, options);
  }

  /** Live-check an arbitrary candidate key with GET /v1/models. */
  async checkApiKey(
    apiKey: string,
    options: CredentialCheckOptions = {},
  ): Promise<CredentialCheckResult> {
    if (!isValidOpenAiApiKey(apiKey)) {
      return { ok: false, reason: 'invalid_format' };
    }
    if (options.signal?.aborted) {
      return { ok: false, reason: 'unreachable' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const response = await this.fetchImpl(`${this.baseUrl}/models`, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${apiKey}`,
          accept: 'application/json',
        },
        redirect: 'manual',
        signal: controller.signal,
      });
      const status = response.status;
      try {
        await response.body?.cancel();
      } catch {
        // Discarding the body is best-effort.
      }

      if (status >= 200 && status < 300) return { ok: true, status };
      if (status === 401) return { ok: false, reason: 'invalid', status };
      if (status === 403) return { ok: false, reason: 'no_permission', status };
      if (status === 429) return { ok: false, reason: 'rate_limited', status };
      return { ok: false, reason: 'upstream_error', status };
    } catch {
      return { ok: false, reason: 'unreachable' };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }
  }
}
