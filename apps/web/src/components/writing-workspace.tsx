import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useBlocker, useSearchParams } from 'react-router';
import type {
  CampaignDetail,
  DraftStepView,
  DraftView,
  ExternalBatchDetail,
  DraftProblemView,
  ExternalBatchView,
  ImportReport,
  WritingRow,
} from '@coldoutbox/contracts';
import {
  BATCH_SIZE,
  STEP_LABELS,
  STRUCTURE_CATEGORY_LABELS,
  WEBSITE_LINK_PLACEHOLDER,
  adaptStructure,
  isRecipientWarning,
  fieldProblems,
  planBatches,
  withWebsiteLink,
  withoutWebsiteLink,
  type CampaignSettings,
  type CampaignStructure,
  type SequenceStep,
  type WritingSettings,
} from '@coldoutbox/core';
import {
  acknowledgeWarning,
  applyStructure,
  createExternalBatch,
  editDraft,
  getAiBatch,
  getAiProgress,
  getDraft,
  getExternalBatch,
  getExternalOverview,
  getWritingPage,
  newOperationKey,
  readExternalAnswer,
  startAiBatch,
} from '../api.ts';
import { MessagePreview, Pager, StateBadge, campaignKey } from './campaigns.tsx';
import { InlineIssues, ProblemList, focusField, type FixTarget } from './draft-problems.tsx';
import { useAiOffered } from './ai-offered.ts';
import { useWorkspaceOutlet } from './AppShell.tsx';
import { AiDraftPanel, CompanyResearchSection } from './campaign-writing.tsx';
import { CampaignAttribution } from './campaign-attribution.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime } from './common.tsx';
import { FieldPicker } from './field-picker.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import {
  ArrowRightIcon,
  BackIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  DownloadIcon,
  EditIcon,
  LayersIcon,
  SearchIcon,
  UploadIcon,
} from './icons.ts';
import { Badge, n, plural } from './leads.tsx';
import { StructureEditor, StructureLibrary, StructurePreview, useSaveStructure } from './structure-library.tsx';
import { MethodChip, methodCost } from './writing-method.tsx';

/**
 * The writing workspace of a campaign with a writing method (final revamp,
 * round 2). One screen per method shows only its own controls; all three
 * produce the same thing, one draft per person and step, and each draft goes
 * through the existing approval rules. Nothing here approves or sends.
 */

type Change = (fn: (s: CampaignSettings) => CampaignSettings) => void;
type Tab = 'setup' | 'write' | 'batches' | 'generate';

const ORIGIN_LABEL: Record<string, string> = {
  manual: 'Written by hand',
  pasted: 'Pasted',
  ai: 'Built-in AI',
  template: 'Filled from structure',
  external_ai: 'External AI',
};

const STATUS_LABEL: Record<WritingRow['status'], string> = {
  not_started: 'Not started',
  incomplete: 'Incomplete',
  completed: 'Ready',
  attention: 'Needs attention',
};

const writingKey = (workspaceId: string, campaignId: string) => [...campaignKey(workspaceId, campaignId), 'writing'];
/** Drafts changed: the campaign's completion (sidebar, Continue) is read again too. */
const refreshProgress = (client: ReturnType<typeof useQueryClient>, workspaceId: string, campaignId: string) =>
  client.invalidateQueries({ queryKey: campaignKey(workspaceId, campaignId), exact: true });

export interface PersonalMessagesProps {
  detail: CampaignDetail;
  settings: CampaignSettings;
  writing: WritingSettings;
  change: Change;
  canEdit: boolean;
  dirty: boolean;
  /** Saves unsaved campaign changes first and returns the revision to act on. */
  ensureSaved: () => Promise<number>;
  onChangeMethod: () => void;
  onOpenWritingHelp: () => void;
}

export function PersonalMessages(props: PersonalMessagesProps) {
  const { detail, writing } = props;
  const [params, setParams] = useSearchParams();
  const { workspace } = useWorkspaceOutlet();
  const aiOffered = useAiOffered(workspace);
  const aiOff = writing.method === 'builtin_ai' && aiOffered === false;
  const tabs: { id: Tab; label: string }[] = [
    { id: 'setup', label: 'Structure and sequence' },
    ...(writing.method === 'external_ai' ? [{ id: 'batches' as const, label: 'Export and import' }] : []),
    ...(writing.method === 'builtin_ai' && !aiOff ? [{ id: 'generate' as const, label: 'Generate' }] : []),
    { id: 'write', label: writing.method === 'manual' ? 'Write drafts' : 'Review and edit' },
  ];
  const requested = params.get('tab') as Tab | null;
  const tab: Tab = tabs.some((t) => t.id === requested) ? (requested as Tab) : 'setup';
  const setTab = (t: Tab) => {
    const next = new URLSearchParams(params);
    next.set('tab', t);
    setParams(next, { replace: true });
  };
  const progress = useQuery({
    queryKey: [...writingKey(detail.workspaceId, detail.id), 'counts'],
    queryFn: () => getWritingPage(detail.workspaceId, detail.id, { page: 1, filter: 'completed' }),
  });
  const counts = progress.data?.counts;
  const at = tabs.findIndex((t) => t.id === tab);
  const prev = at > 0 ? tabs[at - 1] : undefined;
  const next = tabs[at + 1];
  return (
    <div className="writer-shell">
      <div className="writer-bar">
        <div className="writer-bar__method">
          <MethodChip method={writing.method} />
          <span className="faint">{methodCost(writing.method, aiOffered)}</span>
        </div>
        {counts ? (
          <p className="writer-bar__progress" aria-live="polite">
            <strong>
              {n(counts.completed)} of {n(counts.total)}
            </strong>{' '}
            recipients ready
            <span className="writer-bar__track" aria-hidden="true">
              <span style={{ transform: `scaleX(${String(counts.completed / Math.max(1, counts.total))})` }} />
            </span>
          </p>
        ) : null}
        {props.canEdit ? (
          <button type="button" className="btn btn--secondary btn--small" onClick={props.onChangeMethod}>
            Change method
          </button>
        ) : null}
      </div>
      {aiOff ? (
        <p className="notice notice--warn">
          Built-in AI is off on this server. Change the writing method to Manual or External AI, or write by hand; your
          drafts are kept. The server operator can turn built-in AI on with AI_DRAFTS or HOSTED_AI.
        </p>
      ) : null}
      <div className="subtabs" role="tablist" aria-label="Writing steps">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            className="subtab"
            aria-selected={tab === t.id}
            aria-current={tab === t.id ? 'page' : undefined}
            onClick={() => {
              setTab(t.id);
            }}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" className="writer-panel">
        {tab === 'setup' ? (
          <SetupTab
            {...props}
            aiOff={aiOff}
            onNext={() => {
              setTab(tabs[1]?.id ?? 'write');
            }}
          />
        ) : tab === 'batches' ? (
          <ExternalPanel
            {...props}
            onReview={() => {
              setTab('write');
            }}
          />
        ) : tab === 'generate' ? (
          <BuiltinPanel
            {...props}
            onReview={() => {
              setTab('write');
            }}
          />
        ) : (
          <>
            {writing.method === 'manual' ? <ManualFillBar {...props} /> : null}
            <RecipientWriter key={params.get('lead') ?? 'first'} {...props} />
          </>
        )}
      </div>
      {/* The same Back and Continue on every tab after the first; unsaved text is asked about first. */}
      {prev ? (
        <nav className="writer-nav" aria-label="Writing steps navigation">
          <button
            type="button"
            className="btn btn--secondary"
            onClick={() => {
              setTab(prev.id);
            }}
          >
            <BackIcon size={14} aria-hidden="true" /> Back to {prev.label.toLowerCase()}
          </button>
          {next ? (
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => {
                setTab(next.id);
              }}
            >
              Continue to {next.label.toLowerCase()} <ArrowRightIcon size={14} aria-hidden="true" />
            </button>
          ) : null}
        </nav>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Setup: structure, follow-ups, signature, about you
// ---------------------------------------------------------------------------

function SetupTab({
  detail,
  settings,
  writing,
  change,
  canEdit,
  dirty,
  aiOff,
  onNext,
  onOpenWritingHelp,
}: PersonalMessagesProps & { aiOff: boolean; onNext: () => void }) {
  const [picking, setPicking] = useState(writing.structure === null);
  const [editing, setEditing] = useState(false);
  // The category being browsed, kept when a structure is chosen so "Back to structures" returns to it.
  const [browsing, setBrowsing] = useState(writing.category);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const backToStructures = () => {
    setPicking(true);
    requestAnimationFrame(() => {
      headingRef.current?.focus();
    });
  };
  const saveCopy = useSaveStructure(detail.workspaceId);
  const ids = { bg: useId(), ins: useId() };
  const [params, setParams] = useSearchParams();
  // "Go to fix" for the signature lands here.
  useEffect(() => {
    if (params.get('focus') !== 'signature') return;
    const token = fieldProblems('initial', 'signature', settings.sequence.signature)[0]?.token ?? null;
    focusField('writer-signature', token);
    const next = new URLSearchParams(params);
    next.delete('focus');
    setParams(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params]);
  const setWriting = (fn: (w: WritingSettings) => WritingSettings) => {
    change((s) => (s.writing ? { ...s, writing: fn(s.writing) } : s));
  };
  const use = (structure: CampaignStructure) => {
    change((s) => {
      if (!s.writing) return s;
      const signature = s.sequence.signature.trim() ? s.sequence.signature : structure.signature;
      return {
        ...s,
        writing: { ...s.writing, structure, category: structure.category },
        sequence: { ...s.sequence, signature },
      };
    });
    setPicking(false);
    if (structure.source.kind === 'blank') setEditing(true);
  };
  const followUps = settings.sequence.followUps;
  const linkOn = settings.attribution?.enabled === true;
  const byId = new Map(detail.mailboxes.map((m) => [m.id, m]));
  const chosen = settings.senders.mailboxIds.map((id) => ({ id, m: byId.get(id) }));
  const withLink = chosen.filter((c) => c.m?.websiteLink);
  const withoutLink = chosen.filter((c) => !c.m?.websiteLink);
  const setLink = (on: boolean) => {
    change((s) => {
      const { attribution: _attribution, ...rest } = s;
      const next: CampaignSettings = on ? { ...rest, attribution: { enabled: true } } : rest;
      // Only this campaign's copy of the structure changes; the library and saved structures never do.
      return next.writing?.structure
        ? { ...next, writing: { ...next.writing, structure: adaptStructure(next.writing.structure, on) } }
        : next;
    });
  };
  return (
    <div className="stack">
      <section className="writer-section" aria-labelledby="structure-title">
        <div className="writer-section__head">
          <h3 id="structure-title" className="subhead" ref={headingRef} tabIndex={-1}>
            Email structure
          </h3>
          <span className="faint">Optional. Shapes every draft; never sent on its own.</span>
        </div>
        {linkOn || withLink.length > 0 ? (
          <CampaignAttribution
            key={
              writing.structure
                ? `${writing.structure.source.kind}:${writing.structure.source.id ?? writing.structure.name}`
                : 'none'
            }
            workspaceId={detail.workspaceId}
            on={linkOn}
            canEdit={canEdit}
            missing={withoutLink.map((c) => c.m?.email ?? 'A removed mailbox')}
            structure={writing.structure}
            onToggle={setLink}
            onAddSentence={(sentence) => {
              change((s) =>
                s.writing?.structure
                  ? {
                      ...s,
                      writing: {
                        ...s.writing,
                        structure: {
                          ...s.writing.structure,
                          body: withWebsiteLink(s.writing.structure.body, sentence),
                        },
                      },
                    }
                  : s,
              );
            }}
          />
        ) : null}
        {picking || !writing.structure ? (
          <StructureLibrary
            workspaceId={detail.workspaceId}
            category={browsing}
            onCategory={(c) => {
              setBrowsing(c);
              setWriting((w) => ({ ...w, category: c }));
            }}
            followUps={followUps}
            selectedId={writing.structure?.source.id ?? null}
            canEdit={canEdit}
            websiteLink={linkOn}
            onUse={use}
            onCancel={
              writing.structure
                ? () => {
                    setPicking(false);
                  }
                : undefined
            }
          />
        ) : (
          <>
            {canEdit ? (
              <button type="button" className="btn btn--secondary btn--small writer-back" onClick={backToStructures}>
                <BackIcon size={14} aria-hidden="true" /> Back to structures
              </button>
            ) : null}
            <div className="structure-summary">
              <div className="structure-summary__text">
                <p className="structure-summary__name">{writing.structure.name || 'Untitled structure'}</p>
                <p className="faint">
                  {STRUCTURE_CATEGORY_LABELS[writing.structure.category]} ·{' '}
                  {writing.structure.source.kind === 'preset'
                    ? 'From the library, this campaign’s own copy'
                    : writing.structure.source.kind === 'template'
                      ? 'From this campaign’s earlier shared template'
                      : 'This campaign’s own copy'}
                </p>
              </div>
              <div className="actions">
                <button
                  type="button"
                  className="btn btn--secondary btn--small"
                  disabled={!canEdit}
                  onClick={() => {
                    setEditing(true);
                  }}
                >
                  <EditIcon size={14} aria-hidden="true" /> Edit
                </button>
                <button
                  type="button"
                  className="btn btn--ghost btn--small"
                  disabled={!canEdit}
                  onClick={backToStructures}
                >
                  Change
                </button>
              </div>
              <details className="structure-summary__preview">
                <summary>Preview</summary>
                <StructurePreview s={writing.structure} followUps={followUps} />
              </details>
            </div>
          </>
        )}
        {saveCopy.isSuccess ? (
          <p className="faint" role="status">
            Saved to your structures.
          </p>
        ) : null}
        {saveCopy.isError ? <ErrorNotice error={saveCopy.error} /> : null}
      </section>

      <section className="writer-section" aria-labelledby="sequence-title">
        <div className="writer-section__head">
          <h3 id="sequence-title" className="subhead">
            Follow-ups
          </h3>
        </div>
        <div className="sequence-row">
          <div className="segmented" role="radiogroup" aria-label="Follow-ups">
            {([0, 1, 2] as const).map((c) => (
              <label key={c}>
                <input
                  type="radio"
                  name="followups"
                  className="visually-hidden"
                  checked={followUps === c}
                  disabled={!canEdit}
                  onChange={() => {
                    change((s) => ({ ...s, sequence: { ...s.sequence, followUps: c } }));
                  }}
                />
                {c === 0 ? 'None' : c === 1 ? 'One' : 'Two'}
              </label>
            ))}
          </div>
          {(['followUp1', 'followUp2'] as const).slice(0, followUps).map((key, i) => (
            <label key={key} className="delay-field">
              Follow-up {i + 1} after
              <input
                className="input input--tiny"
                type="number"
                min={1}
                max={60}
                value={settings.sequence[key].delayDays}
                disabled={!canEdit}
                onChange={(e) => {
                  const v = Math.max(1, Math.min(60, Number(e.target.value) || 1));
                  change((s) => ({ ...s, sequence: { ...s.sequence, [key]: { ...s.sequence[key], delayDays: v } } }));
                }}
              />
              days
            </label>
          ))}
        </div>
        <p className="faint">
          Follow-ups reply in the same thread when their subject is empty. A reply, bounce, opt-out or stop cancels
          every remaining step for that person.
        </p>
      </section>

      <section className="writer-section" aria-labelledby="sig-title">
        <div className="writer-section__head">
          <h3 id="sig-title" className="subhead">
            Signature
          </h3>
          <span className="faint">Added once to every email and follow-up</span>
        </div>
        <textarea
          id="writer-signature"
          aria-labelledby="sig-title"
          aria-describedby="writer-signature-issues"
          className="textarea textarea--mail"
          rows={3}
          maxLength={1_000}
          value={settings.sequence.signature}
          disabled={!canEdit}
          placeholder={'Best regards,\n{{sender_name}}'}
          onChange={(e) => {
            const v = e.target.value;
            change((s) => ({ ...s, sequence: { ...s.sequence, signature: v } }));
          }}
        />
        <InlineIssues
          id="writer-signature-issues"
          step="initial"
          field="signature"
          value={settings.sequence.signature}
        />
      </section>

      {writing.method !== 'manual' ? (
        <section className="writer-section" aria-labelledby="about-title">
          <div className="writer-section__head">
            <h3 id="about-title" className="subhead">
              About you and your preferences
            </h3>
            <span className="faint">The only facts about you a writer may use</span>
          </div>
          <div className="form-grid">
            <div className="field field--wide">
              <label htmlFor={ids.bg}>Sender background</label>
              <textarea
                id={ids.bg}
                className="textarea"
                rows={4}
                maxLength={2_000}
                value={writing.background}
                disabled={!canEdit}
                placeholder="Who you are, relevant experience, projects and links you want mentioned. Facts only."
                onChange={(e) => {
                  const v = e.target.value;
                  setWriting((w) => ({ ...w, background: v }));
                }}
              />
            </div>
            <div className="field field--wide">
              <label htmlFor={ids.ins}>Tone and instructions</label>
              <textarea
                id={ids.ins}
                className="textarea"
                rows={2}
                maxLength={1_000}
                value={writing.instructions}
                disabled={!canEdit}
                placeholder="For example: warm and direct, under 120 words, no buzzwords."
                onChange={(e) => {
                  const v = e.target.value;
                  setWriting((w) => ({ ...w, instructions: v }));
                }}
              />
            </div>
          </div>
          {writing.method === 'builtin_ai' ? (
            <p className="faint">
              {aiOff ? 'Company research is under' : 'Lead fields, writing samples and company research are under'}{' '}
              <button type="button" className="link-button" onClick={onOpenWritingHelp}>
                Writing help and research
              </button>
              .
            </p>
          ) : null}
        </section>
      ) : null}

      {/* The built-in AI method has its own "Writing help and research" step; the others find research here. */}
      {writing.method !== 'builtin_ai' ? (
        <section className="writer-section">
          <CompanyResearchSection detail={detail} settings={settings} change={change} canEdit={canEdit} dirty={dirty} />
        </section>
      ) : null}

      <div className="actions">
        <button type="button" className="btn btn--primary" onClick={onNext}>
          {writing.method === 'external_ai'
            ? 'Continue to export'
            : writing.method === 'builtin_ai' && !aiOff
              ? 'Continue to generate'
              : 'Continue to drafts'}
        </button>
      </div>

      {writing.structure && editing ? (
        <StructureEditor
          open
          title="Edit this campaign’s structure"
          initial={writing.structure}
          followUps={followUps}
          confirmLabel="Apply to campaign"
          offerSave
          onSave={(s, alsoSave) => {
            change((cur) => {
              if (!cur.writing?.structure) return cur;
              const signature = cur.sequence.signature.trim() ? cur.sequence.signature : s.signature;
              return {
                ...cur,
                writing: {
                  ...cur.writing,
                  category: s.category,
                  structure: { ...s, source: cur.writing.structure.source },
                },
                sequence: { ...cur.sequence, signature },
              };
            });
            if (alsoSave) saveCopy.mutate({ ...s, body: withoutWebsiteLink(s.body) });
            setEditing(false);
          }}
          onClose={() => {
            setEditing(false);
          }}
        />
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// The recipient editor: one person, one step at a time
// ---------------------------------------------------------------------------

const FILTERS: { id: string; label: string; count: (c: { [k: string]: number }) => number }[] = [
  { id: 'all', label: 'All', count: (c) => c.total ?? 0 },
  { id: 'not_started', label: 'Not started', count: (c) => c.notStarted ?? 0 },
  { id: 'incomplete', label: 'Incomplete', count: (c) => c.incomplete ?? 0 },
  { id: 'completed', label: 'Ready', count: (c) => c.completed ?? 0 },
  { id: 'attention', label: 'Needs attention', count: (c) => c.attention ?? 0 },
];

function RecipientWriter({ detail, writing, canEdit, ensureSaved, settings }: PersonalMessagesProps) {
  const workspaceId = detail.workspaceId;
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  // "Go to fix" from another page opens this person, this email and this field.
  const linked = useRef({ focus: params.get('focus') });
  const [filter, setFilter] = useState('all');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [chosen, setLeadId] = useState<string | null>(() => params.get('lead'));
  const [step, setStep] = useState<SequenceStep>(
    () => (['initial', 'follow_up_1', 'follow_up_2'] as const).find((x) => x === params.get('draftStep')) ?? 'initial',
  );
  const [local, setLocal] = useState<{ subject: string; body: string; pasted: boolean } | null>(null);
  // Where the cursor last was in the email text, for "Insert website link".
  const caret = useRef<number | null>(null);
  const [pending, setPending] = useState<(() => void) | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [listOpen, setListOpen] = useState(false);
  const [preview, setPreview] = useState(false);
  const list = useQuery({
    queryKey: [...writingKey(workspaceId, detail.id), filter, q, page],
    queryFn: () => getWritingPage(workspaceId, detail.id, { page, filter, q: q.trim() || undefined }),
    placeholderData: (prev) => prev,
  });
  const rows = useMemo(() => list.data?.rows ?? [], [list.data]);
  // The first person in the list until one is chosen.
  const leadId = chosen ?? rows[0]?.leadId ?? null;
  const draft = useQuery({
    queryKey: [...campaignKey(workspaceId, detail.id), 'draft', leadId],
    queryFn: () => getDraft(workspaceId, detail.id, leadId ?? ''),
    enabled: leadId !== null,
  });
  const s = draft.data?.steps.find((x) => x.step === step) ?? draft.data?.steps[0];
  const fixId = (field: string) => (field === 'subject' ? 'writer-subject' : 'writer-body');
  useEffect(() => {
    const f = linked.current.focus;
    if (!s || !f) return;
    linked.current.focus = null;
    const problem = s.problems?.find((p) => p.field === f);
    focusField(fixId(f), problem?.token ?? null);
  }, [s]);
  const goFix = (p: DraftProblemView): FixTarget | null => {
    if (p.fix === 'senders')
      return {
        kind: 'action',
        run: () => {
          const next = new URLSearchParams(params);
          next.set('step', 'senders');
          next.delete('tab');
          setParams(next);
        },
      };
    if (p.fix === 'signature')
      return {
        kind: 'action',
        run: () => {
          const next = new URLSearchParams(params);
          next.set('tab', 'setup');
          next.set('focus', 'signature');
          setParams(next, { replace: true });
        },
      };
    return {
      kind: 'action',
      run: () => {
        setPreview(false);
        focusField(fixId(p.field), p.token);
      },
    };
  };
  const source = s ? s.editSource : null;
  const value = local ?? (source ? { ...source, pasted: false } : { subject: '', body: '', pasted: false });
  const dirty = local !== null && source !== null && (local.subject !== source.subject || local.body !== source.body);

  // Leaving with unsaved text asks first: other recipients, tabs, pages and the browser.
  const guard = (fn: () => void) => {
    if (dirty) setPending(() => fn);
    else fn();
  };
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => {
      window.removeEventListener('beforeunload', warn);
    };
  }, [dirty]);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    // Any move away (another page, builder step or tab) would drop the unsaved text.
    return (
      dirty && (currentLocation.pathname !== nextLocation.pathname || currentLocation.search !== nextLocation.search)
    );
  });

  const select = (id: string) => {
    guard(() => {
      setLeadId(id);
      setLocal(null);
      setPreview(false);
      setListOpen(false);
      if (!list.data?.steps.includes(step)) setStep('initial');
    });
  };
  const refreshAll = () => {
    void refreshProgress(client, workspaceId, detail.id);
    void client.invalidateQueries({ queryKey: writingKey(workspaceId, detail.id) });
    void client.invalidateQueries({ queryKey: [...campaignKey(workspaceId, detail.id), 'checks'] });
  };
  const save = useMutation({
    mutationFn: async () => {
      if (!s || !leadId) throw new Error('No draft selected');
      await ensureSaved();
      return editDraft(workspaceId, detail.id, leadId, s.step, {
        fingerprint: s.fingerprint,
        subject: value.subject,
        body: value.body,
        origin: value.pasted ? 'pasted' : 'manual',
      });
    },
    onSuccess: (next) => {
      client.setQueryData([...campaignKey(workspaceId, detail.id), 'draft', leadId], next);
      setLocal(null);
      refreshAll();
    },
  });
  const index = rows.findIndex((r) => r.leadId === leadId);
  const goNext = (onlyIncomplete: boolean) => {
    const after = rows.slice(index + 1).find((r) => !onlyIncomplete || r.status !== 'completed');
    if (after) {
      setLeadId(after.leadId);
      setStep('initial');
      setLocal(null);
      setPreview(false);
    } else if (list.data && page < list.data.pageCount) {
      setPage(page + 1);
      setLeadId(null);
      setStep('initial');
      setLocal(null);
    }
  };
  const goPrev = () => {
    const before = rows[index - 1];
    if (before) {
      setLeadId(before.leadId);
      setStep('initial');
      setLocal(null);
      setPreview(false);
    }
  };
  const row = rows.find((r) => r.leadId === leadId) ?? null;
  const subjectRequired = s?.step === 'initial';
  const canSave = canEdit && dirty && value.body.trim() !== '' && (!subjectRequired || value.subject.trim() !== '');

  return (
    <div className="writer" data-list-open={listOpen || undefined}>
      <aside className="writer__list" aria-label="Recipients">
        <div className="writer__search">
          <SearchIcon size={14} aria-hidden="true" />
          <input
            className="input"
            type="search"
            placeholder="Search name, email or company"
            aria-label="Search recipients"
            value={q}
            onChange={(e) => {
              const v = e.target.value;
              guard(() => {
                setQ(v);
                setPage(1);
              });
            }}
          />
        </div>
        <div className="writer__filters" role="group" aria-label="Filter recipients">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              className="chip"
              aria-pressed={filter === f.id}
              onClick={() => {
                guard(() => {
                  setFilter(f.id);
                  setPage(1);
                  setLeadId(null);
                  setLocal(null);
                });
              }}
            >
              {f.label}
              {list.data ? <span className="chip__count">{n(f.count(list.data.counts))}</span> : null}
            </button>
          ))}
        </div>
        {list.isPending ? (
          <SkeletonRows rows={6} label="Loading recipients" />
        ) : list.isError ? (
          <ErrorNotice error={list.error} onRetry={() => void list.refetch()} />
        ) : rows.length === 0 ? (
          <p className="faint writer__empty">
            {list.data.counts.total === 0 ? 'Add people to the audience first.' : 'Nobody matches this filter.'}
          </p>
        ) : (
          <ul className="writer__people">
            {rows.map((r) => (
              <li
                key={r.leadId}
                data-selected={r.leadId === leadId || undefined}
                data-linked={r.leadId === params.get('lead') || undefined}
              >
                <input
                  type="checkbox"
                  aria-label={`Select ${r.name ?? r.email}`}
                  checked={picked.has(r.leadId)}
                  onChange={(e) => {
                    const on = e.target.checked;
                    setPicked((cur) => {
                      const next = new Set(cur);
                      if (on) next.add(r.leadId);
                      else next.delete(r.leadId);
                      return next;
                    });
                  }}
                />
                <button
                  type="button"
                  className="writer__person"
                  aria-current={r.leadId === leadId || undefined}
                  onClick={() => {
                    select(r.leadId);
                  }}
                >
                  <span className="writer__person-name">{r.name ?? r.email}</span>
                  <span className="writer__person-sub">{r.company ?? r.email}</span>
                  <span className="writer__dots" aria-label={STATUS_LABEL[r.status]}>
                    {r.steps.map((x) => (
                      <span key={x.step} className="writer__dot" data-state={x.state} title={STEP_LABELS[x.step]} />
                    ))}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {list.data ? (
          <Pager
            page={list.data.page}
            pageCount={list.data.pageCount}
            label="Recipient pages"
            onPage={(p) => {
              guard(() => {
                setPage(p);
                setLeadId(null);
                setLocal(null);
              });
            }}
          />
        ) : null}
        {picked.size > 0 ? (
          <SelectionBar
            detail={detail}
            writing={writing}
            settings={settings}
            ids={[...picked]}
            canEdit={canEdit}
            ensureSaved={ensureSaved}
            onDone={() => {
              setPicked(new Set());
              refreshAll();
              void draft.refetch();
            }}
          />
        ) : null}
      </aside>

      <section className="writer__main" aria-label="Draft">
        <button
          type="button"
          className="btn btn--secondary btn--small writer__list-toggle"
          onClick={() => {
            setListOpen(!listOpen);
          }}
        >
          {listOpen ? 'Hide recipients' : `Choose recipient${list.data ? ` (${n(list.data.total)})` : ''}`}
        </button>
        {!leadId ? (
          <p className="faint">Choose a recipient to write their emails.</p>
        ) : draft.isPending ? (
          <SkeletonRows rows={5} label="Loading the draft" />
        ) : draft.isError ? (
          <ErrorNotice error={draft.error} onRetry={() => void draft.refetch()} />
        ) : s ? (
          <div className="writer__editor">
            <header className="writer__who">
              <div>
                <h3 className="writer__name">{draft.data.lead.name ?? draft.data.lead.email}</h3>
                <p className="faint">
                  {[draft.data.lead.title, draft.data.lead.company].filter(Boolean).join(' · ') ||
                    draft.data.lead.email}
                </p>
              </div>
              <div className="writer__nav">
                <button
                  type="button"
                  className="btn btn--ghost btn--icon btn--small"
                  aria-label="Previous recipient"
                  disabled={index <= 0}
                  onClick={() => {
                    guard(goPrev);
                  }}
                >
                  <ChevronLeftIcon size={16} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="btn btn--ghost btn--icon btn--small"
                  aria-label="Next recipient"
                  onClick={() => {
                    guard(() => {
                      goNext(false);
                    });
                  }}
                >
                  <ChevronRightIcon size={16} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="btn btn--ghost btn--small"
                  onClick={() => {
                    guard(() => {
                      goNext(true);
                    });
                  }}
                >
                  Next incomplete
                </button>
              </div>
            </header>
            {draft.data.status === 'blocked' ? (
              <p className="notice notice--warn">This person is blocked and will not be contacted.</p>
            ) : null}
            <div className="subtabs subtabs--steps" role="tablist" aria-label="Emails for this person">
              {draft.data.steps.map((x) => {
                const state = row?.steps.find((y) => y.step === x.step)?.state ?? (x.edited ? 'draft' : 'none');
                return (
                  <button
                    key={x.step}
                    type="button"
                    role="tab"
                    className="subtab"
                    aria-selected={x.step === s.step}
                    aria-current={x.step === s.step ? 'page' : undefined}
                    onClick={() => {
                      guard(() => {
                        setStep(x.step);
                        setLocal(null);
                      });
                    }}
                  >
                    <span className="writer__dot" data-state={state} aria-hidden="true" />
                    {STEP_LABELS[x.step]}
                  </button>
                );
              })}
            </div>
            <StepMeta s={s} />
            <RecipientReview
              workspaceId={workspaceId}
              campaignId={detail.id}
              draft={draft.data}
              s={s}
              canEdit={canEdit}
              unsaved={dirty}
              onChanged={() => {
                setLocal(null);
                void draft.refetch();
                refreshAll();
              }}
            />
            {s.problems && s.problems.length > 0 ? (
              <ProblemList problems={s.problems} fixFor={goFix} title="Saved version: fix these before approval" />
            ) : null}
            {preview ? (
              <MessagePreview
                from={draft.data.sender?.email ?? null}
                to={draft.data.lead.email}
                subject={s.subject}
                body={s.body}
                links={s.links}
                attribution={s.attribution ?? null}
              />
            ) : (
              <>
                <div className="field">
                  <label htmlFor="writer-subject">
                    Subject{' '}
                    {s.step !== 'initial' ? <span className="faint">(empty replies in the same thread)</span> : null}
                  </label>
                  <input
                    id="writer-subject"
                    className="input"
                    value={value.subject}
                    maxLength={200}
                    disabled={!canEdit}
                    onChange={(e) => {
                      setLocal({ ...value, subject: e.target.value });
                    }}
                  />
                  <InlineIssues id="writer-subject-issues" step={s.step} field="subject" value={value.subject} />
                </div>
                <div className="field">
                  <label htmlFor="writer-body">Email</label>
                  <textarea
                    id="writer-body"
                    className="textarea textarea--mail writer__body"
                    rows={12}
                    value={value.body}
                    maxLength={12_000}
                    disabled={!canEdit}
                    placeholder={
                      s.structureSource
                        ? 'Write or paste the email, or fill it from the structure.'
                        : 'Write or paste the email. The signature is added automatically.'
                    }
                    onPaste={() => {
                      setLocal({ ...value, pasted: true });
                    }}
                    onSelect={(e) => {
                      caret.current = e.currentTarget.selectionStart;
                    }}
                    onChange={(e) => {
                      setLocal({ ...value, body: e.target.value });
                    }}
                  />
                  <InlineIssues id="writer-body-issues" step={s.step} field="body" value={value.body} />
                </div>
                <p className="faint writer__sig">
                  {settings.sequence.signature.trim()
                    ? `Signature added below: ${settings.sequence.signature.trim().split('\n').join(' · ')}`
                    : 'No signature set. Add one under Structure and sequence.'}
                </p>
              </>
            )}
            {save.isError ? <ErrorNotice error={save.error} /> : null}
            <div className="actions writer__actions">
              {canEdit && s.structureSource && !preview ? (
                <button
                  type="button"
                  className="btn btn--ghost btn--small"
                  onClick={() => {
                    if (s.structureSource) setLocal({ ...s.structureSource, pasted: false });
                  }}
                >
                  <LayersIcon size={14} aria-hidden="true" /> Fill from structure
                </button>
              ) : null}
              {canEdit &&
              !preview &&
              settings.attribution?.enabled &&
              !value.body.includes(WEBSITE_LINK_PLACEHOLDER) ? (
                <button
                  type="button"
                  className="btn btn--ghost btn--small"
                  onClick={() => {
                    // At the cursor, so the link sits where it reads naturally; filled per sending mailbox.
                    const at = Math.min(caret.current ?? value.body.length, value.body.length);
                    const before = value.body.slice(0, at);
                    const gap = before && !/\s$/.test(before) ? ' ' : '';
                    setLocal({
                      ...value,
                      body: `${before}${gap}${WEBSITE_LINK_PLACEHOLDER}${value.body.slice(at)}`,
                    });
                  }}
                >
                  Insert website link
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn--ghost btn--small"
                onClick={() => {
                  guard(() => {
                    setLocal(null);
                    setPreview(!preview);
                  });
                }}
              >
                {preview ? 'Edit' : 'Preview saved version'}
              </button>
              <span className="toolbar__spacer" />
              {dirty ? <Badge tone="warn">Unsaved</Badge> : null}
              <button
                type="button"
                className="btn btn--secondary"
                disabled={!canSave || save.isPending}
                onClick={() => {
                  save.mutate();
                }}
              >
                {save.isPending ? 'Saving…' : 'Save draft'}
              </button>
              <button
                type="button"
                className="btn btn--primary"
                disabled={!canSave || save.isPending}
                onClick={() => {
                  save.mutate(undefined, {
                    onSuccess: () => {
                      const steps = draft.data.steps.map((x) => x.step);
                      const nextStep = steps[steps.indexOf(s.step) + 1];
                      if (nextStep) setStep(nextStep);
                      else goNext(false);
                    },
                  });
                }}
              >
                Save and next
              </button>
            </div>
            {writing.method === 'builtin_ai' && canEdit ? (
              <AiDraftPanel
                workspaceId={workspaceId}
                campaignId={detail.id}
                draft={draft.data}
                s={s}
                onWritten={() => {
                  void draft.refetch();
                  refreshAll();
                }}
              />
            ) : null}
          </div>
        ) : null}
      </section>

      <ConfirmDialog
        open={pending !== null || blocker.state === 'blocked'}
        title="Discard unsaved changes?"
        confirmLabel="Discard changes"
        onConfirm={() => {
          setLocal(null);
          const fn = pending;
          setPending(null);
          if (blocker.state === 'blocked') blocker.proceed();
          fn?.();
        }}
        onClose={() => {
          setPending(null);
          if (blocker.state === 'blocked') blocker.reset();
        }}
      >
        <p>This draft has changes that are not saved. Save it first to keep them.</p>
      </ConfirmDialog>
    </div>
  );
}

/** An externally written draft whose recipient changed: review it against the current details, or discard it. */
function RecipientReview({
  workspaceId,
  campaignId,
  draft,
  s,
  canEdit,
  unsaved,
  onChanged,
}: {
  workspaceId: string;
  campaignId: string;
  draft: DraftView;
  s: DraftStepView;
  canEdit: boolean;
  unsaved: boolean;
  onChanged: () => void;
}) {
  const finding = s.findings.find((f) => isRecipientWarning(f.code) && !f.acknowledged);
  const review = useMutation({
    mutationFn: (code: string) =>
      acknowledgeWarning(workspaceId, campaignId, {
        step: s.step,
        leadId: s.ackTarget.leadId,
        fingerprint: s.ackTarget.fingerprint,
        code,
      }),
    onSuccess: onChanged,
  });
  const discard = useMutation({
    mutationFn: () =>
      editDraft(workspaceId, campaignId, draft.lead.id, s.step, { fingerprint: s.fingerprint, revert: true }),
    onSuccess: onChanged,
  });
  if (!finding) return null;
  const error = review.error ?? discard.error;
  return (
    <div className="notice notice--warn stack stack--tight" role="status">
      <p>
        <strong>{finding.label}.</strong> {finding.sample ? `Changed: ${finding.sample}. ` : ''}
        {finding.explanation}
      </p>
      <p className="faint">
        It cannot be approved or sent until someone reviews it. To have it written again, discard it and prepare its
        batch again.
      </p>
      <div className="actions">
        {draft.can.approve ? (
          <button
            type="button"
            className="btn btn--secondary btn--small"
            disabled={unsaved || review.isPending}
            onClick={() => {
              review.mutate(finding.code);
            }}
          >
            I reviewed this draft
          </button>
        ) : null}
        {canEdit ? (
          <button
            type="button"
            className="btn btn--ghost btn--small"
            disabled={unsaved || discard.isPending}
            onClick={() => {
              discard.mutate();
            }}
          >
            Discard this draft
          </button>
        ) : null}
      </div>
      {error ? <ErrorNotice error={error} /> : null}
    </div>
  );
}

function StepMeta({ s }: { s: DraftStepView }) {
  const own = s.missing.filter((m) => m.field !== 'sender' && m.field !== 'draft');
  return (
    <div className="writer__meta">
      {s.edited ? (
        <Badge tone="muted">{ORIGIN_LABEL[s.origin ?? 'manual'] ?? 'Draft'}</Badge>
      ) : (
        <Badge tone="muted">Not written yet</Badge>
      )}
      {s.edited ? <StateBadge state={s.state} /> : null}
      {own.length > 0 && s.edited && !s.problems ? (
        <span className="writer__missing">Missing: {own.map((m) => m.label).join(', ')}</span>
      ) : null}

      {s.edited && s.findings.some((f) => f.blocking) ? (
        <span className="writer__missing">{s.findings.find((f) => f.blocking)?.label}</span>
      ) : null}
    </div>
  );
}

/** Actions for the people ticked in the list. */
function SelectionBar({
  detail,
  writing,
  ids,
  canEdit,
  ensureSaved,
  onDone,
}: {
  detail: CampaignDetail;
  writing: WritingSettings;
  settings: CampaignSettings;
  ids: string[];
  canEdit: boolean;
  ensureSaved: () => Promise<number>;
  onDone: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const [replace, setReplace] = useState(false);
  const apply = useMutation({
    mutationFn: async () => {
      const revision = await ensureSaved();
      return applyStructure(detail.workspaceId, detail.id, {
        scope: 'selected',
        leadIds: ids,
        steps: ['initial', 'follow_up_1', 'follow_up_2'],
        replace,
        expectedRevision: revision,
      });
    },
    onSuccess: () => {
      setConfirm(false);
      onDone();
    },
  });
  if (!canEdit || !writing.structure) return null;
  return (
    <div className="writer__selection">
      <span>{plural(ids.length, 'person', 'people')} selected</span>
      <button
        type="button"
        className="btn btn--secondary btn--small"
        onClick={() => {
          setConfirm(true);
        }}
      >
        Fill from structure
      </button>
      <ConfirmDialog
        open={confirm}
        title="Fill selected drafts from the structure"
        confirmLabel="Fill drafts"
        tone="primary"
        busy={apply.isPending}
        error={apply.error ? errorText(apply.error) : null}
        onConfirm={() => {
          apply.mutate();
        }}
        onClose={() => {
          setConfirm(false);
        }}
      >
        <div className="stack stack--tight">
          <p>
            Fill {plural(ids.length, 'person', 'people')} from “{writing.structure.name}” using their lead fields. No AI
            is used.
          </p>
          <label className="check">
            <input
              type="checkbox"
              checked={replace}
              onChange={(e) => {
                setReplace(e.target.checked);
              }}
            />{' '}
            Replace their existing drafts too (approved drafts are always kept)
          </label>
        </div>
      </ConfirmDialog>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Manual: fill drafts from the structure (shown above the editor)
// ---------------------------------------------------------------------------

export function ManualFillBar({
  detail,
  writing,
  canEdit,
  ensureSaved,
}: Pick<PersonalMessagesProps, 'detail' | 'writing' | 'canEdit' | 'ensureSaved'>) {
  const client = useQueryClient();
  const [confirm, setConfirm] = useState<'missing' | 'all' | null>(null);
  const apply = useMutation({
    mutationFn: async (scope: 'missing' | 'all') => {
      const revision = await ensureSaved();
      return applyStructure(detail.workspaceId, detail.id, {
        scope,
        steps: ['initial', 'follow_up_1', 'follow_up_2'],
        replace: scope === 'all',
        expectedRevision: revision,
      });
    },
    onSuccess: () => {
      setConfirm(null);
      void client.invalidateQueries({ queryKey: writingKey(detail.workspaceId, detail.id) });
      void refreshProgress(client, detail.workspaceId, detail.id);
      void client.invalidateQueries({ queryKey: [...campaignKey(detail.workspaceId, detail.id), 'draft'] });
    },
  });
  if (!writing.structure)
    return (
      <p className="faint writer-fill">
        Write each email yourself, or choose a structure under Structure and sequence to fill drafts from lead fields.
      </p>
    );
  const r = apply.data;
  return (
    <div className="writer-fill">
      <p>
        <strong>{writing.structure.name}</strong>{' '}
        <span className="faint">fills each person’s draft from their lead fields. No AI.</span>
      </p>
      <div className="actions">
        <button
          type="button"
          className="btn btn--primary btn--small"
          disabled={!canEdit || apply.isPending}
          onClick={() => {
            setConfirm('missing');
          }}
        >
          Fill missing drafts
        </button>
        <button
          type="button"
          className="btn btn--ghost btn--small"
          disabled={!canEdit || apply.isPending}
          onClick={() => {
            setConfirm('all');
          }}
        >
          Replace all drafts…
        </button>
      </div>
      {r ? (
        <p className="faint" role="status">
          {plural(r.written, 'draft')} filled for {plural(r.people, 'person', 'people')}.
          {r.keptExisting > 0 ? ` ${plural(r.keptExisting, 'existing draft')} kept.` : ''}
          {r.keptApproved > 0 ? ` ${plural(r.keptApproved, 'approved draft')} kept.` : ''}
          {r.missingFields > 0 ? ` ${plural(r.missingFields, 'draft')} still need a lead detail or a note filled.` : ''}
          {r.noStructure.length > 0
            ? ` The structure has no text for ${r.noStructure.map((x) => STEP_LABELS[x]).join(', ')}.`
            : ''}
        </p>
      ) : null}
      <ConfirmDialog
        open={confirm !== null}
        title={confirm === 'all' ? 'Replace all drafts' : 'Fill missing drafts'}
        confirmLabel={confirm === 'all' ? 'Replace drafts' : 'Fill drafts'}
        tone={confirm === 'all' ? 'danger' : 'primary'}
        busy={apply.isPending}
        error={apply.error ? errorText(apply.error) : null}
        onConfirm={() => {
          if (confirm) apply.mutate(confirm);
        }}
        onClose={() => {
          setConfirm(null);
        }}
      >
        {confirm === 'all' ? (
          <p>
            Every draft that is not approved is rewritten from the structure, including ones written by hand or
            imported. Earlier versions stay in each draft’s history. Approved drafts are kept.
          </p>
        ) : (
          <p>
            People without a draft get one for every planned step. Drafts that already exist, written by hand, imported
            or approved, are kept as they are.
          </p>
        )}
      </ConfirmDialog>
    </div>
  );
}

// ---------------------------------------------------------------------------
// External AI
// ---------------------------------------------------------------------------

const BATCH_STATUS: Record<ExternalBatchView['status'], { label: string; tone: 'muted' | 'info' | 'ok' | 'warn' }> = {
  ready: { label: 'Ready to export', tone: 'muted' },
  exported: { label: 'Exported', tone: 'info' },
  partial: { label: 'Partially imported', tone: 'info' },
  completed: { label: 'Completed', tone: 'ok' },
  attention: { label: 'Needs attention', tone: 'warn' },
  replaced: { label: 'Replaced by a retry', tone: 'muted' },
};

function ExternalPanel({
  detail,
  writing,
  settings,
  change,
  canEdit,
  ensureSaved,
  onReview,
}: PersonalMessagesProps & { onReview: () => void }) {
  const workspaceId = detail.workspaceId;
  const client = useQueryClient();
  const [include, setInclude] = useState<'all' | 'initial' | 'follow_ups'>('all');
  // Off unless chosen: a first email is free text that may repeat details about the person.
  const [shareEarlier, setShareEarlier] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [params] = useSearchParams();
  const sizeId = useId();
  const key = [...campaignKey(workspaceId, detail.id), 'external', include];
  const overview = useQuery({
    queryKey: key,
    queryFn: () => getExternalOverview(workspaceId, detail.id, writing.batchSize, include),
  });
  const size = writing.batchSize;
  const setSize = (v: number) => {
    const clamped = Math.min(BATCH_SIZE.max, Math.max(BATCH_SIZE.min, Math.trunc(v) || BATCH_SIZE.min));
    change((s) => (s.writing ? { ...s, writing: { ...s.writing, batchSize: clamped } } : s));
  };
  const refresh = () => {
    void refreshProgress(client, workspaceId, detail.id);
    void client.invalidateQueries({ queryKey: [...campaignKey(workspaceId, detail.id), 'external'] });
    void client.invalidateQueries({ queryKey: writingKey(workspaceId, detail.id) });
  };
  const create = useMutation({
    mutationFn: async (retryOf?: string) => {
      const revision = await ensureSaved();
      return createExternalBatch(workspaceId, detail.id, {
        batchSize: size,
        include,
        retryOf,
        expectedRevision: revision,
        ...(include === 'follow_ups' && retryOf === undefined ? { includeEarlierEmail: shareEarlier } : {}),
      });
    },
    onSuccess: (d) => {
      client.setQueryData([...campaignKey(workspaceId, detail.id), 'external-batch', d.batch.id], d);
      setOpen(d.batch.id);
      refresh();
    },
  });
  const o = overview.data;
  // The plan follows the slider at once; the server decides who is in a batch when it is prepared.
  const planned = useMemo(() => planBatches(o?.unassigned ?? 0, size), [o?.unassigned, size]);
  const followUps = settings.sequence.followUps;
  const imported = o?.batches.filter((b) => b.importedAt !== null).length ?? 0;
  const attention = o?.batches.filter((b) => b.status === 'attention').length ?? 0;
  return (
    <div className="stack">
      {!writing.structure ? (
        <p className="notice">
          Tip: choose a structure under Structure and sequence. The prompt asks the AI to follow it.
        </p>
      ) : null}
      <div className="external-controls">
        <div className="field">
          <label htmlFor={sizeId}>Recipients per batch</label>
          <div className="range-row">
            <input
              type="range"
              min={BATCH_SIZE.min}
              max={BATCH_SIZE.max}
              step={1}
              value={size}
              disabled={!canEdit}
              aria-label="Recipients per batch"
              onChange={(e) => {
                setSize(Number(e.target.value));
              }}
            />
            <input
              id={sizeId}
              className="input input--tiny"
              type="number"
              min={BATCH_SIZE.min}
              max={BATCH_SIZE.max}
              value={size}
              disabled={!canEdit}
              onChange={(e) => {
                setSize(Number(e.target.value));
              }}
            />
          </div>
        </div>
        {followUps > 0 ? (
          <div className="field">
            <span className="field__label">Ask for</span>
            <div className="segmented" role="radiogroup" aria-label="Emails to ask for">
              {(
                [
                  ['all', followUps === 1 ? 'Email + follow-up' : 'Email + follow-ups'],
                  ['initial', 'Initial only'],
                  ['follow_ups', 'Follow-ups only'],
                ] as const
              ).map(([v, label]) => (
                <label key={v}>
                  <input
                    type="radio"
                    className="visually-hidden"
                    name="include"
                    checked={include === v}
                    onChange={() => {
                      setInclude(v);
                    }}
                  />
                  {label}
                </label>
              ))}
            </div>
          </div>
        ) : null}
        {include === 'follow_ups' && followUps > 0 ? (
          <label className="check">
            <input
              type="checkbox"
              checked={shareEarlier}
              onChange={(e) => {
                setShareEarlier(e.target.checked);
              }}
            />{' '}
            Share each first email with the AI, with details you did not select removed
          </label>
        ) : null}
      </div>
      <FieldPicker
        workspaceId={workspaceId}
        campaignId={detail.id}
        writer="external"
        include={include}
        canEdit={canEdit}
        batchSize={size}
        onBatchSize={setSize}
        structureTexts={
          writing.structure
            ? [
                writing.structure.subject,
                writing.structure.body,
                ...writing.structure.followUps.flatMap((f) => [f.subject, f.body]),
              ]
            : []
        }
        selection={{ fields: writing.fields, extraFields: writing.extraFields ?? [] }}
        onChange={(sel) => {
          change((s) => {
            if (!s.writing) return s;
            const { extraFields: _old, ...rest } = s.writing;
            return {
              ...s,
              writing: {
                ...rest,
                fields: sel.fields,
                ...(sel.extraFields.length > 0 ? { extraFields: sel.extraFields } : {}),
              },
            };
          });
        }}
      />

      {overview.isPending ? (
        <SkeletonRows rows={4} label="Loading batches" />
      ) : overview.isError ? (
        <ErrorNotice error={overview.error} onRetry={() => void overview.refetch()} />
      ) : (
        <>
          <dl className="tally external-tally">
            <div className="tally__item">
              <dt>Recipients</dt>
              <dd>{n(o?.total ?? 0)}</dd>
            </div>
            <div className="tally__item" data-tone="ok">
              <dt>Drafts complete</dt>
              <dd>{n(o?.completed ?? 0)}</dd>
            </div>
            <div className="tally__item">
              <dt>Remaining</dt>
              <dd>{n(o?.remaining ?? 0)}</dd>
            </div>
            <div className="tally__item">
              <dt>Imported batches</dt>
              <dd>{n(imported)}</dd>
            </div>
            <div className="tally__item" data-tone={attention > 0 ? 'down' : undefined}>
              <dt>Need attention</dt>
              <dd>{n(attention)}</dd>
            </div>
          </dl>
          <p className="faint">
            {o && o.unassigned > 0
              ? `${plural(o.unassigned, 'person', 'people')} still to export: ${plural(planned.length, 'batch', 'batches')} of up to ${String(size)}${planned.length > 1 && planned.at(-1) !== size ? `, the last with ${String(planned.at(-1))}` : ''}.`
              : 'Nobody is waiting to be exported.'}
          </p>
          <ol className="batch-rows">
            {(o?.batches ?? [])
              .filter((b) => b.status !== 'replaced')
              .map((b) => (
                <BatchRow
                  key={b.id}
                  b={b}
                  highlight={b.id !== null && b.id === params.get('batch')}
                  onOpen={() => {
                    if (b.id) setOpen(b.id);
                  }}
                />
              ))}
            {planned.map((sizeOf, i) => {
              const number = (o?.batches.at(-1)?.number ?? 0) + i + 1;
              return (
                <li key={`p${String(i)}`} className="batch-row">
                  <span className="batch-row__label">Batch {number}</span>
                  <span className="batch-row__size">{plural(sizeOf, 'recipient')}</span>
                  <Badge tone="muted">Ready to export</Badge>
                  <span className="toolbar__spacer" />
                  {i === 0 ? (
                    <button
                      type="button"
                      className="btn btn--primary btn--small"
                      disabled={!canEdit || create.isPending}
                      onClick={() => {
                        create.mutate(undefined);
                      }}
                    >
                      {create.isPending ? 'Preparing…' : 'Prepare prompt'}
                    </button>
                  ) : (
                    <span className="faint">After batch {number - 1}</span>
                  )}
                </li>
              );
            })}
          </ol>
          {create.isError ? <ErrorNotice error={create.error} /> : null}
        </>
      )}
      {open ? (
        <BatchDialog
          key={open}
          workspaceId={workspaceId}
          campaignId={detail.id}
          batchId={open}
          canEdit={canEdit}
          onClose={() => {
            setOpen(null);
            refresh();
          }}
          onRetry={(id) => {
            create.mutate(id);
          }}
          onReview={() => {
            setOpen(null);
            refresh();
            onReview();
          }}
          onImported={refresh}
        />
      ) : null}
    </div>
  );
}

function BatchRow({ b, onOpen, highlight }: { b: ExternalBatchView; onOpen: () => void; highlight?: boolean }) {
  const st = BATCH_STATUS[b.status];
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!highlight) return;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    ref.current?.scrollIntoView({ block: 'center', behavior: still ? 'auto' : 'smooth' });
  }, [highlight]);
  return (
    <li ref={ref} className="batch-row" data-highlight={highlight || undefined}>
      <span className="batch-row__label">
        Batch {b.number} <span className="faint cell-mono">{b.label}</span>
      </span>
      <span className="batch-row__size">
        {n(b.done)} of {n(b.size)} done
      </span>
      <Badge tone={st.tone}>{st.label}</Badge>
      {b.stale ? <Badge tone="warn">Settings changed</Badge> : null}
      <span className="toolbar__spacer" />
      <button type="button" className="btn btn--secondary btn--small" onClick={onOpen}>
        {b.status === 'completed' ? 'View' : 'Open'}
      </button>
    </li>
  );
}

/** A modal on the native dialog element, with its own footer. */
function Modal({
  title,
  onClose,
  children,
  footer,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  // Open on mount. No close() on cleanup: in development React runs this effect twice, and the "close"
  // event of that extra cleanup arrived after the dialog had reopened and shut it at once. Unmounting
  // removes the element, which takes it out of the top layer anyway.
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      className="dialog dialog--wide dialog--batch"
      aria-labelledby={titleId}
      onClose={() => {
        // Only a real close (Escape or close()) ends it; a stale event for a dialog that is open again does not.
        if (!ref.current?.open) onClose();
      }}
    >
      <div className="dialog__titlebar">
        <h2 id={titleId} className="dialog__title">
          {title}
        </h2>
        <button type="button" className="btn btn--ghost btn--icon btn--small" aria-label="Close" onClick={onClose}>
          <CloseIcon size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="dialog__body">{children}</div>
      <div className="dialog__actions">{footer}</div>
    </dialog>
  );
}

/** A size in bytes as people read it: 812 B, 14.2 KB, 1.3 MB. */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${n(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** What the prompt leaves out or changes, in counts and field names only: never the values themselves. */
function LeftOut({ snapshot: s }: { snapshot: ExternalBatchDetail['snapshot'] }) {
  const items = [
    s.omittedPeople > 0
      ? `${plural(s.omittedPeople, 'person', 'people')} left out: deleted, removed from the audience or blocked since the batch was prepared.`
      : null,
    s.withheldFields.length > 0 ? `Not shared under the privacy rules: ${s.withheldFields.join(', ')}.` : null,
    s.missingValues > 0 ? `${plural(s.missingValues, 'empty value')} left out.` : null,
    s.redacted > 0 ? `${plural(s.redacted, 'value')} had contact details removed.` : null,
    s.shortened > 0 ? `${plural(s.shortened, 'long value')} shortened.` : null,
  ].filter((x): x is string => x !== null);
  return (
    <div className="batch-left-out">
      <h3 className="batch-left-out__title">Left out or changed</h3>
      {items.length > 0 ? (
        <ul className="plain-list faint">
          {items.map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ul>
      ) : (
        <p className="faint">Nothing: every selected value is shared as it is.</p>
      )}
    </div>
  );
}

function BatchDialog({
  workspaceId,
  campaignId,
  batchId,
  canEdit,
  onClose,
  onRetry,
  onReview,
  onImported,
}: {
  workspaceId: string;
  campaignId: string;
  batchId: string;
  canEdit: boolean;
  onClose: () => void;
  onRetry: (id: string) => void;
  onReview: () => void;
  onImported: () => void;
}) {
  const [view, setView] = useState<'prompt' | 'import'>('prompt');
  const [raw, setRaw] = useState('');
  const [replace, setReplace] = useState(false);
  const [includeFlagged, setIncludeFlagged] = useState(false);
  const [copied, setCopied] = useState(false);
  const [report, setReport] = useState<ImportReport | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const batch = useQuery({
    queryKey: [...campaignKey(workspaceId, campaignId), 'external-batch', batchId],
    queryFn: () => getExternalBatch(workspaceId, campaignId, batchId),
  });
  const read = useMutation({
    mutationFn: (write: boolean) =>
      readExternalAnswer(workspaceId, campaignId, batchId, { raw, replace, includeFlagged }, write),
    onSuccess: (r) => {
      setReport(r);
      if (r.imported) {
        onImported();
        void batch.refetch();
      }
    },
  });
  const d: ExternalBatchDetail | undefined = batch.data;
  const [exportNote, setExportNote] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  /**
   * Ask the server again right before exporting and hand over its prompt only when it is still exactly the
   * one on screen (same SHA-256). If people were deleted or blocked, or the rules changed meanwhile, the
   * preview updates and nothing is exported until it has been seen.
   */
  const confirmed = async (): Promise<string | null> => {
    if (!d) return null;
    const seen = d.export.sha256;
    const fresh = await batch.refetch();
    if (fresh.isError || !fresh.data) {
      setExportNote('The batch could not be checked again, so nothing was exported. Try again.');
      return null;
    }
    if (fresh.data.export.sha256 !== seen) {
      setExportNote(
        'The prompt changed since it was shown, for example because someone was deleted or blocked. The preview now shows the current prompt. Check it, then copy or download again.',
      );
      return null;
    }
    setExportNote(null);
    return fresh.data.prompt;
  };
  const copy = async () => {
    if (!d || exporting) return;
    setExporting(true);
    const text = confirmed();
    try {
      // A clipboard item that resolves later keeps the click's permission in browsers that require it.
      if (typeof ClipboardItem !== 'undefined' && 'write' in navigator.clipboard) {
        const blob = text.then((t) => {
          if (t === null) throw new Error('not exported');
          return new Blob([t], { type: 'text/plain' });
        });
        await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]);
      } else {
        const t = await text;
        if (t === null) return;
        await navigator.clipboard.writeText(t);
      }
      setCopied(true);
      window.setTimeout(() => {
        setCopied(false);
      }, 2000);
    } catch {
      if ((await text) !== null) setExportNote('The browser blocked copying. Use Download instead.');
    } finally {
      setExporting(false);
    }
  };
  const download = async () => {
    if (!d || exporting) return;
    setExporting(true);
    const t = await confirmed().finally(() => {
      setExporting(false);
    });
    if (t === null) return;
    const url = URL.createObjectURL(new Blob([t], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${d.batch.label}-prompt.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };
  const retryable = d && !['completed', 'replaced'].includes(d.batch.status) && d.batch.done < d.batch.size;
  return (
    <Modal
      title={d ? `Batch ${String(d.batch.number)} · ${d.batch.label}` : 'Batch'}
      onClose={onClose}
      footer={
        view === 'prompt' ? (
          <>
            <button
              type="button"
              className="btn btn--secondary"
              onClick={() => void download()}
              disabled={!d || exporting}
            >
              <DownloadIcon size={14} aria-hidden="true" /> Download
            </button>
            <button type="button" className="btn btn--secondary" onClick={() => void copy()} disabled={!d || exporting}>
              <CopyIcon size={14} aria-hidden="true" /> {copied ? 'Copied' : 'Copy AI prompt'}
            </button>
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => {
                setView('import');
              }}
            >
              Import response
            </button>
          </>
        ) : report?.imported ? (
          <>
            <button
              type="button"
              className="btn btn--ghost"
              onClick={() => {
                setView('prompt');
              }}
            >
              <BackIcon size={14} aria-hidden="true" /> Back to prompt
            </button>
            {retryable ? (
              <button
                type="button"
                className="btn btn--secondary"
                onClick={() => {
                  onRetry(batchId);
                }}
              >
                Retry missing recipients
              </button>
            ) : null}
            <button type="button" className="btn btn--primary" onClick={onReview}>
              Review drafts
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="btn btn--ghost"
              onClick={() => {
                setView('prompt');
              }}
            >
              <BackIcon size={14} aria-hidden="true" /> Back to prompt
            </button>
            <button type="button" className="btn btn--secondary" onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn--secondary"
              disabled={!raw.trim() || read.isPending}
              onClick={() => {
                read.mutate(false);
              }}
            >
              Validate
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={!canEdit || !report?.ok || report.valid === 0 || read.isPending}
              onClick={() => {
                read.mutate(true);
              }}
            >
              {report?.ok && report.valid > 0 ? `Import ${plural(report.valid, 'recipient')}` : 'Import'}
            </button>
          </>
        )
      }
    >
      {batch.isPending ? (
        <SkeletonRows rows={4} label="Loading the batch" />
      ) : batch.isError ? (
        <ErrorNotice error={batch.error} onRetry={() => void batch.refetch()} />
      ) : d ? (
        <div className="stack">
          <div className="segmented" role="tablist" aria-label="Batch steps">
            {(
              [
                ['prompt', '1. Copy the prompt'],
                ['import', '2. Import the answer'],
              ] as const
            ).map(([v, label]) => (
              <label key={v}>
                <input
                  type="radio"
                  className="visually-hidden"
                  name="batch-view"
                  checked={view === v}
                  onChange={() => {
                    setView(v);
                  }}
                />
                {label}
              </label>
            ))}
          </div>
          {d.batch.stale ? (
            <p className="notice notice--warn">
              The structure, follow-ups or your details changed after this batch was prepared. The prompt below is up to
              date; copy it again if you have not used it yet.
            </p>
          ) : null}
          {view === 'prompt' ? (
            <>
              <p className="faint">
                Paste this into ChatGPT, Claude, Gemini or another AI. Copying shares{' '}
                {d.fields.map((f) => f.label).join(', ') || 'no lead fields'} of{' '}
                {plural(d.recipients.length, 'person', 'people')} and your background with that provider. Email
                addresses, phone numbers and notes are never included.{' '}
                {d.sample && 'initial_email' in d.sample
                  ? 'The first email is included with the details you did not select removed. '
                  : ''}
                Nothing is sent automatically.
              </p>
              <dl className="share-estimate__list">
                <div>
                  <dt>Recipients</dt>
                  <dd className="num">{n(d.estimate.recipients)}</dd>
                </div>
                <div>
                  <dt>Selected fields</dt>
                  <dd className="num">{n(d.estimate.fields)}</dd>
                </div>
                <div>
                  <dt>Estimated input tokens</dt>
                  <dd className="num">≈ {n(d.estimate.inputTokens)}</dd>
                </div>
                <div>
                  <dt>Estimated output tokens</dt>
                  <dd className="num">≈ {n(d.estimate.outputTokens)}</dd>
                </div>
                <div>
                  <dt>Export size</dt>
                  <dd className="num">{formatBytes(d.export.bytes)}</dd>
                </div>
              </dl>
              <LeftOut snapshot={d.snapshot} />
              <p className="faint">
                {d.snapshot.frozen
                  ? `Frozen when prepared${d.snapshot.preparedAt ? ` (${formatDateTime(d.snapshot.preparedAt)})` : ''}: reopening shows exactly what this batch shared.`
                  : 'Prepared before batches were frozen: rebuilt from current lead details with the original fields only.'}{' '}
                Token counts are approximate.
              </p>
              {d.snapshot.changed > 0 ? (
                <p className="notice notice--warn" role="note">
                  {plural(d.snapshot.changed, 'person’s details have', 'people’s details have')} changed since this
                  batch was prepared. The prompt still shows what was prepared. To use the current details, prepare the
                  remaining people again.
                </p>
              ) : null}
              {d.estimate.large ? (
                <p className="notice notice--warn" role="note">
                  This prompt is large. AI chats may cut long answers, and a cut answer cannot be imported. Batches of
                  about {n(d.estimate.recommendedBatchSize)} are safer.
                </p>
              ) : null}
              {d.sample ? (
                <details className="disclosure">
                  <summary>Preview one recipient as shared</summary>
                  <div className="disclosure__body">
                    <pre className="share-sample">{JSON.stringify(d.sample, null, 2)}</pre>
                  </div>
                </details>
              ) : null}
              <details className="batch-people">
                <summary>Who is in this batch ({n(d.recipients.length)})</summary>
                <ul className="plain-list">
                  {d.recipients.map((r) => (
                    <li key={r.ref}>
                      <span className="cell-mono">{r.ref}</span> {r.name ?? 'No name'}
                      {r.company ? <span className="faint"> · {r.company}</span> : null}
                      {r.done ? <Badge tone="ok">Done</Badge> : null}
                    </li>
                  ))}
                </ul>
              </details>
              {exportNote ? (
                <p className="notice notice--warn" role="alert">
                  {exportNote}
                </p>
              ) : null}
              <p className="faint" id="batch-prompt-note">
                The full prompt below is exactly what Copy and Download hand over.
              </p>
              <textarea
                className="textarea prompt-box"
                readOnly
                rows={14}
                value={d.prompt}
                aria-label="AI prompt"
                aria-describedby="batch-prompt-note"
                spellCheck={false}
              />
            </>
          ) : (
            <>
              <div className="field">
                <label htmlFor="batch-answer">Paste the AI’s response</label>
                <textarea
                  id="batch-answer"
                  className="textarea prompt-box"
                  rows={10}
                  value={raw}
                  placeholder={'{ "version": 1, "batch_id": "' + d.batch.label + '", "drafts": [ … ] }'}
                  onChange={(e) => {
                    setRaw(e.target.value);
                    setReport(null);
                  }}
                />
              </div>
              <div className="actions">
                <input
                  ref={fileRef}
                  type="file"
                  accept=".json,.txt,application/json,text/plain"
                  className="visually-hidden"
                  aria-label="Upload response file"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (!f) return;
                    if (f.size > 1_000_000) {
                      setReport({ ...emptyReport, error: 'This file is larger than 1 MB.' });
                      return;
                    }
                    void f.text().then((t) => {
                      setRaw(t);
                      setReport(null);
                    });
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  className="btn btn--ghost btn--small"
                  onClick={() => {
                    fileRef.current?.click();
                  }}
                >
                  <UploadIcon size={14} aria-hidden="true" /> Upload a .json file
                </button>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={replace}
                    onChange={(e) => {
                      setReplace(e.target.checked);
                      setReport(null);
                    }}
                  />{' '}
                  Replace existing drafts (approved ones are always kept)
                </label>
                {report && (report.needsCheck > 0 || includeFlagged) ? (
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={includeFlagged}
                      onChange={(e) => {
                        setIncludeFlagged(e.target.checked);
                        setReport(null);
                      }}
                    />{' '}
                    Also import the ones marked “Check first”; I will check each before approving it
                  </label>
                ) : null}
              </div>
              {read.isError ? <ErrorNotice error={read.error} /> : null}
              {report ? <ImportSummary r={report} /> : null}
            </>
          )}
        </div>
      ) : null}
    </Modal>
  );
}

const emptyReport: ImportReport = {
  ok: false,
  error: null,
  expected: 0,
  valid: 0,
  invalid: 0,
  missing: 0,
  unchanged: 0,
  conflicts: 0,
  skipped: 0,
  needsCheck: 0,
  stale: false,
  entries: [],
  written: 0,
  imported: false,
};

const ENTRY_TONE: Record<string, 'ok' | 'warn' | 'muted' | 'info'> = {
  valid: 'ok',
  invalid: 'warn',
  missing: 'warn',
  unchanged: 'muted',
  conflict: 'info',
  approved: 'muted',
  removed: 'muted',
  blocked: 'muted',
  needs_check: 'warn',
};
const ENTRY_LABEL: Record<string, string> = {
  valid: 'Ready to import',
  invalid: 'Invalid',
  missing: 'Missing',
  unchanged: 'Unchanged',
  conflict: 'Kept existing',
  approved: 'Approved, kept',
  removed: 'Not in audience',
  blocked: 'Blocked',
  needs_check: 'Check first',
};

function ImportSummary({ r }: { r: ImportReport }) {
  if (!r.ok) return <p className="notice notice--error">{r.error}</p>;
  return (
    <div className="stack stack--tight">
      {r.imported ? (
        <p className="notice notice--ok" role="status">
          Imported {plural(r.written, 'draft')}. Each one needs approval before anything is sent.
        </p>
      ) : null}
      <dl className="tally">
        <div className="tally__item">
          <dt>Expected</dt>
          <dd>{n(r.expected)}</dd>
        </div>
        <div className="tally__item" data-tone="ok">
          <dt>{r.imported ? 'Imported' : 'Valid'}</dt>
          <dd>{n(r.valid)}</dd>
        </div>
        <div className="tally__item" data-tone={r.missing > 0 ? 'down' : undefined}>
          <dt>Missing</dt>
          <dd>{n(r.missing)}</dd>
        </div>
        <div className="tally__item" data-tone={r.invalid > 0 ? 'down' : undefined}>
          <dt>Invalid</dt>
          <dd>{n(r.invalid)}</dd>
        </div>
        {r.needsCheck > 0 ? (
          <div className="tally__item" data-tone="down">
            <dt>To check</dt>
            <dd>{n(r.needsCheck)}</dd>
          </div>
        ) : null}
        {r.unchanged + r.conflicts + r.skipped > 0 ? (
          <div className="tally__item">
            <dt>Kept as is</dt>
            <dd>{n(r.unchanged + r.conflicts + r.skipped)}</dd>
          </div>
        ) : null}
      </dl>
      <ul className="import-entries">
        {r.entries
          .filter((e) => e.status !== 'valid' || e.problems.length > 0)
          .concat(r.entries.filter((e) => e.status === 'valid' && e.problems.length === 0))
          .slice(0, 60)
          .map((e, i) => (
            <li key={`${e.ref ?? 'x'}-${String(i)}`}>
              <span className="cell-mono">{e.ref ?? '—'}</span>
              <span className="import-entries__name">{e.name ?? ''}</span>
              <Badge tone={ENTRY_TONE[e.status] ?? 'muted'}>
                {r.imported && e.status === 'valid' ? 'Imported' : (ENTRY_LABEL[e.status] ?? e.status)}
              </Badge>
              {e.problems.length > 0 ? <span className="import-entries__why">{e.problems.join(' ')}</span> : null}
            </li>
          ))}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Built-in AI: generate drafts for many people with a clear cost first
// ---------------------------------------------------------------------------

const RUN_KEY = (campaignId: string) => `coldoutbox:ai-run:${campaignId}`;

function BuiltinPanel({
  detail,
  settings,
  canEdit,
  ensureSaved,
  onReview,
  onChangeMethod,
}: PersonalMessagesProps & { onReview: () => void }) {
  const workspaceId = detail.workspaceId;
  const client = useQueryClient();
  const steps = (['initial', 'follow_up_1', 'follow_up_2'] as const).slice(0, settings.sequence.followUps + 1);
  const [step, setStep] = useState<SequenceStep>('initial');
  const [replace, setReplace] = useState(false);
  const [payer, setPayer] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [operationKey, setOperationKey] = useState(newOperationKey);
  const [taskIds, setTaskIds] = useState<string[]>(() => {
    try {
      const saved = sessionStorage.getItem(RUN_KEY(detail.id));
      return saved ? (JSON.parse(saved) as string[]).slice(0, 100) : [];
    } catch {
      return [];
    }
  });
  const preview = useQuery({
    queryKey: [...campaignKey(workspaceId, detail.id), 'ai-batch', step, replace],
    queryFn: () => getAiBatch(workspaceId, detail.id, step, { replace }),
  });
  const progress = useQuery({
    queryKey: [...campaignKey(workspaceId, detail.id), 'ai-progress', taskIds],
    queryFn: () => getAiProgress(workspaceId, detail.id, taskIds),
    enabled: taskIds.length > 0,
    refetchInterval: (q) => ((q.state.data?.pending ?? 1) > 0 ? 2_000 : false),
  });
  const finished = progress.data && progress.data.pending === 0;
  useEffect(() => {
    if (finished) {
      void client.invalidateQueries({ queryKey: writingKey(workspaceId, detail.id) });
      void refreshProgress(client, workspaceId, detail.id);
      void preview.refetch();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [finished]);
  const p = preview.data;
  const available = p?.payers.filter((x) => x.available) ?? [];
  const chosen = available.find((x) => x.payer === payer) ?? available[0] ?? null;
  const count = p?.eligible ?? 0;
  const start = useMutation({
    mutationFn: async () => {
      await ensureSaved();
      return startAiBatch(workspaceId, detail.id, {
        step,
        payer: chosen?.payer ?? '',
        expectedCount: count,
        fingerprint: p?.fingerprint ?? '',
        operationKey,
        replace,
      });
    },
    onSuccess: (r) => {
      setConfirm(false);
      setOperationKey(newOperationKey());
      setTaskIds(r.taskIds);
      sessionStorage.setItem(RUN_KEY(detail.id), JSON.stringify(r.taskIds));
      void preview.refetch();
    },
    onError: () => void preview.refetch(),
  });
  if (preview.isPending) return <SkeletonRows rows={4} label="Checking AI availability" />;
  if (preview.isError) return <ErrorNotice error={preview.error} onRetry={() => void preview.refetch()} />;
  const unavailable = !p?.available && available.length === 0;
  const pr = progress.data;
  return (
    <div className="stack">
      {unavailable ? (
        <div className="notice">
          <p>
            <strong>Built-in AI is not available right now.</strong> {p?.reason ?? ''} Nothing has been turned on. You
            can keep this method and write by hand under Review and edit, or switch to Manual or External AI; your
            drafts are kept.
          </p>
          {canEdit ? (
            <div className="actions">
              <button type="button" className="btn btn--secondary btn--small" onClick={onChangeMethod}>
                Change method
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
      {pr && pr.total > 0 ? (
        <div className="ai-progress" role="status" aria-live="polite">
          <p>
            <strong>
              {n(pr.completed)} of {n(pr.total)} drafts written
            </strong>
            {pr.pending > 0 ? ` · ${n(pr.pending)} in progress` : ''}
            {pr.failed > 0 ? ` · ${n(pr.failed)} failed (no unit used; generate missing drafts to retry)` : ''}
          </p>
          <span className="writer-bar__track" aria-hidden="true">
            <span style={{ transform: `scaleX(${String((pr.completed + pr.failed) / Math.max(1, pr.total))})` }} />
          </span>
          {finished ? (
            <div className="actions">
              <button type="button" className="btn btn--secondary btn--small" onClick={onReview}>
                Review drafts
              </button>
              <button
                type="button"
                className="btn btn--ghost btn--small"
                onClick={() => {
                  setTaskIds([]);
                  sessionStorage.removeItem(RUN_KEY(detail.id));
                }}
              >
                Dismiss
              </button>
            </div>
          ) : (
            <p className="faint">Requests are written a few at a time. You can leave this page; they continue.</p>
          )}
        </div>
      ) : null}
      <div className="external-controls">
        <div className="field">
          <span className="field__label">Write</span>
          <div className="segmented" role="radiogroup" aria-label="Step to generate">
            {steps.map((x) => (
              <label key={x}>
                <input
                  type="radio"
                  className="visually-hidden"
                  name="ai-step"
                  checked={step === x}
                  onChange={() => {
                    setStep(x);
                  }}
                />
                {STEP_LABELS[x]}
              </label>
            ))}
          </div>
        </div>
        <label className="check">
          <input
            type="checkbox"
            checked={replace}
            disabled={!canEdit}
            onChange={(e) => {
              setReplace(e.target.checked);
            }}
          />{' '}
          Also rewrite existing drafts that are not approved
        </label>
      </div>
      <dl className="tally">
        <div className="tally__item">
          <dt>Recipients this run</dt>
          <dd>{n(count)}</dd>
        </div>
        <div className="tally__item">
          <dt>Messages</dt>
          <dd>{n(count)}</dd>
        </div>
        <div className="tally__item">
          <dt>Still needed after</dt>
          <dd>{n(Math.max(0, (p?.remaining ?? 0) - count))}</dd>
        </div>
        {chosen && chosen.balance !== null ? (
          <div className="tally__item">
            <dt>Credits available</dt>
            <dd>{n(chosen.balance)}</dd>
          </div>
        ) : null}
      </dl>
      <p className="faint">
        Up to {n(p?.limit ?? 25)} per run. {p?.existing ? `${plural(p.existing, 'existing draft')} kept. ` : ''}
        {p?.approvedKept ? `${plural(p.approvedKept, 'approved draft')} never rewritten. ` : ''}
        {step !== 'initial' ? 'Follow-ups are written for people who already have an initial draft. ' : ''}
        Every draft needs approval; nothing is sent.
      </p>
      {p?.reason && !unavailable ? <p className="notice notice--warn">{p.reason}</p> : null}
      <div className="actions">
        <button
          type="button"
          className="btn btn--primary"
          disabled={!canEdit || !p?.available || count === 0 || !chosen || (pr !== undefined && pr.pending > 0)}
          onClick={() => {
            setPayer(chosen?.payer ?? '');
            setConfirm(true);
          }}
        >
          {replace ? `Generate ${plural(count, 'draft')}` : `Generate missing drafts (${n(count)})`}
        </button>
      </div>
      <ConfirmDialog
        open={confirm}
        title="Generate drafts with AI"
        confirmLabel={`Generate ${plural(count, 'draft')}`}
        tone="primary"
        busy={start.isPending}
        confirmDisabled={!chosen || count === 0}
        error={start.error ? errorText(start.error) : null}
        onConfirm={() => {
          start.mutate();
        }}
        onClose={() => {
          setConfirm(false);
        }}
      >
        <div className="stack stack--tight">
          <p>
            Write the {STEP_LABELS[step].toLowerCase()} for {plural(count, 'person', 'people')}, each from their own
            lead fields, approved research and your structure.
          </p>
          {available.length > 1 ? (
            <div className="field">
              <label htmlFor="ai-payer">Who pays</label>
              <select
                id="ai-payer"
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
            </div>
          ) : null}
          {chosen ? (
            <>
              <p className="payer-cost">
                <strong>Expected use:</strong>{' '}
                {chosen.units > 0
                  ? `${plural(count * chosen.units, 'unit')} from ${chosen.label.toLowerCase()} (${String(chosen.balance ?? 0)} left). A failed or empty draft uses none.`
                  : chosen.costText}
              </p>
              <p className="payer-cost">
                <strong>What leaves ColdOutbox:</strong> {chosen.dataText}
              </p>
            </>
          ) : null}
          <p className="faint">Existing drafts you did not choose to rewrite are kept. Nothing is approved or sent.</p>
        </div>
      </ConfirmDialog>
    </div>
  );
}
