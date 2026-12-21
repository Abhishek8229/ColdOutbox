import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Authenticated encryption for secrets ColdOutbox must store: mailbox
 * authorizations (refresh tokens) and message bodies (S03).
 *
 * AES-256-GCM from Node's crypto module with a random 96-bit nonce per value.
 * Keys come from the environment, never from the database, and are versioned:
 * MAILBOX_TOKEN_KEYS lists `id:base64key` pairs and MAILBOX_TOKEN_KEY_ID names
 * the one used for new values. Every sealed value records its key ID, so old
 * values stay readable while the keys rotate (see docs/mailboxes.md). The
 * caller binds each value to its row with associated data (workspace, record
 * and purpose), so a value copied to another row or workspace fails to open.
 *
 * Layout: 0x01 | key ID length (1 byte) | key ID | nonce (12) | tag (16) | ciphertext.
 */

const VERSION = 1;
const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;

export class SealError extends Error {
  readonly reason: 'unknown_key' | 'malformed' | 'tampered';
  constructor(reason: SealError['reason']) {
    super(
      reason === 'unknown_key'
        ? 'The value was sealed with a key this server does not have.'
        : reason === 'malformed'
          ? 'The sealed value is malformed.'
          : 'The sealed value failed its integrity check.',
    );
    this.name = 'SealError';
    this.reason = reason;
  }
}

export interface Keyring {
  currentId: string;
  ids: readonly string[];
  seal(plaintext: string | Buffer, associatedData: string): Buffer;
  open(sealed: Buffer, associatedData: string): Buffer;
  openText(sealed: Buffer, associatedData: string): string;
  /** Key ID a sealed value was made with, or null when it is malformed. */
  keyIdOf(sealed: Buffer): string | null;
}

/** Problems with a key list, without echoing any key material. */
export function keyringProblems(spec: string | undefined, currentId: string | undefined): string[] {
  if (!spec) return ['MAILBOX_TOKEN_KEYS: required when mailbox connections are turned on'];
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const entry of spec.split(',').map((e) => e.trim())) {
    const at = entry.indexOf(':');
    const id = entry.slice(0, at);
    if (at <= 0 || !KEY_ID.test(id)) {
      problems.push('MAILBOX_TOKEN_KEYS: every entry must be id:base64key with a short letters-and-digits ID');
      continue;
    }
    if (ids.has(id)) problems.push(`MAILBOX_TOKEN_KEYS: key ID ${id} appears twice`);
    ids.add(id);
    const key = Buffer.from(entry.slice(at + 1), 'base64');
    if (key.length !== 32) problems.push(`MAILBOX_TOKEN_KEYS: key ${id} must be 32 random bytes in base64`);
  }
  if (!currentId) problems.push('MAILBOX_TOKEN_KEY_ID: required when mailbox connections are turned on');
  else if (!ids.has(currentId)) problems.push('MAILBOX_TOKEN_KEY_ID: must name one of the keys in MAILBOX_TOKEN_KEYS');
  return problems;
}

export function createKeyring(spec: string, currentId: string): Keyring {
  const problems = keyringProblems(spec, currentId);
  if (problems.length > 0) throw new Error(problems.join('; '));
  const keys = new Map<string, Buffer>();
  for (const entry of spec.split(',').map((e) => e.trim())) {
    const at = entry.indexOf(':');
    keys.set(entry.slice(0, at), Buffer.from(entry.slice(at + 1), 'base64'));
  }

  const parse = (sealed: Buffer) => {
    if (sealed.length < 2 + 1 + 12 + 16 || sealed[0] !== VERSION) throw new SealError('malformed');
    const idLength = sealed[1] ?? 0;
    const headerEnd = 2 + idLength;
    if (idLength === 0 || sealed.length < headerEnd + 28) throw new SealError('malformed');
    const keyId = sealed.subarray(2, headerEnd).toString('ascii');
    return {
      keyId,
      nonce: sealed.subarray(headerEnd, headerEnd + 12),
      tag: sealed.subarray(headerEnd + 12, headerEnd + 28),
      body: sealed.subarray(headerEnd + 28),
    };
  };

  const keyring: Keyring = {
    currentId,
    ids: [...keys.keys()],
    seal(plaintext, associatedData) {
      const key = keys.get(currentId);
      if (!key) throw new SealError('unknown_key');
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(Buffer.from(associatedData, 'utf8'));
      const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const id = Buffer.from(currentId, 'ascii');
      return Buffer.concat([Buffer.from([VERSION, id.length]), id, nonce, cipher.getAuthTag(), body]);
    },
    open(sealed, associatedData) {
      const parts = parse(sealed);
      const key = keys.get(parts.keyId);
      if (!key) throw new SealError('unknown_key');
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, parts.nonce);
        decipher.setAAD(Buffer.from(associatedData, 'utf8'));
        decipher.setAuthTag(parts.tag);
        return Buffer.concat([decipher.update(parts.body), decipher.final()]);
      } catch {
        throw new SealError('tampered');
      }
    },
    openText(sealed, associatedData) {
      return keyring.open(sealed, associatedData).toString('utf8');
    },
    keyIdOf(sealed) {
      try {
        return parse(sealed).keyId;
      } catch {
        return null;
      }
    },
  };
  return keyring;
}

/** A new random key entry for MAILBOX_TOKEN_KEYS. */
export function generateKeyEntry(id: string): string {
  if (!KEY_ID.test(id)) throw new Error('Key IDs use letters, digits, - and _ only.');
  return `${id}:${randomBytes(32).toString('base64')}`;
}
