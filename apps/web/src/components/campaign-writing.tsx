import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import type { CampaignDetail, DraftStepView, DraftView, ResearchOverview } from '@coldoutbox/contracts';
import {
  AI_DEFAULT_FIELDS,
  AI_FACT_FIELDS,
  EXPERIMENT_LIMITS,
  MAX_BRIEF,
  MAX_SAMPLES_PER_CAMPAIGN,
  PLACEHOLDER_LABELS,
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
  getAiTask,
  getDraftAi,
  getResearch,
  getSamples,
  newOperationKey,
  requestResearch,
} from '../api.ts';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime } from './common.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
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
  const overview = useQuery({ queryKey: ['workspace', workspaceId, 'ai'], queryFn: () => getAiOverview(workspaceId) });
  const samples = useQuery({
    queryKey: ['workspace', workspaceId, 'samples'],
    queryFn: () => getSamples(workspaceId),
    enabled: canManageSamples,
  });
  const ids = { ai: useId(), brief: useId(), research: useId() };
  const ai = settings.ai;
  const researchSaved = Boolean(detail.settings.research);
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
            <fieldset className="stack stack--tight">
              <legend className="subhead">Lead fields the AI writer may use</legend>
              <div className="check-grid">
                {AI_FACT_FIELDS.map((f) => (
                  <label key={f} className="check">
                    <input
                      type="checkbox"
                      checked={ai.allowedFields.includes(f)}
                      disabled={!canEdit}
                      onChange={(e) => {
                        const on = e.target.checked;
                        change((s) =>
                          s.ai
                            ? {
                                ...s,
                                ai: {
                                  ...s.ai,
                                  allowedFields: AI_FACT_FIELDS.filter((x) =>
                                    x === f ? on : (s.ai?.allowedFields ?? []).includes(x),
                                  ),
                                },
                              }
                            : s,
                        );
                      }}
                    />{' '}
                    {PLACEHOLDER_LABELS[f]}
                  </label>
                ))}
              </div>
              <p className="faint">Nothing else about a person is sent: no address, notes, history or custom fields.</p>
            </fieldset>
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
                <p className="faint">No samples yet. Add some under Writing and AI.</p>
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

      <fieldset className="stack stack--tight">
        <legend className="subhead">Company research</legend>
        <label className="check" htmlFor={ids.research}>
          <input
            id={ids.research}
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
          address and date. You approve each one before an AI draft may use it. No people or contact details are looked
          up, and without approved facts no company claim is made.
        </p>
        {researchSaved && !dirty ? (
          <ResearchPanel workspaceId={workspaceId} campaignId={detail.id} />
        ) : settings.research ? (
          <p className="faint">Save to start researching.</p>
        ) : null}
      </fieldset>
    </div>
  );
}

function ResearchPanel({ workspaceId, campaignId }: { workspaceId: string; campaignId: string }) {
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
  onChanged,
}: {
  workspaceId: string;
  campaignId: string;
  company: ResearchOverview['companies'][number];
  canRun: boolean;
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
        {r?.simulated ? <Badge tone="muted">Simulated page</Badge> : null}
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
                <Badge tone={f.status === 'approved' ? 'ok' : f.status === 'rejected' ? 'muted' : 'warn'}>
                  {f.status === 'approved' ? 'Approved' : f.status === 'rejected' ? 'Rejected' : 'Waiting for review'}
                </Badge>
              </p>
              {canRun ? (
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

export function AiDraftPanel({
  workspaceId,
  campaignId,
  draft,
  s,
  onWritten,
}: {
  workspaceId: string;
  campaignId: string;
  draft: DraftView;
  s: DraftStepView;
  onWritten: () => void;
}) {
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
        fingerprint: preview.data?.fingerprint ?? s.fingerprint,
        operationKey,
      }),
    onSuccess: (t) => {
      setConfirming(false);
      setTaskId(t.id);
      setOperationKey(newOperationKey());
    },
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
            {s.origin === 'ai' || shown?.status === 'succeeded' ? 'Write again with AI' : 'Write with AI'}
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
                </option>
              ))}
            </select>
            {chosen ? (
              <p className="field__hint">
                {chosen.explanation} Provider: {chosen.provider}
                {chosen.model ? `, model ${chosen.model}` : ''}.{' '}
                {chosen.external ? 'This information leaves this server.' : 'Nothing leaves this server.'}
              </p>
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
