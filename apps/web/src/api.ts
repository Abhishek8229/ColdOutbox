import type { z } from 'zod';
import {
  API_PREFIX,
  authConfig,
  createdWorkspace,
  diagnosticRun,
  diagnosticRunList,
  errorBody,
  loginAttempt,
  memberList,
  session,
  sessionStatus,
  systemStatus,
  workspaceDetail,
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

async function request<S extends z.ZodType>(path: string, schema: S, init?: RequestInit): Promise<z.output<S>> {
  const response = await send(path, init);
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
  const response = await send(path, init);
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
export const getMembers = (workspaceId: string) => request(`/workspaces/${workspaceId}/members`, memberList);
