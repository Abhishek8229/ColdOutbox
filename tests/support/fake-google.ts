/**
 * A local stand-in for Google's ID token issuer, for automated tests only.
 *
 * It signs RS256 tokens with a key generated for the test run. The API under
 * test verifies them with Google's maintained library, given these public keys
 * instead of Google's (AUTH_TEST_IDP_KEYS, accepted only when APP_ENV=test).
 * Identities are synthetic and use reserved example domains.
 */
import { createPrivateKey, createSign, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';

export const TEST_GOOGLE_CLIENT_ID = '123456789012-coldoutboxtestclient.apps.googleusercontent.com';

export interface FakeGoogleKeys {
  kid: string;
  privateKeyPem: string;
  publicKeyPem: string;
}

export function generateFakeGoogleKeys(): FakeGoogleKeys {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    kid: `test-${randomBytes(6).toString('hex')}`,
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

/** The value for AUTH_TEST_IDP_KEYS. */
export function publicKeysJson(...keys: FakeGoogleKeys[]): string {
  return JSON.stringify(Object.fromEntries(keys.map((k) => [k.kid, k.publicKeyPem])));
}

export interface SyntheticIdentity {
  sub: string;
  email: string;
  name?: string;
  givenName?: string;
}

let counter = 0;

/** A fresh synthetic person. `label` keeps test output readable. */
export function syntheticIdentity(label = 'user'): SyntheticIdentity {
  counter += 1;
  const id = `${Date.now().toString(36)}${randomBytes(3).toString('hex')}${String(counter)}`;
  const given = label.charAt(0).toUpperCase() + label.slice(1);
  return {
    sub: `1${String(Math.floor(Math.random() * 1e15)).padStart(15, '0')}${String(counter)}`,
    email: `${label}.${id}@example.com`,
    name: `${given} Example`,
    givenName: given,
  };
}

const b64url = (value: Buffer | string) => Buffer.from(value).toString('base64url');

export interface MintOptions {
  nonce: string;
  clientId?: string;
  /** Override or remove (undefined) any claim. */
  claims?: Record<string, unknown>;
  header?: Record<string, unknown>;
  /** Seconds relative to now. Default: issued now, valid one hour. */
  issuedAt?: number;
  expiresIn?: number;
}

export function mintIdToken(keys: FakeGoogleKeys, who: SyntheticIdentity, options: MintOptions): string {
  const now = Math.floor(Date.now() / 1000) + (options.issuedAt ?? 0);
  const clientId = options.clientId ?? TEST_GOOGLE_CLIENT_ID;
  const header = { alg: 'RS256', kid: keys.kid, typ: 'JWT', ...options.header };
  const claims: Record<string, unknown> = {
    iss: 'https://accounts.google.com',
    azp: clientId,
    aud: clientId,
    sub: who.sub,
    email: who.email,
    email_verified: true,
    name: who.name,
    given_name: who.givenName,
    nonce: options.nonce,
    iat: now,
    exp: now + (options.expiresIn ?? 3600),
    ...options.claims,
  };
  const payload = Object.fromEntries(Object.entries(claims).filter(([, value]) => value !== undefined));
  const signed = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const key: KeyObject = createPrivateKey(keys.privateKeyPem);
  const signature = createSign('RSA-SHA256').update(signed).end().sign(key);
  return `${signed}.${b64url(signature)}`;
}
