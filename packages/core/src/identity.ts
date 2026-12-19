/**
 * Account and invitation helpers. A user is identified by issuer and subject.
 * Email is used only for display and to bind an invitation to the intended
 * verified account, never to find or merge accounts.
 */

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,253}$/;

/** Trim and lower-case. Dots and plus tags are kept; they can name different mailboxes. */
export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

export function isPlausibleEmail(value: string): boolean {
  const email = normalizeEmail(value);
  if (!EMAIL.test(email) || email.length > 254) return false;
  const domain = email.slice(email.indexOf('@') + 1);
  return domain.includes('.') && !domain.startsWith('.') && !domain.endsWith('.') && !domain.includes('..');
}

/** True only when both addresses are the same after normalization. No domain or alias matching. */
export function sameEmail(a: string, b: string): boolean {
  return normalizeEmail(a) === normalizeEmail(b);
}

/** "jane.doe@example.com" -> "j•••@example.com". Lets a person pick the right account without revealing it. */
export function maskEmail(value: string): string {
  const email = normalizeEmail(value);
  const at = email.indexOf('@');
  if (at < 1) return '•••';
  return `${email.slice(0, 1)}•••${email.slice(at)}`;
}

const MAX_NAME = 100;
const MAX_WORKSPACE_NAME = 80;

function clean(value: string | undefined | null): string {
  // Remove control characters, collapse whitespace.
  return (value ?? '')
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * A readable name from the identity provider's claims. Without one, a neutral
 * label: never part of the email address, because names are stored in the
 * activity history, which must hold no addresses.
 */
export function displayNameFrom(claims: { name?: string | null; givenName?: string | null }): string {
  const name = clean(claims.name) || clean(claims.givenName) || 'Google user';
  return name.slice(0, MAX_NAME);
}

/** The name of a new private workspace. */
export function defaultWorkspaceName(claims: { givenName?: string | null; name?: string | null }): string {
  const first = clean(claims.givenName) || clean(claims.name).split(' ')[0] || '';
  if (!first) return 'My workspace';
  const suffix = first.endsWith('s') ? "' workspace" : "'s workspace";
  return `${first.slice(0, MAX_WORKSPACE_NAME - suffix.length)}${suffix}`;
}

export const WORKSPACE_NAME_MAX = MAX_WORKSPACE_NAME;

export type WorkspaceNameProblem = 'empty' | 'too_long';

/** Trim, collapse spaces and remove control characters, then check the length. */
export function checkWorkspaceName(
  value: string,
): { ok: true; name: string } | { ok: false; problem: WorkspaceNameProblem } {
  const name = clean(value);
  if (name.length === 0) return { ok: false, problem: 'empty' };
  if (name.length > MAX_WORKSPACE_NAME) return { ok: false, problem: 'too_long' };
  return { ok: true, name };
}

export const WORKSPACE_NAME_MESSAGES: Record<WorkspaceNameProblem, string> = {
  empty: 'Enter a name for the workspace.',
  too_long: `Use ${String(MAX_WORKSPACE_NAME)} characters or fewer.`,
};

export function normalizeWorkspaceName(value: string): string | null {
  const result = checkWorkspaceName(value);
  return result.ok ? result.name : null;
}
