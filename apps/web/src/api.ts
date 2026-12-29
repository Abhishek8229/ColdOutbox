import type { z } from 'zod';
import {
  API_PREFIX,
  activityHistory,
  activityRecords,
  activityToday,
  activityUpcoming,
  globalLimitsView,
  composeDraft,
  composeDraftList,
  composeOverview,
  composePreview,
  composeResult,
  manualEmail,
  manualEmailList,
  manualRecipientLead,
  manualRecipientList,
  recipientCheck,
  type ComposeContentInput,
  type ComposeScheduleInput,
  type ComposeSendRequest,
  type ActivityQuery,
  type GlobalLimitsUpdate,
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
  importDetail,
  importList,
  importPreview,
  bulkResult,
  createdId,
  domainCheckQueued,
  leadSettings,
  type BulkActionInput,
  type CreateLeadRequest,
  type SelectionInput,
  type UpdateLeadRequest,
  leadDetail,
  leadFacets,
  leadPage,
  type ConfirmImportRequest,
  type LeadQueryInput,
  type UpdateMappingRequest,
  type CreateInvitationRequest,
  type DiagnosticRunRequest,
  type GoogleSignInRequest,
  connectMailboxResponse,
  conversationDetail,
  conversationPage,
  disconnectResponse,
  inboxSenderList,
  leadConversations,
  mailboxOverview,
  matchReviewList,
  type MailProviderValue,
  addressCheckResponse,
  companyDetail,
  companyPage,
  deliverabilityOverview,
  holdView,
  postmasterConnectResponse,
  postmasterDisconnectResponse,
  postmasterOverview,
  postmasterRefreshResponse,
  protectionOverview,
  queuedResponse,
  suppressionPage,
  acknowledgedResponse as acknowledged,
  approvalQueue,
  approvalsOverview,
  audiencePage,
  audienceSearch,
  audienceUpdateResult,
  batchApprovalResult,
  campaignChecks,
  campaignDetail,
  campaignList,
  draftView,
  planView,
  recipientPage,
  recordPermissionResult,
  senderDistribution,
  simulationResult,
  scheduleLoad,
  type AudienceUpdateRequest,
  type SaveCampaignRequest,
  campaignRun,
  conversationOutbound,
  intentPage,
  launchResult,
  notificationList,
  placementOverview,
  queuedIntent,
  resumePreview,
  resumeResult,
  sendingOverview,
  stopResult,
  aiOverview,
  aiTaskView,
  conversationLabels,
  draftAiPreview,
  factView,
  leadTimelineView,
  activityTrendView,
  mailboxActivityView,
  outcomeList,
  researchOverview,
  resultContactsPage,
  resultsView,
  sampleList,
  batchPreview,
  batchResult,
  creditsOverview,
  orderView,
  audienceReview,
  outreachRow,
  performanceView,
  websiteSettings,
  type AnalyticsConnectRequest,
  type AttributionRequest,
  type AudienceSourceInput,
  warmupOverview,
  type RampActionRequest,
  type RampRequest,
  type TestRecipientRequest,
  type TestRecipientUpdate,
  type TestScheduleRequest,
  aiProgress,
  applyStructureResult,
  externalBatchDetail,
  externalOverview,
  shareFieldsView,
  importReport,
  structureList,
  structureView,
  writingPage,
  outreachResumeResult,
  outreachResumeView,
  type EmailStructureInput,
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

// Imports (S02)
export const listImports = (workspaceId: string) => request(`/workspaces/${workspaceId}/imports`, importList);
export const getImportDetail = (workspaceId: string, importId: string) =>
  request(`/workspaces/${workspaceId}/imports/${importId}`, importDetail);
export const saveImportMapping = (workspaceId: string, importId: string, input: UpdateMappingRequest) =>
  request(`/workspaces/${workspaceId}/imports/${importId}/mapping`, importDetail, { method: 'PUT', body: json(input) });
export const getImportPreview = (workspaceId: string, importId: string, policy: Record<string, 'keep' | 'replace'>) =>
  request(
    `/workspaces/${workspaceId}/imports/${importId}/preview${
      Object.keys(policy).length > 0 ? `?policy=${encodeURIComponent(JSON.stringify(policy))}` : ''
    }`,
    importPreview,
  );
export const confirmImport = (workspaceId: string, importId: string, input: ConfirmImportRequest) =>
  request(`/workspaces/${workspaceId}/imports/${importId}/confirm`, importDetail, {
    method: 'POST',
    body: json(input),
  });
export const cancelImport = (workspaceId: string, importId: string) =>
  request(`/workspaces/${workspaceId}/imports/${importId}/cancel`, importDetail, { method: 'POST' });
export const retryImport = (workspaceId: string, importId: string) =>
  request(`/workspaces/${workspaceId}/imports/${importId}/retry`, importDetail, { method: 'POST' });

/**
 * Upload a file as raw bytes. XMLHttpRequest instead of fetch, because only it
 * reports upload progress. Same headers and error handling as every other call.
 */
export function uploadImportFile(
  workspaceId: string,
  file: File,
  onProgress: (fraction: number) => void,
  sheet?: string,
): Promise<z.output<typeof importDetail>> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const query = `name=${encodeURIComponent(file.name)}${sheet ? `&sheet=${encodeURIComponent(sheet)}` : ''}`;
    xhr.open('POST', `${API_PREFIX}/workspaces/${workspaceId}/imports?${query}`);
    xhr.withCredentials = true;
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.setRequestHeader('accept', 'application/json');
    if (csrfToken) xhr.setRequestHeader('x-csrf-token', csrfToken);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total);
    };
    xhr.onerror = () => {
      reject(new ApiError(null, 'network_error', 'ColdOutbox did not answer. Check your connection and try again.'));
    };
    xhr.onload = () => {
      let body: unknown;
      try {
        body = JSON.parse(xhr.responseText) as unknown;
      } catch {
        body = null;
      }
      if (xhr.status === 201) {
        const parsed = importDetail.safeParse(body);
        if (parsed.success) resolve(parsed.data);
        else
          reject(
            new ApiError(xhr.status, 'invalid_response', 'The server sent a response this page does not understand.'),
          );
        return;
      }
      const parsed = errorBody.safeParse(body);
      const error = new ApiError(
        xhr.status,
        parsed.success ? parsed.data.error.code : xhr.status === 413 ? 'file_too_large' : 'http_error',
        parsed.success
          ? parsed.data.error.message
          : xhr.status === 413
            ? 'The file is larger than ColdOutbox accepts. Split it into smaller files.'
            : `The server answered with status ${String(xhr.status)}.`,
        parsed.success ? parsed.data.error.requestId : xhr.getResponseHeader('x-request-id'),
      );
      if (isSignedOutError(error)) for (const listener of signedOutListeners) listener(error);
      reject(error);
    };
    xhr.send(file);
  });
}

/** Fetch a CSV the server builds (problem rows, exports) and save it under its own name. */
export async function downloadFile(path: string, init?: RequestInit): Promise<void> {
  const response = await sendWithRecovery(path, init);
  if (!response.ok) throw await failure(response, path);
  const blob = await response.blob();
  const disposition = response.headers.get('content-disposition') ?? '';
  const name = /filename="([^"]+)"/.exec(disposition)?.[1] ?? 'coldoutbox.csv';
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 10_000);
}

// Leads (S02)
export const queryLeads = (workspaceId: string, query: LeadQueryInput) =>
  request(`/workspaces/${workspaceId}/leads/query`, leadPage, { method: 'POST', body: json(query) });
export const getLeadFacets = (workspaceId: string) => request(`/workspaces/${workspaceId}/leads/facets`, leadFacets);
export const getLead = (workspaceId: string, leadId: string) =>
  request(`/workspaces/${workspaceId}/leads/${leadId}`, leadDetail);
export const markDoNotContact = (workspaceId: string, leadId: string, note?: string) =>
  request(`/workspaces/${workspaceId}/leads/${leadId}/do-not-contact`, leadDetail, {
    method: 'POST',
    body: json(note ? { note } : {}),
  });
export const withdrawDoNotContact = (workspaceId: string, leadId: string, note: string) =>
  request(`/workspaces/${workspaceId}/leads/${leadId}/do-not-contact/withdraw`, leadDetail, {
    method: 'POST',
    body: json({ note }),
  });
export const requestDomainChecks = (workspaceId: string) =>
  request(`/workspaces/${workspaceId}/leads/domain-checks`, domainCheckQueued, { method: 'POST' });

// Tracker (S02)
export const getLeadSettings = (workspaceId: string) =>
  request(`/workspaces/${workspaceId}/lead-settings`, leadSettings);
export const createStage = (workspaceId: string, name: string, kind?: string) =>
  request(`/workspaces/${workspaceId}/stages`, createdId, { method: 'POST', body: json({ name, kind }) });
export const updateStage = (workspaceId: string, id: string, name: string, kind?: string) =>
  requestNoContent(`/workspaces/${workspaceId}/stages/${id}`, { method: 'PATCH', body: json({ name, kind }) });
export const deleteStage = (workspaceId: string, id: string, moveTo: string | null) =>
  requestNoContent(`/workspaces/${workspaceId}/stages/${id}/delete`, { method: 'POST', body: json({ moveTo }) });
export const reorderStages = (workspaceId: string, ids: string[]) =>
  requestNoContent(`/workspaces/${workspaceId}/stages/order`, { method: 'PUT', body: json({ ids }) });
export const createList = (workspaceId: string, name: string, description?: string | null) =>
  request(`/workspaces/${workspaceId}/lists`, createdId, { method: 'POST', body: json({ name, description }) });
export const renameNamed = (workspaceId: string, kind: 'lists' | 'tags' | 'sources', id: string, name: string) =>
  requestNoContent(`/workspaces/${workspaceId}/${kind}/${id}`, { method: 'PATCH', body: json({ name }) });
export const deleteNamed = (workspaceId: string, kind: 'lists' | 'tags' | 'views', id: string) =>
  requestNoContent(`/workspaces/${workspaceId}/${kind}/${id}`, { method: 'DELETE' });
export const saveView = (workspaceId: string, name: string, query: LeadQueryInput) =>
  request(`/workspaces/${workspaceId}/views`, createdId, { method: 'POST', body: json({ name, query }) });
export const setLeadList = (workspaceId: string, leadId: string, listId: string, member: boolean) =>
  request(`/workspaces/${workspaceId}/leads/${leadId}/lists/${listId}`, leadDetail, {
    method: member ? 'PUT' : 'DELETE',
  });
export const updateLead = (workspaceId: string, leadId: string, input: UpdateLeadRequest) =>
  request(`/workspaces/${workspaceId}/leads/${leadId}`, leadDetail, { method: 'PATCH', body: json(input) });
export const createLead = (workspaceId: string, input: CreateLeadRequest) =>
  request(`/workspaces/${workspaceId}/leads`, leadDetail, { method: 'POST', body: json(input) });
export const previewBulk = (workspaceId: string, selection: SelectionInput, action: BulkActionInput) =>
  request(`/workspaces/${workspaceId}/leads/bulk/preview`, bulkResult, {
    method: 'POST',
    body: json({ selection, action }),
  });
export const applyBulk = (
  workspaceId: string,
  selection: SelectionInput,
  action: BulkActionInput,
  expectedMatched: number,
  selectionKey: string,
) =>
  request(`/workspaces/${workspaceId}/leads/bulk`, bulkResult, {
    method: 'POST',
    body: json({ selection, action, expectedMatched, selectionKey }),
  });
export const exportLeads = (workspaceId: string, selection: SelectionInput) =>
  downloadFile(`/workspaces/${workspaceId}/leads/export`, { method: 'POST', body: json({ selection }) });

// Mailboxes and inbox (S03)
export const getMailboxes = (workspaceId: string) => request(`/workspaces/${workspaceId}/mailboxes`, mailboxOverview);
export const startMailboxConnect = (
  workspaceId: string,
  provider: MailProviderValue,
  reconnectMailboxId?: string,
  sending = false,
) =>
  request(`/workspaces/${workspaceId}/mailboxes/connect`, connectMailboxResponse, {
    method: 'POST',
    body: json({
      provider,
      ...(reconnectMailboxId ? { reconnectMailboxId } : {}),
      ...(sending ? { sending: true } : {}),
    }),
  });
export const disconnectMailbox = (workspaceId: string, mailboxId: string) =>
  request(`/workspaces/${workspaceId}/mailboxes/${mailboxId}/disconnect`, disconnectResponse, { method: 'POST' });
export const removeMailbox = (workspaceId: string, mailboxId: string) =>
  request(`/workspaces/${workspaceId}/mailboxes/${mailboxId}`, disconnectResponse, { method: 'DELETE' });
export const syncMailbox = (workspaceId: string, mailboxId: string) =>
  requestNoContent(`/workspaces/${workspaceId}/mailboxes/${mailboxId}/sync`, { method: 'POST' });
export const grantMailboxAccess = (workspaceId: string, mailboxId: string, userId: string) =>
  requestNoContent(`/workspaces/${workspaceId}/mailboxes/${mailboxId}/access`, {
    method: 'PUT',
    body: json({ userId }),
  });
export const revokeMailboxAccess = (workspaceId: string, mailboxId: string, userId: string) =>
  requestNoContent(`/workspaces/${workspaceId}/mailboxes/${mailboxId}/access/${userId}`, { method: 'DELETE' });

export interface InboxFilter {
  mailbox?: string;
  domain?: string;
  sender?: string;
  q?: string;
  unread?: boolean;
  lead?: string;
  /** Conversations answering warm-up tests, which the main Inbox leaves out. */
  warmup?: boolean;
}

export function inboxQuery(filter: InboxFilter, cursor?: string): string {
  const params = new URLSearchParams();
  if (filter.mailbox) params.set('mailbox', filter.mailbox);
  if (filter.domain) params.set('domain', filter.domain);
  if (filter.sender) params.set('sender', filter.sender);
  if (filter.q) params.set('q', filter.q);
  if (filter.unread) params.set('unread', '1');
  if (filter.lead) params.set('lead', filter.lead);
  if (filter.warmup) params.set('warmup', '1');
  if (cursor) params.set('cursor', cursor);
  const text = params.toString();
  return text ? `?${text}` : '';
}

export const getConversations = (workspaceId: string, filter: InboxFilter, cursor?: string) =>
  request(`/workspaces/${workspaceId}/inbox/conversations${inboxQuery(filter, cursor)}`, conversationPage);
export const getConversation = (workspaceId: string, conversationId: string) =>
  request(`/workspaces/${workspaceId}/inbox/conversations/${conversationId}`, conversationDetail);
export const getInboxSenders = (workspaceId: string) =>
  request(`/workspaces/${workspaceId}/inbox/senders`, inboxSenderList);
export const getMatchReviews = (workspaceId: string) =>
  request(`/workspaces/${workspaceId}/inbox/reviews`, matchReviewList);
export const resolveMatchReview = (workspaceId: string, reviewId: string, decision: 'link' | 'dismiss') =>
  requestNoContent(`/workspaces/${workspaceId}/inbox/reviews/${reviewId}`, {
    method: 'POST',
    body: json({ decision }),
  });
export const getLeadConversations = (workspaceId: string, leadId: string) =>
  request(`/workspaces/${workspaceId}/leads/${leadId}/conversations`, leadConversations);

// Domain health, protection and recipient history (S04)
export const getDeliverability = (workspaceId: string) =>
  request(`/workspaces/${workspaceId}/deliverability`, deliverabilityOverview);
export const checkDomainsNow = (workspaceId: string) =>
  request(`/workspaces/${workspaceId}/deliverability/check`, queuedResponse, { method: 'POST' });
export const refreshBlocklist = (workspaceId: string) =>
  request(`/workspaces/${workspaceId}/deliverability/blocklist/refresh`, queuedResponse, { method: 'POST' });
export const setDkimSelectors = (workspaceId: string, domain: string, selectors: string[]) =>
  request(`/workspaces/${workspaceId}/deliverability/domains/${encodeURIComponent(domain)}/selectors`, queuedResponse, {
    method: 'PUT',
    body: json({ selectors }),
  });
export const saveHetrixToolsKey = (workspaceId: string, apiKey: string) =>
  requestNoContent(`/workspaces/${workspaceId}/deliverability/hetrixtools`, { method: 'PUT', body: json({ apiKey }) });
export const removeHetrixToolsKey = (workspaceId: string) =>
  requestNoContent(`/workspaces/${workspaceId}/deliverability/hetrixtools`, { method: 'DELETE' });
// S10: Google Postmaster Tools.
export const getPostmaster = (workspaceId: string, query: { domain?: string; days?: number } = {}) => {
  const params = new URLSearchParams();
  if (query.domain) params.set('domain', query.domain);
  if (query.days) params.set('days', String(query.days));
  const qs = params.toString();
  return request(`/workspaces/${workspaceId}/deliverability/postmaster${qs ? `?${qs}` : ''}`, postmasterOverview);
};
export const connectPostmaster = (workspaceId: string) =>
  request(`/workspaces/${workspaceId}/deliverability/postmaster/connect`, postmasterConnectResponse, {
    method: 'POST',
  });
export const refreshPostmaster = (workspaceId: string) =>
  request(`/workspaces/${workspaceId}/deliverability/postmaster/refresh`, postmasterRefreshResponse, {
    method: 'POST',
  });
export const disconnectPostmaster = (workspaceId: string) =>
  request(`/workspaces/${workspaceId}/deliverability/postmaster/disconnect`, postmasterDisconnectResponse, {
    method: 'POST',
  });
export const releaseHold = (workspaceId: string, holdId: string, note: string) =>
  request(`/workspaces/${workspaceId}/holds/${holdId}/release`, holdView, { method: 'POST', body: json({ note }) });
export const getProtection = (workspaceId: string) =>
  request(`/workspaces/${workspaceId}/protection`, protectionOverview);
export interface SuppressionFilter {
  state?: 'active' | 'withdrawn';
  reason?: string;
  q?: string;
  page?: number;
}
export function suppressionQuery(filter: SuppressionFilter): string {
  const params = new URLSearchParams();
  if (filter.state && filter.state !== 'active') params.set('state', filter.state);
  if (filter.reason) params.set('reason', filter.reason);
  if (filter.q) params.set('q', filter.q);
  if (filter.page && filter.page > 1) params.set('page', String(filter.page));
  const text = params.toString();
  return text ? `?${text}` : '';
}
export const getDoNotContact = (workspaceId: string, filter: SuppressionFilter) =>
  request(`/workspaces/${workspaceId}/do-not-contact${suppressionQuery(filter)}`, suppressionPage);
export const checkAddress = (workspaceId: string, email: string) =>
  request(`/workspaces/${workspaceId}/do-not-contact/check`, addressCheckResponse, {
    method: 'POST',
    body: json({ email }),
  });
export const addDoNotContact = (
  workspaceId: string,
  input: { email: string; reason: 'manual' | 'recipient_request'; note?: string },
) => request(`/workspaces/${workspaceId}/do-not-contact`, addressCheckResponse, { method: 'POST', body: json(input) });
export const confirmOptOut = (workspaceId: string, leadId: string, note?: string) =>
  request(`/workspaces/${workspaceId}/leads/${leadId}/opt-out`, leadDetail, {
    method: 'POST',
    body: json(note ? { note } : {}),
  });
export const holdLead = (workspaceId: string, leadId: string, note: string) =>
  request(`/workspaces/${workspaceId}/leads/${leadId}/holds`, leadDetail, { method: 'POST', body: json({ note }) });
export function companiesQuery(filter: { q?: string; held?: boolean; page?: number }): string {
  const params = new URLSearchParams();
  if (filter.q) params.set('q', filter.q);
  if (filter.held) params.set('held', '1');
  if (filter.page && filter.page > 1) params.set('page', String(filter.page));
  const text = params.toString();
  return text ? `?${text}` : '';
}
export const getCompanies = (workspaceId: string, filter: { q?: string; held?: boolean; page?: number }) =>
  request(`/workspaces/${workspaceId}/companies${companiesQuery(filter)}`, companyPage);
export const getCompany = (workspaceId: string, key: string) =>
  request(`/workspaces/${workspaceId}/company?key=${encodeURIComponent(key)}`, companyDetail);
export const holdCompany = (workspaceId: string, key: string, note: string) =>
  request(`/workspaces/${workspaceId}/company/holds`, companyDetail, { method: 'POST', body: json({ key, note }) });

// Campaigns, approvals and simulation (S05). Nothing here sends.
export const listCampaigns = (workspaceId: string) => request(`/workspaces/${workspaceId}/campaigns`, campaignList);
export const createCampaign = (
  workspaceId: string,
  name: string,
  timeZone?: string,
  choices: { approvalMode?: string; writingMethod?: string } = {},
) =>
  request(`/workspaces/${workspaceId}/campaigns`, campaignDetail, {
    method: 'POST',
    body: json({ name, ...(timeZone ? { timeZone } : {}), ...choices }),
  });
export const deleteCampaign = (workspaceId: string, campaignId: string, expectedRevision: number) =>
  requestNoContent(`/workspaces/${workspaceId}/campaigns/${campaignId}/delete`, {
    method: 'POST',
    body: json({ expectedRevision, confirm: 'delete' }),
  });
export const getCampaign = (workspaceId: string, campaignId: string) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}`, campaignDetail);
export const saveCampaign = (workspaceId: string, campaignId: string, input: SaveCampaignRequest) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}`, campaignDetail, { method: 'PUT', body: json(input) });
export const setApprovalMode = (workspaceId: string, campaignId: string, expectedRevision: number, mode: string) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/mode`, campaignDetail, {
    method: 'POST',
    body: json({ expectedRevision, mode }),
  });
export const setCampaignArchived = (
  workspaceId: string,
  campaignId: string,
  expectedRevision: number,
  archived: boolean,
) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/${archived ? 'archive' : 'restore'}`, campaignDetail, {
    method: 'POST',
    body: json({ expectedRevision }),
  });
const campaignQuery = (params: Record<string, string | number | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    if (v !== undefined && v !== '' && !(k === 'page' && v === 1)) p.set(k, String(v));
  const text = p.toString();
  return text ? `?${text}` : '';
};
export const getAudience = (
  workspaceId: string,
  campaignId: string,
  params: { page?: number; q?: string; flag?: string },
) => request(`/workspaces/${workspaceId}/campaigns/${campaignId}/audience${campaignQuery(params)}`, audiencePage);
export const searchAudienceLeads = (workspaceId: string, campaignId: string, q: string) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/lead-search${campaignQuery({ q })}`, audienceSearch);
export const updateAudience = (workspaceId: string, campaignId: string, input: AudienceUpdateRequest) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/audience`, audienceUpdateResult, {
    method: 'POST',
    body: json(input),
  });
export const getCampaignChecks = (workspaceId: string, campaignId: string) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/checks`, campaignChecks);
/** People per mailbox for these mailboxes (the builder's current, possibly unsaved, choice). */
export const getSenderDistribution = (workspaceId: string, campaignId: string, mailboxIds: readonly string[]) =>
  request(
    `/workspaces/${workspaceId}/campaigns/${campaignId}/sender-distribution?mailboxIds=${encodeURIComponent(mailboxIds.join(','))}`,
    senderDistribution,
  );
export const getRecipients = (
  workspaceId: string,
  campaignId: string,
  params: { page?: number; q?: string; status?: string; reason?: string },
) => request(`/workspaces/${workspaceId}/campaigns/${campaignId}/recipients${campaignQuery(params)}`, recipientPage);
export const getDraft = (workspaceId: string, campaignId: string, leadId: string) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/drafts/${leadId}`, draftView);
export const editDraft = (
  workspaceId: string,
  campaignId: string,
  leadId: string,
  step: string,
  input: { fingerprint: string; subject?: string; body?: string; revert?: boolean; origin?: 'manual' | 'pasted' },
) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/drafts/${leadId}/${step}/edit`, draftView, {
    method: 'POST',
    body: json(input),
  });
export const decideDraft = (
  workspaceId: string,
  campaignId: string,
  leadId: string,
  step: string,
  input: { decision: 'approved' | 'rejected'; fingerprint: string; note?: string },
) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/drafts/${leadId}/${step}/decision`, draftView, {
    method: 'POST',
    body: json(input),
  });
export const acknowledgeWarning = (
  workspaceId: string,
  campaignId: string,
  input: { step: string; leadId: string | null; fingerprint: string; code: string },
) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/acknowledgments`, acknowledged, {
    method: 'POST',
    body: json(input),
  });
export const getApprovalQueue = (
  workspaceId: string,
  campaignId: string,
  params: { page?: number; q?: string; state?: string; step?: string },
) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/approval-queue${campaignQuery(params)}`, approvalQueue);
export const approveBatch = (
  workspaceId: string,
  campaignId: string,
  items: { leadId: string; step: string; fingerprint: string }[],
) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/batch-approvals`, batchApprovalResult, {
    method: 'POST',
    body: json({ items }),
  });
export const getPlan = (workspaceId: string, campaignId: string) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/plan`, planView);
export const approvePlan = (workspaceId: string, campaignId: string, fingerprint: string, revision: number) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/plan-approval`, planView, {
    method: 'POST',
    body: json({ fingerprint, revision }),
  });
export const recordPermission = (
  workspaceId: string,
  campaignId: string,
  input: {
    leadIds?: string[];
    allMissing?: boolean;
    audienceDigest?: string;
    reinstateWithdrawn?: boolean;
    basis: string;
    reference: string;
  },
) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/permissions`, recordPermissionResult, {
    method: 'POST',
    body: json(input),
  });
export const withdrawPermission = (workspaceId: string, campaignId: string, leadId: string, note: string) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/drafts/${leadId}/permission/withdraw`, draftView, {
    method: 'POST',
    body: json({ note }),
  });
export const simulateCampaign = (workspaceId: string, campaignId: string, scope: 'eligible' | 'approved') =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/simulate`, simulationResult, {
    method: 'POST',
    body: json({ scope }),
  });
/** What the schedule preview plans from (eligible people by mailbox, other campaigns' work). Reads only. */
export const getScheduleLoad = (workspaceId: string, campaignId: string, timeZone: string) =>
  request(
    `/workspaces/${workspaceId}/campaigns/${campaignId}/schedule-load?timeZone=${encodeURIComponent(timeZone)}`,
    scheduleLoad,
  );
export const getApprovalsOverview = (workspaceId: string, campaignId: string | null = null) =>
  request(
    `/workspaces/${workspaceId}/approvals${campaignId ? `?campaign=${encodeURIComponent(campaignId)}` : ''}`,
    approvalsOverview,
  );

// Sending, emergency stop, notifications, replies, handoff and placement tests (S06).
// The worker sends; these calls only record decisions and requests.
export const getSendingOverview = (workspaceId: string) =>
  request(`/workspaces/${workspaceId}/sending`, sendingOverview);
export const emergencyStop = (workspaceId: string, note?: string) =>
  request(`/workspaces/${workspaceId}/sending/stop`, stopResult, {
    method: 'POST',
    body: json(note ? { note } : {}),
  });
export const getResumePreview = (workspaceId: string) =>
  request(`/workspaces/${workspaceId}/sending/resume-preview`, resumePreview);
export const resumeSending = (workspaceId: string) =>
  request(`/workspaces/${workspaceId}/sending/resume`, resumeResult, {
    method: 'POST',
    body: json({ confirm: true }),
  });
export const setDailyLimit = (workspaceId: string, dailyLimit: number) =>
  request(`/workspaces/${workspaceId}/sending/limit`, sendingOverview, {
    method: 'PUT',
    body: json({ dailyLimit }),
  });
// Global sending limits and Sending Activity. Limits are enforced by the worker; these calls read and save them.
export const getGlobalLimits = (workspaceId: string) =>
  request(`/workspaces/${workspaceId}/sending/limits`, globalLimitsView);
export const saveGlobalLimits = (workspaceId: string, body: GlobalLimitsUpdate) =>
  request(`/workspaces/${workspaceId}/sending/limits`, globalLimitsView, { method: 'PUT', body: json(body) });
export const setReportingTimeZone = (workspaceId: string, timeZone: string) =>
  request(`/workspaces/${workspaceId}/sending/reporting-time-zone`, globalLimitsView, {
    method: 'PUT',
    body: json({ timeZone }),
  });
const activityParams = (q: Partial<ActivityQuery>) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(q) as [string, string | number | undefined][])
    if (v !== undefined && v !== '') s.set(k, String(v));
  const text = s.toString();
  return text ? `?${text}` : '';
};
export const getActivityToday = (workspaceId: string, q: Partial<ActivityQuery> = {}) =>
  request(`/workspaces/${workspaceId}/sending/activity/today${activityParams(q)}`, activityToday);
export const getActivityHistory = (workspaceId: string, q: Partial<ActivityQuery> = {}) =>
  request(`/workspaces/${workspaceId}/sending/activity/history${activityParams(q)}`, activityHistory);
export const getActivityUpcoming = (workspaceId: string, q: Partial<ActivityQuery> = {}) =>
  request(`/workspaces/${workspaceId}/sending/activity/upcoming${activityParams(q)}`, activityUpcoming);
export const getActivityRecords = (workspaceId: string, q: Partial<ActivityQuery> = {}) =>
  request(`/workspaces/${workspaceId}/sending/activity/records${activityParams(q)}`, activityRecords);
export const getCampaignRun = (workspaceId: string, campaignId: string) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/sending`, campaignRun);
export const launchCampaign = (
  workspaceId: string,
  campaignId: string,
  input: { expectedRevision: number; confirmPeople: number },
) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/launch`, launchResult, {
    method: 'POST',
    body: json(input),
  });
export const campaignRunAction = (
  workspaceId: string,
  campaignId: string,
  action: 'pause' | 'resume' | 'cancel',
  note?: string,
) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/sending/${action}`, campaignRun, {
    method: 'POST',
    body: json(note ? { note } : {}),
  });
export const getCampaignMessages = (workspaceId: string, campaignId: string, status: string, page: number) =>
  request(
    `/workspaces/${workspaceId}/campaigns/${campaignId}/sending/messages?status=${encodeURIComponent(status)}${page > 1 ? `&page=${String(page)}` : ''}`,
    intentPage,
  );
export const resolveMessage = (workspaceId: string, intentId: string, outcome: 'sent' | 'not_sent', note: string) =>
  request(`/workspaces/${workspaceId}/sending/intents/${intentId}/resolve`, queuedIntent, {
    method: 'POST',
    body: json({ outcome, note }),
  });
export const getNotifications = (workspaceId: string, all = false) =>
  request(`/workspaces/${workspaceId}/notifications${all ? '?all=1' : ''}`, notificationList);
export const dismissNotification = (workspaceId: string, id: string) =>
  requestNoContent(`/workspaces/${workspaceId}/notifications/${id}/dismiss`, { method: 'POST' });
export const dismissAllNotifications = (workspaceId: string) =>
  requestNoContent(`/workspaces/${workspaceId}/notifications/dismiss-all`, { method: 'POST' });
export const getConversationOutbound = (workspaceId: string, conversationId: string) =>
  request(`/workspaces/${workspaceId}/inbox/conversations/${conversationId}/outbound`, conversationOutbound);
// Compose: one manual email. The API saves drafts and records a confirmed email; only the worker sends it.
export const getManualRecipients = (workspaceId: string, q: string) =>
  request(
    `/workspaces/${workspaceId}/compose/recipients${q ? `?q=${encodeURIComponent(q)}` : ''}`,
    manualRecipientList,
  );
export const addManualRecipientLead = (workspaceId: string, email: string) =>
  request(`/workspaces/${workspaceId}/compose/recipients/lead`, manualRecipientLead, {
    method: 'POST',
    body: json({ email }),
  });
export const getComposeOverview = (workspaceId: string) =>
  request(`/workspaces/${workspaceId}/compose`, composeOverview);
export const getComposeDrafts = (workspaceId: string) =>
  request(`/workspaces/${workspaceId}/compose/drafts`, composeDraftList);
export const getComposeDraft = (workspaceId: string, id: string) =>
  request(`/workspaces/${workspaceId}/compose/drafts/${id}`, composeDraft);
export const createComposeDraft = (workspaceId: string, content: ComposeContentInput) =>
  request(`/workspaces/${workspaceId}/compose/drafts`, composeDraft, { method: 'POST', body: json({ content }) });
export const saveComposeDraft = (
  workspaceId: string,
  id: string,
  expectedRevision: number,
  content: ComposeContentInput,
) =>
  request(`/workspaces/${workspaceId}/compose/drafts/${id}`, composeDraft, {
    method: 'PUT',
    body: json({ expectedRevision, content }),
  });
export const deleteComposeDraft = (workspaceId: string, id: string) =>
  requestNoContent(`/workspaces/${workspaceId}/compose/drafts/${id}`, { method: 'DELETE' });
export const checkComposeRecipient = (workspaceId: string, recipient: string) =>
  request(`/workspaces/${workspaceId}/compose/recipient`, recipientCheck, {
    method: 'POST',
    body: json({ recipient }),
  });
export const previewCompose = (
  workspaceId: string,
  input: { composeId: string | null; content: ComposeContentInput; schedule: ComposeScheduleInput | null },
) => request(`/workspaces/${workspaceId}/compose/preview`, composePreview, { method: 'POST', body: json(input) });
export const sendCompose = (
  workspaceId: string,
  input: {
    composeId: string;
    expectedRevision: number;
    content: ComposeContentInput;
    schedule: ComposeScheduleInput | null;
    fingerprint: string;
    permission?: ComposeSendRequest['permission'];
  },
) =>
  request(`/workspaces/${workspaceId}/compose/send`, composeResult, {
    method: 'POST',
    body: json({ ...input, confirm: true }),
  });
export const getManualEmails = (workspaceId: string, which: 'open' | 'recent') =>
  request(`/workspaces/${workspaceId}/compose/emails?which=${which}`, manualEmailList);
export const getManualEmail = (workspaceId: string, id: string) =>
  request(`/workspaces/${workspaceId}/compose/emails/${id}`, manualEmail);
export const editManualEmail = (
  workspaceId: string,
  id: string,
  input: {
    expectedRevision: number;
    content: ComposeContentInput;
    schedule: ComposeScheduleInput | null;
    fingerprint: string;
    permission?: ComposeSendRequest['permission'];
  },
) =>
  request(`/workspaces/${workspaceId}/compose/emails/${id}`, composeResult, {
    method: 'PUT',
    body: json({ ...input, confirm: true }),
  });
export const rescheduleManualEmail = (
  workspaceId: string,
  id: string,
  expectedRevision: number,
  schedule: ComposeScheduleInput,
) =>
  request(`/workspaces/${workspaceId}/compose/emails/${id}/reschedule`, composeResult, {
    method: 'POST',
    body: json({ expectedRevision, schedule, confirm: true }),
  });
export const cancelManualEmail = (workspaceId: string, id: string, expectedRevision: number) =>
  request(`/workspaces/${workspaceId}/compose/emails/${id}/cancel`, composeResult, {
    method: 'POST',
    body: json({ expectedRevision, confirm: true }),
  });
export const sendReply = (workspaceId: string, conversationId: string, operationKey: string, body: string) =>
  request(`/workspaces/${workspaceId}/inbox/conversations/${conversationId}/reply`, queuedIntent, {
    method: 'POST',
    body: json({ operationKey, body, confirm: true }),
  });
export const markInterested = (workspaceId: string, conversationId: string) =>
  request(`/workspaces/${workspaceId}/inbox/conversations/${conversationId}/interested`, conversationOutbound, {
    method: 'POST',
    body: json({ confirm: true }),
  });
export const getPlacementTests = (workspaceId: string) =>
  request(`/workspaces/${workspaceId}/placement-tests`, placementOverview);
export const addTestAddress = (workspaceId: string, address: string) =>
  request(`/workspaces/${workspaceId}/placement-tests/addresses`, placementOverview, {
    method: 'POST',
    body: json({ address }),
  });
export const removeTestAddress = (workspaceId: string, addressId: string) =>
  request(`/workspaces/${workspaceId}/placement-tests/addresses/${addressId}`, placementOverview, {
    method: 'DELETE',
  });
export const sendPlacementTest = (
  workspaceId: string,
  input: { operationKey: string; mailboxId: string; address: string; subject: string; body: string },
) =>
  request(`/workspaces/${workspaceId}/placement-tests`, queuedIntent, {
    method: 'POST',
    body: json({ ...input, confirm: true }),
  });
export const recordPlacementObservation = (
  workspaceId: string,
  testId: string,
  input: {
    folder: string;
    testProvider: string;
    observedOn: string;
    spf: string;
    dkim: string;
    dmarc: string;
    note?: string;
  },
) =>
  request(`/workspaces/${workspaceId}/placement-tests/${testId}/observation`, placementOverview, {
    method: 'POST',
    body: json(input),
  });

// Warm-up: ramps, consenting test recipients and scheduled delivery tests. Every change answers with the overview.
const warmupCall = (workspaceId: string, path: string, method: string, body?: unknown) =>
  request(`/workspaces/${workspaceId}/warmup${path}`, warmupOverview, {
    method,
    ...(body === undefined ? {} : { body: json(body) }),
  });
export const getWarmup = (workspaceId: string) => request(`/workspaces/${workspaceId}/warmup`, warmupOverview);
export const saveWarmupRamps = (workspaceId: string, input: RampRequest) =>
  warmupCall(workspaceId, '/ramps', 'PUT', input);
export const warmupRampAction = (workspaceId: string, input: RampActionRequest) =>
  warmupCall(workspaceId, '/ramps/actions', 'POST', input);
export const saveWarmupRecipient = (workspaceId: string, input: TestRecipientRequest) =>
  warmupCall(workspaceId, '/recipients', 'POST', input);
export const updateWarmupRecipient = (workspaceId: string, recipientId: string, input: TestRecipientUpdate) =>
  warmupCall(workspaceId, `/recipients/${recipientId}`, 'PATCH', input);
export const removeWarmupRecipient = (workspaceId: string, recipientId: string) =>
  warmupCall(workspaceId, `/recipients/${recipientId}`, 'DELETE');
export const saveWarmupSchedule = (workspaceId: string, input: TestScheduleRequest) =>
  warmupCall(workspaceId, '/schedule', 'PUT', input);
export const activateWarmupSchedule = (workspaceId: string, revision: number) =>
  warmupCall(workspaceId, '/schedule/activate', 'POST', { revision, confirm: true });
export const stopWarmupSchedule = (workspaceId: string, action: 'pause' | 'stop') =>
  warmupCall(workspaceId, `/schedule/${action}`, 'POST');

/** A fresh key for one manual action, so a repeated click never sends twice. */
export const newOperationKey = (): string =>
  `op_${Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')}`;

// Optional AI, writing samples, research, labels, outcomes, timeline and results (S07).
// AI requests are queued for the worker with the payer chosen; nothing here approves or sends.
export const getAiOverview = (workspaceId: string) => request(`/workspaces/${workspaceId}/ai`, aiOverview);
export const getSamples = (workspaceId: string) => request(`/workspaces/${workspaceId}/writing-samples`, sampleList);
export const getDraftAi = (workspaceId: string, campaignId: string, leadId: string, step: string) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/drafts/${leadId}/${step}/ai`, draftAiPreview);
export const generateDraft = (
  workspaceId: string,
  campaignId: string,
  leadId: string,
  step: string,
  input: { payer: string; fingerprint: string; operationKey: string; regenerate?: boolean },
) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/drafts/${leadId}/${step}/generate`, aiTaskView, {
    method: 'POST',
    body: json({ ...input, confirm: true }),
  });
export const getAiTask = (workspaceId: string, taskId: string) =>
  request(`/workspaces/${workspaceId}/ai/tasks/${taskId}`, aiTaskView);
export const checkAiTask = (workspaceId: string, taskId: string) =>
  request(`/workspaces/${workspaceId}/ai/tasks/${taskId}/check`, aiTaskView, { method: 'POST' });

// Free trial, drafting units, purchases and batch AI drafts (S08). Units are added only after the
// payment provider confirms a payment to the server; nothing here grants units by itself.
export const getCredits = (workspaceId: string) => request(`/workspaces/${workspaceId}/credits`, creditsOverview);
export const getOrder = (workspaceId: string, orderId: string) =>
  request(`/workspaces/${workspaceId}/billing/orders/${orderId}`, orderView);
export const getAiBatch = (
  workspaceId: string,
  campaignId: string,
  step: string,
  options: { leadIds?: string[]; replace?: boolean } = {},
) =>
  request(
    `/workspaces/${workspaceId}/campaigns/${campaignId}/ai-batch?step=${encodeURIComponent(step)}${options.leadIds?.length ? `&leadIds=${options.leadIds.join(',')}` : ''}${options.replace ? '&replace=1' : ''}`,
    batchPreview,
  );
export const startAiBatch = (
  workspaceId: string,
  campaignId: string,
  input: {
    step: string;
    payer: string;
    expectedCount: number;
    operationKey: string;
    leadIds?: string[];
    replace?: boolean;
  },
) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/ai-batch`, batchResult, {
    method: 'POST',
    body: json({ ...input, confirm: true }),
  });
export const getResearch = (workspaceId: string, campaignId: string) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/research`, researchOverview);
export const requestResearch = (workspaceId: string, campaignId: string, companyKey: string, url: string) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/research`, createdId, {
    method: 'POST',
    body: json({ companyKey, url }),
  });
export const decideFact = (workspaceId: string, factId: string, decision: 'approved' | 'rejected') =>
  request(`/workspaces/${workspaceId}/research/facts/${factId}/decision`, factView, {
    method: 'POST',
    body: json({ decision }),
  });
export const getConversationLabels = (workspaceId: string, conversationId: string) =>
  request(`/workspaces/${workspaceId}/inbox/conversations/${conversationId}/labels`, conversationLabels);
export const labelReply = (workspaceId: string, messageId: string, label: string) =>
  request(`/workspaces/${workspaceId}/inbox/messages/${messageId}/label`, conversationLabels, {
    method: 'POST',
    body: json({ label }),
  });
export const suggestLabel = (workspaceId: string, messageId: string, payer: string, operationKey: string) =>
  request(`/workspaces/${workspaceId}/inbox/messages/${messageId}/suggest`, aiTaskView, {
    method: 'POST',
    body: json({ payer, operationKey, confirm: true }),
  });
export const getOutcomes = (workspaceId: string, leadId: string) =>
  request(`/workspaces/${workspaceId}/leads/${leadId}/outcomes`, outcomeList);
export const recordOutcome = (
  workspaceId: string,
  leadId: string,
  input: { outcome: string; campaignId: string | null; note?: string },
) => request(`/workspaces/${workspaceId}/leads/${leadId}/outcomes`, outcomeList, { method: 'POST', body: json(input) });
export const withdrawOutcome = (workspaceId: string, leadId: string, outcomeId: string) =>
  request(`/workspaces/${workspaceId}/leads/${leadId}/outcomes/${outcomeId}/withdraw`, outcomeList, { method: 'POST' });
export const getTimeline = (workspaceId: string, leadId: string) =>
  request(`/workspaces/${workspaceId}/leads/${leadId}/timeline`, leadTimelineView);

const resultsQueryString = (params: Record<string, string | number | undefined | null>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
};
export const getResults = (
  workspaceId: string,
  params: { campaignId?: string; mailboxId?: string; from?: string; to?: string },
) => request(`/workspaces/${workspaceId}/results${resultsQueryString(params)}`, resultsView);
export const getActivityTrend = (workspaceId: string, params: { from?: string; to?: string; mailboxId?: string }) =>
  request(`/workspaces/${workspaceId}/results/trend${resultsQueryString(params)}`, activityTrendView);
export const getMailboxActivity = (workspaceId: string, params: { from?: string; to?: string; mailboxId?: string }) =>
  request(`/workspaces/${workspaceId}/results/mailboxes${resultsQueryString(params)}`, mailboxActivityView);
export const getResultContacts = (
  workspaceId: string,
  params: { campaignId?: string; mailboxId?: string; from?: string; to?: string; filter?: string; page?: number },
) => request(`/workspaces/${workspaceId}/results/contacts${resultsQueryString(params)}`, resultContactsPage);

// Final revamp: audience review, outreach history, website attribution and analytics
export const reviewAudience = (workspaceId: string, campaignId: string, source: AudienceSourceInput) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/audience/review`, audienceReview, {
    method: 'POST',
    body: json(source),
  });
export const getLeadOutreach = (workspaceId: string, leadId: string) =>
  request(`/workspaces/${workspaceId}/leads/${leadId}/outreach`, outreachRow);
export const getWebsiteSettings = (workspaceId: string) =>
  request(`/workspaces/${workspaceId}/website`, websiteSettings);
export const saveAttribution = (workspaceId: string, input: AttributionRequest) =>
  request(`/workspaces/${workspaceId}/website/attribution`, websiteSettings, { method: 'PUT', body: json(input) });
export const setAttributionCode = (workspaceId: string, mailboxId: string, code: string) =>
  request(`/workspaces/${workspaceId}/website/codes/${mailboxId}`, websiteSettings, {
    method: 'PUT',
    body: json({ code }),
  });
/** Mailbox-level website attribution: turn on (or change) one mailbox's own website link. */
export const setMailboxWebsiteLink = (workspaceId: string, mailboxId: string, url: string) =>
  request(`/workspaces/${workspaceId}/website/mailboxes/${mailboxId}/link`, websiteSettings, {
    method: 'PUT',
    body: json({ url }),
  });
export const disableMailboxWebsiteLink = (workspaceId: string, mailboxId: string) =>
  request(`/workspaces/${workspaceId}/website/mailboxes/${mailboxId}/link`, websiteSettings, { method: 'DELETE' });
export const connectAnalytics = (workspaceId: string, input: AnalyticsConnectRequest) =>
  request(`/workspaces/${workspaceId}/website/analytics`, websiteSettings, { method: 'PUT', body: json(input) });
export const disconnectAnalytics = (workspaceId: string) =>
  request(`/workspaces/${workspaceId}/website/analytics`, websiteSettings, { method: 'DELETE' });
export const refreshAnalytics = (workspaceId: string) =>
  request(`/workspaces/${workspaceId}/website/analytics/refresh`, websiteSettings, { method: 'POST' });
export const getPerformance = (workspaceId: string, days: number) =>
  request(`/workspaces/${workspaceId}/results/performance?days=${String(days)}`, performanceView);

// Writing methods, structures and External AI (final revamp, round 2). Nothing here approves or sends.
export const getStructures = (workspaceId: string) => request(`/workspaces/${workspaceId}/structures`, structureList);
export const createStructure = (workspaceId: string, input: EmailStructureInput) =>
  request(`/workspaces/${workspaceId}/structures`, structureView, { method: 'POST', body: json(input) });
export const updateStructureById = (workspaceId: string, id: string, input: EmailStructureInput) =>
  request(`/workspaces/${workspaceId}/structures/${id}`, structureView, { method: 'PUT', body: json(input) });
export const deleteStructure = (workspaceId: string, id: string) =>
  requestNoContent(`/workspaces/${workspaceId}/structures/${id}`, { method: 'DELETE' });
export const getWritingPage = (
  workspaceId: string,
  campaignId: string,
  params: { page?: number; q?: string; filter?: string },
) => request(`/workspaces/${workspaceId}/campaigns/${campaignId}/writing${campaignQuery(params)}`, writingPage);
export const applyStructure = (
  workspaceId: string,
  campaignId: string,
  input: {
    scope: 'missing' | 'selected' | 'all';
    leadIds?: string[];
    steps: string[];
    replace?: boolean;
    expectedRevision: number;
  },
) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/writing/apply`, applyStructureResult, {
    method: 'POST',
    body: json(input),
  });
export const getExternalOverview = (workspaceId: string, campaignId: string, batchSize: number, include: string) =>
  request(
    `/workspaces/${workspaceId}/campaigns/${campaignId}/external?batchSize=${String(batchSize)}&include=${encodeURIComponent(include)}`,
    externalOverview,
  );
export const createExternalBatch = (
  workspaceId: string,
  campaignId: string,
  input: {
    batchSize: number;
    include: string;
    retryOf?: string;
    expectedRevision: number;
    includeEarlierEmail?: boolean;
  },
) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/external/batches`, externalBatchDetail, {
    method: 'POST',
    body: json(input),
  });
/** The field picker: coverage, privacy, a size estimate and a sample, computed on the server. */
export const getShareFields = (
  workspaceId: string,
  campaignId: string,
  query: {
    writer: 'external' | 'builtin';
    batchSize?: number;
    include?: string;
    selection?: { fields: readonly string[]; extraFields: readonly string[] };
  },
) => {
  const p = new URLSearchParams({ writer: query.writer });
  if (query.batchSize) p.set('batchSize', String(query.batchSize));
  if (query.include) p.set('include', query.include);
  if (query.selection) {
    p.set('fields', query.selection.fields.join(','));
    p.set('extra', JSON.stringify(query.selection.extraFields));
  }
  return request(`/workspaces/${workspaceId}/campaigns/${campaignId}/share-fields?${p.toString()}`, shareFieldsView);
};
/** Steps deleting a lead cancelled, and whether each could go out again now (after a restore). */
export const getOutreachResume = (workspaceId: string, leadId: string) =>
  request(`/workspaces/${workspaceId}/leads/${leadId}/outreach-resume`, outreachResumeView);
/** Resume exactly these cancelled steps, each as a new linked message; repeated requests write nothing new. */
export const resumeOutreach = (workspaceId: string, leadId: string, intentIds: string[]) =>
  request(`/workspaces/${workspaceId}/leads/${leadId}/outreach-resume`, outreachResumeResult, {
    method: 'POST',
    body: json({ intentIds }),
  });
export const getExternalBatch = (workspaceId: string, campaignId: string, batchId: string) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/external/batches/${batchId}`, externalBatchDetail);
export const readExternalAnswer = (
  workspaceId: string,
  campaignId: string,
  batchId: string,
  input: { raw: string; replace?: boolean; includeFlagged?: boolean },
  write: boolean,
) =>
  request(
    `/workspaces/${workspaceId}/campaigns/${campaignId}/external/batches/${batchId}/${write ? 'import' : 'validate'}`,
    importReport,
    { method: 'POST', body: json(input) },
  );
export const getAiProgress = (workspaceId: string, campaignId: string, taskIds: string[]) =>
  request(`/workspaces/${workspaceId}/campaigns/${campaignId}/ai-progress`, aiProgress, {
    method: 'POST',
    body: json({ taskIds }),
  });
