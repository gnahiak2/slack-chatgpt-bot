import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, open as openFile, rename, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { z } from 'zod';
import { open as openSealed, seal, type EncryptionKey } from './crypto';

export type JsonStoreOptions<T> = {
  /** Logical store name; bound into associated data for sealed stores. */
  name: string;
  filePath: string;
  schema: z.ZodType<T>;
};

export type SealedJsonStoreOptions<T> = JsonStoreOptions<T> & {
  /** Encryption keys in priority order; the first entry is the active key. */
  keys: readonly EncryptionKey[];
};

export class StoreCorruptionError extends Error {
  constructor(storeName: string, filePath: string, reason: string, cause?: unknown) {
    super(`Store "${storeName}" at ${filePath} could not be loaded: ${reason}`, { cause });
    this.name = 'StoreCorruptionError';
  }
}

type RecordCodec<T> = {
  encode(key: string, value: T): unknown;
  decode(key: string, raw: unknown): T;
};

type BaseOptions<T> = JsonStoreOptions<T> & { codec: RecordCodec<T> };

async function writeFileAtomic(filePath: string, data: string): Promise<void> {
  const directory = dirname(filePath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const tempPath = join(
    directory,
    `.${basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  let handle: FileHandle | undefined;
  try {
    handle = await openFile(tempPath, 'wx', 0o600);
    await handle.chmod(0o600);
    await handle.writeFile(data, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tempPath, filePath);
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Ignore close failures while cleaning up after the original error.
      }
    }
    try {
      await unlink(tempPath);
    } catch {
      // Temp file may already be gone.
    }
    throw error;
  }
  await syncDirectory(directory);
}

async function syncDirectory(directory: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await openFile(directory, 'r');
    await handle.sync();
  } catch {
    // Not every platform/filesystem supports fsync on a directory.
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Best effort cleanup.
      }
    }
  }
}

class StoreBase<T> {
  readonly name: string;
  readonly filePath: string;
  private readonly schema: z.ZodType<T>;
  private readonly codec: RecordCodec<T>;
  private records = new Map<string, T>();
  private tail: Promise<void> = Promise.resolve();

  constructor(options: BaseOptions<T>) {
    this.name = options.name;
    this.filePath = options.filePath;
    this.schema = options.schema;
    this.codec = options.codec;
    this.load();
  }

  private load(): void {
    let text: string;
    try {
      text = readFileSync(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw new StoreCorruptionError(this.name, this.filePath, 'file could not be read', error);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new StoreCorruptionError(this.name, this.filePath, 'invalid JSON', error);
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new StoreCorruptionError(this.name, this.filePath, 'expected a JSON object of records');
    }

    const loaded = new Map<string, T>();
    for (const [key, raw] of Object.entries(parsed as Record<string, unknown>)) {
      try {
        loaded.set(key, this.codec.decode(key, raw));
      } catch (error) {
        throw new StoreCorruptionError(
          this.name,
          this.filePath,
          `record "${key}" is invalid`,
          error,
        );
      }
    }
    this.records = loaded;
  }

  get(key: string): T | undefined {
    const value = this.records.get(key);
    return value === undefined ? undefined : structuredClone(value);
  }

  has(key: string): boolean {
    return this.records.has(key);
  }

  keys(): string[] {
    return [...this.records.keys()];
  }

  snapshot(): Record<string, T> {
    const entries: [string, T][] = [];
    for (const [key, value] of this.records) {
      entries.push([key, structuredClone(value)]);
    }
    return Object.fromEntries(entries);
  }

  set(key: string, value: T): Promise<void> {
    return this.enqueue(async () => {
      const validated = this.schema.parse(value);
      const next = new Map(this.records);
      next.set(key, validated);
      await this.commit(next);
    });
  }

  delete(key: string): Promise<boolean> {
    return this.enqueue(async () => {
      if (!this.records.has(key)) return false;
      const next = new Map(this.records);
      next.delete(key);
      await this.commit(next);
      return true;
    });
  }

  update(key: string, updater: (current: T | undefined) => T | Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      const current = this.get(key);
      const candidate = await updater(current);
      const validated = this.schema.parse(candidate);
      const next = new Map(this.records);
      next.set(key, validated);
      await this.commit(next);
      return structuredClone(validated);
    });
  }

  mutate(mutator: (records: Record<string, T>) => void | Promise<void>): Promise<void> {
    return this.enqueue(async () => {
      const draft = this.snapshot();
      await mutator(draft);
      const next = new Map<string, T>();
      for (const [key, value] of Object.entries(draft)) {
        try {
          next.set(key, this.schema.parse(value));
        } catch (error) {
          throw new Error(`Invalid value for record "${key}"`, { cause: error });
        }
      }
      await this.commit(next);
    });
  }

  private enqueue<R>(operation: () => Promise<R>): Promise<R> {
    const result = this.tail.then(operation, operation);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async commit(next: Map<string, T>): Promise<void> {
    const entries: [string, unknown][] = [];
    for (const [key, value] of next) {
      entries.push([key, this.codec.encode(key, value)]);
    }
    const encoded = Object.fromEntries(entries);
    await writeFileAtomic(this.filePath, `${JSON.stringify(encoded, null, 2)}\n`);
    this.records = next;
  }
}

/**
 * JSON-backed key/value store. Each record is validated with `schema` on load
 * and on write. Mutations are serialized and persisted atomically with mode
 * 0600. A corrupt file makes the constructor throw instead of being overwritten.
 */
export class JsonStore<T> extends StoreBase<T> {
  constructor(options: JsonStoreOptions<T>) {
    const schema = options.schema;
    super({
      ...options,
      codec: {
        encode: (_key, value) => value,
        decode: (_key, raw) => schema.parse(raw),
      },
    });
  }
}

/**
 * Like {@link JsonStore}, but every record is sealed with AES-256-GCM. The
 * associated data binds the store name and record key, so sealed values cannot
 * be swapped between records or stores.
 */
export class SealedJsonStore<T> extends StoreBase<T> {
  constructor(options: SealedJsonStoreOptions<T>) {
    const { name, schema, keys } = options;
    super({
      ...options,
      codec: {
        encode: (key, value) => seal(JSON.stringify(value), JSON.stringify([name, key]), keys),
        decode: (key, raw) => {
          if (typeof raw !== 'string') {
            throw new Error('sealed record is not a string');
          }
          const plaintext = openSealed(raw, JSON.stringify([name, key]), keys);
          return schema.parse(JSON.parse(plaintext));
        },
      },
    });
  }
}
