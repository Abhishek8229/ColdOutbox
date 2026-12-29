import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState, type ReactNode } from 'react';
import type { WorkspaceDetail } from '@coldoutbox/contracts';
import { emergencyStop, getResumePreview, getSendingOverview, resumeSending } from '../api.ts';
import { workspaceKey } from './workspace.ts';
import { StopIcon } from './icons.ts';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { errorText, formatDateTime } from './common.tsx';
import { plural } from './leads.tsx';

/**
 * S06 shell pieces: the emergency stop, visible wherever sending is possible
 * (1.07), the banner while it is on, and the notifications tab with its count
 * (1.56). The server decides; these only show its answer.
 */

export const sendingKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'sending'] as const;
export const notificationsKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'notifications'] as const;

export function useSendingOverview(workspaceId: string) {
  return useQuery({
    queryKey: sendingKey(workspaceId),
    queryFn: () => getSendingOverview(workspaceId),
    refetchInterval: 20_000,
  });
}

/**
 * The overview has not arrived: its request failed or is taking more than a few seconds. Whether sending is on
 * is then unknown, and the stop must still be offered.
 */
function useOverviewUnknown(query: { data: unknown; isError: boolean; failureCount: number }): boolean {
  const [slow, setSlow] = useState(false);
  const missing = query.data === undefined;
  useEffect(() => {
    if (!missing) return;
    const timer = window.setTimeout(() => {
      setSlow(true);
    }, 3000);
    return () => {
      window.clearTimeout(timer);
      setSlow(false);
    };
  }, [missing]);
  return missing && (query.isError || query.failureCount > 0 || slow);
}

/** Whether this person may stop sending right now (allowed and not already stopped). */
export function useCanStop(workspace: WorkspaceDetail | undefined): boolean {
  return useStopState(workspace).canStop;
}

/**
 * Where the emergency stop lives. While messages are waiting, scheduled or being handed to a provider
 * ("sending is active") it is a red key in the top bar, on every screen and on phones; otherwise it sits in
 * the profile menu (owner decision, Phase 2). Both open the same confirmation; the server decides.
 */
export function useStopState(workspace: WorkspaceDetail | undefined): {
  canStop: boolean;
  active: boolean;
  stopped: boolean;
} {
  const allowed = workspace?.permissions.includes('sending.stop') ?? false;
  const overview = useQuery({
    queryKey: sendingKey(workspace?.id ?? ''),
    queryFn: () => getSendingOverview(workspace?.id ?? ''),
    refetchInterval: 20_000,
    enabled: allowed,
  });
  const data = overview.data;
  const unknown = useOverviewUnknown(overview) && allowed;
  const stopped = data?.stop.stopped ?? false;
  const active = Boolean(data && !stopped && data.counts.waiting + data.counts.scheduled + data.counts.submitting > 0);
  return { canStop: allowed && (unknown || data?.stop.stopped === false), active, stopped };
}

/**
 * The emergency stop. While sending is active it is a red key in the top bar (on phones too); otherwise only
 * the profile menu offers it. Both open this confirmation through `open` and `onOpenChange`. While stopped,
 * the bar says so and the banner under it offers the reviewed resume.
 */
export function EmergencyStop({
  workspace,
  open,
  onOpenChange,
}: {
  workspace: WorkspaceDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const client = useQueryClient();
  const overview = useSendingOverview(workspace.id);
  const [note, setNote] = useState('');
  const noteId = useId();
  const stop = useMutation({
    mutationFn: () => emergencyStop(workspace.id, note.trim() || undefined),
    onSuccess: async () => {
      onOpenChange(false);
      setNote('');
      await client.invalidateQueries({ queryKey: workspaceKey(workspace.id) });
    },
  });
  const unknown = useOverviewUnknown(overview);
  if (!workspace.permissions.includes('sending.stop')) return null;
  const data = overview.data;
  // The server's answer to the stop itself confirms it, even while the overview cannot be read.
  const confirmed = stop.data !== undefined && stop.submittedAt >= overview.dataUpdatedAt;
  if (confirmed || data?.stop.stopped) {
    return (
      <span className="stop-state" role="status" data-tip="Nothing new leaves this workspace" data-tip-side="bottom">
        <StopIcon aria-hidden />
        <span className="stop-state__label">Sending stopped</span>
      </span>
    );
  }
  if (!data && !unknown) return null;
  const pending = data ? data.counts.waiting + data.counts.scheduled + data.counts.submitting : 0;
  const active = unknown || pending > 0;
  const label: ReactNode = (
    <>
      <span className="stop-button__pulse" aria-hidden="true" />
      <StopIcon aria-hidden />
      <span className="stop-button__label">Emergency stop</span>
    </>
  );
  return (
    <>
      {active ? (
        <button
          type="button"
          className="btn btn--danger btn--small stop-button"
          aria-label="Emergency stop"
          data-tip="Stop all sending now"
          data-tip-sub={
            data
              ? `${plural(pending, 'message')} waiting, scheduled or being sent`
              : 'Sending status could not be loaded'
          }
          data-tip-side="bottom"
          onClick={() => {
            onOpenChange(true);
          }}
        >
          {label}
        </button>
      ) : null}
      <ConfirmDialog
        open={open}
        title="Stop all sending in this workspace?"
        confirmLabel="Stop sending now"
        busy={stop.isPending}
        error={stop.isError ? errorText(stop.error) : null}
        onConfirm={() => {
          stop.mutate();
        }}
        onClose={() => {
          onOpenChange(false);
        }}
      >
        <p>
          No new message leaves this workspace from the moment you confirm: scheduled campaign messages, follow-ups,
          manual replies and placement tests. The stop stays on after restarts until someone resumes.
        </p>
        <p className="faint">
          {!data
            ? 'The sending status could not be loaded, so ColdOutbox cannot say what is waiting. The stop is sent to the server all the same.'
            : data.counts.submitting > 0
              ? `${plural(data.counts.submitting, 'message is', 'messages are')} being handed to a provider right now and may still arrive.`
              : 'Nothing is being handed to a provider right now.'}{' '}
          A message already accepted by a provider cannot be recalled.
        </p>
        <div className="field">
          <label htmlFor={noteId}>Reason (optional)</label>
          <input
            id={noteId}
            className="input"
            maxLength={300}
            value={note}
            onChange={(e) => {
              setNote(e.target.value);
            }}
          />
        </div>
      </ConfirmDialog>
    </>
  );
}
export function StoppedBanner({ workspace }: { workspace: WorkspaceDetail }) {
  const client = useQueryClient();
  const overview = useSendingOverview(workspace.id);
  const [open, setOpen] = useState(false);
  const canResume = workspace.permissions.includes('sending.resume');
  const preview = useQuery({
    queryKey: [...sendingKey(workspace.id), 'resume-preview'],
    queryFn: () => getResumePreview(workspace.id),
    enabled: open && canResume,
  });
  const resume = useMutation({
    mutationFn: () => resumeSending(workspace.id),
    onSuccess: async () => {
      setOpen(false);
      await client.invalidateQueries({ queryKey: workspaceKey(workspace.id) });
    },
  });
  const data = overview.data;
  if (!data?.stop.stopped) return null;
  return (
    <div className="notice notice--error stop-banner" role="status">
      <p>
        <strong>Emergency stop is on.</strong> Nothing new leaves this workspace
        {data.stop.stoppedAt ? ` since ${formatDateTime(data.stop.stoppedAt)}` : ''}
        {data.stop.stoppedBy ? ` (${data.stop.stoppedBy})` : ''}.{data.stop.note ? ` Reason: ${data.stop.note}` : ''}{' '}
        {data.stop.inFlight > 0
          ? `${plural(data.stop.inFlight, 'message was', 'messages were')} already being handed over and may still arrive.`
          : ''}
      </p>
      {canResume ? (
        <button
          type="button"
          className="btn btn--secondary btn--small"
          onClick={() => {
            setOpen(true);
          }}
        >
          Review and resume
        </button>
      ) : null}
      <ConfirmDialog
        open={open}
        title="Resume sending?"
        confirmLabel="Resume sending"
        tone="primary"
        busy={resume.isPending}
        confirmDisabled={!preview.data}
        error={resume.isError ? errorText(resume.error) : preview.isError ? errorText(preview.error) : null}
        onConfirm={() => {
          resume.mutate();
        }}
        onClose={() => {
          setOpen(false);
        }}
      >
        {preview.data ? (
          <>
            <ul className="plain-list">
              <li>{plural(preview.data.scheduled, 'scheduled message')} go back on the schedule.</li>
              <li>{plural(preview.data.held, 'message')} on hold stay held until their reason is resolved.</li>
              <li>{plural(preview.data.unknown, 'uncertain message')} stay held and are never resent.</li>
              <li>{plural(preview.data.runningCampaigns, 'campaign is', 'campaigns are')} set to send.</li>
            </ul>
            <p className="faint">{preview.data.explanation}</p>
          </>
        ) : (
          <p>Checking what resuming would affect…</p>
        )}
      </ConfirmDialog>
    </div>
  );
}
