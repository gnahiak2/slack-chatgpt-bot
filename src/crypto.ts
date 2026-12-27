import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export type EncryptionKey = {
  id: string;
  key: Buffer;
};

const VERSION = 'v1';
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

function assertKey(key: EncryptionKey): void {
  if (!KEY_ID_PATTERN.test(key.id)) {
    throw new Error('Invalid encryption key id');
  }
  if (key.key.length !== KEY_BYTES) {
    throw new Error(`Invalid encryption key "${key.id}": expected ${KEY_BYTES} bytes`);
  }
}

/**
 * Encrypt `plaintext` with AES-256-GCM using the first (active) key in `keys`.
 * The returned string embeds the format version, key id, nonce, tag and ciphertext.
 * `aad` is authenticated but not encrypted.
 */
export function seal(plaintext: string, aad: string, keys: readonly EncryptionKey[]): string {
  const active = keys[0];
  if (!active) {
    throw new Error('Cannot encrypt: at least one encryption key is required');
  }
  assertKey(active);

  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', active.key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return [
    VERSION,
    active.id,
    nonce.toString('base64url'),
    tag.toString('base64url'),
    ciphertext.toString('base64url'),
  ].join(':');
}

/**
 * Decrypt a value produced by {@link seal}. The key id embedded in the value
 * selects the matching key from `keys`, so older keys can still decrypt data
 * after a new active key is prepended.
 */
export function open(sealed: string, aad: string, keys: readonly EncryptionKey[]): string {
  const parts = sealed.split(':');
  if (parts.length !== 5) {
    throw new Error('Cannot decrypt: malformed sealed value');
  }
  const [version, keyId, nonceText, tagText, ciphertextText] = parts;
  if (version !== VERSION) {
    throw new Error('Cannot decrypt: unsupported sealed value version');
  }
  if (
    !keyId ||
    !KEY_ID_PATTERN.test(keyId) ||
    !nonceText ||
    !BASE64URL_PATTERN.test(nonceText) ||
    !tagText ||
    !BASE64URL_PATTERN.test(tagText) ||
    ciphertextText === undefined ||
    !BASE64URL_PATTERN.test(ciphertextText)
  ) {
    throw new Error('Cannot decrypt: malformed sealed value');
  }

  const nonce = Buffer.from(nonceText, 'base64url');
  const tag = Buffer.from(tagText, 'base64url');
  const ciphertext = Buffer.from(ciphertextText, 'base64url');
  if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) {
    throw new Error('Cannot decrypt: malformed sealed value');
  }

  const key = keys.find((candidate) => candidate.id === keyId);
  if (!key) {
    throw new Error('Cannot decrypt: unknown key id');
  }
  assertKey(key);

  try {
    const decipher = createDecipheriv('aes-256-gcm', key.key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plaintext.toString('utf8');
  } catch {
    throw new Error('Cannot decrypt: authentication failed');
  }
}
