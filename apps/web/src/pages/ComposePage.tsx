import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Link, useBlocker, useNavigate, useSearchParams } from 'react-router';
import type {
  ComposeDraft,
  ComposeOverview,
  ComposePreview,
  ComposeResult,
  ComposeScheduleInput,
  ManualEmail,
} from '@coldoutbox/contracts';
import { COMPOSE_LIMITS, composeProblems, type ComposeField } from '@coldoutbox/core';
import {
  ApiError,
  cancelManualEmail,
  createComposeDraft,
  deleteComposeDraft,
  editManualEmail,
  getComposeDraft,
  getComposeDrafts,
  getComposeOverview,
  getManualEmail,
  getManualEmails,
  rescheduleManualEmail,
  saveComposeDraft,
  sendCompose,
} from '../api.ts';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import {
  CapacityPanel,
  EMPTY_CONTENT,
  browserZone,
  MailboxPicker,
  PreviewDialog,
  type ContactBasisInput,
  RecipientPanel,
  ResultPanel,
  ScheduleDialog,
  composeKey,
  hasWriting,
  sameContent,
  scheduleFields,
  scheduleText,
  signatureState,
  useRecipientCheck,
  zonedText,
  type Content,
} from '../components/compose.tsx';
import { ClockIcon, ComposeIcon, PlusIcon, SendIcon, ShieldIcon } from '../components/icons.ts';
import { n } from '../components/leads.tsx';
import { workspaceKey } from '../components/workspace.ts';

/**
 * Compose: one manually written email to one person, without a campaign, leads or an audience.
 * Drafts autosave to the server. Send now and Schedule send open the exact final preview and need an
 * explicit confirmation; the email then goes through the worker's checks and the global limits like
 * every other message. Tabs and the open draft live in the URL, so refresh and Back work.
 */

type Tab = 'compose' | 'drafts' | 'scheduled';
const TABS: { key: Tab; label: string }[] = [
  { key: 'compose', label: 'Compose' },
  { key: 'drafts', label: 'Drafts' },
  { key: 'scheduled', label: 'Scheduled' },
];

const FINAL = new Set(['sent', 'failed', 'unknown', 'cancelled', 'held']);

function useOverview(workspaceId: string) {
  return useQuery({
    queryKey: [...composeKey(workspaceId), 'overview'],
    queryFn: () => getComposeOverview(workspaceId),
    // Capacity moves as campaigns send: refresh now and then while the page is open, not on every keystroke.
    refetchInterval: 60_000,
    staleTime: 15_000,
  });
}

const contentOf = (d: ComposeDraft): Content => ({
  mailboxId: d.mailboxId,
  recipient: d.recipient,
  subject: d.subject,
  body: d.body,
  signature: d.signature,
});

// ---------------------------------------------------------------------------
// The editor
// ---------------------------------------------------------------------------

function SaveStatus({
  editing,
  saving,
  dirty,
  error,
  savedAt,
}: {
  editing: boolean;
  saving: boolean;
  dirty: boolean;
  error: string | null;
  savedAt: string | null;
}) {
  let text: string;
  let tone: 'muted' | 'warn' | 'ok' | 'error' = 'muted';
  if (editing) {
    text = dirty ? 'Unsaved changes · they apply when you confirm' : 'Editing a scheduled email';
    tone = dirty ? 'warn' : 'muted';
  } else if (saving) text = 'Saving…';
  else if (error) {
    text = 'Not saved';
    tone = 'error';
  } else if (dirty) {
    text = 'Unsaved changes';
    tone = 'warn';
  } else if (savedAt) {
    text = `Draft saved ${new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(new Date(savedAt))}`;
    tone = 'ok';
  } else text = 'Not saved yet';
  return (
    <p className="save-status" data-tone={tone} role="status" aria-live="polite">
      {text}
    </p>
  );
}

interface EditorProps {
  workspaceId: string;
  overview: ComposeOverview;
  initial: ComposeDraft | null;
  editing: boolean;
  onCreated: (id: string) => void;
  onNew: () => void;
}

function Editor({ workspaceId, overview, initial, editing, onCreated, onNew }: EditorProps) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const ids = { body: useId(), sig: useId(), err: useId() };
  const start: Content = initial ? contentOf(initial) : { ...EMPTY_CONTENT, signature: overview.signature };
  const [form, setForm] = useState<Content>(start);
  const [saved, setSaved] = useState<Content>(start);
  const [savedAt, setSavedAt] = useState<string | null>(initial?.updatedAt ?? null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<{ text: string; stale: boolean } | null>(null);
  const [touched, setTouched] = useState<Partial<Record<ComposeField, boolean>>>({});
  const [attempted, setAttempted] = useState(false);
  const [sigOpen, setSigOpen] = useState(start.signature !== '');
  const startSchedule =
    editing && initial?.scheduledFor && initial.timeZone
      ? scheduleFields(initial.scheduledFor, initial.timeZone)
      : null;
  const [schedule, setSchedule] = useState<ComposeScheduleInput | null>(startSchedule);
  const [dialog, setDialog] = useState<null | 'schedule' | 'preview'>(null);
  const [snapshot, setSnapshot] = useState<{ content: Content; schedule: ComposeScheduleInput | null } | null>(null);
  const [result, setResult] = useState<ComposeResult | null>(null);
  const [leaveFailed, setLeaveFailed] = useState(false);
  const [draftId, setDraftId] = useState<string | null>(initial?.id ?? null);

  const draft = useRef({ id: initial?.id ?? null, revision: initial?.revision ?? 0 });
  const latest = useRef(form);
  const savedRef = useRef(saved);
  const inflight = useRef<Promise<boolean> | null>(null);
  const internal = useRef(false);
  useEffect(() => {
    latest.current = form;
  }, [form]);

  const scheduleChanged = editing && JSON.stringify(schedule) !== JSON.stringify(startSchedule);
  const dirty = (!sameContent(form, saved) || scheduleChanged) && result === null;
  // Worth protecting: real writing, a saved draft's changes, or an edit of a scheduled email.
  const unsaved = dirty && (editing || hasWriting(form) || draftId !== null);
  const editable = !editing || (initial?.editable ?? false);
  const problems = composeProblems(form);
  const problemFor = (f: ComposeField) =>
    attempted || touched[f] ? (problems.find((p) => p.field === f)?.text ?? null) : null;
  const mailbox = overview.mailboxes.find((m) => m.id === form.mailboxId) ?? null;
  const recipient = useRecipientCheck(workspaceId, form.recipient);

  /** Save the draft now (create it on first save). One save at a time; returns false when it failed. */
  const save = useCallback(async (): Promise<boolean> => {
    if (editing) return true;
    while (inflight.current) await inflight.current;
    const content = latest.current;
    if (sameContent(content, savedRef.current) && draft.current.id) return true;
    if (!draft.current.id && !hasWriting(content)) return true;
    const run = (async () => {
      setSaving(true);
      try {
        const created = draft.current.id === null;
        const row = draft.current.id
          ? await saveComposeDraft(workspaceId, draft.current.id, draft.current.revision, content)
          : await createComposeDraft(workspaceId, content);
        draft.current = { id: row.id, revision: row.revision };
        setDraftId(row.id);
        savedRef.current = content;
        setSaved(content);
        setSavedAt(row.updatedAt);
        setSaveError(null);
        if (created) {
          internal.current = true;
          onCreated(row.id);
        }
        void client.invalidateQueries({ queryKey: [...composeKey(workspaceId), 'drafts'] });
        return true;
      } catch (error) {
        setSaveError({
          text: errorText(error),
          stale: error instanceof ApiError && (error.code === 'stale_draft' || error.code === 'compose_confirmed'),
        });
        return false;
      } finally {
        setSaving(false);
      }
    })();
    inflight.current = run;
    const ok = await run;
    inflight.current = null;
    return ok;
  }, [editing, workspaceId, onCreated, client]);

  // Lightweight autosave: a while after the last change, never while confirming.
  useEffect(() => {
    if (editing || result || dialog) return;
    if (sameContent(form, saved)) return;
    if (!hasWriting(form) && !draft.current.id) return;
    const timer = setTimeout(() => {
      void save();
    }, 1500);
    return () => {
      clearTimeout(timer);
    };
  }, [form, saved, editing, result, dialog, save]);

  // Protection against losing text: closing the tab asks; leaving inside the app saves first.
  useEffect(() => {
    if (!unsaved && !saving) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => {
      window.removeEventListener('beforeunload', warn);
    };
  }, [unsaved, saving]);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (internal.current) {
      internal.current = false;
      return false;
    }
    const moved = currentLocation.pathname + currentLocation.search !== nextLocation.pathname + nextLocation.search;
    return moved && unsaved;
  });
  const leaving = useRef(false);
  useEffect(() => {
    if (blocker.state !== 'blocked') {
      leaving.current = false;
      return;
    }
    if (editing || leaving.current) return;
    leaving.current = true;
    void save().then((ok) => {
      if (!ok) setLeaveFailed(true);
      else {
        try {
          blocker.proceed();
        } catch {
          // The navigation already moved on or was reset.
        }
      }
    });
  }, [blocker, editing, save]);

  const set = (patch: Partial<Content>) => {
    setForm((f) => ({ ...f, ...patch }));
  };

  const focusFirstProblem = () => {
    const first = problems[0]?.field;
    const target =
      first === 'mailbox'
        ? 'compose-from'
        : first === 'recipient'
          ? 'compose-to'
          : first === 'subject'
            ? 'compose-subject'
            : first === 'signature'
              ? ids.sig
              : ids.body;
    if (first === 'signature') setSigOpen(true);
    setTimeout(() => document.getElementById(target)?.focus(), 0);
  };

  const openPreview = async (s: ComposeScheduleInput | null) => {
    setAttempted(true);
    if (problems.length > 0) {
      setDialog(null);
      focusFirstProblem();
      return;
    }
    if (!editing && !(await save())) {
      setDialog(null);
      return;
    }
    setSnapshot({ content: latest.current, schedule: s });
    confirm.reset();
    setDialog('preview');
  };

  const confirm = useMutation({
    mutationFn: ({ p, permission }: { p: ComposePreview; permission: ContactBasisInput | undefined }) => {
      if (!snapshot || !p.fingerprint) throw new Error('Nothing to confirm.');
      if (editing && initial)
        return editManualEmail(workspaceId, initial.id, {
          expectedRevision: draft.current.revision,
          content: snapshot.content,
          schedule: snapshot.schedule,
          fingerprint: p.fingerprint,
          permission,
        });
      const id = draft.current.id;
      if (!id) throw new Error('Save the draft first.');
      return sendCompose(workspaceId, {
        composeId: id,
        expectedRevision: draft.current.revision,
        content: snapshot.content,
        schedule: snapshot.schedule,
        fingerprint: p.fingerprint,
        permission,
      });
    },
    onSuccess: async (r) => {
      setResult(r);
      setDialog(null);
      setSaved(latest.current);
      await client.invalidateQueries({ queryKey: composeKey(workspaceId) });
      // The header counter, Sending Activity and limits read the same reservations.
      await client.invalidateQueries({ queryKey: workspaceKey(workspaceId) });
    },
  });

  const status = useQuery({
    queryKey: [...composeKey(workspaceId), 'email', result?.composeId ?? ''],
    queryFn: () => getManualEmail(workspaceId, result?.composeId ?? ''),
    enabled: result !== null,
    refetchInterval: (q) => {
      const s = q.state.data?.status ?? result?.status;
      if (!s || FINAL.has(s) || (s === 'scheduled' && result?.scheduledFor)) return false;
      return s === 'accepted' ? 10_000 : 2_000;
    },
  });

  if (result) {
    const live: ManualEmail = status.data ?? result.email;
    return (
      <ResultPanel
        result={result}
        status={live.status}
        statusText={live.statusText}
        reason={
          live.status === 'held' || live.status === 'failed' || live.status === 'unknown' ? live.reasonText : null
        }
        onAnother={onNew}
        scheduledHref={`/w/${workspaceId}/compose?tab=scheduled`}
      />
    );
  }

  const sig = signatureState(form);
  const toProblem = problemFor('recipient');
  const blockedNow = !overview.canSend;
  const sendDisabled = !editable || confirm.isPending;

  return (
    <div className="compose-layout">
      <section className="compose-card" aria-labelledby="compose-title">
        <div className="compose-card__bar">
          <h2 id="compose-title" className="compose-card__title">
            {editing ? 'Edit scheduled email' : 'New email'}
          </h2>
          <SaveStatus
            editing={editing}
            saving={saving}
            dirty={dirty}
            error={saveError?.text ?? null}
            savedAt={savedAt}
          />
        </div>
        {saveError ? (
          <div className="notice notice--error compose-notice" role="alert">
            <p>{saveError.text}</p>
            {saveError.stale && draftId ? (
              <button
                type="button"
                className="btn btn--secondary btn--small"
                onClick={() => {
                  internal.current = true;
                  window.location.reload();
                }}
              >
                Reload the draft
              </button>
            ) : (
              <button
                type="button"
                className="btn btn--secondary btn--small"
                onClick={() => {
                  void save();
                }}
              >
                Try saving again
              </button>
            )}
          </div>
        ) : null}
        {editing && !editable ? (
          <p className="notice notice--warn compose-notice">
            This email was already handed to the provider or finished, so it can no longer be changed.
          </p>
        ) : null}

        <div className="compose-fields">
          <div className="compose-row">
            <label htmlFor="compose-from" className="compose-row__label">
              From
            </label>
            <div className="compose-row__control">
              <MailboxPicker
                mailboxes={overview.mailboxes}
                value={form.mailboxId}
                disabled={!editable}
                invalid={problemFor('mailbox') !== null}
                describedBy={problemFor('mailbox') ? `${ids.err}-mailbox` : undefined}
                onChange={(id) => {
                  set({ mailboxId: id });
                }}
              />
              {problemFor('mailbox') ? (
                <p id={`${ids.err}-mailbox`} className="field-error-box">
                  {problemFor('mailbox')}
                </p>
              ) : mailbox && !mailbox.available ? (
                <p className="field-error-box">{mailbox.problem}</p>
              ) : null}
            </div>
          </div>
          <div className="compose-row">
            <label htmlFor="compose-to" className="compose-row__label">
              To
            </label>
            <div className="compose-row__control">
              <input
                id="compose-to"
                className="input compose-input"
                type="email"
                inputMode="email"
                autoComplete="off"
                spellCheck={false}
                placeholder="name@example.com"
                maxLength={COMPOSE_LIMITS.recipient}
                value={form.recipient}
                disabled={!editable}
                aria-required="true"
                aria-invalid={toProblem ? true : undefined}
                aria-describedby={toProblem ? `${ids.err}-to` : undefined}
                onChange={(e) => {
                  set({ recipient: e.target.value });
                }}
                onBlur={() => {
                  setTouched((t) => ({ ...t, recipient: true }));
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.preventDefault();
                }}
              />
              {toProblem ? (
                <p id={`${ids.err}-to`} className="field-error-box">
                  {toProblem}
                </p>
              ) : null}
              {recipient.data ? <RecipientPanel check={recipient.data} workspaceId={workspaceId} /> : null}
              {recipient.pending && !toProblem ? (
                <p className="faint compose-hint" aria-live="polite">
                  Checking this address in the workspace…
                </p>
              ) : null}
              {recipient.failed ? (
                <p className="compose-hint compose-hint--warn" role="status">
                  This address’s history could not be checked, so nothing is known about it yet. The final preview
                  checks again.{' '}
                  <button type="button" className="rp__more" onClick={recipient.retry}>
                    Try again
                  </button>
                </p>
              ) : null}
            </div>
          </div>
          <div className="compose-row">
            <label htmlFor="compose-subject" className="compose-row__label">
              Subject
            </label>
            <div className="compose-row__control">
              <input
                id="compose-subject"
                className="input compose-input"
                type="text"
                autoComplete="off"
                maxLength={COMPOSE_LIMITS.subject}
                value={form.subject}
                disabled={!editable}
                aria-required="true"
                aria-invalid={problemFor('subject') ? true : undefined}
                aria-describedby={problemFor('subject') ? `${ids.err}-subject` : undefined}
                onChange={(e) => {
                  set({ subject: e.target.value.replace(/[\r\n]+/g, ' ') });
                }}
                onBlur={() => {
                  setTouched((t) => ({ ...t, subject: true }));
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.preventDefault();
                }}
              />
              {problemFor('subject') ? (
                <p id={`${ids.err}-subject`} className="field-error-box">
                  {problemFor('subject')}
                </p>
              ) : null}
            </div>
          </div>
        </div>

        <div className="compose-body">
          <label htmlFor={ids.body} className="visually-hidden">
            Message
          </label>
          <textarea
            id={ids.body}
            className="textarea compose-body__input"
            placeholder="Write your message. Plain text: links stay exactly as you type them."
            maxLength={COMPOSE_LIMITS.body}
            value={form.body}
            disabled={!editable}
            aria-required="true"
            aria-invalid={problemFor('body') ? true : undefined}
            aria-describedby={problemFor('body') ? `${ids.err}-body` : undefined}
            onChange={(e) => {
              set({ body: e.target.value });
            }}
            onBlur={() => {
              setTouched((t) => ({ ...t, body: true }));
            }}
          />
          {problemFor('body') ? (
            <p id={`${ids.err}-body`} className="field-error-box">
              {problemFor('body')}
            </p>
          ) : null}
          <p className="compose-count faint num" aria-hidden="true">
            {n(form.body.length)} / {n(COMPOSE_LIMITS.body)}
          </p>
        </div>

        <div className="compose-sig">
          <button
            type="button"
            className="compose-sig__toggle"
            aria-expanded={sigOpen}
            aria-controls={sigOpen ? `${ids.sig}-panel` : undefined}
            onClick={() => {
              setSigOpen((v) => !v);
            }}
          >
            Signature{' '}
            <span className="faint">
              {sig === 'none'
                ? '· optional'
                : sig === 'already'
                  ? '· already at the end of your message'
                  : '· added once below your message'}
            </span>
          </button>
          {sigOpen ? (
            <div id={`${ids.sig}-panel`} className="compose-sig__panel">
              <label htmlFor={ids.sig} className="visually-hidden">
                Signature
              </label>
              <textarea
                id={ids.sig}
                className="textarea compose-sig__input"
                rows={3}
                maxLength={COMPOSE_LIMITS.signature}
                placeholder={'Sam Rivera\nExample Studio'}
                value={form.signature}
                disabled={!editable}
                onChange={(e) => {
                  set({ signature: e.target.value });
                }}
              />
              <div className="compose-sig__side">
                {overview.signature && form.signature !== overview.signature && editable ? (
                  <button
                    type="button"
                    className="btn btn--ghost btn--small"
                    onClick={() => {
                      set({ signature: overview.signature });
                    }}
                  >
                    Use my last signature
                  </button>
                ) : null}
                {sig === 'already' ? (
                  <p className="faint">Your message already ends with this signature, so it is not added twice.</p>
                ) : null}
                {form.signature.trim() ? (
                  <div className="compose-sig__preview" aria-label="Signature preview">
                    {form.signature.trim()}
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>

        {editing ? (
          <div className="compose-when">
            <ClockIcon aria-hidden />
            <span>
              {schedule ? (
                <>
                  Scheduled for <strong>{scheduleText(schedule)}</strong> ({schedule.timeZone})
                </>
              ) : (
                'Sends as soon as the worker’s checks allow'
              )}
            </span>
            {editable ? (
              <button
                type="button"
                className="btn btn--ghost btn--small"
                onClick={() => {
                  setDialog('schedule');
                }}
              >
                Change time
              </button>
            ) : null}
          </div>
        ) : null}

        {blockedNow ? <p className="notice compose-notice">{overview.blocker}</p> : null}
        {problems.length > 0 && attempted ? (
          <p className="field-error-box" role="alert">
            Fix {problems.length === 1 ? 'the highlighted field' : `${String(problems.length)} fields`} first.
          </p>
        ) : null}

        <div className="compose-actions">
          {editing ? (
            <>
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => {
                  void navigate(`/w/${workspaceId}/compose?tab=scheduled`);
                }}
              >
                {dirty ? 'Discard changes' : 'Back to Scheduled'}
              </button>
              <span className="compose-actions__spacer" />
              <button
                type="button"
                className="btn btn--primary"
                disabled={sendDisabled}
                onClick={() => {
                  void openPreview(schedule);
                }}
              >
                Preview and confirm changes
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="btn btn--secondary"
                disabled={saving || (!hasWriting(form) && !draftId)}
                onClick={() => {
                  void save();
                }}
              >
                Save draft
              </button>
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => {
                  void openPreview(null);
                }}
              >
                Preview
              </button>
              <span className="compose-actions__spacer" />
              <button
                type="button"
                className="btn btn--secondary"
                disabled={sendDisabled}
                onClick={() => {
                  setAttempted(true);
                  if (problems.length > 0) focusFirstProblem();
                  else setDialog('schedule');
                }}
              >
                <ClockIcon aria-hidden /> Schedule send
              </button>
              <button
                type="button"
                className="btn btn--primary"
                disabled={sendDisabled}
                onClick={() => {
                  void openPreview(null);
                }}
              >
                <SendIcon aria-hidden /> Send now
              </button>
            </>
          )}
        </div>
      </section>

      <aside className="compose-side" aria-label="Sending details">
        <CapacityPanel overview={overview} mailbox={mailbox} workspaceId={workspaceId} />
        <section className="compose-side__card compose-side__card--quiet">
          <h2 className="compose-side__title">
            <ShieldIcon aria-hidden /> Same checks as campaigns
          </h2>
          <p className="faint">
            The worker sends it, never this browser. Do-not-contact, bounces, holds, the emergency stop and every global
            limit are checked again just before it goes out. A short opt-out line is added under the message.
          </p>
        </section>
      </aside>

      {dialog === 'schedule' ? (
        <ScheduleDialog
          open
          title={editing ? 'Change the time' : 'Schedule send'}
          initial={schedule}
          defaultZone={overview.timeZoneChosen ? overview.timeZone : browserZone()}
          confirmLabel={editing ? 'Use this time' : 'Continue to preview'}
          onConfirm={(s) => {
            if (editing) {
              setSchedule(s);
              setDialog(null);
            } else void openPreview(s);
          }}
          onClose={() => {
            setDialog(null);
          }}
        />
      ) : null}
      {dialog === 'preview' && snapshot ? (
        <PreviewDialog
          open
          workspaceId={workspaceId}
          composeId={editing && initial ? initial.id : null}
          content={snapshot.content}
          schedule={snapshot.schedule}
          confirmLabel={editing ? 'Confirm changes' : snapshot.schedule ? 'Confirm schedule' : 'Confirm and send'}
          busy={confirm.isPending}
          error={confirm.isError ? errorText(confirm.error) : null}
          onConfirm={(p, permission) => {
            confirm.mutate({ p, permission });
          }}
          onClose={() => {
            if (!confirm.isPending) setDialog(null);
          }}
        />
      ) : null}
      <ConfirmDialog
        open={blocker.state === 'blocked' && (editing || leaveFailed)}
        title={editing ? 'Discard your changes?' : 'Leave without saving?'}
        confirmLabel="Leave"
        onConfirm={() => {
          setLeaveFailed(false);
          blocker.proceed?.();
        }}
        onClose={() => {
          setLeaveFailed(false);
          blocker.reset?.();
        }}
      >
        <p>
          {editing
            ? 'The scheduled email keeps its confirmed version. Your edits here are lost.'
            : 'The latest changes could not be saved. If you leave now, they are lost.'}
        </p>
      </ConfirmDialog>
    </div>
  );
}

function Composer({
  workspaceId,
  overview,
  open,
  onCreated,
  onNew,
}: {
  workspaceId: string;
  overview: ComposeOverview;
  open: { kind: 'new' } | { kind: 'draft' | 'edit'; id: string };
  onCreated: (id: string) => void;
  onNew: () => void;
}) {
  const id = open.kind === 'new' ? null : open.id;
  const loaded = useQuery({
    // Outside the workspace's cache keys: confirming refreshes those, and must not reopen this as a stale draft.
    queryKey: ['compose-open', workspaceId, id ?? 'new'],
    queryFn: () => getComposeDraft(workspaceId, id ?? ''),
    enabled: id !== null,
    staleTime: Infinity,
    gcTime: 0,
  });
  if (id && loaded.isError) return <ErrorNotice error={loaded.error} onRetry={() => void loaded.refetch()} />;
  if (id && !loaded.data) return <SkeletonRows rows={6} label="Opening the email" />;
  const data = loaded.data ?? null;
  if (open.kind === 'draft' && data?.confirmed)
    return (
      <div className="notice">
        <p>This email was already sent or scheduled, so it is no longer a draft.</p>
        <Link className="btn btn--secondary btn--small" to={`/w/${workspaceId}/compose?tab=scheduled`}>
          Go to Scheduled
        </Link>
      </div>
    );
  return (
    <Editor
      workspaceId={workspaceId}
      overview={overview}
      initial={data}
      editing={open.kind === 'edit'}
      onCreated={onCreated}
      onNew={onNew}
    />
  );
}

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

function DraftsTab({ workspaceId }: { workspaceId: string }) {
  const client = useQueryClient();
  const drafts = useQuery({
    queryKey: [...composeKey(workspaceId), 'drafts'],
    queryFn: () => getComposeDrafts(workspaceId),
  });
  const [removing, setRemoving] = useState<ComposeDraft | null>(null);
  const remove = useMutation({
    mutationFn: (id: string) => deleteComposeDraft(workspaceId, id),
    onSuccess: async () => {
      setRemoving(null);
      await client.invalidateQueries({ queryKey: composeKey(workspaceId) });
    },
  });
  if (drafts.isError) return <ErrorNotice error={drafts.error} onRetry={() => void drafts.refetch()} />;
  if (!drafts.data) return <SkeletonRows rows={4} label="Loading drafts" />;
  const list = drafts.data.drafts;
  if (list.length === 0)
    return (
      <div className="empty-state">
        <h3>No drafts</h3>
        <p>Emails you start in Compose are saved here automatically until you send or schedule them.</p>
        <Link className="btn btn--secondary btn--small" to={`/w/${workspaceId}/compose`}>
          Write an email
        </Link>
      </div>
    );
  return (
    <>
      <div className="table-scroll" tabIndex={0} role="region" aria-label="Drafts">
        <table className="grid compose-grid">
          <caption className="visually-hidden">Your drafts, most recently changed first</caption>
          <thead>
            <tr>
              <th scope="col">Recipient</th>
              <th scope="col">Subject</th>
              <th scope="col">Mailbox</th>
              <th scope="col">Last updated</th>
              <th scope="col">
                <span className="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {list.map((d) => (
              <tr key={d.id}>
                <td data-label="Recipient">{d.recipient || <span className="faint">No recipient</span>}</td>
                <td data-label="Subject" className="compose-grid__subject">
                  {d.subject || <span className="faint">No subject</span>}
                </td>
                <td data-label="Mailbox">{d.mailboxEmail ?? <span className="faint">Not chosen</span>}</td>
                <td data-label="Last updated" className="num">
                  {formatDateTime(d.updatedAt)}
                </td>
                <td className="compose-grid__actions">
                  <Link
                    className="btn btn--secondary btn--small"
                    to={`/w/${workspaceId}/compose?draft=${d.id}`}
                    aria-label={`Edit draft to ${d.recipient || 'no recipient'}`}
                  >
                    Edit
                  </Link>
                  <button
                    type="button"
                    className="btn btn--ghost btn--small"
                    aria-label={`Delete draft to ${d.recipient || 'no recipient'}`}
                    onClick={() => {
                      remove.reset();
                      setRemoving(d);
                    }}
                  >
                    Delete
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="faint compose-note">Drafts are private to you, never sent, and never use sending capacity.</p>
      <ConfirmDialog
        open={removing !== null}
        title="Delete this draft?"
        confirmLabel="Delete draft"
        busy={remove.isPending}
        error={remove.isError ? errorText(remove.error) : null}
        onConfirm={() => {
          if (removing) remove.mutate(removing.id);
        }}
        onClose={() => {
          setRemoving(null);
        }}
      >
        <p>The draft{removing?.subject ? ` “${removing.subject}”` : ''} is deleted permanently. Nothing was sent.</p>
      </ConfirmDialog>
    </>
  );
}

// ---------------------------------------------------------------------------
// Scheduled
// ---------------------------------------------------------------------------

const STATUS_TONE: Record<string, string> = {
  scheduled: 'info',
  held: 'warn',
  submitting: 'info',
  accepted: 'ok',
  sent: 'ok',
  unknown: 'down',
  failed: 'down',
  cancelled: 'muted',
};

function EmailRows({
  emails,
  workspaceId,
  onReschedule,
  onCancel,
}: {
  emails: ManualEmail[];
  workspaceId: string;
  onReschedule: (e: ManualEmail) => void;
  onCancel: (e: ManualEmail) => void;
}) {
  return (
    <tbody>
      {emails.map((e) => {
        const zone = e.timeZone ?? 'UTC';
        const deferred = e.dueAt && e.scheduledFor && Date.parse(e.dueAt) - Date.parse(e.scheduledFor) > 60_000;
        return (
          <tr key={e.id}>
            <td data-label="Recipient">{e.recipient}</td>
            <td data-label="Subject" className="compose-grid__subject">
              {e.subject}
            </td>
            <td data-label="Mailbox">{e.sender}</td>
            <td data-label="Scheduled" className="num">
              {e.scheduledFor ? zonedText(e.scheduledFor, zone) : <span className="faint">Send now</span>}
              {deferred && e.dueAt && e.editable ? (
                <span className="compose-grid__sub">Waiting until {zonedText(e.dueAt, zone)}</span>
              ) : null}
            </td>
            <td data-label="Time zone">{e.timeZone ?? <span className="faint">—</span>}</td>
            <td data-label="Status">
              <span className="badge" data-tone={STATUS_TONE[e.status] ?? 'muted'}>
                {e.statusText}
              </span>
              {e.reasonText && e.status !== 'sent' && e.status !== 'accepted' ? (
                <span className="compose-grid__sub">{e.reasonText}</span>
              ) : null}
            </td>
            <td className="compose-grid__actions">
              {e.editable ? (
                <>
                  <Link
                    className="btn btn--secondary btn--small"
                    to={`/w/${workspaceId}/compose?edit=${e.id}`}
                    aria-label={`Edit email to ${e.recipient}`}
                  >
                    Edit
                  </Link>
                  <button
                    type="button"
                    className="btn btn--ghost btn--small"
                    aria-label={`Reschedule email to ${e.recipient}`}
                    onClick={() => {
                      onReschedule(e);
                    }}
                  >
                    Reschedule
                  </button>
                  <button
                    type="button"
                    className="btn btn--ghost btn--small"
                    aria-label={`Cancel email to ${e.recipient}`}
                    onClick={() => {
                      onCancel(e);
                    }}
                  >
                    Cancel
                  </button>
                </>
              ) : e.conversationId ? (
                <Link className="btn btn--ghost btn--small" to={`/w/${workspaceId}/inbox?c=${e.conversationId}`}>
                  Conversation
                </Link>
              ) : null}
            </td>
          </tr>
        );
      })}
    </tbody>
  );
}

function EmailTable({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="table-scroll" tabIndex={0} role="region" aria-label={label}>
      <table className="grid compose-grid">
        <caption className="visually-hidden">{label}</caption>
        <thead>
          <tr>
            <th scope="col">Recipient</th>
            <th scope="col">Subject</th>
            <th scope="col">Sending mailbox</th>
            <th scope="col">Scheduled</th>
            <th scope="col">Time zone</th>
            <th scope="col">Status</th>
            <th scope="col">
              <span className="visually-hidden">Actions</span>
            </th>
          </tr>
        </thead>
        {children}
      </table>
    </div>
  );
}

function ScheduledTab({ workspaceId, overview }: { workspaceId: string; overview: ComposeOverview }) {
  const client = useQueryClient();
  const open = useQuery({
    queryKey: [...composeKey(workspaceId), 'emails', 'open'],
    queryFn: () => getManualEmails(workspaceId, 'open'),
    refetchInterval: 15_000,
  });
  const recent = useQuery({
    queryKey: [...composeKey(workspaceId), 'emails', 'recent'],
    queryFn: () => getManualEmails(workspaceId, 'recent'),
    refetchInterval: 30_000,
  });
  const [moving, setMoving] = useState<ManualEmail | null>(null);
  const [cancelling, setCancelling] = useState<ManualEmail | null>(null);
  const refresh = async () => {
    await client.invalidateQueries({ queryKey: composeKey(workspaceId) });
    await client.invalidateQueries({ queryKey: workspaceKey(workspaceId) });
  };
  const reschedule = useMutation({
    mutationFn: (input: { e: ManualEmail; s: ComposeScheduleInput }) =>
      rescheduleManualEmail(workspaceId, input.e.id, input.e.revision, input.s),
    onSuccess: async () => {
      setMoving(null);
      await refresh();
    },
  });
  const cancel = useMutation({
    mutationFn: (e: ManualEmail) => cancelManualEmail(workspaceId, e.id, e.revision),
    onSuccess: async () => {
      setCancelling(null);
      await refresh();
    },
    onError: () => void refresh(),
  });
  if (open.isError) return <ErrorNotice error={open.error} onRetry={() => void open.refetch()} />;
  if (!open.data) return <SkeletonRows rows={4} label="Loading scheduled emails" />;
  const upcoming = open.data.emails;
  const done = recent.data?.emails ?? [];
  return (
    <div className="stack">
      <section aria-labelledby="sched-upcoming">
        <h2 id="sched-upcoming" className="card__title compose-section-title">
          Upcoming <span className="faint num">{n(upcoming.length)}</span>
        </h2>
        {upcoming.length === 0 ? (
          <div className="empty-state">
            <h3>Nothing scheduled</h3>
            <p>Use Schedule send in Compose to send an email later, even with this browser closed.</p>
          </div>
        ) : (
          <EmailTable label="Upcoming manual emails">
            <EmailRows
              emails={upcoming}
              workspaceId={workspaceId}
              onReschedule={(e) => {
                reschedule.reset();
                setMoving(e);
              }}
              onCancel={(e) => {
                cancel.reset();
                setCancelling(e);
              }}
            />
          </EmailTable>
        )}
      </section>
      {done.length > 0 ? (
        <section aria-labelledby="sched-recent">
          <h2 id="sched-recent" className="card__title compose-section-title">
            Recent <span className="faint">· last 30 days</span>
          </h2>
          <EmailTable label="Recent manual emails">
            <EmailRows
              emails={done}
              workspaceId={workspaceId}
              onReschedule={() => undefined}
              onCancel={() => undefined}
            />
          </EmailTable>
        </section>
      ) : null}
      <p className="faint compose-note">
        Emails wait on the server and the worker sends them at their time or later, never earlier. Edit, reschedule or
        cancel them until the worker starts handing one to the provider.
      </p>
      {moving ? (
        <ScheduleDialog
          open
          title="Reschedule"
          initial={
            moving.scheduledFor ? scheduleFields(moving.scheduledFor, moving.timeZone ?? overview.timeZone) : null
          }
          defaultZone={overview.timeZoneChosen ? overview.timeZone : browserZone()}
          confirmLabel="Confirm new time"
          busy={reschedule.isPending}
          error={reschedule.isError ? errorText(reschedule.error) : null}
          onConfirm={(s) => {
            reschedule.mutate({ e: moving, s });
          }}
          onClose={() => {
            if (!reschedule.isPending) setMoving(null);
          }}
        />
      ) : null}
      <ConfirmDialog
        open={cancelling !== null}
        title="Cancel this email?"
        confirmLabel="Cancel email"
        busy={cancel.isPending}
        error={cancel.isError ? errorText(cancel.error) : null}
        onConfirm={() => {
          if (cancelling) cancel.mutate(cancelling);
        }}
        onClose={() => {
          setCancelling(null);
        }}
      >
        <p>
          The email to <strong>{cancelling?.recipient}</strong> will not be sent. It stays in the list as cancelled.
        </p>
      </ConfirmDialog>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

export function ComposePage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle('Compose');
  const [params, setParams] = useSearchParams();
  const tab = TABS.find((t) => t.key === params.get('tab'))?.key ?? 'compose';
  const draftParam = params.get('draft');
  const editParam = params.get('edit');
  // The draft this editor created itself: saving it puts its ID in the URL without reopening the editor.
  const [ownDraft, setOwnDraft] = useState<string | null>(null);
  const [fresh, setFresh] = useState(0);
  const overview = useOverview(workspace.id);
  const allowed = workspace.permissions.includes('compose.send');

  const onCreated = useCallback(
    (id: string) => {
      setOwnDraft(id);
      setParams({ draft: id }, { replace: true });
    },
    [setParams],
  );
  const onNew = () => {
    setOwnDraft(null);
    setFresh((k) => k + 1);
    setParams({});
  };

  if (!allowed)
    return (
      <div className="stack">
        <h1 className="tool-head__title">Compose</h1>
        <p className="notice">Your role cannot send email from this workspace. Ask an owner or operator.</p>
      </div>
    );

  const key = editParam
    ? `edit:${editParam}`
    : draftParam && draftParam !== ownDraft
      ? `draft:${draftParam}`
      : `own:${String(fresh)}`;
  const opened: { kind: 'new' } | { kind: 'draft' | 'edit'; id: string } = editParam
    ? { kind: 'edit', id: editParam }
    : draftParam && draftParam !== ownDraft
      ? { kind: 'draft', id: draftParam }
      : { kind: 'new' };
  const counts = overview.data?.counts;

  return (
    <div className="stack compose-page">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Compose</h1>
          <p className="tool-head__lead">Write one email to one person. No campaign, leads or audience needed.</p>
        </div>
        <div className="actions">
          {tab === 'compose' && (draftParam || editParam) ? (
            <button type="button" className="btn btn--secondary btn--small" onClick={onNew}>
              <PlusIcon aria-hidden /> New email
            </button>
          ) : null}
          <Link className="btn btn--ghost btn--small" to={`/w/${workspace.id}/sending/limits`}>
            <ShieldIcon aria-hidden /> Global limits
          </Link>
        </div>
      </header>
      <div className="tabs-bar">
        <div className="view-tabs" role="tablist" aria-label="Compose views">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              className="tab"
              aria-selected={tab === t.key}
              onClick={() => {
                if (t.key === 'compose') {
                  setParams(ownDraft ? { draft: ownDraft } : {});
                } else setParams({ tab: t.key });
              }}
            >
              {t.key === 'compose' ? <ComposeIcon aria-hidden /> : null}
              {t.label}
              {t.key === 'drafts' && counts && counts.drafts > 0 ? (
                <span className="tab__count num">{n(counts.drafts)}</span>
              ) : null}
              {t.key === 'scheduled' && counts && counts.open > 0 ? (
                <span className="tab__count num">{n(counts.open)}</span>
              ) : null}
            </button>
          ))}
        </div>
      </div>
      <div role="tabpanel" aria-label={TABS.find((t) => t.key === tab)?.label}>
        {overview.isError ? (
          <ErrorNotice error={overview.error} onRetry={() => void overview.refetch()} />
        ) : !overview.data ? (
          <SkeletonRows rows={6} label="Loading Compose" />
        ) : tab === 'compose' ? (
          <Composer
            key={key}
            workspaceId={workspace.id}
            overview={overview.data}
            open={opened}
            onCreated={onCreated}
            onNew={onNew}
          />
        ) : tab === 'drafts' ? (
          <DraftsTab workspaceId={workspace.id} />
        ) : (
          <ScheduledTab workspaceId={workspace.id} overview={overview.data} />
        )}
      </div>
    </div>
  );
}
