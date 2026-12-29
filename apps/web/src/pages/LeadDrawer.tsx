import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { LeadDetail } from '@coldoutbox/contracts';
import {
  COMPANY_MATCH_TEXT,
  FIELD_LABELS,
  LEAD_TEXT_FIELDS,
  PRIOR_STATE_LABELS,
  SUPPLIER_CLASS_LABELS,
  TARGETS,
  isPreservedNoteKey,
} from '@coldoutbox/core';
import {
  confirmOptOut,
  getLead,
  getLeadConversations,
  holdLead,
  markDoNotContact,
  withdrawDoNotContact,
} from '../api.ts';
import { EventList, HoldItem, HoldList, RequiredNote, SUPPRESSION_REASON_TEXT } from '../components/protection.tsx';
import { workspaceKey } from '../components/AppShell.tsx';
import { ErrorNotice, LeadAvatar, SkeletonRows, errorText, formatDateTime } from '../components/common.tsx';
import { CheckIcon, CloseIcon, CopyIcon, TrashIcon } from '../components/icons.ts';
import { ExtraInformation } from '../components/extra-information.tsx';
import { useDeleteLeads } from '../components/lead-delete.tsx';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { FieldError, RequiredLabel, isFilled, requiredInputProps } from '../components/fields.tsx';
import {
  Badge,
  CheckBadges,
  domainText,
  formatDay,
  plural,
  priorSteps,
  priorityLabel,
  supplierTone,
} from '../components/leads.tsx';
import { Outcomes, Timeline } from '../components/timeline.tsx';
import { getLeadOutreach } from '../api.ts';
import { campaignStateText } from '../components/audience-review.tsx';
import { OUTREACH_TEXT } from '@coldoutbox/core';

export const leadKey = (workspaceId: string, leadId: string) => [...workspaceKey(workspaceId), 'lead', leadId] as const;

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className="drawer__section" aria-labelledby={id}>
      <h3 id={id} className="drawer__heading">
        {title}
      </h3>
      {children}
    </section>
  );
}

function Facts({ items }: { items: [string, ReactNode][] }) {
  const shown = items.filter(([, v]) => v !== null && v !== undefined && v !== '');
  if (shown.length === 0) return <p className="faint">Nothing recorded.</p>;
  return (
    <dl className="facts">
      {shown.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn btn--ghost btn--small"
      onClick={() => {
        void navigator.clipboard
          .writeText(text)
          .then(() => {
            setDone(true);
            setTimeout(() => {
              setDone(false);
            }, 1500);
          })
          .catch(() => undefined);
      }}
    >
      {done ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
      <span aria-live="polite">{done ? 'Copied' : label}</span>
    </button>
  );
}

export interface DrawerExtras {
  /** Editing controls added by the tracker when the role allows it. */
  renderEditor?: (lead: LeadDetail) => ReactNode;
  renderActions?: (lead: LeadDetail) => ReactNode;
  /** List membership controls, shown above the editor. */
  renderLists?: (lead: LeadDetail) => ReactNode;
}

/**
 * The lead's whole record in a side panel (a modal dialog: focus stays
 * inside, Escape closes it and focus returns to the row that opened it).
 */
export function LeadDrawer({
  workspaceId,
  leadId,
  onClose,
  extras = {},
  permissions = [],
  onChanged,
}: {
  workspaceId: string;
  leadId: string | null;
  onClose: () => void;
  extras?: DrawerExtras;
  permissions?: readonly string[];
  onChanged?: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [searchParams] = useSearchParams();
  // Opening a possible duplicate keeps the table's filters, sort and page.
  const leadHref = (id: string) => {
    const next = new URLSearchParams(searchParams);
    next.set('lead', id);
    return `?${next.toString()}`;
  };
  const lead = useQuery({
    queryKey: leadKey(workspaceId, leadId ?? ''),
    queryFn: () => getLead(workspaceId, leadId ?? ''),
    enabled: leadId !== null,
  });

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (leadId && !dialog.open) dialog.showModal();
    if (!leadId && dialog.open) dialog.close();
  }, [leadId]);

  const client = useQueryClient();
  // Deleting from the panel closes it: the lead leaves the active list it was opened from.
  const remove = useDeleteLeads(workspaceId, () => {
    onChanged?.();
    onClose();
  });
  const d = lead.data;
  return (
    <dialog
      ref={ref}
      className="drawer drawer--lead"
      aria-labelledby={titleId}
      // React passes a nested dialog's close event up the tree; only this dialog's own close counts.
      onClose={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="drawer__bar">
        <div className="lead-head">
          {d ? <LeadAvatar name={d.fields.fullName ?? d.email} size="lg" /> : null}
          <div className="lead-head__text">
            <h2 id={titleId} className="drawer__title">
              {d ? (d.fields.fullName ?? d.email) : 'Lead'}
            </h2>
            {d && (d.fields.title || d.fields.company) ? (
              <p className="lead-head__sub">{[d.fields.title, d.fields.company].filter(Boolean).join(' · ')}</p>
            ) : null}
          </div>
        </div>
        <button type="button" className="btn btn--ghost btn--icon btn--small" onClick={onClose} aria-label="Close">
          <CloseIcon aria-hidden="true" />
        </button>
      </div>
      {lead.isPending && leadId ? (
        <SkeletonRows rows={5} label="Loading the lead" />
      ) : lead.isError ? (
        <ErrorNotice error={lead.error} onRetry={() => void lead.refetch()} />
      ) : d ? (
        <div className="drawer__body">
          <div className="lead-identity">
            <div className="drawer__identity">
              <p className="cell-mono lead-identity__email">{d.email}</p>
              <CopyButton text={d.email} label="Copy address" />
            </div>
            <CheckBadges
              lead={{
                checks: {
                  shared: d.checks.shared,
                  disposable: d.checks.disposable,
                  companyMatch: d.checks.companyMatch,
                  suppressed: d.suppressed,
                },
                prior: d.prior,
              }}
            />
          </div>
          {d.deleted ? (
            <p className="notice notice--warn">
              In the Recycle Bin{d.deletedAt ? ` since ${formatDateTime(d.deletedAt)}` : ''}. It is out of your active
              leads, lists and campaigns. Restore it from the Recycle Bin to use or edit it again.
            </p>
          ) : d.archived ? (
            <p className="notice">
              Archived{d.archivedAt ? ` on ${formatDateTime(d.archivedAt)}` : ''}. It stays out of lists and counts
              until restored.
            </p>
          ) : null}
          {permissions.includes('leads.edit') && !d.deleted ? (
            <div className="actions lead-delete">
              <button
                type="button"
                className="btn btn--ghost btn--small btn--danger-text"
                aria-busy={remove.starting}
                onClick={() => {
                  remove.start({ ids: [d.id], one: { name: d.fields.fullName, email: d.email } });
                }}
              >
                <TrashIcon aria-hidden /> Delete
              </button>
              {remove.previewError ? <span className="notice notice--error">{remove.previewError}</span> : null}
            </div>
          ) : null}
          {d.suppressed ? (
            <p className="notice notice--error">
              On the do-not-contact list. No campaign can include this address, whatever its stage or tags.
            </p>
          ) : null}
          <SuppressionActions lead={d} workspaceId={workspaceId} permissions={permissions} onChanged={onChanged} />
          <LeadProtection lead={d} workspaceId={workspaceId} permissions={permissions} onChanged={onChanged} />
          {extras.renderActions?.(d)}
          {extras.renderLists?.(d)}
          <ExtraInformation
            workspaceId={workspaceId}
            lead={d}
            canEdit={permissions.includes('leads.edit')}
            onSaved={(next) => {
              client.setQueryData(leadKey(workspaceId, next.id), next);
              onChanged?.();
            }}
          />

          {extras.renderEditor ? (
            extras.renderEditor(d)
          ) : (
            <Section title="Details">
              <Facts
                items={[
                  ...LEAD_TEXT_FIELDS.map((f) => [FIELD_LABELS[f], d.fields[f]] as [string, ReactNode]),
                  ['Priority', d.priority > 0 ? priorityLabel(d.priority) : null],
                  ['Lists', d.lists.length > 0 ? d.lists.map((l) => l.name).join(', ') : null],
                ]}
              />
              {d.tags.length > 0 ? (
                <p className="badges">
                  {d.tags.map((t) => (
                    <Badge key={t.id} tone="info">
                      {t.name}
                    </Badge>
                  ))}
                </p>
              ) : null}
            </Section>
          )}

          {d.additionalNotes.length > 0 ? (
            <Section title="Additional imported notes">
              <p className="faint">Imported text that did not fit in its field. It is included in CSV exports.</p>
              <dl className="facts">
                {d.additionalNotes.map((n) => (
                  <div key={n.text}>
                    <dt>
                      {n.importFileName ?? n.sourceName ?? 'Import'} · {formatDateTime(n.addedAt)}
                    </dt>
                    <dd>{n.text}</dd>
                  </div>
                ))}
              </dl>
            </Section>
          ) : null}

          <Section title="ColdOutbox checks">
            <Facts
              items={[
                [
                  'Address format',
                  `Valid format, checked ${formatDateTime(d.checks.formatCheckedAt)}. This does not show that the mailbox exists.`,
                ],
                [
                  'Company domain',
                  COMPANY_MATCH_TEXT[d.checks.companyMatch] +
                    (d.checks.companyMatch === 'mismatch'
                      ? ` Email: ${d.emailDomain}. Company: ${d.fields.companyDomain ?? d.fields.website ?? ''}.`
                      : ''),
                ],
                ['Shared mailbox', d.checks.shared ? 'Yes. A team or function reads this address.' : 'No'],
                ['Temporary inbox', d.checks.disposable ? `Yes (list ${d.checks.disposableList ?? ''})` : 'No'],
                [
                  'Email domain',
                  d.domain
                    ? `${domainText({ state: d.domain.state, route: d.domain.route, checkedAt: d.domain.checkedAt })} Checked ${formatDateTime(d.domain.checkedAt)}${d.domain.method === 'fixture' ? ' with test answers' : ''}. This is about the domain only, never one mailbox.`
                    : 'Not checked yet. Domain checks run in the background after an import.',
                ],
                [
                  'Colleagues here',
                  d.colleagues > 0
                    ? `${plural(d.colleagues, 'other lead')} at ${d.checks.companyKey ?? 'this company'}`
                    : null,
                ],
              ]}
            />
            {d.possibleDuplicates.length > 0 ? (
              <div className="notice notice--warn">
                <p>Possibly the same person under another address:</p>
                <ul className="plain-list">
                  {d.possibleDuplicates.map((p) => (
                    <li key={p.id}>
                      <Link to={leadHref(p.id)}>{p.fullName ?? p.email}</Link> <span className="faint">{p.email}</span>{' '}
                      <span className="faint">
                        ({p.reason === 'linkedin' ? 'same LinkedIn' : 'same name and company'})
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </Section>

          <Section title="Where this lead came from">
            <ol className="sources">
              {d.sources.map((s) => (
                <li key={s.id} className="sources__item">
                  <p>
                    <strong>{s.sourceName ?? 'Unnamed source'}</strong>{' '}
                    {s.importDestination ? <span className="faint">via {s.importDestination} · </span> : null}
                    {s.importId ? (
                      <Link to={`/w/${workspaceId}/imports/${s.importId}`} className="faint">
                        {s.importFileName ?? 'import'}
                        {s.rowNumber ? `, row ${String(s.rowNumber)}` : ''}
                      </Link>
                    ) : (
                      <span className="faint">added by hand</span>
                    )}{' '}
                    <span className="faint">· {formatDateTime(s.addedAt)}</span>
                  </p>
                  <Facts
                    items={[
                      ['Address as written', s.originalEmail !== d.email ? s.originalEmail : null],
                      [
                        'Supplier result',
                        s.supplierLabel ? (
                          <>
                            <Badge tone={supplierTone(s.supplierClass)}>{s.supplierLabel}</Badge>{' '}
                            <span className="faint">
                              {SUPPLIER_CLASS_LABELS[s.supplierClass]}. Their claim, not a ColdOutbox check. Checked{' '}
                              {s.supplierCheckedOn ? formatDay(s.supplierCheckedOn) : 'on an unknown date'}.
                            </span>
                          </>
                        ) : (
                          'None given'
                        ),
                      ],
                      ['ID in the source', s.sourceRecordId],
                      ['Created in the source', s.originalCreatedAt],
                      ['Updated in the source', s.originalUpdatedAt],
                      ...Object.entries(s.history).map(
                        ([k, v]) =>
                          [(TARGETS as Record<string, { label: string } | undefined>)[k]?.label ?? k, v] as [
                            string,
                            ReactNode,
                          ],
                      ),
                      // Preserved notes are shown once, in their own section above.
                      ...Object.entries(s.retained)
                        .filter(([k]) => !isPreservedNoteKey(k))
                        .map(([k, v]) => [`Kept column: ${k}`, v] as [string, ReactNode]),
                    ]}
                  />
                </li>
              ))}
            </ol>
          </Section>

          <Section title="Campaigns and outreach">
            <LeadOutreach workspaceId={workspaceId} leadId={d.id} />
          </Section>

          <Section title="Outreach before ColdOutbox">
            <p>{PRIOR_STATE_LABELS[d.prior.state]}</p>
            {d.prior.state !== 'none' ? (
              <p className="faint">
                {priorSteps(d.prior)}
                {d.prior.lastContactOn ? ` · last contact ${formatDay(d.prior.lastContactOn)}` : ''}. Imported history
                never schedules anything.
              </p>
            ) : null}
          </Section>

          {permissions.includes('inbox.read') ? (
            <Section title="Conversations">
              <LeadConversations workspaceId={workspaceId} leadId={d.id} />
            </Section>
          ) : null}

          <Section title="Outcomes">
            <Outcomes workspaceId={workspaceId} leadId={d.id} />
          </Section>

          <Section title="Activity timeline">
            <Timeline workspaceId={workspaceId} leadId={d.id} />
          </Section>

          {d.suppressions.length > 0 ? (
            <Section title="Do-not-contact record">
              <ul className="plain-list">
                {d.suppressions.map((s) => (
                  <li key={s.id}>
                    {SUPPRESSION_REASON_TEXT[s.reason].label}
                    {s.createdBy ? ` by ${s.createdBy}` : ''} · {formatDateTime(s.createdAt)}
                    {s.note ? ` · “${s.note}”` : ''}
                    {s.withdrawnAt
                      ? ` · withdrawn ${formatDateTime(s.withdrawnAt)}${s.withdrawnBy ? ` by ${s.withdrawnBy}` : ''}${s.withdrawnNote ? `: “${s.withdrawnNote}”` : ''}`
                      : ''}
                  </li>
                ))}
              </ul>
            </Section>
          ) : null}

          {d.history.length > 0 ? (
            <Section title="Changes">
              <ol className="plain-list">
                {d.history.map((h) => (
                  <li key={h.id}>
                    {h.reason}{' '}
                    <span className="faint">
                      by {h.actor} · {formatDateTime(h.occurredAt)}
                    </span>
                  </li>
                ))}
              </ol>
            </Section>
          ) : null}
          <p className="faint">
            Added {formatDateTime(d.createdAt)} {d.createdVia === 'manual' ? 'by hand' : 'by import'} · last changed{' '}
            {formatDateTime(d.updatedAt)}
          </p>
        </div>
      ) : null}
      {remove.dialog}
    </dialog>
  );
}

/** Stop contact (any operator) and, for a mistaken manual entry, withdraw it (owners, with a reason). */
function SuppressionActions({
  lead,
  workspaceId,
  permissions,
  onChanged,
}: {
  lead: LeadDetail;
  workspaceId: string;
  permissions: readonly string[];
  onChanged: (() => void) | undefined;
}) {
  const client = useQueryClient();
  const [open, setOpen] = useState<'mark' | 'withdraw' | null>(null);
  const [note, setNote] = useState('');
  const [noteTouched, setNoteTouched] = useState(false);
  const noteId = useId();
  const noteMissing = noteTouched && !isFilled(note);
  const action = useMutation({
    mutationFn: () =>
      open === 'withdraw'
        ? withdrawDoNotContact(workspaceId, lead.id, note)
        : markDoNotContact(workspaceId, lead.id, note.trim() || undefined),
    onSuccess: (next) => {
      client.setQueryData(leadKey(workspaceId, lead.id), next);
      setOpen(null);
      setNote('');
      onChanged?.();
    },
  });
  const active = lead.suppressions.find((s) => s.withdrawnAt === null);
  const canMark = permissions.includes('leads.suppress') && !lead.suppressed;
  // A refusal a file recorded keeps the block even when a manual entry came first (the server refuses too).
  const canWithdraw =
    permissions.includes('leads.unsuppress') &&
    (active?.reason === 'manual' || active?.reason === 'delivery_failure') &&
    lead.prior.state !== 'not_interested';
  if (!canMark && !canWithdraw) return null;
  return (
    <div className="actions">
      {canMark ? (
        <button
          type="button"
          className="btn btn--secondary btn--small"
          onClick={() => {
            setOpen('mark');
          }}
        >
          Do not contact
        </button>
      ) : null}
      {canWithdraw ? (
        <button
          type="button"
          className="btn btn--secondary btn--small"
          onClick={() => {
            setOpen('withdraw');
          }}
        >
          Withdraw do-not-contact
        </button>
      ) : null}
      <ConfirmDialog
        open={open !== null}
        title={open === 'withdraw' ? 'Withdraw this do-not-contact entry?' : 'Stop all contact with this address?'}
        confirmLabel={open === 'withdraw' ? 'Withdraw entry' : 'Do not contact'}
        tone={open === 'withdraw' ? 'primary' : 'danger'}
        busy={action.isPending}
        confirmDisabled={open === 'withdraw' && !isFilled(note)}
        error={action.isError ? errorText(action.error) : null}
        onConfirm={() => {
          action.mutate();
        }}
        onClose={() => {
          setOpen(null);
          setNoteTouched(false);
          action.reset();
        }}
      >
        <p>
          {open === 'withdraw'
            ? 'Only for an entry made by mistake. The history keeps both the entry and its withdrawal.'
            : 'The address goes on the workspace do-not-contact list. It stays there through archiving, re-imports and later campaigns.'}
        </p>
        {open === 'withdraw' ? (
          <div className="field">
            <RequiredLabel htmlFor={noteId}>Why was it a mistake?</RequiredLabel>
            <input
              id={noteId}
              className="input"
              value={note}
              maxLength={300}
              onChange={(e) => {
                setNote(e.target.value);
              }}
              onBlur={() => {
                setNoteTouched(true);
              }}
              {...requiredInputProps({ invalid: noteMissing, errorId: `${noteId}-error` })}
            />
            <FieldError
              id={`${noteId}-error`}
              message={noteMissing ? 'Enter the reason for withdrawing this entry.' : null}
            />
          </div>
        ) : (
          <div className="field">
            <label htmlFor={noteId}>Note (optional)</label>
            <input
              id={noteId}
              className="input"
              value={note}
              maxLength={300}
              onChange={(e) => {
                setNote(e.target.value);
              }}
            />
          </div>
        )}
      </ConfirmDialog>
    </div>
  );
}

/** Previous conversations with this lead (1.30), from the mailboxes the person may read. */
function LeadConversations({ workspaceId, leadId }: { workspaceId: string; leadId: string }) {
  const conversations = useQuery({
    queryKey: [...workspaceKey(workspaceId), 'inbox', 'lead', leadId],
    queryFn: () => getLeadConversations(workspaceId, leadId),
  });
  if (conversations.isPending) return <SkeletonRows rows={2} label="Loading conversations" />;
  if (conversations.isError)
    return <ErrorNotice error={conversations.error} onRetry={() => void conversations.refetch()} />;
  const list = conversations.data.conversations;
  if (list.length === 0) {
    return (
      <p className="faint">
        {conversations.data.noAccess
          ? 'You cannot read any connected mailbox, so no conversations are shown.'
          : 'No conversations with this lead in the mailboxes you can read.'}
      </p>
    );
  }
  return (
    <ul className="plain-list lead-conversations">
      {list.map((c) => (
        <li key={c.id}>
          <Link to={`/w/${workspaceId}/inbox?c=${c.id}`}>{c.subject || '(no subject)'}</Link>{' '}
          <span className="faint">
            · {plural(c.messageCount, 'message')} · {c.mailbox.email} · latest {formatDateTime(c.lastMessageAt)}
            {c.unreadCount > 0 ? ` · ${String(c.unreadCount)} unread` : ''}
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Holds and recipient history for this person (S04): delivery reports,
 * automatic replies, a possible stop request to confirm, holds on the person
 * and their company, and a link to the company profile.
 */
function LeadProtection({
  lead,
  workspaceId,
  permissions,
  onChanged,
}: {
  lead: LeadDetail;
  workspaceId: string;
  permissions: readonly string[];
  onChanged: (() => void) | undefined;
}) {
  const client = useQueryClient();
  const [open, setOpen] = useState<'hold' | 'opt_out' | null>(null);
  const [note, setNote] = useState('');
  const p = lead.protection;
  const refresh = async () => {
    await client.invalidateQueries({ queryKey: leadKey(workspaceId, lead.id) });
    onChanged?.();
  };
  const action = useMutation({
    mutationFn: () =>
      open === 'opt_out'
        ? confirmOptOut(workspaceId, lead.id, note.trim() || undefined)
        : holdLead(workspaceId, lead.id, note),
    onSuccess: (next) => {
      client.setQueryData(leadKey(workspaceId, lead.id), next);
      setOpen(null);
      setNote('');
      onChanged?.();
    },
  });
  const active = p.holds.filter((h) => !h.releasedAt);
  const released = p.holds.filter((h) => h.releasedAt);
  const review = active.find((h) => h.reason === 'opt_out_review');
  const canHold =
    permissions.includes('holds.manage') && !active.some((h) => h.scope === 'lead' && h.reason === 'manual');
  const canOptOut = permissions.includes('leads.suppress');
  return (
    <Section title="Holds and recipient history">
      {active.some((h) => h.applies) ? (
        <p className="notice notice--warn">
          On hold. Nothing goes out to this person until each hold below is resolved.
        </p>
      ) : null}
      {review && canOptOut ? (
        <div className="notice notice--warn">
          <p>A reply from this person may ask you to stop. Read it, then decide.</p>
          <div className="actions">
            <button
              type="button"
              className="btn btn--danger btn--small"
              onClick={() => {
                action.reset();
                setOpen('opt_out');
              }}
            >
              Confirm opt-out
            </button>
          </div>
        </div>
      ) : null}
      {active.length > 0 ? (
        <ul className="hold-list" aria-label="Holds on this person and company">
          {active.map((h) => (
            <HoldItem key={h.id} workspaceId={workspaceId} hold={h} onChanged={() => void refresh()} />
          ))}
        </ul>
      ) : (
        <p className="faint">No hold on this person or their company.</p>
      )}
      {released.length > 0 ? (
        <details>
          <summary>Released holds ({released.length})</summary>
          <HoldList
            workspaceId={workspaceId}
            holds={released}
            onChanged={() => void refresh()}
            label="Released holds"
            empty=""
          />
        </details>
      ) : null}
      <EventList
        workspaceId={workspaceId}
        events={p.events}
        showLead={false}
        label="Recipient history from mail"
        empty="No delivery reports or automatic replies from this person."
      />
      <div className="actions">
        {p.companyGroup ? (
          <Link
            className="btn btn--secondary btn--small"
            to={`/w/${workspaceId}/companies?key=${encodeURIComponent(p.companyGroup)}`}
          >
            Company profile
          </Link>
        ) : null}
        {canHold ? (
          <button
            type="button"
            className="btn btn--secondary btn--small"
            onClick={() => {
              action.reset();
              setOpen('hold');
            }}
          >
            Hold this person
          </button>
        ) : null}
      </div>
      <ConfirmDialog
        open={open !== null}
        title={open === 'opt_out' ? 'Confirm this person asked to stop?' : 'Hold this person?'}
        confirmLabel={open === 'opt_out' ? 'Confirm opt-out' : 'Hold'}
        tone={open === 'opt_out' ? 'danger' : 'primary'}
        busy={action.isPending}
        confirmDisabled={open === 'hold' && !isFilled(note)}
        error={action.isError ? errorText(action.error) : null}
        onConfirm={() => {
          action.mutate();
        }}
        onClose={() => {
          setOpen(null);
        }}
      >
        {open === 'opt_out' ? (
          <>
            <p>
              The address goes on the do-not-contact list as the person’s own request. It can never be withdrawn and
              survives archiving, re-imports and mailbox changes.
            </p>
            <div className="field">
              <label htmlFor={`${lead.id}-optout-note`}>Note (optional)</label>
              <input
                id={`${lead.id}-optout-note`}
                className="input"
                value={note}
                maxLength={300}
                onChange={(e) => {
                  setNote(e.target.value);
                }}
              />
            </div>
          </>
        ) : (
          <>
            <p>Nothing goes out to this person until someone releases the hold. Releasing needs a reason too.</p>
            <RequiredNote label="Why hold this person?" value={note} onChange={setNote} />
          </>
        )}
      </ConfirmDialog>
    </Section>
  );
}

/** The lead's campaigns (membership) and what ColdOutbox actually sent, kept apart. */
function LeadOutreach({ workspaceId, leadId }: { workspaceId: string; leadId: string }) {
  const outreach = useQuery({
    queryKey: [...workspaceKey(workspaceId), 'leads', leadId, 'outreach'],
    queryFn: () => getLeadOutreach(workspaceId, leadId),
  });
  if (outreach.isPending) return <SkeletonRows rows={2} label="Loading campaigns" />;
  if (outreach.isError) return <ErrorNotice error={outreach.error} onRetry={() => void outreach.refetch()} />;
  const o = outreach.data;
  return (
    <div className="stack stack--tight">
      <p>
        {OUTREACH_TEXT[o.category].label}.{' '}
        <span className="faint">
          {o.sentCount > 0
            ? `ColdOutbox handed over ${String(o.sentCount)} email${o.sentCount === 1 ? '' : 's'} to this address.`
            : 'ColdOutbox has not emailed this address.'}
        </span>
      </p>
      {o.lastContact ? (
        <p className="faint">
          Last email {formatDateTime(o.lastContact.at)} from {o.lastContact.mailboxEmail}
          {o.lastContact.campaignName ? `, ${o.lastContact.campaignName}` : ''}
          {o.lastContact.status === 'unknown' ? ' (outcome unclear)' : ''}.
        </p>
      ) : null}
      {o.campaigns.length > 0 ? (
        <ul className="sources">
          {o.campaigns.map((c) => (
            <li key={c.id} className="sources__item">
              <Link to={`/w/${workspaceId}/campaigns/${c.id}?step=audience`}>{c.name}</Link>{' '}
              <span className="faint">
                · {campaignStateText(c)} · {c.sent > 0 ? `${String(c.sent)} sent` : 'nothing sent'}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="faint">Not in any campaign.</p>
      )}
    </div>
  );
}
