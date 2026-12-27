import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { open, seal, type EncryptionKey } from '../src/crypto';

function makeKey(id: string, fill?: number): EncryptionKey {
  return { id, key: fill === undefined ? randomBytes(32) : Buffer.alloc(32, fill) };
}

describe('seal/open', () => {
  test('roundtrips plaintext with associated data', () => {
    const keys = [makeKey('k1')];
    for (const plaintext of ['', 'hello world', '{"secret":"value"}', 'héllo 🌍']) {
      const sealed = seal(plaintext, 'store:record', keys);
      expect(sealed).not.toContain(plaintext === '' ? '\0' : plaintext);
      expect(open(sealed, 'store:record', keys)).toBe(plaintext);
    }
  });

  test('uses a fresh random nonce for each seal', () => {
    const keys = [makeKey('k1')];
    const first = seal('same', 'aad', keys);
    const second = seal('same', 'aad', keys);
    expect(first).not.toBe(second);
    expect(first.split(':')[2]).not.toBe(second.split(':')[2]);
  });

  test('identifies the active key id in the sealed value', () => {
    const keys = [makeKey('k1'), makeKey('k2')];
    expect(seal('x', 'aad', keys).split(':')[1]).toBe('k1');
    expect(seal('x', 'aad', [keys[1] as EncryptionKey, keys[0] as EncryptionKey]).split(':')[1]).toBe(
      'k2',
    );
  });

  test('fails with the wrong key', () => {
    const sealed = seal('secret', 'aad', [makeKey('k1')]);
    // Same key id, different key material.
    expect(() => open(sealed, 'aad', [makeKey('k1')])).toThrow(/authentication/);
    // Different key id.
    expect(() => open(sealed, 'aad', [makeKey('k2')])).toThrow(/unknown key id/);
    expect(() => open(sealed, 'aad', [])).toThrow(/unknown key id/);
  });

  test('fails with the wrong associated data', () => {
    const keys = [makeKey('k1')];
    const sealed = seal('secret', 'store-a:key-1', keys);
    expect(() => open(sealed, 'store-a:key-2', keys)).toThrow(/authentication/);
    expect(() => open(sealed, '', keys)).toThrow(/authentication/);
  });

  test('fails on tampered data', () => {
    const keys = [makeKey('k1')];
    const sealed = seal('secret', 'aad', keys);
    const parts = sealed.split(':');

    for (const index of [2, 3, 4]) {
      const tampered = [...parts];
      const segment = tampered[index] as string;
      const replacement = segment.length > 0 ? (segment[0] === 'A' ? 'B' : 'A') + segment.slice(1) : 'A';
      tampered[index] = replacement;
      expect(() => open(tampered.join(':'), 'aad', keys)).toThrow();
    }

    const badVersion = ['v2', ...parts.slice(1)].join(':');
    expect(() => open(badVersion, 'aad', keys)).toThrow(/version/);

    const unknownKey = ['v1', 'k9', ...parts.slice(2)].join(':');
    expect(() => open(unknownKey, 'aad', keys)).toThrow(/unknown key id/);
  });

  test('fails on malformed values', () => {
    const keys = [makeKey('k1')];
    expect(() => open('not-a-sealed-value', 'aad', keys)).toThrow(/malformed/);
    expect(() => open('v1:k1:short:short:cipher', 'aad', keys)).toThrow(/malformed/);
    expect(() => open('', 'aad', keys)).toThrow(/malformed/);
  });

  test('decrypts with older keys after rotation', () => {
    const oldKey = makeKey('old');
    const newKey = makeKey('new');
    const sealedByOld = seal('old data', 'aad', [oldKey]);

    const rotated = [newKey, oldKey];
    expect(open(sealedByOld, 'aad', rotated)).toBe('old data');

    const sealedByNew = seal('new data', 'aad', rotated);
    expect(sealedByNew.split(':')[1]).toBe('new');
    expect(open(sealedByNew, 'aad', rotated)).toBe('new data');
    expect(() => open(sealedByNew, 'aad', [oldKey])).toThrow(/unknown key id/);
    expect(open(sealedByNew, 'aad', [newKey])).toBe('new data');
  });

  test('rejects bad key configuration', () => {
    expect(() => seal('x', 'aad', [])).toThrow(/at least one/);
    expect(() => seal('x', 'aad', [{ id: 'k1', key: Buffer.alloc(16) }])).toThrow(/32 bytes/);
    expect(() => seal('x', 'aad', [{ id: 'bad:id', key: Buffer.alloc(32) }])).toThrow(/key id/);
  });
});
