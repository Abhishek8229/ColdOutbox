import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import type { AudienceSourceInput, CampaignChecks, CampaignDetail } from '@coldoutbox/contracts';
import {
  APPROVAL_MODES,
  APPROVAL_MODE_TEXT,
  BUILDER_SECTIONS,
  BUILDER_SECTION_LABELS,
  ELIGIBILITY_TEXT,
  LEAD_PLACEHOLDERS,
  OUTREACH_TEXT,
  PERMISSION_BASES,
  PERMISSION_BASIS_TEXT,
  PLACEHOLDER_LABELS,
  SENDER_PLACEHOLDERS,
  STEP_LABELS,
  normalizeSettings,
  type ApprovalMode,
  type BuilderSection,
  type CampaignSettings,
  type PermissionBasis,
  type SequenceStep,
  type WritingMethod,
  AI_DEFAULT_FIELDS,
  WRITING_METHOD_TEXT,
  defaultWriting,
  fieldProblems,
} from '@coldoutbox/core';
import {
  acknowledgeWarning,
  getAudience,
  getCampaign,
  getCampaignChecks,
  getRecipients,
  recordPermission,
  saveCampaign,
  searchAudienceLeads,
  setApprovalMode,
  setCampaignArchived,
  simulateCampaign,
  updateAudience,
} from '../api.ts';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import {
  DraftDrawer,
  EligibilityBadge,
  Findings,
  ForecastView,
  Pager,
  ReasonBadges,
  StateBadge,
  Tally,
  campaignKey,
} from '../components/campaigns.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { ExperimentEditor, WritingSection } from '../components/campaign-writing.tsx';
import { CheckIcon, ImportIcon } from '../components/icons.ts';
import { AudienceReviewDialog, categoryTone, historyText } from '../components/audience-review.tsx';
import { Badge, formatDay, n, plural } from '../components/leads.tsx';
import { campaignsKey } from './CampaignsPage.tsx';
import { ChangeMethodDialog, MethodChip } from '../components/writing-method.tsx';
import { PersonalMessages } from '../components/writing-workspace.tsx';
import { ScheduleSenders } from '../components/schedule-senders.tsx';
import {
  MultiMailboxSchedule,
  ScheduleDistribution,
  ScheduleModeBanner,
  SingleMailboxSchedule,
} from '../components/schedule-forms.tsx';
import { SenderDistribution } from '../components/sender-distribution.tsx';
import { PlanningCapacityFields, PlanningNotice, usePlanningCapacity } from '../components/planning.tsx';
import { InlineIssues, focusField } from '../components/draft-problems.tsx';

const SECTION_HELP: Record<BuilderSection, string> = {
  details: 'Name the campaign, say what it is for and choose how drafts are supervised.',
  audience: 'Choose saved lists or individual leads. People join only when you update the audience here.',
  senders: 'Choose the connected mailboxes that may send. ColdOutbox never picks one for you.',
  messages: 'Write or paste the initial email and choose zero, one or two follow-ups. Optionally compare two versions.',
  writing:
    'Optional: allow AI-written drafts from chosen facts and samples, and research the companies in the audience.',
  schedule: 'Choose when messages may go out and the limits they must respect.',
  review: 'See who is eligible, held or blocked and why, record permission evidence, and simulate the workload.',
};

/**
 * The campaign builder (1.38–1.40, 1.45–1.50, 2.13, 2.14): one draft,
 * worked through in steps, saved as a new revision each time. Saving never
 * schedules or sends anything.
 */
export function CampaignBuilderPage() {
  const { workspace } = useWorkspaceOutlet();
  const { campaignId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const client = useQueryClient();
  const key = campaignKey(workspace.id, campaignId);
  const detail = useQuery({ queryKey: key, queryFn: () => getCampaign(workspace.id, campaignId) });
  const requested = (BUILDER_SECTIONS as readonly string[]).includes(params.get('step') ?? '')
    ? (params.get('step') as BuilderSection)
    : 'details';
  const [changingMethod, setChangingMethod] = useState(false);
  // Why Continue did not move on: every eligible person's drafts must be complete first.
  // Only that Continue was held is kept; the message is built from the latest completion state on every render.
  const [blocked, setBlocked] = useState(false);
  const blockedRef = useRef<HTMLParagraphElement>(null);
  // Unsaved edits sit on top of the server's version. Without them, the latest server version shows.
  const [local, setLocal] = useState<{ base: number; name: string; settings: CampaignSettings } | null>(null);
  useDocumentTitle(`${detail.data?.name ?? 'Campaign'} · ${workspace.name}`);
  const d = detail.data;
  const serverSettings = useMemo(() => (d ? normalizeSettings(d.settings) : null), [d]);
  const name = local?.name ?? d?.name ?? '';
  const settings = local?.settings ?? serverSettings;
  const baseRevision = local?.base ?? d?.revision ?? 0;
  const dirty = local !== null;
  const setName = (v: string) => {
    if (!d || !serverSettings) return;
    setLocal((cur) => ({ base: cur?.base ?? d.revision, name: v, settings: cur?.settings ?? serverSettings }));
  };

  const refresh = () => client.invalidateQueries({ queryKey: key });
  const save = useMutation({
    mutationFn: () =>
      saveCampaign(workspace.id, campaignId, {
        expectedRevision: baseRevision,
        name,
        settings: settings ?? normalizeSettings(d?.settings),
      }),
    onSuccess: (next) => {
      client.setQueryData(key, next);
      setLocal(null);
      void client.invalidateQueries({ queryKey: campaignsKey(workspace.id) });
      void client.invalidateQueries({ queryKey: [...key, 'checks'] });
    },
  });
  const goto = (s: BuilderSection) => {
    const next = new URLSearchParams(params);
    next.set('step', s);
    next.delete('tab');
    setParams(next);
    setBlocked(false);
  };
  // Save the unsaved changes first, so a server action works on what the person sees. Returns the revision.
  const ensureSaved = async (): Promise<number> => {
    if (!d) throw new Error('Campaign not loaded');
    if (local === null) return d.revision;
    const next = await save.mutateAsync();
    return next.revision;
  };
  const methodSave = useMutation({
    mutationFn: (next: CampaignSettings) =>
      saveCampaign(workspace.id, campaignId, { expectedRevision: baseRevision, name, settings: next }),
    onSuccess: (next) => {
      client.setQueryData(key, next);
      setLocal(null);
      setChangingMethod(false);
      void client.invalidateQueries({ queryKey: key });
    },
  });
  const change = (fn: (s: CampaignSettings) => CampaignSettings) => {
    if (!d || !serverSettings) return;
    setLocal((cur) => ({
      base: cur?.base ?? d.revision,
      name: cur?.name ?? d.name,
      settings: fn(structuredClone(cur?.settings ?? serverSettings)),
    }));
  };

  if (detail.isPending) return <SkeletonRows rows={6} label="Loading the campaign" />;
  if (detail.isError || !d || !settings)
    return <ErrorNotice error={detail.error} onRetry={() => void detail.refetch()} />;

  const canEdit = d.can.edit;
  const writing = settings.writing ?? null;
  // Manual and External AI need no built-in AI settings, so that step is left out for them.
  const visible = BUILDER_SECTIONS.filter((s) => s !== 'writing' || !writing || writing.method === 'builtin_ai');
  const section: BuilderSection = visible.includes(requested) ? requested : 'messages';
  const index = visible.indexOf(section);
  const problemsBy = (s: BuilderSection) => d.problems.filter((p) => p.section === s);
  const editable = ['details', 'senders', 'messages', 'writing', 'schedule'].includes(section);
  // A step counts as complete only when the server reports nothing left to finish in it.
  // Writing help is optional and the final review is a check, so neither is ever marked complete.
  const required = visible.filter((s) => s !== 'writing' && s !== 'review' && !(s === 'senders' && d.planning));
  const stepState = (s: BuilderSection): 'done' | 'todo' | 'optional' | 'check' => {
    if (s === 'writing') return 'optional';
    if (s === 'review') return 'check';
    if (s === 'senders' && d.planning) return 'optional';
    return problemsBy(s).length > 0 ? 'todo' : 'done';
  };
  const requiredDone = required.filter((s) => stepState(s) === 'done').length;
  // The held-Continue warning, always from the latest completion state; it disappears when nothing remains.
  const progress = d.writingProgress;
  const firstBatch = writing?.method === 'external_ai' ? progress?.batches[0] : undefined;
  const heldText =
    blocked && section === 'messages' && progress && progress.remaining > 0
      ? `You can’t continue yet. ${progress.text} ${
          firstBatch
            ? `Batch ${String(firstBatch.number)} (${firstBatch.label}) has ${plural(firstBatch.pending, 'recipient')} left.`
            : writing?.method === 'external_ai' && progress.notExported > 0
              ? 'Prepare the next batch on Export and import.'
              : 'Finish the drafts under Write drafts or Review and edit.'
        }`
      : null;
  /**
   * Continue past the writing steps only when every eligible person's drafts are complete. Otherwise say how
   * many remain and open the unfinished batch or the next unfinished draft. The tabs and the sidebar still
   * move freely; only Continue is held.
   */
  const advance = async (target: BuilderSection) => {
    const gated = writing !== null && BUILDER_SECTIONS.indexOf(target) > BUILDER_SECTIONS.indexOf('writing');
    if (!gated) {
      if (editable && canEdit) saveAndGo(target);
      else goto(target);
      return;
    }
    if (local !== null && canEdit) await save.mutateAsync();
    const p = (await detail.refetch()).data?.writingProgress;
    if (!p || p.remaining === 0) {
      goto(target);
      return;
    }
    const next = new URLSearchParams(params);
    next.set('step', 'messages');
    next.delete('focus');
    const batch = writing.method === 'external_ai' ? p.batches[0] : undefined;
    if (batch) {
      next.set('tab', 'batches');
      next.set('batch', batch.id);
    } else if (writing.method === 'external_ai' && p.notExported > 0) {
      next.set('tab', 'batches');
      next.delete('batch');
    } else {
      next.set('tab', 'write');
      next.delete('batch');
      if (p.next) {
        next.set('lead', p.next.leadId);
        next.set('draftStep', p.next.step);
      }
    }
    setParams(next);
    setBlocked(true);
    requestAnimationFrame(() => {
      blockedRef.current?.focus();
    });
  };
  const saveAndGo = (target: BuilderSection | null) => {
    if (!dirty) {
      if (target) goto(target);
      return;
    }
    save.mutate(undefined, {
      onSuccess: () => {
        if (target) goto(target);
      },
    });
  };

  return (
    <div className="stack">
      <div className="builder-head">
        <p className="crumbs">
          <Link to={`/w/${workspace.id}/campaigns`}>Campaigns</Link>
        </p>
        <header className="tool-head">
          <div>
            <h1 className="tool-head__title">{d.name}</h1>
            <p className="tool-head__lead builder-head__meta">
              <Badge tone={d.status === 'draft' ? 'info' : 'muted'}>
                {d.status === 'draft' ? 'Draft' : 'Archived'}
              </Badge>
              <Badge tone="muted">Revision {n(d.revision)}</Badge>
              <Badge tone="muted">{APPROVAL_MODE_TEXT[d.approvalMode].label}</Badge>
              <span>
                Last saved {formatDateTime(d.updatedAt)}
                {d.updatedBy ? ` by ${d.updatedBy}` : ''}.
              </span>
            </p>
          </div>
          <div className="actions">
            <Link className="btn btn--secondary" to={`/w/${workspace.id}/campaigns/${d.id}/sending`}>
              Launch and sending
            </Link>
          </div>
        </header>
      </div>
      <p className="notice">{d.sending.explanation}</p>
      {d.planning ? <PlanningNotice /> : null}
      {!canEdit ? (
        <p className="notice">
          {d.status === 'archived'
            ? 'This campaign is archived. Restore it to change it.'
            : 'Your role can review this campaign but not change it.'}
        </p>
      ) : null}

      <div className="builder">
        <nav className="builder__steps" aria-label="Campaign steps">
          <div className="builder__progress">
            <p className="builder__progress-text">
              {n(requiredDone)} of {n(required.length)} required steps complete
            </p>
            <span className="builder__progress-track" aria-hidden="true">
              <span
                className="builder__progress-fill"
                style={{ transform: `scaleX(${String(requiredDone / Math.max(1, required.length))})` }}
              />
            </span>
          </div>
          <ol>
            {visible.map((s, i) => {
              const state = stepState(s);
              return (
                <li key={s}>
                  <button
                    type="button"
                    className="builder__step"
                    data-state={state}
                    aria-current={s === section ? 'step' : undefined}
                    onClick={() => {
                      if (dirty && editable && canEdit) saveAndGo(s);
                      else goto(s);
                    }}
                  >
                    <span className="builder__num" aria-hidden="true">
                      {state === 'done' ? <CheckIcon /> : i + 1}
                    </span>
                    <span>
                      {BUILDER_SECTION_LABELS[s]}
                      <span className="cell-sub">
                        {s === 'review'
                          ? 'Checks, permission, simulation'
                          : s === 'writing'
                            ? writing
                              ? 'AI settings and research'
                              : settings.ai || settings.research
                                ? 'On'
                                : 'Optional, off'
                            : state === 'todo'
                              ? `${plural(problemsBy(s).length, 'item')} to finish`
                              : 'Complete'}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>

        <section className="builder__panel card" aria-labelledby="section-title">
          <div key={section} className="builder__body">
            <div className="card__head">
              <h2 id="section-title" className="card__title">
                {index + 1}. {BUILDER_SECTION_LABELS[section]}
              </h2>
              {dirty ? <Badge tone="warn">Unsaved changes</Badge> : null}
            </div>
            <p className="faint">
              {writing && section === 'messages'
                ? 'Choose a structure and follow-ups, then prepare each person’s own emails here.'
                : writing && section === 'writing'
                  ? 'Lead fields, writing samples and company research for the built-in AI writer.'
                  : SECTION_HELP[section]}
            </p>
            {heldText ? (
              <p ref={blockedRef} className="notice notice--warn writer-blocked" role="alert" tabIndex={-1}>
                {heldText}
              </p>
            ) : null}
            {problemsBy(section).filter((p) => !heldText || p.field !== 'drafts').length > 0 && section !== 'review' ? (
              <ul className="notice notice--warn plain-list" aria-label="Still to finish">
                {problemsBy(section)
                  .filter((p) => !heldText || p.field !== 'drafts')
                  .map((p) => (
                    <li key={p.field}>{p.message}</li>
                  ))}
              </ul>
            ) : null}

            {section === 'messages' ? (
              <SenderDistribution
                workspaceId={d.workspaceId}
                campaignId={d.id}
                mailboxIds={settings.senders.mailboxIds}
                attribution={settings.attribution?.enabled === true}
              />
            ) : null}

            {section === 'details' ? (
              <DetailsSection
                detail={d}
                name={name}
                setName={setName}
                settings={settings}
                change={change}
                canEdit={canEdit}
                dirty={dirty}
                onChanged={() => void refresh()}
                onChangeMethod={() => {
                  setChangingMethod(true);
                }}
              />
            ) : section === 'audience' ? (
              <AudienceSection detail={d} canEdit={canEdit} onChanged={() => void refresh()} />
            ) : section === 'senders' ? (
              <SendersSection detail={d} settings={settings} change={change} canEdit={canEdit} />
            ) : section === 'messages' && writing ? (
              <PersonalMessages
                detail={d}
                settings={settings}
                writing={writing}
                change={change}
                canEdit={canEdit}
                dirty={dirty}
                ensureSaved={ensureSaved}
                onChangeMethod={() => {
                  setChangingMethod(true);
                }}
                onOpenWritingHelp={() => {
                  saveAndGo('writing');
                }}
              />
            ) : section === 'messages' ? (
              <MessagesSection
                onChangeMethod={() => {
                  setChangingMethod(true);
                }}
                detail={d}
                settings={settings}
                change={change}
                canEdit={canEdit}
                dirty={dirty}
                onChanged={() => void refresh()}
              />
            ) : section === 'writing' ? (
              <WritingSection
                detail={d}
                settings={settings}
                change={change}
                canEdit={canEdit}
                dirty={dirty}
                canManageSamples={workspace.permissions.includes('samples.manage')}
              />
            ) : section === 'schedule' ? (
              <ScheduleSection
                detail={d}
                settings={settings}
                change={change}
                canEdit={canEdit}
                onChangeSenders={() => {
                  if (dirty && canEdit) saveAndGo('senders');
                  else goto('senders');
                }}
              />
            ) : (
              <ReviewSection detail={d} onChanged={() => void refresh()} />
            )}
          </div>

          {save.isError ? <ErrorNotice error={save.error} /> : null}
          <div className="actions builder__actions">
            {index > 0 ? (
              <button
                type="button"
                className="btn btn--secondary"
                onClick={() => {
                  const prev = visible[index - 1];
                  if (prev) {
                    if (dirty && editable && canEdit) saveAndGo(prev);
                    else goto(prev);
                  }
                }}
              >
                Back
              </button>
            ) : null}
            {editable && canEdit ? (
              <button
                type="button"
                className="btn btn--secondary"
                disabled={!dirty || save.isPending}
                onClick={() => {
                  saveAndGo(null);
                }}
              >
                {save.isPending ? 'Saving…' : 'Save draft'}
              </button>
            ) : null}
            {index < visible.length - 1 ? (
              <button
                type="button"
                className="btn btn--primary"
                disabled={save.isPending}
                onClick={() => {
                  const next = visible[index + 1];
                  if (next) void advance(next);
                }}
              >
                {editable && canEdit && dirty ? 'Save and continue' : 'Continue'}
              </button>
            ) : null}
          </div>
          {editable && canEdit ? (
            <p className="faint">
              Saving creates a new revision. Approvals of anything you changed stop counting; the history keeps them.
            </p>
          ) : null}
        </section>
      </div>
      {changingMethod ? (
        <ChangeMethodDialog
          open
          workspaceId={workspace.id}
          current={writing?.method ?? null}
          hasTemplate={settings.sequence.initial.body.trim() !== ''}
          running={d.sending.runState === 'running' || d.sending.runState === 'paused'}
          busy={methodSave.isPending}
          error={methodSave.error ? errorText(methodSave.error) : null}
          onConfirm={(m) => {
            methodSave.mutate(withMethod(settings, m));
          }}
          onClose={() => {
            setChangingMethod(false);
            methodSave.reset();
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * The settings with another writing method. Drafts are untouched. A campaign
 * that used one shared template keeps it, and gets it as its structure so
 * everyone's drafts can be filled from it.
 */
function withMethod(s: CampaignSettings, method: WritingMethod): CampaignSettings {
  const next = structuredClone(s);
  if (next.writing) next.writing = { ...next.writing, method };
  else {
    const w = defaultWriting(method);
    const t = s.sequence;
    if (t.initial.body.trim())
      w.structure = {
        name: 'Earlier shared template',
        category: 'general',
        description: 'Copied from this campaign’s shared template.',
        subject: t.initial.subject.slice(0, 200),
        body: t.initial.body.slice(0, 4_000),
        signature: '',
        followUps: [t.followUp1, t.followUp2].map((f) => ({ subject: f.subject, body: f.body.slice(0, 4_000) })),
        source: { kind: 'template', id: null },
      };
    next.writing = w;
  }
  if (method === 'builtin_ai' && !next.ai)
    next.ai = { allowedFields: [...AI_DEFAULT_FIELDS], sampleIds: [], brief: '' };
  return next;
}

// ---------------------------------------------------------------------------
// 1. Details and supervision
// ---------------------------------------------------------------------------

function DetailsSection({
  detail,
  name,
  setName,
  settings,
  change,
  canEdit,
  dirty,
  onChanged,
  onChangeMethod,
}: {
  detail: CampaignDetail;
  name: string;
  setName: (v: string) => void;
  settings: CampaignSettings;
  change: (fn: (s: CampaignSettings) => CampaignSettings) => void;
  canEdit: boolean;
  dirty: boolean;
  onChanged: () => void;
  onChangeMethod: () => void;
}) {
  const nameId = useId();
  const purposeId = useId();
  const client = useQueryClient();
  const [mode, setMode] = useState<ApprovalMode | null>(null);
  const [archiving, setArchiving] = useState(false);
  const modeChange = useMutation({
    mutationFn: (m: ApprovalMode) => setApprovalMode(detail.workspaceId, detail.id, detail.revision, m),
    onSuccess: () => {
      setMode(null);
      onChanged();
    },
  });
  const archive = useMutation({
    mutationFn: () => setCampaignArchived(detail.workspaceId, detail.id, detail.revision, detail.status === 'draft'),
    onSuccess: () => {
      setArchiving(false);
      onChanged();
      void client.invalidateQueries();
    },
  });
  return (
    <div className="stack">
      <div className="form-grid">
        <div className="field">
          <label htmlFor={nameId}>
            Campaign name <span className="field__required">(Required)</span>
          </label>
          <input
            id={nameId}
            className="input"
            value={name}
            maxLength={120}
            disabled={!canEdit}
            aria-invalid={!name.trim() || undefined}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
          {!name.trim() ? <p className="field-error-box">Give the campaign a name.</p> : null}
        </div>
        <div className="field field--wide">
          <label htmlFor={purposeId}>Purpose</label>
          <input
            id={purposeId}
            className="input"
            value={settings.purpose}
            maxLength={300}
            disabled={!canEdit}
            placeholder="What these messages are about and why these people"
            onChange={(e) => {
              const v = e.target.value;
              change((s) => ({ ...s, purpose: v }));
            }}
          />
          <p className="field__hint">Reviewers see it next to every draft. It is part of the approved plan.</p>
        </div>
      </div>
      <fieldset className="stack stack--tight">
        <legend className="subhead">Supervision</legend>
        <p className="faint">
          Each campaign chooses its own supervision. Changing it never approves anything retroactively: earlier
          approvals stay in the history but stop counting.
        </p>
        {APPROVAL_MODES.map((m) => (
          <label key={m} className="choice">
            <input
              type="radio"
              name="mode"
              checked={detail.approvalMode === m}
              disabled={!canEdit || dirty || modeChange.isPending}
              onChange={() => {
                setMode(m);
              }}
            />
            <span>
              <strong>{APPROVAL_MODE_TEXT[m].label}</strong>
              {m === 'individual' ? <Badge tone="muted">Default</Badge> : null}
              <span className="cell-sub">{APPROVAL_MODE_TEXT[m].explanation}</span>
            </span>
          </label>
        ))}
        {dirty && canEdit ? <p className="faint">Save the other changes first to switch supervision.</p> : null}
      </fieldset>
      <div className="stack stack--tight">
        <p className="subhead">Writing method</p>
        <div className="method-row">
          <MethodChip method={settings.writing?.method ?? null} />
          <span className="faint">
            {settings.writing
              ? WRITING_METHOD_TEXT[settings.writing.method].description
              : 'One shared template for everyone, with personalisation fields.'}
          </span>
          {canEdit ? (
            <button type="button" className="btn btn--secondary btn--small" onClick={onChangeMethod}>
              Change method
            </button>
          ) : null}
        </div>
      </div>
      {canEdit || detail.status === 'archived' ? (
        <div className="actions">
          <button
            type="button"
            className="btn btn--secondary"
            disabled={dirty}
            onClick={() => {
              setArchiving(true);
            }}
          >
            {detail.status === 'draft' ? 'Archive campaign' : 'Restore campaign'}
          </button>
        </div>
      ) : null}
      <ConfirmDialog
        open={mode !== null}
        title="Change supervision"
        confirmLabel="Change supervision"
        tone="primary"
        busy={modeChange.isPending}
        error={modeChange.error ? errorText(modeChange.error) : null}
        onConfirm={() => {
          if (mode) modeChange.mutate(mode);
        }}
        onClose={() => {
          setMode(null);
        }}
      >
        <p>
          Switch from {APPROVAL_MODE_TEXT[detail.approvalMode].label.toLowerCase()} to{' '}
          {mode ? APPROVAL_MODE_TEXT[mode].label.toLowerCase() : ''}? Every approval in this campaign stops counting and
          has to be given again under the new mode. The history keeps the earlier decisions.
        </p>
      </ConfirmDialog>
      <ConfirmDialog
        open={archiving}
        title={detail.status === 'draft' ? 'Archive this campaign' : 'Restore this campaign'}
        confirmLabel={detail.status === 'draft' ? 'Archive' : 'Restore'}
        tone="primary"
        busy={archive.isPending}
        error={archive.error ? errorText(archive.error) : null}
        onConfirm={() => {
          archive.mutate();
        }}
        onClose={() => {
          setArchiving(false);
        }}
      >
        <p>
          {detail.status === 'draft'
            ? 'Archiving keeps the revisions, drafts and approval history. People in it no longer count as in another campaign.'
            : 'Restoring makes it a draft again. A plan approval has to be given again.'}
        </p>
      </ConfirmDialog>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 2. Audience
// ---------------------------------------------------------------------------

const AUDIENCE_FLAGS: Record<string, string> = {
  do_not_contact: 'Do not contact',
  possible_duplicate: 'Possible duplicate',
  other_campaign: 'In another campaign',
  existing_conversation: 'Existing conversation',
  prior_outreach: 'Contacted before (imported)',
  contacted_here: 'Emailed before',
  active_campaign: 'In an active campaign',
  draft_campaign: 'In a draft campaign',
};

function AudienceSection({
  detail,
  canEdit,
  onChanged,
}: {
  detail: CampaignDetail;
  canEdit: boolean;
  onChanged: () => void;
}) {
  const workspaceId = detail.workspaceId;
  const workspacePermissions = useWorkspaceOutlet().workspace.permissions;
  const client = useQueryClient();
  const [page, setPage] = useState(1);
  const [q, setQ] = useState('');
  const [flag, setFlag] = useState('');
  const [picked, setLists] = useState<string[] | null>(null);
  const lists = picked ?? detail.settings.audience.listIds;
  const [search, setSearch] = useState('');
  const searchId = useId();
  const filterId = useId();
  const [params, setParams] = useSearchParams();
  const fromImport = params.get('import');
  // The people to check before they join: an import that just finished, every search match, or the ticked lists.
  const [reviewing, setReviewing] = useState<{
    source: AudienceSourceInput;
    title: string;
    lists?: { listIds: string[]; removing: boolean };
  } | null>(null);
  const [added, setAdded] = useState<{ added: number; removed: number; total: number } | null>(null);
  const importReview =
    canEdit && fromImport && /^[0-9a-f-]{36}$/i.test(fromImport)
      ? { source: { importId: fromImport }, title: 'Review the imported people' }
      : null;
  const activeReview = reviewing ?? importReview;
  const closeReview = () => {
    setReviewing(null);
    if (params.has('import')) {
      const next = new URLSearchParams(params);
      next.delete('import');
      setParams(next, { replace: true });
    }
  };
  const audienceKey = [...campaignKey(workspaceId, detail.id), 'audience', page, q, flag] as const;
  const audience = useQuery({
    queryKey: audienceKey,
    queryFn: () => getAudience(workspaceId, detail.id, { page, q, flag }),
  });
  const found = useQuery({
    queryKey: [...campaignKey(workspaceId, detail.id), 'lead-search', search],
    queryFn: () => searchAudienceLeads(workspaceId, detail.id, search),
    enabled: canEdit && search.trim().length >= 2,
  });
  const update = useMutation({
    mutationFn: (input: Parameters<typeof updateAudience>[2]) => updateAudience(workspaceId, detail.id, input),
    onSuccess: async () => {
      setLists(null);
      onChanged();
      await client.invalidateQueries({ queryKey: campaignKey(workspaceId, detail.id) });
    },
  });
  const listsChanged =
    JSON.stringify([...lists].sort()) !== JSON.stringify([...detail.settings.audience.listIds].sort());
  const a = audience.data;
  return (
    <div className="stack">
      <fieldset className="stack stack--tight">
        <legend className="subhead">Saved lists</legend>
        {detail.lists.length === 0 ? (
          <p className="faint">
            No lists yet. Create one on the <Link to={`/w/${workspaceId}/leads`}>Leads</Link> screen, or add people
            below.
          </p>
        ) : (
          <div className="check-grid">
            {detail.lists.map((l) => (
              <label key={l.id} className="check">
                <input
                  type="checkbox"
                  checked={lists.includes(l.id)}
                  disabled={!canEdit}
                  onChange={(e) => {
                    const on = e.target.checked;
                    setLists((cur) => {
                      const base = cur ?? detail.settings.audience.listIds;
                      return on ? [...base, l.id] : base.filter((x) => x !== l.id);
                    });
                  }}
                />{' '}
                {l.name} <span className="faint">({n(l.members)})</span>
              </label>
            ))}
          </div>
        )}
        {canEdit ? (
          <div className="actions">
            <button
              type="button"
              className="btn btn--primary"
              disabled={update.isPending || (!listsChanged && detail.pendingListMembers === 0)}
              onClick={() => {
                if (lists.length === 0) {
                  update.mutate({ expectedRevision: detail.revision, listIds: lists, refreshLists: true });
                  return;
                }
                setReviewing({
                  source: { listIds: lists },
                  title: listsChanged ? 'Check who joins from these lists' : 'Check the new list members',
                  lists: {
                    listIds: lists,
                    removing: detail.settings.audience.listIds.some((id) => !lists.includes(id)),
                  },
                });
              }}
            >
              {listsChanged ? 'Update audience from these lists' : 'Add new list members'}
            </button>
            {detail.pendingListMembers > 0 && !listsChanged ? (
              <span className="faint">
                {plural(detail.pendingListMembers, 'person', 'people')} joined the selected lists since the audience was
                last updated. They are not in the campaign until you add them.
              </span>
            ) : null}
          </div>
        ) : null}
        <p className="faint">
          People who are on several lists count once. Archived leads are left out. Removing a list removes the people
          who came only from it.
        </p>
      </fieldset>

      {canEdit ? (
        <div className="stack stack--tight">
          <label htmlFor={searchId} className="subhead">
            Add people from your leads
          </label>
          <input
            id={searchId}
            className="input"
            type="search"
            value={search}
            placeholder="Search by name, address, company or title"
            onChange={(e) => {
              setSearch(e.target.value);
            }}
          />
          {found.data ? (
            <>
              <ul className="pick-list">
                {found.data.rows.map((r) => (
                  <li key={r.id}>
                    <span>
                      {r.name ?? r.email} <span className="faint cell-mono">{r.email}</span>
                      {r.company ? <span className="faint"> · {r.company}</span> : null}
                      {r.suppressed ? (
                        <Badge tone="down">Do not contact</Badge>
                      ) : r.category && r.category !== 'new' && r.category !== 'in_audience' ? (
                        <Badge tone={categoryTone(r.category)}>{OUTREACH_TEXT[r.category].label}</Badge>
                      ) : null}
                    </span>
                    <button
                      type="button"
                      className="btn btn--secondary btn--small"
                      disabled={r.enrolled || update.isPending}
                      onClick={() => {
                        update.mutate({ expectedRevision: detail.revision, addLeadIds: [r.id] });
                      }}
                    >
                      {r.enrolled ? 'In the campaign' : 'Add'}
                    </button>
                  </li>
                ))}
              </ul>
              {found.data.total > 0 ? (
                <button
                  type="button"
                  className="btn btn--secondary"
                  disabled={update.isPending}
                  onClick={() => {
                    setReviewing({
                      source: { search: search.trim() },
                      title: `Check ${n(found.data.total)} matching leads before they join`,
                    });
                  }}
                >
                  Add all {n(found.data.total)} matching leads
                </button>
              ) : (
                <p className="faint">No leads match.</p>
              )}
            </>
          ) : null}
        </div>
      ) : null}
      {canEdit ? (
        <div className="audience-import">
          <div>
            <p className="subhead">Import from file</p>
            <p className="faint">
              Upload a CSV or .xlsx file. Leads are saved to your workspace first, then you check who joins this
              campaign. Nothing is sent or approved.
            </p>
          </div>
          {workspacePermissions.includes('leads.import') ? (
            <Link className="btn btn--secondary" to={`/w/${workspaceId}/imports/new?campaign=${detail.id}`}>
              <ImportIcon aria-hidden />
              Import from file
            </Link>
          ) : (
            <span className="faint">Owners and operators import files.</span>
          )}
        </div>
      ) : null}
      <AudienceReviewDialog
        open={activeReview !== null}
        workspaceId={workspaceId}
        campaignId={detail.id}
        revision={detail.revision}
        source={activeReview?.source ?? null}
        title={activeReview?.title ?? ''}
        listUpdate={reviewing?.lists}
        onClose={closeReview}
        onApplied={(result) => {
          setAdded(result);
          setLists(null);
          closeReview();
          onChanged();
          void client.invalidateQueries({ queryKey: campaignKey(workspaceId, detail.id) });
        }}
      />
      {added && !update.isSuccess ? (
        <p className="notice notice--ok" role="status">
          {plural(added.added, 'person', 'people')} added
          {added.removed > 0 ? ` and ${n(added.removed)} removed` : ''}. The audience now has{' '}
          {plural(added.total, 'person', 'people')}. New people need their own approval.
        </p>
      ) : null}
      {update.isError ? <ErrorNotice error={update.error} /> : null}
      {update.isSuccess ? (
        <p className="notice notice--ok" role="status">
          {plural(update.data.added, 'person', 'people')} added and {n(update.data.removed)} removed. The audience now
          has {plural(update.data.total, 'person', 'people')}. New people need their own approval.
        </p>
      ) : null}

      {audience.isPending ? (
        <SkeletonRows rows={4} label="Loading the audience" />
      ) : audience.isError ? (
        <ErrorNotice error={audience.error} onRetry={() => void audience.refetch()} />
      ) : a ? (
        <>
          <dl className="tally" aria-label="Audience summary">
            <Tally label="Unique people" value={detail.audienceCount} />
            <Tally label="From lists" value={a.fromLists} />
            <Tally label="Added by hand" value={a.addedByHand} />
            <Tally label="Possible duplicates" value={a.duplicates} />
            <Tally label="In another campaign" value={a.conflicts.otherCampaign} />
            <Tally label="In an active campaign" value={a.conflicts.activeCampaign} />
            <Tally label="Existing conversation" value={a.conflicts.existingConversation} />
            <Tally label="Emailed before" value={a.conflicts.contactedHere} />
            <Tally label="Contacted before (imported)" value={a.conflicts.priorOutreach} />
            <Tally
              label="Do not contact"
              value={a.conflicts.doNotContact}
              tone={a.conflicts.doNotContact > 0 ? 'down' : undefined}
            />
          </dl>
          <div className="filters-row">
            <div className="field">
              <label htmlFor={`${filterId}-q`}>Find in the audience</label>
              <input
                id={`${filterId}-q`}
                className="input"
                type="search"
                value={q}
                onChange={(e) => {
                  setQ(e.target.value);
                  setPage(1);
                }}
              />
            </div>
            <div className="field">
              <label htmlFor={filterId}>Show</label>
              <select
                id={filterId}
                className="select"
                value={flag}
                onChange={(e) => {
                  setFlag(e.target.value);
                  setPage(1);
                }}
              >
                <option value="">Everyone</option>
                {Object.entries(AUDIENCE_FLAGS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </div>
          </div>
          {a.rows.length === 0 ? (
            <p className="empty-state empty-state--inline">
              {detail.audienceCount === 0 ? 'Nobody in the audience yet.' : 'Nobody matches this filter.'}
            </p>
          ) : (
            <div className="table-scroll">
              <table className="grid">
                <caption className="visually-hidden">People in the campaign</caption>
                <thead>
                  <tr>
                    <th scope="col">Person</th>
                    <th scope="col">Company</th>
                    <th scope="col">Added from</th>
                    <th scope="col">Attention</th>
                    {canEdit ? <th scope="col">Action</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {a.rows.map((r) => (
                    <tr key={r.leadId}>
                      <th scope="row">
                        {r.name ?? r.email}
                        <span className="cell-sub cell-mono">{r.email}</span>
                      </th>
                      <td>{r.company ?? <span className="faint">—</span>}</td>
                      <td>{r.source === 'list' ? 'A list' : 'By hand'}</td>
                      <td>
                        {r.flags.length === 0 ? (
                          <span className="faint">None</span>
                        ) : (
                          <span className="badges">
                            {r.flags.map((f) => (
                              <Badge
                                key={f}
                                tone={f === 'do_not_contact' ? 'down' : f === 'draft_campaign' ? 'info' : 'warn'}
                              >
                                {AUDIENCE_FLAGS[f] ?? f}
                              </Badge>
                            ))}
                          </span>
                        )}
                        {r.history && (r.history.campaigns.length > 0 || r.history.lastContact) ? (
                          <span className="cell-sub">{historyText(r.history)}</span>
                        ) : null}
                      </td>
                      {canEdit ? (
                        <td>
                          <button
                            type="button"
                            className="btn btn--secondary btn--small"
                            disabled={update.isPending}
                            onClick={() => {
                              update.mutate({ expectedRevision: detail.revision, removeLeadIds: [r.leadId] });
                            }}
                          >
                            Remove
                          </button>
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <Pager page={a.page} pageCount={a.pageCount} onPage={setPage} label="Audience pages" />
        </>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 3. Senders
// ---------------------------------------------------------------------------

function SendersSection({
  detail,
  settings,
  change,
  canEdit,
}: {
  detail: CampaignDetail;
  settings: CampaignSettings;
  change: (fn: (s: CampaignSettings) => CampaignSettings) => void;
  canEdit: boolean;
}) {
  const workspaceId = detail.workspaceId;
  const domains = [...new Set(detail.mailboxes.map((m) => m.domain))];
  const selected = new Set(settings.senders.mailboxIds);
  if (detail.mailboxes.length === 0) {
    return (
      <p className="empty-state empty-state--inline">
        No mailbox is connected yet, and you can carry on without one: sender fields show as [Your name] until a mailbox
        is chosen. Connect Google Workspace or Microsoft 365 mailboxes under{' '}
        <Link to={`/w/${workspaceId}/mailboxes`}>Mailboxes</Link>, or start the local mailbox simulator to try this with
        simulated accounts.
      </p>
    );
  }
  return (
    <div className="stack">
      <p className="faint">
        People are shared equally between the chosen mailboxes, and each person keeps their mailbox for the first email
        and every follow-up. Someone who already has a message from a mailbox keeps it. A mailbox on hold keeps its
        people on hold; work is never moved to another mailbox to get around a restriction. Your sign-in account is
        never used unless you choose it here as a connected mailbox.
      </p>
      {domains.map((domain) => (
        <fieldset key={domain} className="stack stack--tight">
          <legend className="subhead">{domain}</legend>
          {detail.mailboxes
            .filter((m) => m.domain === domain)
            .map((m) => (
              <label key={m.id} className="choice">
                <input
                  type="checkbox"
                  checked={selected.has(m.id)}
                  disabled={!canEdit}
                  onChange={(e) => {
                    const on = e.target.checked;
                    change((s) => ({
                      ...s,
                      senders: {
                        mailboxIds: on
                          ? [...s.senders.mailboxIds, m.id]
                          : s.senders.mailboxIds.filter((x) => x !== m.id),
                      },
                    }));
                  }}
                />
                <span>
                  <span className="cell-mono">{m.email}</span>{' '}
                  {m.status === 'connected' ? (
                    <Badge tone="ok">Connected</Badge>
                  ) : (
                    <Badge tone="down">Not connected</Badge>
                  )}{' '}
                  {m.simulated ? <Badge tone="info">Simulated</Badge> : null}{' '}
                  {m.held ? <Badge tone="down">Mailbox on hold</Badge> : null}{' '}
                  {m.domainHeld ? <Badge tone="down">Domain on hold</Badge> : null}{' '}
                  {m.signInAccount ? <Badge tone="warn">Also a sign-in account</Badge> : null}
                  <span className="cell-sub">
                    {m.canSend
                      ? 'Send permission granted.'
                      : 'Reading only: an owner can allow sending from it under Mailboxes.'}{' '}
                    {m.coverage === 'complete' ? 'First sync finished.' : 'First sync not finished.'}
                  </span>
                </span>
              </label>
            ))}
        </fieldset>
      ))}
      <p className="readout">
        {plural(selected.size, 'mailbox', 'mailboxes')} chosen on{' '}
        {plural(new Set(detail.mailboxes.filter((m) => selected.has(m.id)).map((m) => m.domain)).size, 'domain')}.
      </p>
      <SenderDistribution
        workspaceId={workspaceId}
        campaignId={detail.id}
        mailboxIds={settings.senders.mailboxIds}
        attribution={settings.attribution?.enabled === true}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// 4. Messages and follow-ups
// ---------------------------------------------------------------------------

function MessagesSection({
  detail,
  settings,
  change,
  canEdit,
  dirty,
  onChanged,
  onChangeMethod,
}: {
  detail: CampaignDetail;
  settings: CampaignSettings;
  change: (fn: (s: CampaignSettings) => CampaignSettings) => void;
  canEdit: boolean;
  dirty: boolean;
  onChanged: () => void;
  onChangeMethod: () => void;
}) {
  const workspaceId = detail.workspaceId;
  const target = useRef<{ el: HTMLInputElement | HTMLTextAreaElement; apply: (v: string) => void } | null>(null);
  const [previewLead, setPreviewLead] = useState<string | null>(null);
  const audience = useQuery({
    queryKey: [...campaignKey(workspaceId, detail.id), 'audience', 1, '', ''],
    queryFn: () => getAudience(workspaceId, detail.id, { page: 1 }),
  });
  const insert = (token: string) => {
    const t = target.current;
    if (!t) return;
    const start = t.el.selectionStart ?? t.el.value.length;
    const end = t.el.selectionEnd ?? start;
    t.apply(`${t.el.value.slice(0, start)}${token}${t.el.value.slice(end)}`);
    requestAnimationFrame(() => {
      t.el.focus();
      t.el.setSelectionRange(start + token.length, start + token.length);
    });
  };
  const followUpId = useId();
  // "Go to fix" from a draft lands on the exact template field.
  const [params, setParams] = useSearchParams();
  useEffect(() => {
    const f = params.get('focus');
    if (!f) return;
    const [stepName, part] = f === 'signature' ? ['initial', 'signature'] : f.split('-');
    const value =
      part === 'signature'
        ? settings.sequence.signature
        : settings.sequence[
            stepName === 'follow_up_1' ? 'followUp1' : stepName === 'follow_up_2' ? 'followUp2' : 'initial'
          ][part === 'subject' ? 'subject' : 'body'];
    const s = (['initial', 'follow_up_1', 'follow_up_2'] as const).find((x) => x === stepName) ?? 'initial';
    const field = part === 'subject' ? 'subject' : part === 'signature' ? 'signature' : 'body';
    focusField(f === 'signature' ? 'signature' : `${s}-${field}`, fieldProblems(s, field, value)[0]?.token ?? null);
    const next = new URLSearchParams(params);
    next.delete('focus');
    setParams(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params]);
  const steps: { step: SequenceStep; key: 'initial' | 'followUp1' | 'followUp2' }[] = [
    { step: 'initial', key: 'initial' },
    { step: 'follow_up_1', key: 'followUp1' },
    { step: 'follow_up_2', key: 'followUp2' },
  ];
  return (
    <div className="stack">
      {canEdit ? (
        <div className="method-row notice">
          <MethodChip method={null} />
          <span>This campaign sends one shared template to everyone, with personalisation fields.</span>
          <button type="button" className="btn btn--secondary btn--small" onClick={onChangeMethod}>
            Change method
          </button>
        </div>
      ) : null}
      <fieldset className="stack stack--tight">
        <legend className="subhead" id={followUpId}>
          Follow-ups
        </legend>
        <div className="segmented">
          {([0, 1, 2] as const).map((c) => (
            <label key={c}>
              <input
                type="radio"
                name="followups"
                checked={settings.sequence.followUps === c}
                disabled={!canEdit}
                onChange={() => {
                  change((s) => ({ ...s, sequence: { ...s.sequence, followUps: c } }));
                }}
              />{' '}
              {c === 0 ? 'None: initial email only' : c === 1 ? 'One: at most two emails' : 'Two: at most three emails'}
            </label>
          ))}
        </div>
        <p className="faint">
          Follow-up 2 never comes before Follow-up 1. A reply, bounce, opt-out, stop or uncertain send cancels every
          remaining step for that person. Changing this choice returns the affected drafts for approval.
        </p>
      </fieldset>

      <div className="placeholder-bar" role="group" aria-label="Insert a personalization field">
        <span className="faint">Insert at the cursor:</span>
        {[...LEAD_PLACEHOLDERS, ...SENDER_PLACEHOLDERS].map((p) => (
          <button
            key={p}
            type="button"
            className="chip"
            disabled={!canEdit}
            onMouseDown={(e) => {
              e.preventDefault();
            }}
            onClick={() => {
              insert(`{{${p}}}`);
            }}
          >
            {PLACEHOLDER_LABELS[p]}
          </button>
        ))}
      </div>
      <p className="faint">
        Placeholders look like {'{{first_name}}'}. Give one a fallback for people without the value:{' '}
        {'{{first_name|there}}'}. Custom import fields work as {'{{custom.Field name}}'}. Text pasted from another tool
        is kept as plain text; its merge tags are flagged so nothing goes out unrendered.
      </p>

      {steps.map(({ step, key }, i) => {
        const planned = i <= settings.sequence.followUps;
        const t = settings.sequence[key];
        const template = detail.templates.find((x) => x.step === step);
        return (
          <section key={step} className="step-editor" data-planned={planned} aria-label={STEP_LABELS[step]}>
            <h3 className="subhead">
              {STEP_LABELS[step]} {planned ? null : <Badge tone="muted">Not in this campaign</Badge>}
            </h3>
            {planned ? (
              <>
                {step !== 'initial' ? (
                  <div className="field field--narrow">
                    <label htmlFor={`${step}-delay`}>Days after the previous step</label>
                    <input
                      id={`${step}-delay`}
                      className="input"
                      type="number"
                      min={1}
                      max={60}
                      value={'delayDays' in t ? t.delayDays : 1}
                      disabled={!canEdit}
                      onChange={(e) => {
                        const v = Math.max(1, Math.min(60, Number(e.target.value) || 1));
                        change((s) => ({
                          ...s,
                          sequence: { ...s.sequence, [key]: { ...s.sequence[key], delayDays: v } },
                        }));
                      }}
                    />
                  </div>
                ) : null}
                <div className="field">
                  <label htmlFor={`${step}-subject`}>
                    Subject{' '}
                    {step === 'initial' ? (
                      <span className="field__required">(Required)</span>
                    ) : (
                      <span className="faint">(leave empty to reply under the initial subject)</span>
                    )}
                  </label>
                  <input
                    id={`${step}-subject`}
                    className="input"
                    value={t.subject}
                    maxLength={200}
                    disabled={!canEdit}
                    onFocus={(e) => {
                      target.current = {
                        el: e.currentTarget,
                        apply: (v) => {
                          change((s) => ({
                            ...s,
                            sequence: { ...s.sequence, [key]: { ...s.sequence[key], subject: v } },
                          }));
                        },
                      };
                    }}
                    onChange={(e) => {
                      const v = e.target.value;
                      change((s) => ({ ...s, sequence: { ...s.sequence, [key]: { ...s.sequence[key], subject: v } } }));
                    }}
                  />
                  <InlineIssues id={`${step}-subject-issues`} step={step} field="subject" value={t.subject} />
                </div>
                <div className="field">
                  <label htmlFor={`${step}-body`}>
                    Message <span className="field__required">(Required)</span>
                  </label>
                  <textarea
                    id={`${step}-body`}
                    className="textarea textarea--mail"
                    rows={step === 'initial' ? 10 : 6}
                    value={t.body}
                    maxLength={10_000}
                    disabled={!canEdit}
                    onFocus={(e) => {
                      target.current = {
                        el: e.currentTarget,
                        apply: (v) => {
                          change((s) => ({
                            ...s,
                            sequence: { ...s.sequence, [key]: { ...s.sequence[key], body: v } },
                          }));
                        },
                      };
                    }}
                    onChange={(e) => {
                      const v = e.target.value;
                      change((s) => ({ ...s, sequence: { ...s.sequence, [key]: { ...s.sequence[key], body: v } } }));
                    }}
                  />
                  <InlineIssues id={`${step}-body-issues`} step={step} field="body" value={t.body} />
                </div>
                <TemplateChecks
                  workspaceId={workspaceId}
                  detail={detail}
                  step={step}
                  template={template}
                  dirty={dirty}
                  onChanged={onChanged}
                />
              </>
            ) : (
              <p className="faint">
                {t.body.trim() ? 'Its text is kept in case you add it back. ' : ''}Choose more follow-ups above to use
                it.
              </p>
            )}
          </section>
        );
      })}

      <div className="field">
        <label htmlFor="signature">Signature, added to every step</label>
        <textarea
          id="signature"
          className="textarea textarea--mail"
          rows={4}
          value={settings.sequence.signature}
          maxLength={1_000}
          disabled={!canEdit}
          onFocus={(e) => {
            target.current = {
              el: e.currentTarget,
              apply: (v) => {
                change((s) => ({ ...s, sequence: { ...s.sequence, signature: v } }));
              },
            };
          }}
          onChange={(e) => {
            const v = e.target.value;
            change((s) => ({ ...s, sequence: { ...s.sequence, signature: v } }));
          }}
        />
        <InlineIssues id="signature-issues" step="initial" field="signature" value={settings.sequence.signature} />
        <p className="field__hint">
          Plain text with direct links only. No images, tracking or shortened links. A line telling people how to stop
          further messages is recommended.
        </p>
      </div>

      <ExperimentEditor
        detail={detail}
        settings={settings}
        change={change}
        canEdit={canEdit}
        dirty={dirty}
        onChanged={onChanged}
      />

      <section aria-label="Preview for one person" className="stack stack--tight">
        <h3 className="subhead">Preview the exact message for a person</h3>
        {dirty ? <p className="faint">The preview shows the saved version. Save to see your latest changes.</p> : null}
        {audience.data && audience.data.rows.length > 0 ? (
          <ul className="pick-list">
            {audience.data.rows.slice(0, 8).map((r) => (
              <li key={r.leadId}>
                <span>
                  {r.name ?? r.email} <span className="faint cell-mono">{r.email}</span>
                </span>
                <button
                  type="button"
                  className="btn btn--secondary btn--small"
                  onClick={() => {
                    setPreviewLead(r.leadId);
                  }}
                >
                  Preview
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="faint">Add people to the audience to preview their messages.</p>
        )}
      </section>
      <DraftDrawer
        workspaceId={workspaceId}
        campaignId={detail.id}
        leadId={previewLead}
        onClose={() => {
          setPreviewLead(null);
        }}
        onChanged={onChanged}
      />
    </div>
  );
}

function TemplateChecks({
  workspaceId,
  detail,
  step,
  template,
  dirty,
  onChanged,
}: {
  workspaceId: string;
  detail: CampaignDetail;
  step: SequenceStep;
  template: CampaignDetail['templates'][number] | undefined;
  dirty: boolean;
  onChanged: () => void;
}) {
  const ack = useMutation({
    mutationFn: (code: string) =>
      acknowledgeWarning(workspaceId, detail.id, {
        step,
        leadId: null,
        fingerprint: template?.fingerprint ?? '',
        code,
      }),
    onSuccess: onChanged,
  });
  if (!template) return null;
  return (
    <div className="template-checks">
      {template.issues.length > 0 ? (
        <div className="notice notice--error">
          <p>
            <strong>Placeholders that cannot be rendered.</strong> Fix them before any draft can be approved:
          </p>
          <ul className="plain-list">
            {template.issues.map((i, k) => (
              <li key={k}>
                <span className="cell-mono">{i.text}</span> in the {i.field}: {i.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <h4 className="subhead">Checks of the saved text</h4>
      <Findings
        findings={template.findings}
        canAcknowledge={detail.can.approve && !dirty}
        busy={ack.isPending}
        onAcknowledge={(code) => {
          ack.mutate(code);
        }}
      />
      {dirty ? <p className="faint">Save first: an acknowledgment applies to the saved version only.</p> : null}
      {ack.isError ? <ErrorNotice error={ack.error} /> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 5. Schedule and limits
// ---------------------------------------------------------------------------

/**
 * Schedule and limits: the chosen senders, then the form for their case. One mailbox gets a short form
 * about that mailbox; several (or none yet) get the shared-schedule form with limits by level and the
 * capacity per domain. Both edit the same settings, so switching keeps every value and unsaved change.
 */
function ScheduleSection({
  detail,
  settings,
  change,
  canEdit,
  onChangeSenders,
}: {
  detail: CampaignDetail;
  settings: CampaignSettings;
  change: (fn: (s: CampaignSettings) => CampaignSettings) => void;
  canEdit: boolean;
  onChangeSenders: () => void;
}) {
  const byId = new Map(detail.mailboxes.map((m) => [m.id, m]));
  const senders = settings.senders.mailboxIds
    .map((id) => byId.get(id))
    .filter((m): m is CampaignDetail['mailboxes'][number] => m !== undefined);
  const props = { detail, settings, change, canEdit, senders };
  return (
    <div className="stack">
      {senders.length > 0 ? (
        <ScheduleModeBanner mode={senders.length === 1 ? 'simple' : 'advanced'} onSenders={onChangeSenders} />
      ) : null}
      {detail.planning ? (
        <p className="notice">
          Planning without a mailbox. Set your days, hours and limits here, then preview completion with assumed
          capacity under Checks and approval, Simulation.
        </p>
      ) : null}
      <ScheduleSenders detail={detail} settings={settings} onChangeSenders={onChangeSenders} />
      <ScheduleDistribution {...props} />
      {senders.length === 1 ? <SingleMailboxSchedule {...props} /> : <MultiMailboxSchedule {...props} />}
    </div>
  );
}
// ---------------------------------------------------------------------------
// 6. Checks, permission evidence, approval and simulation
// ---------------------------------------------------------------------------

const STATUS_FILTERS: { value: string; label: string }[] = [
  { value: '', label: 'Everyone' },
  { value: 'eligible', label: 'Eligible' },
  { value: 'held', label: 'On hold' },
  { value: 'blocked', label: 'Blocked' },
  { value: 'awaiting', label: 'Awaiting approval' },
  { value: 'missing', label: 'Missing details' },
  { value: 'ready', label: 'Approved and eligible' },
];

function ReviewSection({ detail, onChanged }: { detail: CampaignDetail; onChanged: () => void }) {
  const workspaceId = detail.workspaceId;
  const client = useQueryClient();
  const base = campaignKey(workspaceId, detail.id);
  const checks = useQuery({ queryKey: [...base, 'checks'], queryFn: () => getCampaignChecks(workspaceId, detail.id) });
  const [status, setStatus] = useState('');
  const [reason, setReason] = useState('');
  const [page, setPage] = useState(1);
  const [lead, setLead] = useState<string | null>(null);
  const [scope, setScope] = useState<'eligible' | 'approved'>('eligible');
  const recipients = useQuery({
    queryKey: [...base, 'recipients', status, reason, page],
    queryFn: () => getRecipients(workspaceId, detail.id, { status, reason, page }),
  });
  const [capacity, setCapacity] = usePlanningCapacity(detail.settings.limits.mailboxDaily);
  const simulation = useMutation({
    mutationFn: () => simulateCampaign(workspaceId, detail.id, scope, detail.planning ? capacity : undefined),
  });
  const refresh = () => {
    void client.invalidateQueries({ queryKey: base });
    onChanged();
  };
  const c = checks.data;
  const id = useId();
  return (
    <div className="stack">
      {checks.isPending ? (
        <SkeletonRows rows={5} label="Running the pre-launch checks" />
      ) : checks.isError ? (
        <ErrorNotice error={checks.error} onRetry={() => void checks.refetch()} />
      ) : c ? (
        <>
          <h3 className="subhead">Eligibility</h3>
          <dl className="tally" aria-label="Eligibility">
            <Tally label="Unique people" value={c.audience} />
            <Tally label="Eligible" value={c.eligibility.eligible} tone="ok" />
            <Tally label="On hold" value={c.eligibility.held} />
            <Tally
              label="Blocked"
              value={c.eligibility.blocked}
              tone={c.eligibility.blocked > 0 ? 'down' : undefined}
            />
          </dl>
          {c.reasons.length > 0 ? (
            <ul className="reason-list" aria-label="Reasons">
              {c.reasons.map((r) => (
                <li key={r.code}>
                  <button
                    type="button"
                    className="reason"
                    aria-pressed={reason === r.code}
                    onClick={() => {
                      setReason(reason === r.code ? '' : r.code);
                      setPage(1);
                    }}
                  >
                    <span className="flag-list__count">{n(r.count)}</span>
                    <Badge tone={r.status === 'blocked' ? 'down' : 'warn'}>
                      {r.status === 'blocked' ? 'Blocked' : 'Held'}
                    </Badge>{' '}
                    <strong>{r.label}</strong>
                    <span className="cell-sub">{r.explanation}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="notice notice--ok">Nobody is held or blocked.</p>
          )}
          {c.warnings.length > 0 ? (
            <ul className="flag-list" aria-label="Warnings">
              {c.warnings.map((w) => (
                <li key={w.code} title={w.explanation}>
                  <span className="flag-list__count">{n(w.count)}</span> {w.label}
                </li>
              ))}
            </ul>
          ) : null}
          <PermissionBulk detail={detail} targets={c.permissionTargets} onDone={refresh} />

          <h3 className="subhead">Drafts and approval</h3>
          <dl className="tally" aria-label="Drafts">
            <Tally label="Complete drafts" value={c.content.complete} />
            <Tally
              label="Missing details"
              value={c.content.missingDetails}
              tone={c.content.missingDetails > 0 ? 'down' : undefined}
            />
            <Tally
              label="Not allowed"
              value={c.content.notAllowed}
              tone={c.content.notAllowed > 0 ? 'down' : undefined}
            />
            <Tally label="Fully approved" value={c.approval.fullyApproved} tone="ok" />
            <Tally label="Awaiting approval" value={c.approval.awaiting} />
            <Tally label="Warnings to review" value={c.approval.needsAcknowledgment} />
            <Tally label="Rejected" value={c.approval.rejected} />
          </dl>
          {c.missing.length > 0 ? (
            <div className="notice notice--warn">
              <p>
                <strong>Missing details.</strong> These drafts cannot be approved yet:
              </p>
              <ul className="plain-list">
                {c.missing.map((m) => (
                  <li key={m.field}>
                    {m.label}: {plural(m.count, 'draft')}
                  </li>
                ))}
              </ul>
              <details>
                <summary>Affected drafts</summary>
                <ul className="plain-list">
                  {c.missingSamples.map((m) => (
                    <li key={`${m.leadId}-${m.step}`}>
                      <button
                        type="button"
                        className="link"
                        onClick={() => {
                          setLead(m.leadId);
                        }}
                      >
                        {m.email}
                      </button>{' '}
                      · {STEP_LABELS[m.step]} · {m.problem ?? m.fields.join(', ')}
                    </li>
                  ))}
                </ul>
              </details>
            </div>
          ) : null}
          <div className="table-scroll table-scroll--short" role="region" aria-label="Approval by step" tabIndex={0}>
            <table className="grid">
              <caption className="visually-hidden">Approval by step</caption>
              <thead>
                <tr>
                  <th scope="col">Step</th>
                  <th scope="col" className="num">
                    Approved
                  </th>
                  <th scope="col" className="num">
                    Awaiting
                  </th>
                  <th scope="col" className="num">
                    Warnings to review
                  </th>
                  <th scope="col" className="num">
                    Rejected
                  </th>
                  <th scope="col" className="num">
                    Missing details
                  </th>
                  <th scope="col" className="num">
                    Not allowed
                  </th>
                </tr>
              </thead>
              <tbody>
                {c.approval.byStep.map((s) => (
                  <tr key={s.step}>
                    <th scope="row">{STEP_LABELS[s.step]}</th>
                    <td className="num">{n(s.approved)}</td>
                    <td className="num">{n(s.awaiting)}</td>
                    <td className="num">{n(s.needsAcknowledgment)}</td>
                    <td className="num">{n(s.rejected)}</td>
                    <td className="num">{n(s.needsDetails)}</td>
                    <td className="num">{n(s.notAllowed)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="faint">
            {APPROVAL_MODE_TEXT[detail.approvalMode].explanation}{' '}
            {c.approval.planApproved === true
              ? 'The current plan is approved.'
              : c.approval.planApproved === false
                ? 'The current plan is not approved.'
                : ''}{' '}
            <Link to={`/w/${workspaceId}/approvals?campaign=${detail.id}`}>Open the approval queue</Link>.
          </p>

          <h3 className="subhead">Sending readiness</h3>
          <dl className="tally" aria-label="Readiness">
            <Tally label="Ready in a simulation" value={c.readiness.simulatedReady} tone="ok" />
            <Tally label="Ready to send for real" value={c.readiness.realReady} />
          </dl>
          <ul className="plain-list faint">
            {c.readiness.realReasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
          <div className="table-scroll table-scroll--short" hidden={c.senders.length === 0}>
            <table className="grid">
              <caption className="visually-hidden">Sending mailboxes</caption>
              <thead>
                <tr>
                  <th scope="col">Mailbox</th>
                  <th scope="col" className="num">
                    People
                  </th>
                  <th scope="col">State</th>
                </tr>
              </thead>
              <tbody>
                {c.senders.map((m) => (
                  <tr key={m.id}>
                    <th scope="row" className="cell-mono">
                      {m.email}
                    </th>
                    <td className="num">{n(m.recipients)}</td>
                    <td>
                      <span className="badges">
                        {m.connected ? <Badge tone="ok">Connected</Badge> : <Badge tone="down">Not connected</Badge>}
                        {m.simulated ? <Badge tone="info">Simulated</Badge> : null}
                        {m.held ? <Badge tone="down">On hold</Badge> : null}
                        {m.domainHeld ? <Badge tone="down">Domain on hold</Badge> : null}
                        {m.canSend ? null : <Badge tone="muted">Reading only</Badge>}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="actions">
            <Link
              className={detail.planning ? 'btn btn--secondary' : 'btn btn--primary'}
              to={`/w/${detail.workspaceId}/campaigns/${detail.id}/sending`}
            >
              {detail.sending.runState === 'not_launched' && !detail.planning ? 'Review and launch' : 'Open sending'}
            </Link>
            <span className="faint">
              {detail.sending.available
                ? 'Launching shows exactly who is ready and asks you to confirm. Every message is checked again just before it goes out.'
                : detail.sending.explanation}
            </span>
          </div>
        </>
      ) : null}

      <h3 className="subhead">People</h3>
      <div className="filters-row">
        <div className="field">
          <label htmlFor={`${id}-status`}>Show</label>
          <select
            id={`${id}-status`}
            className="select"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(1);
            }}
          >
            {STATUS_FILTERS.map((f) => (
              <option key={f.value} value={f.value}>
                {f.label}
              </option>
            ))}
          </select>
        </div>
        {reason ? (
          <p className="readout">
            Reason: {ELIGIBILITY_TEXT[reason as keyof typeof ELIGIBILITY_TEXT].label}{' '}
            <button
              type="button"
              className="link"
              onClick={() => {
                setReason('');
              }}
            >
              Clear
            </button>
          </p>
        ) : null}
      </div>
      {recipients.isPending ? (
        <SkeletonRows rows={4} label="Loading people" />
      ) : recipients.isError ? (
        <ErrorNotice error={recipients.error} onRetry={() => void recipients.refetch()} />
      ) : recipients.data.rows.length === 0 ? (
        <p className="empty-state empty-state--inline">Nobody matches.</p>
      ) : (
        <>
          <div className="table-scroll">
            <table className="grid">
              <caption className="visually-hidden">People and their drafts</caption>
              <thead>
                <tr>
                  <th scope="col">Person</th>
                  <th scope="col">Sender</th>
                  <th scope="col">Eligibility</th>
                  <th scope="col">Drafts</th>
                </tr>
              </thead>
              <tbody>
                {recipients.data.rows.map((r) => (
                  <tr key={r.leadId}>
                    <th scope="row">
                      <button
                        type="button"
                        className="link"
                        onClick={() => {
                          setLead(r.leadId);
                        }}
                      >
                        {r.name ?? r.email}
                      </button>
                      <span className="cell-sub cell-mono">{r.email}</span>
                    </th>
                    <td className="cell-mono">{r.sender?.email ?? <span className="faint">None</span>}</td>
                    <td>
                      <EligibilityBadge status={r.status} /> <ReasonBadges reasons={r.reasons} warnings={r.warnings} />
                    </td>
                    <td>
                      <span className="badges">
                        {r.steps.map((s) => (
                          <span key={s.step} title={STEP_LABELS[s.step]}>
                            <span className="faint">{STEP_LABELS[s.step]}:</span> <StateBadge state={s.state} />
                          </span>
                        ))}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pager
            page={recipients.data.page}
            pageCount={recipients.data.pageCount}
            onPage={setPage}
            label="People pages"
          />
        </>
      )}

      <h3 className="subhead">Simulation</h3>
      <p className="faint">
        A worst-case forecast: everyone eligible gets every planned step and nobody replies. It reads the campaign only;
        the database refuses any write while it runs.
      </p>
      {detail.planning ? <PlanningCapacityFields value={capacity} onChange={setCapacity} /> : null}
      {detail.settings.schedule.startDate ? null : (
        <p className="notice notice--warn">
          No start date is set, so a simulation cannot plan any sending day. Choose one under Schedule and limits.
        </p>
      )}
      <div className="filters-row">
        <fieldset className="segmented">
          <legend className="visually-hidden">Who to include</legend>
          <label>
            <input
              type="radio"
              name="scope"
              checked={scope === 'eligible'}
              onChange={() => {
                setScope('eligible');
              }}
            />{' '}
            Everyone eligible with complete drafts
          </label>
          <label>
            <input
              type="radio"
              name="scope"
              checked={scope === 'approved'}
              onChange={() => {
                setScope('approved');
              }}
            />{' '}
            Only fully approved people
          </label>
        </fieldset>
        <button
          type="button"
          className="btn btn--primary"
          disabled={simulation.isPending}
          onClick={() => {
            simulation.mutate();
          }}
        >
          {simulation.isPending ? 'Simulating…' : 'Run simulation'}
        </button>
      </div>
      {simulation.isError ? <ErrorNotice error={simulation.error} /> : null}
      {simulation.data ? <ForecastView result={simulation.data} /> : null}

      <DraftDrawer
        workspaceId={workspaceId}
        campaignId={detail.id}
        leadId={lead}
        onClose={() => {
          setLead(null);
        }}
        onChanged={refresh}
      />
    </div>
  );
}

function PermissionBulk({
  detail,
  targets,
  onDone,
}: {
  detail: CampaignDetail;
  targets: CampaignChecks['permissionTargets'];
  onDone: () => void;
}): ReactNode {
  const missing = targets.count;
  const workspaceId = detail.workspaceId;
  const [open, setOpen] = useState(false);
  // No preselection: the basis is chosen, not defaulted to.
  const [basis, setBasis] = useState<PermissionBasis | ''>('');
  const [reference, setReference] = useState('');
  const id = useId();
  // The exact people shown when the dialog opened; the server refuses the confirmation if that set changed.
  const [reviewed, setReviewed] = useState(targets);
  const record = useMutation({
    mutationFn: () => {
      if (!basis) throw new Error('Choose a basis first.');
      return recordPermission(workspaceId, detail.id, {
        allMissing: true,
        audienceDigest: reviewed.digest,
        basis,
        reference: reference.trim(),
      });
    },
    onSuccess: () => {
      setOpen(false);
      setReference('');
      onDone();
    },
    onError: () => {
      onDone();
    },
  });
  if ((missing === 0 && targets.withdrawn === 0) || !detail.can.recordPermission) return null;
  return (
    <div className="well">
      <p>
        <strong>{plural(missing, 'person', 'people')}</strong> have no current permission evidence. An imported or
        checked address is not permission. Record the evidence one by one from a person’s drafts, or for all of them at
        once if the same basis really applies to each.
      </p>
      {targets.withdrawn > 0 ? (
        <p className="faint">
          {plural(targets.withdrawn, 'person', 'people')} withdrew permission earlier and are never included here.
          Record new evidence for one of them only from their drafts, if they agreed again.
        </p>
      ) : null}
      <button
        type="button"
        className="btn btn--secondary"
        disabled={missing === 0}
        onClick={() => {
          record.reset();
          setBasis('');
          setReviewed(targets);
          setOpen(true);
        }}
      >
        Record evidence for all {n(missing)}
      </button>
      {record.isSuccess ? (
        <p className="faint" role="status">
          Recorded for {plural(record.data.recorded, 'address', 'addresses')}.
        </p>
      ) : null}
      <ConfirmDialog
        open={open}
        title="Record permission evidence"
        confirmLabel={`Record for ${n(reviewed.count)}`}
        tone="primary"
        busy={record.isPending}
        confirmDisabled={basis === '' || reference.trim().length < 3}
        error={record.error ? errorText(record.error) : null}
        onConfirm={() => {
          record.mutate();
        }}
        onClose={() => {
          setOpen(false);
        }}
      >
        <p>
          You confirm that this basis applies to each of the {plural(reviewed.count, 'person', 'people')} without
          evidence, not only to some. The record names you and today’s date, and is due for review in a year.
        </p>
        {reviewed.sources.length > 0 ? (
          <div>
            <p className="faint">Where they came from:</p>
            <ul className="preview-list" aria-label="Where these people came from">
              {reviewed.sources.map((s) => (
                <li key={s.name}>
                  <strong>{s.name}</strong>: {plural(s.count, 'person', 'people')}
                  {s.oldestAddedOn ? `, added from ${formatDay(s.oldestAddedOn)}` : ''}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="field">
          <label htmlFor={`${id}-basis`}>Basis</label>
          <select
            id={`${id}-basis`}
            className="select"
            value={basis}
            onChange={(e) => {
              setBasis(e.target.value as PermissionBasis | '');
            }}
          >
            <option value="">Choose a basis</option>
            {PERMISSION_BASES.map((b) => (
              <option key={b} value={b}>
                {PERMISSION_BASIS_TEXT[b].label}
              </option>
            ))}
          </select>
          {basis ? <p className="field__hint">{PERMISSION_BASIS_TEXT[basis].explanation}</p> : null}
        </div>
        <div className="field">
          <label htmlFor={`${id}-ref`}>
            Where the evidence is kept <span className="field__required">(Required)</span>
          </label>
          <input
            id={`${id}-ref`}
            className="input"
            value={reference}
            maxLength={300}
            onChange={(e) => {
              setReference(e.target.value);
            }}
          />
        </div>
      </ConfirmDialog>
    </div>
  );
}
