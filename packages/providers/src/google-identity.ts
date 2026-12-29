import { OAuth2Client } from 'google-auth-library';

type CertsResponse = Awaited<ReturnType<OAuth2Client['getFederatedSignonCertsAsync']>>;

/**
 * Google sign-in: verify an ID token from Google Identity Services.
 *
 * Google's maintained library checks the signature against Google's published
 * keys, the issuer, the audience (our client ID), the issue time and expiry. On
 * top of that we require a verified email, a subject, a nonce and, when
 * present, an authorized party equal to our client ID.
 *
 * Failures return a fixed reason. The library's own error messages can contain
 * the whole token, so they are never returned or logged.
 *
 * A sign-in token proves identity only. It never grants mailbox access.
 */

export const GOOGLE_ISSUER = 'https://accounts.google.com';
const GOOGLE_ISSUERS = ['accounts.google.com', GOOGLE_ISSUER];

/** Real Google tokens are about 1 KB. Anything far larger is refused before parsing. */
export const MAX_ID_TOKEN_LENGTH = 4096;

/** A Google OAuth web client ID, for example 1234567890-abc123.apps.googleusercontent.com */
export const GOOGLE_CLIENT_ID_PATTERN = /^[0-9]{6,30}-[a-z0-9]{8,64}\.apps\.googleusercontent\.com$/;

export function isPlausibleGoogleClientId(value: string): boolean {
  return GOOGLE_CLIENT_ID_PATTERN.test(value);
}

export interface VerifiedGoogleIdentity {
  /** Always https://accounts.google.com, whichever accepted form the token used. */
  issuer: string;
  subject: string;
  email: string;
  name: string | null;
  givenName: string | null;
  nonce: string;
}

export type IdTokenRejection = 'malformed' | 'invalid' | 'email_not_verified' | 'unavailable';

export type IdTokenResult = { ok: true; identity: VerifiedGoogleIdentity } | { ok: false; reason: IdTokenRejection };

export interface GoogleIdTokenVerifier {
  /** "google" uses Google's published keys. "test-keys" uses local keys and exists for automated tests only. */
  readonly mode: 'google' | 'test-keys';
  readonly clientId: string;
  verify(idToken: string): Promise<IdTokenResult>;
}

/** PEM public keys by key ID, the format Google publishes at its v1 certs endpoint. */
export type PemKeys = Record<string, string>;

class FixedKeysClient extends OAuth2Client {
  readonly #keys: () => Promise<PemKeys>;

  constructor(keys: () => Promise<PemKeys>) {
    super();
    this.#keys = keys;
  }

  override async getFederatedSignonCertsAsync(): Promise<CertsResponse> {
    // CertificateFormat.PEM. The package does not export the enum, so its string value is used.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment
    return { certs: await this.#keys(), format: 'PEM' as CertsResponse['format'] };
  }
}

const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function stringClaim(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
}

function isCertificateFailure(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith('Failed to retrieve verification certificates');
}

export interface VerifierOptions {
  clientId: string;
  /**
   * Replace Google's key endpoint. Only automated tests pass this. `mode`
   * records it so production code can refuse such a verifier.
   */
  keys?: { mode: 'test-keys' | 'google'; load: () => Promise<PemKeys> };
}

export function createGoogleIdTokenVerifier(options: VerifierOptions): GoogleIdTokenVerifier {
  const { clientId } = options;
  const client = options.keys ? new FixedKeysClient(options.keys.load) : new OAuth2Client();
  const mode = options.keys?.mode ?? 'google';

  return {
    mode,
    clientId,
    async verify(idToken: string): Promise<IdTokenResult> {
      if (typeof idToken !== 'string' || idToken.length > MAX_ID_TOKEN_LENGTH || !JWT_SHAPE.test(idToken)) {
        return { ok: false, reason: 'malformed' };
      }
      let payload;
      try {
        // Always pass the audience: the library skips the audience check without it.
        const ticket = await client.verifyIdToken({ idToken, audience: clientId });
        payload = ticket.getPayload();
      } catch (err) {
        return { ok: false, reason: isCertificateFailure(err) ? 'unavailable' : 'invalid' };
      }
      if (!payload || !GOOGLE_ISSUERS.includes(payload.iss) || payload.aud !== clientId) {
        return { ok: false, reason: 'invalid' };
      }
      if (payload.azp !== undefined && payload.azp !== clientId) return { ok: false, reason: 'invalid' };
      const subject = stringClaim(payload.sub, 255);
      const email = stringClaim(payload.email, 254);
      const nonce = stringClaim(payload.nonce, 256);
      if (!subject || !email || !nonce) return { ok: false, reason: 'invalid' };
      if (payload.email_verified !== true) return { ok: false, reason: 'email_not_verified' };
      return {
        ok: true,
        identity: {
          issuer: GOOGLE_ISSUER,
          subject,
          email,
          name: stringClaim(payload.name, 300),
          givenName: stringClaim(payload.given_name, 300),
          nonce,
        },
      };
    },
  };
}
