import type { z } from 'zod';
import {
  API_PREFIX,
  activityPage,
  authConfig,
  createdInvitation,
  createdWorkspace,
  invitationAccepted,
  invitationDeclined,
  invitationList,
  invitationPreview,
  diagnosticRun,
  diagnosticRunList,
  errorBody,
  loginAttempt,
  memberList,
  session,
  sessionStatus,
  systemStatus,
  workspaceDetail,
  type CreateInvitationRequest,
  type DiagnosticRunRequest,
  type GoogleSignInRequest,
} from '@coldoutbox/contracts';

/** A failed API call with the server's stable reason code when one was returned. */
export class ApiError extends Error {
  readonly status: number | null;
  readonly code: string;
  readonly requestId: string | null;

  constructor(status: number | null, code: string, message: string, requestId: string | null = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

/** Codes that mean "you are not signed in any more". */
export const SIGNED_OUT_CODES = new Set(['signed_out', 'session_expired']);

export const isSignedOutError = (error: unknown): error is ApiError =>
  error instanceof ApiError && error.status === 401 && SIGNED_OUT_CODES.has(error.code);

/**
 * The CSRF token for the current session. Kept in memory only, never in
 * localStorage or sessionStorage; a reload fetches it again from /session.
 */
let csrfToken: string | null = null;
export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

/**
 * Fetches a fresh CSRF token after another tab rotated the shared session
 * cookie. Registered by the session provider.
 */
let csrfRefresher: (() => Promise<void>) | null = null;
export function setCsrfRefresher(refresher: (() => Promise<void>) | null): void {
  csrfRefresher = refresher;
}

type Listener = (error: ApiError) => void;
const signedOutListeners = new Set<Listener>();
/** Called whenever any request learns the session ended, so every screen can react at once. */
export function onSignedOut(listener: Listener): () => void {
  signedOutListeners.add(listener);
  return () => signedOutListeners.delete(listener);
}

async function send(path: string, init: RequestInit = {}): Promise<Response> {
  const method = (init.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = { accept: 'application/json' };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET' && method !== 'HEAD' && csrfToken) headers['x-csrf-token'] = csrfToken;
  try {
    return await fetch(`${API_PREFIX}${path}`, { ...init, method, headers, credentials: 'same-origin' });
  } catch {
    throw new ApiError(null, 'network_error', 'ColdOutbox did not answer. Check your connection and try again.');
  }
}

async function failure(response: Response, path: string): Promise<ApiError> {
  const body: unknown = await response.json().catch(() => null);
  const parsed = errorBody.safeParse(body);
  if (response.status === 404 && path === '/system/status') {
    return new ApiError(404, 'diagnostics_disabled', 'Development diagnostics are turned off in this environment.');
  }
  const error = new ApiError(
    response.status,
    parsed.success ? parsed.data.error.code : 'http_error',
    parsed.success ? parsed.data.error.message : `The server answered with status ${String(response.status)}.`,
    parsed.success ? parsed.data.error.requestId : response.headers.get('x-request-id'),
  );
  if (isSignedOutError(error)) for (const listener of signedOutListeners) listener(error);
  return error;
}

/** Peek at the error code without consuming the response body. */
async function errorCode(response: Response): Promise<string | null> {
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => null);
  const parsed = errorBody.safeParse(body);
  return parsed.success ? parsed.data.error.code : null;
}

/**
 * Send once more in the two cases where the first answer is about timing, not
 * permission: the session was renewed while the request was in flight (the
 * browser now holds the new cookie), or another tab renewed it and this tab's
 * CSRF token is out of date.
 */
async function sendWithRecovery(path: string, init?: RequestInit): Promise<Response> {
  const response = await send(path, init);
  if (response.ok || (response.status !== 401 && response.status !== 403)) return response;
  const code = await errorCode(response);
  if (code === 'session_replaced') return send(path, init);
  if (code === 'csrf_failed' && csrfRefresher) {
    await csrfRefresher();
    return send(path, init);
  }
  return response;
}

async function request<S extends z.ZodType>(path: string, schema: S, init?: RequestInit): Promise<z.output<S>> {
  const response = await sendWithRecovery(path, init);
  if (!response.ok) throw await failure(response, path);
  const body: unknown = await response.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success)
    throw new ApiError(
      response.status,
      'invalid_response',
      'The server sent a response this page does not understand.',
    );
  return parsed.data;
}

async function requestNoContent(path: string, init: RequestInit): Promise<void> {
  const response = await sendWithRecovery(path, init);
  if (!response.ok) throw await failure(response, path);
}

const json = (value: unknown) => JSON.stringify(value);

// Development status (S00)
export const getSystemStatus = () => request('/system/status', systemStatus);
export const listRuns = () => request('/diagnostics/runs', diagnosticRunList);
export const createRun = (input: DiagnosticRunRequest) =>
  request('/diagnostics/runs', diagnosticRun, { method: 'POST', body: json(input) });

// Sign-in and session
export const getAuthConfig = () => request('/auth/config', authConfig);
export const startLoginAttempt = () => request('/auth/google/attempts', loginAttempt, { method: 'POST' });
export const completeGoogleSignIn = (input: GoogleSignInRequest) =>
  request('/auth/google/session', session, { method: 'POST', body: json(input) });
export const getSessionStatus = () => request('/session', sessionStatus);
export const logout = () => requestNoContent('/session/logout', { method: 'POST' });
export const setActiveWorkspace = (workspaceId: string) =>
  requestNoContent('/session/active-workspace', { method: 'PUT', body: json({ workspaceId }) });
export const createOwnWorkspace = () => request('/workspaces', createdWorkspace, { method: 'POST' });

// Workspaces
export const getWorkspace = (workspaceId: string) => request(`/workspaces/${workspaceId}`, workspaceDetail);
export const renameWorkspace = (workspaceId: string, name: string) =>
  request(`/workspaces/${workspaceId}`, workspaceDetail, { method: 'PATCH', body: json({ name }) });
export const getMembers = (workspaceId: string) => request(`/workspaces/${workspaceId}/members`, memberList);
export const changeMemberRole = (workspaceId: string, userId: string, role: string) =>
  requestNoContent(`/workspaces/${workspaceId}/members/${userId}`, { method: 'PATCH', body: json({ role }) });
export const removeMember = (workspaceId: string, userId: string) =>
  requestNoContent(`/workspaces/${workspaceId}/members/${userId}`, { method: 'DELETE' });
export const transferOwnership = (workspaceId: string, userId: string, newRole: string) =>
  requestNoContent(`/workspaces/${workspaceId}/ownership-transfer`, {
    method: 'POST',
    body: json({ userId, newRole }),
  });

// Invitations
export const getInvitations = (workspaceId: string) =>
  request(`/workspaces/${workspaceId}/invitations`, invitationList);
export const createInvitation = (workspaceId: string, input: CreateInvitationRequest) =>
  request(`/workspaces/${workspaceId}/invitations`, createdInvitation, { method: 'POST', body: json(input) });
export const revokeInvitation = (workspaceId: string, invitationId: string) =>
  requestNoContent(`/workspaces/${workspaceId}/invitations/${invitationId}`, { method: 'DELETE' });
// The secret from the link's fragment goes in the request body, never in a URL.
export const previewInvitation = (secret: string) =>
  request('/invitations/preview', invitationPreview, { method: 'POST', body: json({ secret }) });
export const acceptInvitation = (secret: string) =>
  request('/invitations/accept', invitationAccepted, { method: 'POST', body: json({ secret }) });
export const declineInvitation = (secret: string) =>
  request('/invitations/decline', invitationDeclined, { method: 'POST', body: json({ secret }) });
// Activity history
export const getActivity = (workspaceId: string, before?: number, limit = 50) =>
  request(
    `/workspaces/${workspaceId}/activity?limit=${String(limit)}${before === undefined ? '' : `&before=${String(before)}`}`,
    activityPage,
  );
