import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import type { CampaignDetail, DraftStepView, DraftView, ResearchOverview } from '@coldoutbox/contracts';
import {
  AI_DEFAULT_FIELDS,
  EXPERIMENT_LIMITS,
  MAX_BRIEF,
  MAX_SAMPLES_PER_CAMPAIGN,
  STEP_LABELS,
  type CampaignSettings,
  type SequenceStep,
} from '@coldoutbox/core';
import {
  acknowledgeWarning,
  checkAiTask,
  decideFact,
  generateDraft,
  getAiOverview,
  getAiBatch,
  getAiTask,
  getDraftAi,
  getResearch,
  getSamples,
  newOperationKey,
  requestResearch,
  startAiBatch,
} from '../api.ts';
import { useAiOffered } from './ai-offered.ts';
import { useWorkspaceOutlet } from './AppShell.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime } from './common.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { FieldPicker } from './field-picker.tsx';
import { Badge, n } from './leads.tsx';

type Change = (fn: (s: CampaignSettings) => CampaignSettings) => void;

const researchKey = (workspaceId: string, campaignId: string) =>
  ['workspace', workspaceId, 'campaign', campaignId, 'research'] as const;

// ---------------------------------------------------------------------------
// Builder: writing help and research (1.43, 1.44, 2.10)
// ---------------------------------------------------------------------------

export function WritingSection({
  detail,
  settings,
  change,
  canEdit,
  dirty,
  canManageSamples,
}: {
  detail: CampaignDetail;
  settings: CampaignSettings;
  change: Change;
  canEdit: boolean;
  dirty: boolean;
  canManageSamples: boolean;
}) {
  const workspaceId = detail.workspaceId;
  const { workspace } = useWorkspaceOutlet();
  const aiOffered = useAiOffered(workspace);
  const overview = useQuery({ queryKey: ['workspace', workspaceId, 'ai'], queryFn: () => getAiOverview(workspaceId) });
  const samples = useQuery({
    queryKey: ['workspace', workspaceId, 'samples'],
    queryFn: () => getSamples(workspaceId),
    enabled: canManageSamples && aiOffered === true,
  });
  const ids = { ai: useId(), brief: useId() };
  const ai = settings.ai;
  const research = (
    <CompanyResearchSection detail={detail} settings={settings} change={change} canEdit={canEdit} dirty={dirty} />
  );
  if (aiOffered !== true) return <div className="stack">{research}</div>;
  return (
    <div className="stack">
      {overview.data ? <p className="notice">{overview.data.explanation}</p> : null}
      <fieldset className="stack stack--tight">
        <legend className="subhead">AI writing help</legend>
        <label className="check" htmlFor={ids.ai}>
          <input
            id={ids.ai}
            type="checkbox"
            checked={Boolean(ai)}
            disabled={!canEdit}
            onChange={(e) => {
              const on = e.target.checked;
              change((s) => {
                const next = { ...s };
                if (on) next.ai = { allowedFields: [...AI_DEFAULT_FIELDS], sampleIds: [], brief: '' };
                else delete next.ai;
                return next;
              });
            }}
          />{' '}
          Allow AI-written drafts for this campaign
        </label>
        <p className="faint">
          Off by default. With it on, a person can ask for a draft for one person and step from the review panel. Each
          draft is checked, kept as a new version and needs approval like a hand edit. Manual writing and pasting text
          from another tool always work.
        </p>
        {ai ? (
          <>
            <FieldPicker
              workspaceId={workspaceId}
              campaignId={detail.id}
              writer="builtin"
              canEdit={canEdit}
              selection={{ fields: ai.allowedFields, extraFields: ai.extraFields ?? [] }}
              onChange={(sel) => {
                change((s) => {
                  if (!s.ai) return s;
                  const { extraFields: _old, ...rest } = s.ai;
                  return {
                    ...s,
                    ai: {
                      ...rest,
                      allowedFields: sel.fields,
                      ...(sel.extraFields.length > 0 ? { extraFields: sel.extraFields } : {}),
                    },
                  };
                });
              }}
            />
            <div className="field">
              <label htmlFor={ids.brief}>About you and your offer, in your own words</label>
              <textarea
                id={ids.brief}
                className="textarea"
                rows={5}
                maxLength={MAX_BRIEF}
                value={ai.brief}
                disabled={!canEdit}
                onChange={(e) => {
                  const v = e.target.value;
                  change((s) => (s.ai ? { ...s, ai: { ...s.ai, brief: v } } : s));
                }}
              />
              <p className="field__hint">
                The only facts about you the writer may use, together with the campaign’s purpose. Links written here
                may appear in drafts; no other link is allowed.
              </p>
            </div>
            <fieldset className="stack stack--tight">
              <legend className="subhead">Writing samples for tone (up to {MAX_SAMPLES_PER_CAMPAIGN})</legend>
              {!canManageSamples ? (
                <p className="faint">{n(ai.sampleIds.length)} chosen. Owners and operators manage samples.</p>
              ) : samples.isPending ? (
                <SkeletonRows rows={2} label="Loading samples" />
              ) : samples.isError ? (
                <ErrorNotice error={samples.error} />
              ) : samples.data.samples.length === 0 ? (
                <p className="faint">No writing samples are saved for this workspace.</p>
              ) : (
                <div className="check-grid">
                  {samples.data.samples.map((x) => (
                    <label key={x.id} className="check">
                      <input
                        type="checkbox"
                        checked={ai.sampleIds.includes(x.id)}
                        disabled={
                          !canEdit || (!ai.sampleIds.includes(x.id) && ai.sampleIds.length >= MAX_SAMPLES_PER_CAMPAIGN)
                        }
                        onChange={(e) => {
                          const on = e.target.checked;
                          change((s) =>
                            s.ai
                              ? {
                                  ...s,
                                  ai: {
                                    ...s.ai,
                                    sampleIds: on
                                      ? [...s.ai.sampleIds, x.id].slice(0, MAX_SAMPLES_PER_CAMPAIGN)
                                      : s.ai.sampleIds.filter((id) => id !== x.id),
                                  },
                                }
                              : s,
                          );
                        }}
                      />{' '}
                      {x.title}
                    </label>
                  ))}
                </div>
              )}
            </fieldset>
          </>
        ) : null}
      </fieldset>

      {research}
    </div>
  );
}

/**
 * Company research (2.10) uses no AI, so it stays available on a server without built-in AI. Approving a fact
 * only matters for AI drafts, so that step shows only where AI is offered.
 */
export function CompanyResearchSection({
  detail,
  settings,
  change,
  canEdit,
  dirty,
}: {
  detail: CampaignDetail;
  settings: CampaignSettings;
  change: Change;
  canEdit: boolean;
  dirty: boolean;
}) {
  const { workspace } = useWorkspaceOutlet();
  const aiOffered = useAiOffered(workspace);
  const id = useId();
  const saved = Boolean(detail.settings.research);
  return (
    <fieldset className="stack stack--tight">
      <legend className="subhead">Company research</legend>
      <label className="check" htmlFor={id}>
        <input
          id={id}
          type="checkbox"
          checked={Boolean(settings.research)}
          disabled={!canEdit}
          onChange={(e) => {
            const on = e.target.checked;
            change((s) => {
              const next = { ...s };
              if (on) next.research = { enabled: true };
              else delete next.research;
              return next;
            });
          }}
        />{' '}
        Research the companies in this audience
      </label>
      <p className="faint">
        Optional. You name one public page per company; ColdOutbox reads it and lists sentences found there with the
        address and date.{' '}
        {aiOffered === true
          ? 'You approve each one before an AI draft may use it. Without approved facts no company claim is made.'
          : 'Check them on the page before you use one in an email.'}{' '}
        No people or contact details are looked up.
      </p>
      {saved && !dirty ? (
        <ResearchPanel workspaceId={detail.workspaceId} campaignId={detail.id} review={aiOffered === true} />
      ) : settings.research ? (
        <p className="faint">Save to start researching.</p>
      ) : null}
    </fieldset>
  );
}

function ResearchPanel({
  workspaceId,
  campaignId,
  review,
}: {
  workspaceId: string;
  campaignId: string;
  review: boolean;
}) {
  const client = useQueryClient();
  const research = useQuery({
    queryKey: researchKey(workspaceId, campaignId),
    queryFn: () => getResearch(workspaceId, campaignId),
    refetchInterval: (q) => (q.state.data?.companies.some((c) => c.research?.status === 'queued') ? 2_000 : false),
  });
  if (research.isPending) return <SkeletonRows rows={3} label="Loading research" />;
  if (research.isError) return <ErrorNotice error={research.error} onRetry={() => void research.refetch()} />;
  const r = research.data;
  return (
    <div className="stack stack--tight">
      <p className="faint">{r.explanation}</p>
      {r.companies.length === 0 ? (
        <p className="faint">No companies in the audience yet. Public mail services are never researched.</p>
      ) : (
        <ul className="plain-list research-list">
          {r.companies.map((c) => (
            <ResearchCompany
              key={c.companyKey}
              workspaceId={workspaceId}
              campaignId={campaignId}
              company={c}
              canRun={r.canRun}
              review={review}
              onChanged={() => void client.invalidateQueries({ queryKey: researchKey(workspaceId, campaignId) })}
            />
          ))}
        </ul>
      )}
      {r.truncated ? <p className="faint">The 100 companies with the most people are shown.</p> : null}
    </div>
  );
}

function ResearchCompany({
  workspaceId,
  campaignId,
  company,
  canRun,
  review,
  onChanged,
}: {
  workspaceId: string;
  campaignId: string;
  company: ResearchOverview['companies'][number];
  canRun: boolean;
  /** Show the approve and reject step for AI drafts. */
  review: boolean;
  onChanged: () => void;
}) {
  const [url, setUrl] = useState(company.research?.url ?? company.website ?? '');
  const urlId = useId();
  const run = useMutation({
    mutationFn: () => requestResearch(workspaceId, campaignId, company.companyKey, url.trim()),
    onSuccess: onChanged,
  });
  const decide = useMutation({
    mutationFn: (input: { id: string; decision: 'approved' | 'rejected' }) =>
      decideFact(workspaceId, input.id, input.decision),
    onSuccess: onChanged,
  });
  const r = company.research;
  return (
    <li className="research">
      <div className="research__head">
        <strong>{company.name}</strong> <span className="faint">{n(company.people)} in the audience</span>{' '}
        {r ? (
          <Badge tone={r.status === 'done' ? 'ok' : r.status === 'queued' ? 'info' : 'muted'}>
            {r.status === 'done' ? 'Read' : r.status === 'queued' ? 'Reading…' : 'Not available'}
          </Badge>
        ) : null}
      </div>
      {canRun ? (
        <form
          className="form-row"
          onSubmit={(e) => {
            e.preventDefault();
            run.mutate();
          }}
        >
          <div className="field">
            <label htmlFor={urlId}>Public page to read</label>
            <input
              id={urlId}
              className="input"
              type="url"
              inputMode="url"
              placeholder="https://"
              value={url}
              maxLength={500}
              onChange={(e) => {
                setUrl(e.target.value);
              }}
            />
          </div>
          <button
            type="submit"
            className="btn btn--secondary btn--small"
            disabled={run.isPending || url.trim().length < 4}
          >
            {r ? 'Read again' : 'Read page'}
          </button>
          {run.isError ? <ErrorNotice error={run.error} /> : null}
        </form>
      ) : null}
      {r?.errorText ? <p className="faint">{r.errorText}</p> : null}
      {r && r.facts.length > 0 ? (
        <ul className="plain-list fact-list">
          {r.facts.map((f) => (
            <li key={f.id} className="fact">
              <p>“{f.text}”</p>
              <p className="faint">
                <a href={f.sourceUrl} target="_blank" rel="noopener noreferrer nofollow">
                  {f.sourceUrl}
                </a>{' '}
                · read {formatDateTime(f.retrievedAt)}{' '}
                {review ? (
                  <Badge tone={f.status === 'approved' ? 'ok' : f.status === 'rejected' ? 'muted' : 'warn'}>
                    {f.status === 'approved' ? 'Approved' : f.status === 'rejected' ? 'Rejected' : 'Waiting for review'}
                  </Badge>
                ) : null}
              </p>
              {canRun && review ? (
                <div className="actions">
                  <button
                    type="button"
                    className="btn btn--secondary btn--small"
                    disabled={decide.isPending || f.status === 'approved'}
                    onClick={() => {
                      decide.mutate({ id: f.id, decision: 'approved' });
                    }}
                  >
                    Approve for drafts
                  </button>
                  <button
                    type="button"
                    className="btn btn--secondary btn--small"
                    disabled={decide.isPending || f.status === 'rejected'}
                    onClick={() => {
                      decide.mutate({ id: f.id, decision: 'rejected' });
                    }}
                  >
                    Reject
                  </button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {decide.isError ? <ErrorNotice error={decide.error} /> : null}
    </li>
  );
}

// ---------------------------------------------------------------------------
// Builder: A/B test (2.12)
// ---------------------------------------------------------------------------

const VARIANT_KEYS: { step: SequenceStep; key: 'initial' | 'followUp1' | 'followUp2' }[] = [
  { step: 'initial', key: 'initial' },
  { step: 'follow_up_1', key: 'followUp1' },
  { step: 'follow_up_2', key: 'followUp2' },
];

export function ExperimentEditor({
  detail,
  settings,
  change,
  canEdit,
  dirty,
  onChanged,
}: {
  detail: CampaignDetail;
  settings: CampaignSettings;
  change: Change;
  canEdit: boolean;
  dirty: boolean;
  onChanged: () => void;
}) {
  const ids = { on: useId(), name: useId(), days: useId() };
  const e = settings.experiment;
  const launched = detail.sending.runState !== 'not_launched';
  const ack = useMutation({
    mutationFn: (input: { step: SequenceStep; fingerprint: string; code: string }) =>
      acknowledgeWarning(detail.workspaceId, detail.id, { ...input, leadId: null }),
    onSuccess: onChanged,
  });
  return (
    <fieldset className="stack stack--tight experiment">
      <legend className="subhead">A/B test (optional)</legend>
      <label className="check" htmlFor={ids.on}>
        <input
          id={ids.on}
          type="checkbox"
          checked={Boolean(e)}
          disabled={!canEdit || launched}
          onChange={(ev) => {
            const on = ev.target.checked;
            change((s) => {
              const next = { ...s };
              if (on)
                next.experiment = {
                  id: crypto.randomUUID(),
                  name: '',
                  variantB: {
                    initial: { subject: '', body: '' },
                    followUp1: { subject: '', body: '' },
                    followUp2: { subject: '', body: '' },
                  },
                  observationDays: EXPERIMENT_LIMITS.observationDefault,
                };
              else delete next.experiment;
              return next;
            });
          }}
        />{' '}
        Compare a second version of the messages
      </label>
      <p className="faint">
        Each person is allocated once, half to variant A (the text above) and half to variant B, and keeps that variant
        for every step, so nobody receives both. A step of B left empty uses A’s text. Both follow the same schedule,
        approvals and checks. {launched ? 'The test cannot be started or stopped after launch.' : ''}
      </p>
      {e ? (
        <>
          <div className="form-row">
            <div className="field">
              <label htmlFor={ids.name}>Test name</label>
              <input
                id={ids.name}
                className="input"
                value={e.name}
                maxLength={80}
                disabled={!canEdit}
                onChange={(ev) => {
                  const v = ev.target.value;
                  change((s) => (s.experiment ? { ...s, experiment: { ...s.experiment, name: v } } : s));
                }}
              />
            </div>
            <div className="field field--narrow">
              <label htmlFor={ids.days}>Observation period (days)</label>
              <input
                id={ids.days}
                className="input"
                type="number"
                min={EXPERIMENT_LIMITS.observationMin}
                max={EXPERIMENT_LIMITS.observationMax}
                value={e.observationDays}
                disabled={!canEdit}
                onChange={(ev) => {
                  const v = Math.max(
                    EXPERIMENT_LIMITS.observationMin,
                    Math.min(
                      EXPERIMENT_LIMITS.observationMax,
                      Number(ev.target.value) || EXPERIMENT_LIMITS.observationDefault,
                    ),
                  );
                  change((s) => (s.experiment ? { ...s, experiment: { ...s.experiment, observationDays: v } } : s));
                }}
              />
            </div>
          </div>
          {VARIANT_KEYS.filter((_, i) => i <= settings.sequence.followUps).map(({ step, key }) => {
            const t = e.variantB[key];
            const template = detail.variantTemplates?.find((x) => x.step === step);
            return (
              <section key={step} className="step-editor" aria-label={`${STEP_LABELS[step]}, variant B`}>
                <h4 className="subhead">{STEP_LABELS[step]}, variant B</h4>
                <div className="field">
                  <label htmlFor={`${step}-b-subject`}>Subject</label>
                  <input
                    id={`${step}-b-subject`}
                    className="input"
                    value={t.subject}
                    maxLength={200}
                    disabled={!canEdit}
                    onChange={(ev) => {
                      const v = ev.target.value;
                      change((s) =>
                        s.experiment
                          ? {
                              ...s,
                              experiment: {
                                ...s.experiment,
                                variantB: {
                                  ...s.experiment.variantB,
                                  [key]: { ...s.experiment.variantB[key], subject: v },
                                },
                              },
                            }
                          : s,
                      );
                    }}
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${step}-b-body`}>Message (leave empty to use variant A’s)</label>
                  <textarea
                    id={`${step}-b-body`}
                    className="textarea textarea--mail"
                    rows={step === 'initial' ? 8 : 5}
                    value={t.body}
                    maxLength={10_000}
                    disabled={!canEdit}
                    onChange={(ev) => {
                      const v = ev.target.value;
                      change((s) =>
                        s.experiment
                          ? {
                              ...s,
                              experiment: {
                                ...s.experiment,
                                variantB: {
                                  ...s.experiment.variantB,
                                  [key]: { ...s.experiment.variantB[key], body: v },
                                },
                              },
                            }
                          : s,
                      );
                    }}
                  />
                </div>
                {template && !dirty ? (
                  <ul className="plain-list">
                    {template.issues.map((i, k) => (
                      <li key={`i${String(k)}`} className="notice notice--error">
                        <span className="cell-mono">{i.text}</span>: {i.message}
                      </li>
                    ))}
                    {template.findings.map((f) => (
                      <li key={f.code} className={f.blocking ? 'notice notice--error' : 'notice notice--warn'}>
                        <strong>{f.label}.</strong> {f.explanation}{' '}
                        {!f.blocking && !f.acknowledged && detail.can.approve ? (
                          <button
                            type="button"
                            className="btn btn--secondary btn--small"
                            disabled={ack.isPending}
                            onClick={() => {
                              ack.mutate({ step, fingerprint: template.fingerprint, code: f.code });
                            }}
                          >
                            I reviewed this warning
                          </button>
                        ) : f.acknowledged ? (
                          <Badge tone="muted">Reviewed</Badge>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </section>
            );
          })}
          {ack.isError ? <ErrorNotice error={ack.error} /> : null}
        </>
      ) : null}
    </fieldset>
  );
}

// ---------------------------------------------------------------------------
// Review panel: AI draft for one person and step (1.43, 1.49, KEY)
// ---------------------------------------------------------------------------

interface DraftWriterProps {
  workspaceId: string;
  campaignId: string;
  draft: DraftView;
  s: DraftStepView;
  onWritten: () => void;
}

/** Nothing at all on a server without built-in AI. */
export function AiDraftPanel(props: DraftWriterProps) {
  const { workspace } = useWorkspaceOutlet();
  return useAiOffered(workspace) === true ? <DraftWriter {...props} /> : null;
}

function DraftWriter({ workspaceId, campaignId, draft, s, onWritten }: DraftWriterProps) {
  const client = useQueryClient();
  const key = ['workspace', workspaceId, 'campaign', campaignId, 'draft-ai', draft.lead.id, s.step] as const;
  const preview = useQuery({
    queryKey: key,
    queryFn: () => getDraftAi(workspaceId, campaignId, draft.lead.id, s.step),
  });
  const [confirming, setConfirming] = useState(false);
  const [payer, setPayer] = useState<string>('');
  const [taskId, setTaskId] = useState<string | null>(null);
  const [operationKey, setOperationKey] = useState(newOperationKey);
  const payerId = useId();
  const task = useQuery({
    queryKey: ['workspace', workspaceId, 'ai-task', taskId],
    queryFn: () => getAiTask(workspaceId, taskId ?? ''),
    enabled: taskId !== null,
    refetchInterval: (q) => {
      const st = q.state.data?.status;
      return st === 'queued' || st === 'running' || st === 'submitted' ? 1_500 : false;
    },
  });
  const done = task.data?.status === 'succeeded';
  // An explicit request to write an AI draft again uses another unit with a hosted payer.
  const again = s.origin === 'ai' || (task.data ?? preview.data?.latest)?.status === 'succeeded';
  useEffect(() => {
    if (done) {
      onWritten();
      void client.invalidateQueries({ queryKey: key });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [done]);
  const generate = useMutation({
    mutationFn: () =>
      generateDraft(workspaceId, campaignId, draft.lead.id, s.step, {
        payer,
        fingerprint: preview.data?.fingerprint ?? '',
        operationKey,
        regenerate: again,
      }),
    onSuccess: (t) => {
      setConfirming(false);
      setTaskId(t.id);
      setOperationKey(newOperationKey());
    },
    // Refused because it changed: show what would be sent now before asking again.
    onError: () => void preview.refetch(),
  });
  const check = useMutation({
    mutationFn: (id: string) => checkAiTask(workspaceId, id),
    onSuccess: (t) => {
      setTaskId(t.id);
      void task.refetch();
    },
  });
  if (preview.isPending) return null;
  if (preview.isError) return <ErrorNotice error={preview.error} />;
  const p = preview.data;
  if (!p.enabledForCampaign)
    return (
      <p className="faint">
        AI writing help is off for this campaign. Write the draft by hand, or paste text from another tool with “Edit
        for this person”.
      </p>
    );
  const available = p.payers.filter((x) => x.available);
  const chosen = available.find((x) => x.payer === payer) ?? available[0] ?? null;
  const shown = task.data ?? p.latest;
  const running = shown && (shown.status === 'queued' || shown.status === 'running' || shown.status === 'submitted');
  return (
    <div className="ai-panel">
      <h4 className="subhead">AI draft</h4>
      {shown ? (
        <p
          className={shown.status === 'failed' || shown.status === 'unknown' ? 'notice notice--warn' : 'faint'}
          role="status"
        >
          <strong>{shown.statusText}.</strong> {shown.errorText ?? ''}{' '}
          {shown.status === 'succeeded' ? 'The new version is below and needs approval.' : ''}
          {shown.checkable ? (
            <button
              type="button"
              className="btn btn--secondary btn--small"
              disabled={check.isPending}
              onClick={() => {
                check.mutate(shown.id);
              }}
            >
              Check the provider again
            </button>
          ) : null}
        </p>
      ) : null}
      {shown?.resolvable ? (
        <p className="faint">Its unit stays reserved until the result is read or the request is closed.</p>
      ) : null}
      {!p.available ? (
        <p className="faint">{p.reason} Manual writing and pasted text work as always.</p>
      ) : (
        <div className="actions">
          <button
            type="button"
            className="btn btn--secondary"
            disabled={Boolean(running) || generate.isPending}
            onClick={() => {
              setPayer(chosen?.payer ?? '');
              setConfirming(true);
            }}
          >
            {again ? 'Write again with AI' : 'Write with AI'}
          </button>
        </div>
      )}
      <ConfirmDialog
        open={confirming}
        title={`Write the ${STEP_LABELS[s.step].toLowerCase()} with AI`}
        confirmLabel="Write the draft"
        busy={generate.isPending}
        confirmDisabled={!chosen}
        error={generate.error ? errorText(generate.error) : null}
        onConfirm={() => {
          generate.mutate();
        }}
        onClose={() => {
          setConfirming(false);
        }}
      >
        <div className="stack stack--tight">
          <div className="field">
            <label htmlFor={payerId}>Who pays</label>
            <select
              id={payerId}
              className="select"
              value={chosen?.payer ?? ''}
              onChange={(e) => {
                setPayer(e.target.value);
              }}
            >
              {available.map((x) => (
                <option key={x.payer} value={x.payer}>
                  {x.label}
                  {x.balance !== null ? ` (${String(x.balance)} left)` : ''}
                </option>
              ))}
            </select>
            {chosen ? (
              <div className="field__hint stack stack--tight">
                <p className="payer-cost">
                  <strong>Who pays:</strong> {chosen.costText}
                  {again && chosen.units > 0 ? ' Writing it again uses another unit.' : ''}
                </p>
                <p className="payer-cost">
                  <strong>What leaves ColdOutbox:</strong> {chosen.dataText}
                </p>
                <p className="payer-cost">{chosen.explanation}</p>
              </div>
            ) : null}
          </div>
          {p.inputs ? <InputsList inputs={p.inputs} /> : null}
          <p className="faint">
            The draft is saved as a new version. Earlier versions and decisions stay in the history, and the new version
            needs approval. Nothing is sent.
          </p>
        </div>
      </ConfirmDialog>
    </div>
  );
}

/** Exactly what a draft request uses: allowed lead fields, brief, approved facts with sources, samples. */
export function InputsList({ inputs }: { inputs: NonNullable<Awaited<ReturnType<typeof getDraftAi>>['inputs']> }) {
  return (
    <div className="stack stack--tight">
      <h5 className="subhead">Information used</h5>
      <dl className="facts">
        {inputs.purpose ? (
          <div>
            <dt>Campaign purpose</dt>
            <dd>{inputs.purpose}</dd>
          </div>
        ) : null}
        <div>
          <dt>Your brief</dt>
          <dd>{inputs.brief ? 'Included' : 'Not written'}</dd>
        </div>
        {inputs.recipient.map((f) => (
          <div key={f.key}>
            <dt>{f.label}</dt>
            <dd>{f.value}</dd>
          </div>
        ))}
        <div>
          <dt>Writing samples</dt>
          <dd>
            {inputs.samples.length === 0 ? 'None' : inputs.samples.map((x) => x.title || 'A removed sample').join(', ')}
          </dd>
        </div>
        {inputs.earlierEmail ? (
          <div>
            <dt>Earlier email</dt>
            <dd className="ai-earlier">
              {inputs.earlierEmail.subject}
              {'\n\n'}
              {inputs.earlierEmail.body}
            </dd>
          </div>
        ) : null}
      </dl>
      {inputs.facts.length > 0 ? (
        <ul className="plain-list">
          {inputs.facts.map((f) => (
            <li key={f.id}>
              “{f.text}”{' '}
              <span className="faint">
                ({f.sourceUrl}, read {formatDateTime(f.retrievedAt)})
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="faint">No approved company facts, so the draft makes no claim about the company.</p>
      )}
      {inputs.provider ? (
        <p className="faint">
          Written by {inputs.provider}
          {inputs.model ? ` (${inputs.model})` : ''}.
        </p>
      ) : null}
    </div>
  );
}

/** The inputs of one AI version, loaded on demand. */
export function VersionInputs({ workspaceId, taskId }: { workspaceId: string; taskId: string }) {
  const task = useQuery({
    queryKey: ['workspace', workspaceId, 'ai-task', taskId],
    queryFn: () => getAiTask(workspaceId, taskId),
  });
  if (task.isPending) return <SkeletonRows rows={2} label="Loading what was used" />;
  if (task.isError) return <ErrorNotice error={task.error} />;
  return task.data.inputs ? <InputsList inputs={task.data.inputs} /> : <p className="faint">No details recorded.</p>;
}

/**
 * S08: write AI drafts for several people at once. The count, the units it
 * uses and who pays are shown first; the server refuses the batch if the
 * count changed, and reserves every unit in one step or none at all.
 */
export function AiBatchPanel(props: BatchWriterProps) {
  const { workspace } = useWorkspaceOutlet();
  return useAiOffered(workspace) === true ? <BatchWriter {...props} /> : null;
}

interface BatchWriterProps {
  workspaceId: string;
  campaignId: string;
  onQueued: () => void;
}

function BatchWriter({ workspaceId, campaignId, onQueued }: BatchWriterProps) {
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<SequenceStep>('initial');
  const [payer, setPayer] = useState('');
  const [operationKey, setOperationKey] = useState(newOperationKey);
  const [done, setDone] = useState<string | null>(null);
  const ids = { step: useId(), payer: useId() };
  const preview = useQuery({
    queryKey: ['workspace', workspaceId, 'campaign', campaignId, 'ai-batch', step],
    queryFn: () => getAiBatch(workspaceId, campaignId, step),
    enabled: open,
  });
  const available = preview.data?.payers.filter((x) => x.available) ?? [];
  const chosen = available.find((x) => x.payer === payer) ?? available[0] ?? null;
  const count = preview.data?.eligible ?? 0;
  const start = useMutation({
    mutationFn: () =>
      startAiBatch(workspaceId, campaignId, {
        step,
        payer: chosen?.payer ?? '',
        expectedCount: count,
        fingerprint: preview.data?.fingerprint ?? '',
        operationKey,
      }),
    onSuccess: (r) => {
      setOperationKey(newOperationKey());
      setOpen(false);
      setDone(
        `${String(r.created)} AI ${r.created === 1 ? 'draft was' : 'drafts were'} requested${r.unitsReserved > 0 ? `, ${String(r.unitsReserved)} ${r.unitsReserved === 1 ? 'unit' : 'units'} reserved` : ''}. Each new version needs approval.`,
      );
      onQueued();
    },
    onError: () => void preview.refetch(),
  });
  return (
    <div className="ai-batch">
      <button
        type="button"
        className="btn btn--secondary btn--small"
        onClick={() => {
          setDone(null);
          setOpen(true);
        }}
      >
        Write drafts with AI for several people
      </button>
      {done ? (
        <p className="faint" role="status">
          {done}
        </p>
      ) : null}
      <ConfirmDialog
        open={open}
        title="Write AI drafts for several people"
        confirmLabel={count > 0 ? `Write ${String(count)} ${count === 1 ? 'draft' : 'drafts'}` : 'Write drafts'}
        busy={start.isPending}
        confirmDisabled={!preview.data?.available || !chosen || count === 0}
        error={start.error ? errorText(start.error) : null}
        onConfirm={() => {
          start.mutate();
        }}
        onClose={() => {
          setOpen(false);
        }}
      >
        <div className="stack stack--tight">
          <div className="field">
            <label htmlFor={ids.step}>Step</label>
            <select
              id={ids.step}
              className="select"
              value={step}
              onChange={(e) => {
                setStep(e.target.value as SequenceStep);
              }}
            >
              {(['initial', 'follow_up_1', 'follow_up_2'] as const).map((x) => (
                <option key={x} value={x}>
                  {STEP_LABELS[x]}
                </option>
              ))}
            </select>
          </div>
          {preview.isPending ? (
            <SkeletonRows rows={2} label="Counting people" />
          ) : preview.isError ? (
            <ErrorNotice error={preview.error} onRetry={() => void preview.refetch()} />
          ) : (
            <>
              <p>
                <strong>
                  {count} {count === 1 ? 'person' : 'people'}
                </strong>{' '}
                without an AI draft of this step would get one (at most {preview.data.limit} per batch). People who
                already have one keep it; write those again one by one.
              </p>
              {preview.data.reason ? <p className="notice notice--warn">{preview.data.reason}</p> : null}
              {available.length > 0 ? (
                <div className="field">
                  <label htmlFor={ids.payer}>Who pays</label>
                  <select
                    id={ids.payer}
                    className="select"
                    value={chosen?.payer ?? ''}
                    onChange={(e) => {
                      setPayer(e.target.value);
                    }}
                  >
                    {available.map((x) => (
                      <option key={x.payer} value={x.payer}>
                        {x.label}
                        {x.balance !== null ? ` (${String(x.balance)} left)` : ''}
                      </option>
                    ))}
                  </select>
                  {chosen ? (
                    <div className="field__hint stack stack--tight">
                      <p className="payer-cost">
                        <strong>Expected use:</strong>{' '}
                        {chosen.units > 0
                          ? `${String(count * chosen.units)} ${count * chosen.units === 1 ? 'unit' : 'units'} from ${chosen.label.toLowerCase()} (${String(chosen.balance ?? 0)} left). A failed or empty draft uses none.`
                          : chosen.costText}
                      </p>
                      <p className="payer-cost">
                        <strong>What leaves ColdOutbox:</strong> {chosen.dataText}
                      </p>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </>
          )}
          <p className="faint">Every AI draft is a new version that needs approval. Nothing is sent.</p>
        </div>
      </ConfirmDialog>
    </div>
  );
}
