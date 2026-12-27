import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { EncryptionKey } from '../src/crypto';
import { JsonStore, SealedJsonStore, StoreCorruptionError } from '../src/store';

const tempDirs: string[] = [];

function tempFile(name = 'store.json'): string {
  const dir = mkdtempSync(join(tmpdir(), 'store-test-'));
  tempDirs.push(dir);
  return join(dir, name);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const counterSchema = z.object({ n: z.number().int() });
type Counter = z.infer<typeof counterSchema>;

const secretSchema = z.object({ secret: z.string() });

describe('JsonStore', () => {
  test('creates, reads, updates, deletes and reloads records', async () => {
    const filePath = tempFile();
    const store = new JsonStore({ name: 'counters', filePath, schema: counterSchema });
    expect(store.get('a')).toBeUndefined();
    expect(store.has('a')).toBe(false);
    expect(store.keys()).toEqual([]);

    await store.set('a', { n: 1 });
    await store.set('b', { n: 2 });
    expect(store.get('a')).toEqual({ n: 1 });
    expect(store.has('a')).toBe(true);
    expect(store.keys().sort()).toEqual(['a', 'b']);
    expect(store.snapshot()).toEqual({ a: { n: 1 }, b: { n: 2 } });

    const updated = await store.update('a', (current) => ({ n: (current?.n ?? 0) + 10 }));
    expect(updated).toEqual({ n: 11 });
    expect(store.get('a')).toEqual({ n: 11 });

    expect(await store.delete('b')).toBe(true);
    expect(await store.delete('b')).toBe(false);
    expect(store.keys()).toEqual(['a']);

    await store.mutate((records) => {
      records.c = { n: 3 };
      delete records.a;
    });
    expect(store.snapshot()).toEqual({ c: { n: 3 } });

    const reloaded = new JsonStore({ name: 'counters', filePath, schema: counterSchema });
    expect(reloaded.snapshot()).toEqual({ c: { n: 3 } });
  });

  test('writes files atomically with mode 0600', async () => {
    const filePath = tempFile();
    const store = new JsonStore({ name: 'counters', filePath, schema: counterSchema });
    await store.set('a', { n: 1 });
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual({ a: { n: 1 } });
  });

  test('serializes concurrent updates without losing writes', async () => {
    const filePath = tempFile();
    const store = new JsonStore({ name: 'counters', filePath, schema: counterSchema });

    await Promise.all(
      Array.from({ length: 25 }, () =>
        store.update('counter', (current) => ({ n: (current?.n ?? 0) + 1 })),
      ),
    );
    await Promise.all(
      Array.from({ length: 10 }, (_, index) => store.set(`key-${index}`, { n: index })),
    );

    expect(store.get('counter')).toEqual({ n: 25 });
    expect(store.keys()).toHaveLength(11);

    const reloaded = new JsonStore({ name: 'counters', filePath, schema: counterSchema });
    expect(reloaded.get('counter')).toEqual({ n: 25 });
    expect(reloaded.keys()).toHaveLength(11);
  });

  test('does not commit in-memory state when validation or the mutator fails', async () => {
    const filePath = tempFile();
    const store = new JsonStore({ name: 'counters', filePath, schema: counterSchema });
    await store.set('a', { n: 1 });

    await expect(store.set('a', { n: 1.5 } as Counter)).rejects.toThrow();
    await expect(store.update('a', () => ({ n: 2.5 } as Counter))).rejects.toThrow();
    await expect(
      store.mutate((records) => {
        records.a = { n: 99 };
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');

    expect(store.get('a')).toEqual({ n: 1 });
    const reloaded = new JsonStore({ name: 'counters', filePath, schema: counterSchema });
    expect(reloaded.get('a')).toEqual({ n: 1 });
  });

  test('returns copies so callers cannot mutate stored state', async () => {
    const filePath = tempFile();
    const store = new JsonStore({ name: 'counters', filePath, schema: counterSchema });
    await store.set('a', { n: 1 });
    const value = store.get('a');
    if (value) value.n = 999;
    const snapshot = store.snapshot();
    snapshot.a!.n = 888;
    expect(store.get('a')).toEqual({ n: 1 });
  });

  test.each([
    ['invalid JSON', '{"a": '],
    ['array root', '[{"n":1}]'],
    ['null root', 'null'],
    ['invalid record', '{"a":{"n":"not-a-number"}}'],
    ['malformed record', '{"a":42}'],
  ])('refuses to start and preserves a corrupt file (%s)', (_label, content) => {
    const filePath = tempFile();
    writeFileSync(filePath, content);
    expect(() => new JsonStore({ name: 'counters', filePath, schema: counterSchema })).toThrow(
      StoreCorruptionError,
    );
    expect(readFileSync(filePath, 'utf8')).toBe(content);
  });

  test('treats an empty file as corrupt rather than overwriting it', () => {
    const filePath = tempFile();
    writeFileSync(filePath, '');
    expect(() => new JsonStore({ name: 'counters', filePath, schema: counterSchema })).toThrow(
      StoreCorruptionError,
    );
    expect(readFileSync(filePath, 'utf8')).toBe('');
  });
});

describe('SealedJsonStore', () => {
  const key1: EncryptionKey = { id: 'k1', key: randomBytes(32) };
  const key2: EncryptionKey = { id: 'k2', key: randomBytes(32) };

  test('roundtrips records without writing plaintext to disk', async () => {
    const filePath = tempFile();
    const store = new SealedJsonStore({
      name: 'secrets',
      filePath,
      schema: secretSchema,
      keys: [key1],
    });
    await store.set('a', { secret: 'super-secret-value' });
    await store.set('b', { secret: 'other-secret-value' });

    const raw = readFileSync(filePath, 'utf8');
    expect(raw).not.toContain('super-secret-value');
    expect(raw).not.toContain('other-secret-value');

    const reloaded = new SealedJsonStore({
      name: 'secrets',
      filePath,
      schema: secretSchema,
      keys: [key1],
    });
    expect(reloaded.get('a')).toEqual({ secret: 'super-secret-value' });
    expect(reloaded.get('b')).toEqual({ secret: 'other-secret-value' });
  });

  test('fails to start with the wrong key and leaves the file intact', async () => {
    const filePath = tempFile();
    const store = new SealedJsonStore({
      name: 'secrets',
      filePath,
      schema: secretSchema,
      keys: [key1],
    });
    await store.set('a', { secret: 'value' });
    const before = readFileSync(filePath, 'utf8');

    expect(
      () =>
        new SealedJsonStore({
          name: 'secrets',
          filePath,
          schema: secretSchema,
          keys: [{ id: 'k1', key: randomBytes(32) }],
        }),
    ).toThrow(StoreCorruptionError);
    expect(
      () =>
        new SealedJsonStore({
          name: 'secrets',
          filePath,
          schema: secretSchema,
          keys: [key2],
        }),
    ).toThrow(StoreCorruptionError);
    expect(readFileSync(filePath, 'utf8')).toBe(before);
  });

  test('detects tampered sealed data', async () => {
    const filePath = tempFile();
    const store = new SealedJsonStore({
      name: 'secrets',
      filePath,
      schema: secretSchema,
      keys: [key1],
    });
    await store.set('a', { secret: 'value' });
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, string>;
    const parts = parsed.a!.split(':');
    const ciphertext = parts[4]!;
    parts[4] = (ciphertext[0] === 'A' ? 'B' : 'A') + ciphertext.slice(1);
    parsed.a = parts.join(':');
    const tampered = JSON.stringify(parsed);
    writeFileSync(filePath, tampered);

    expect(
      () =>
        new SealedJsonStore({
          name: 'secrets',
          filePath,
          schema: secretSchema,
          keys: [key1],
        }),
    ).toThrow(StoreCorruptionError);
    expect(readFileSync(filePath, 'utf8')).toBe(tampered);
  });

  test('detects sealed values swapped between record keys', async () => {
    const filePath = tempFile();
    const store = new SealedJsonStore({
      name: 'secrets',
      filePath,
      schema: secretSchema,
      keys: [key1],
    });
    await store.set('a', { secret: 'value-a' });
    await store.set('b', { secret: 'value-b' });

    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, string>;
    const swapped = { a: parsed.b, b: parsed.a };
    writeFileSync(filePath, JSON.stringify(swapped));

    expect(
      () =>
        new SealedJsonStore({
          name: 'secrets',
          filePath,
          schema: secretSchema,
          keys: [key1],
        }),
    ).toThrow(StoreCorruptionError);
  });

  test('binds sealed values to the store name', async () => {
    const filePath = tempFile();
    const store = new SealedJsonStore({
      name: 'store-a',
      filePath,
      schema: secretSchema,
      keys: [key1],
    });
    await store.set('a', { secret: 'value' });

    expect(
      () =>
        new SealedJsonStore({
          name: 'store-b',
          filePath,
          schema: secretSchema,
          keys: [key1],
        }),
    ).toThrow(StoreCorruptionError);
  });

  test('supports key rotation: old records decrypt and new writes use the active key', async () => {
    const filePath = tempFile();
    const original = new SealedJsonStore({
      name: 'secrets',
      filePath,
      schema: secretSchema,
      keys: [key1],
    });
    await original.set('old', { secret: 'old-value' });

    const rotated = new SealedJsonStore({
      name: 'secrets',
      filePath,
      schema: secretSchema,
      keys: [key2, key1],
    });
    expect(rotated.get('old')).toEqual({ secret: 'old-value' });
    expect(
      () =>
        new SealedJsonStore({
          name: 'secrets',
          filePath,
          schema: secretSchema,
          keys: [key2],
        }),
    ).toThrow(StoreCorruptionError);

    await rotated.set('new', { secret: 'new-value' });

    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, string>;
    expect(raw.old!.startsWith('v1:k2:')).toBe(true);
    expect(raw.new!.startsWith('v1:k2:')).toBe(true);

    const reloaded = new SealedJsonStore({
      name: 'secrets',
      filePath,
      schema: secretSchema,
      keys: [key2],
    });
    expect(reloaded.get('old')).toEqual({ secret: 'old-value' });
    expect(reloaded.get('new')).toEqual({ secret: 'new-value' });
  });

  test('rejects corrupt sealed files and non-string records', async () => {
    const filePath = tempFile();
    writeFileSync(filePath, 'not json');
    expect(
      () =>
        new SealedJsonStore({
          name: 'secrets',
          filePath,
          schema: secretSchema,
          keys: [key1],
        }),
    ).toThrow(StoreCorruptionError);

    const secondPath = tempFile('second.json');
    writeFileSync(secondPath, JSON.stringify({ a: 42 }));
    expect(
      () =>
        new SealedJsonStore({
          name: 'secrets',
          filePath: secondPath,
          schema: secretSchema,
          keys: [key1],
        }),
    ).toThrow(StoreCorruptionError);
  });

  test('serializes concurrent sealed updates', async () => {
    const filePath = tempFile();
    const store = new SealedJsonStore({
      name: 'secrets',
      filePath,
      schema: secretSchema,
      keys: [key1],
    });
    await Promise.all(
      Array.from({ length: 10 }, (_, index) => store.set(`k${index}`, { secret: `v${index}` })),
    );
    expect(store.keys()).toHaveLength(10);
    const reloaded = new SealedJsonStore({
      name: 'secrets',
      filePath,
      schema: secretSchema,
      keys: [key1],
    });
    expect(reloaded.keys()).toHaveLength(10);
    expect(reloaded.get('k9')).toEqual({ secret: 'v9' });
  });
});
