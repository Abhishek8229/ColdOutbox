import type { z } from 'zod';
import {
  API_PREFIX,
  diagnosticRun,
  diagnosticRunList,
  errorBody,
  systemStatus,
  type DiagnosticRunRequest,
} from '@coldoutbox/contracts';

/** A failed API call with the server's stable reason code when one was returned. */
export class ApiError extends Error {
  readonly status: number | null;
  readonly code: string;

  constructor(status: number | null, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

async function request<S extends z.ZodType>(path: string, schema: S, init?: RequestInit): Promise<z.output<S>> {
  let response: Response;
  try {
    response = await fetch(`${API_PREFIX}${path}`, {
      ...init,
      headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}) },
      credentials: 'same-origin',
    });
  } catch {
    throw new ApiError(null, 'network_error', 'The API did not answer.');
  }
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const parsed = errorBody.safeParse(body);
    if (response.status === 404 && path === '/system/status') {
      throw new ApiError(404, 'diagnostics_disabled', 'Development diagnostics are turned off in this environment.');
    }
    throw new ApiError(
      response.status,
      parsed.success ? parsed.data.error.code : 'http_error',
      parsed.success ? parsed.data.error.message : `The API answered with status ${String(response.status)}.`,
    );
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success)
    throw new ApiError(response.status, 'invalid_response', 'The API sent a response this page does not understand.');
  return parsed.data;
}

export const getSystemStatus = () => request('/system/status', systemStatus);
export const listRuns = () => request('/diagnostics/runs', diagnosticRunList);
export const createRun = (input: DiagnosticRunRequest) =>
  request('/diagnostics/runs', diagnosticRun, { method: 'POST', body: JSON.stringify(input) });
