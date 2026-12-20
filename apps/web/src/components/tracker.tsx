import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type ReactNode } from 'react';
import type {
  BulkActionInput,
  LeadDetail,
  LeadFacetsView,
  LeadQueryInput,
  LeadSettings,
  SelectionInput,
} from '@coldoutbox/contracts';
import {
  FIELD_LABELS,
  LEAD_TEXT_FIELDS,
  PRIORITY_LABELS,
  PRIOR_STATE_LABELS,
  SUPPLIER_CLASS_LABELS,
  type LeadTextField,
  type PriorState,
  type SupplierClass,
} from '@coldoutbox/core';
import {
  ApiError,
  applyBulk,
  createLead,
  exportLeads,
  getLeadSettings,
  previewBulk,
  saveView,
  updateLead,
} from '../api.ts';
import { workspaceKey } from './AppShell.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { FieldError, RequiredLabel, isFilled, requiredInputProps } from './fields.tsx';
import { ErrorNotice, errorText } from './common.tsx';
import { agree, n, plural } from './leads.tsx';

export const settingsKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'lead-settings'] as const;

export function useLeadSettings(workspaceId: string) {
  return useQuery({
    queryKey: settingsKey(workspaceId),
    queryFn: () => getLeadSettings(workspaceId),
    staleTime: 10_000,
  });
}

// ---------------------------------------------------------------------------
// Bulk changes: choose an action, see the server's count, then confirm it
// ---------------------------------------------------------------------------

type ActionKind = BulkActionInput['type'] | 'export';

const ACTION_LABELS: Record<ActionKind, string> = {
  set_stage: 'Set stage',
  set_priority: 'Set priority',
  add_tag: 'Add a tag',
  remove_tag: 'Remove a tag',
  add_to_list: 'Add to a list',
  remove_from_list: 'Remove from a list',
  archive: 'Archive',
  restore: 'Restore from archive',
  do_not_contact: 'Do not contact',
  export: 'Export as CSV',
};

function describeAction(
  action: BulkActionInput,
  settings: LeadSettings | undefined,
  facets: LeadFacetsView | undefined,
): string {
  const stage = (id: string | null) =>
    id ? (settings?.stages.find((s) => s.id === id)?.name ?? 'a stage') : 'no stage';
  const list = (id: string) => settings?.lists.find((l) => l.id === id)?.name ?? 'a list';
  const tag = (id: string) => facets?.tags.find((t) => t.id === id)?.name ?? 'a tag';
  switch (action.type) {
    case 'set_stage':
      return `set the stage to “${stage(action.stageId)}”`;
    case 'set_priority':
      return `set the priority to ${PRIORITY_LABELS[action.priority as 0 | 1 | 2 | 3]}`;
    case 'add_tag':
      return `add the tag “${action.tag}”`;
    case 'remove_tag':
      return `remove the tag “${tag(action.tagId)}”`;
    case 'add_to_list':
      return `add them to “${list(action.listId)}”`;
    case 'remove_from_list':
      return `remove them from “${list(action.listId)}”`;
    case 'archive':
      return 'archive them. Archived leads leave lists and counts until restored';
    case 'restore':
      return 'restore them from the archive. Do-not-contact entries stay as they are';
    case 'do_not_contact':
      return 'put every address on the do-not-contact list. Only an owner can withdraw a manual entry, one at a time';
  }
}

export interface BulkBarProps {
  workspaceId: string;
  permissions: readonly string[];
  selected: Set<string>;
  setSelected: (next: Set<string>) => void;
  allMatching: boolean;
  setAllMatching: (all: boolean) => void;
  query: LeadQueryInput;
  filter: LeadQueryInput;
  total: number;
  pageIds: string[];
  settings: LeadSettings | undefined;
  facets: LeadFacetsView | undefined;
  onDone: (message: string) => void;
}

export function BulkBar(props: BulkBarProps) {
  const { workspaceId, permissions, selected, allMatching, total, settings, facets } = props;
  const [kind, setKind] = useState<ActionKind | ''>('');
  const [stageId, setStageId] = useState('');
  const [priority, setPriority] = useState('3');
  const [tag, setTag] = useState('');
  const [tagId, setTagId] = useState('');
  const [listId, setListId] = useState('');
  const [reviewing, setReviewing] = useState<{ action: BulkActionInput; selection: SelectionInput } | null>(null);
  const selectId = useId();
  const valueId = useId();
  const count = allMatching ? total : selected.size;
  const selection: SelectionInput = allMatching
    ? { kind: 'filter', filter: props.filter }
    : { kind: 'ids', ids: [...selected] };
  const exporting = useMutation({ mutationFn: () => exportLeads(workspaceId, selection) });
  if (count === 0) return null;
  const canEdit = permissions.includes('leads.edit');
  const canSuppress = permissions.includes('leads.suppress');
  const canExport = permissions.includes('leads.export');

  const kinds: ActionKind[] = [
    ...(canEdit
      ? ([
          'set_stage',
          'set_priority',
          'add_tag',
          'remove_tag',
          'add_to_list',
          'remove_from_list',
          'archive',
          'restore',
        ] as const)
      : []),
    ...(canSuppress ? (['do_not_contact'] as const) : []),
    ...(canExport ? (['export'] as const) : []),
  ];

  const action = ((): BulkActionInput | null => {
    switch (kind) {
      case 'set_stage':
        return { type: 'set_stage', stageId: stageId || null };
      case 'set_priority':
        return { type: 'set_priority', priority: Number(priority) };
      case 'add_tag':
        return tag.trim() ? { type: 'add_tag', tag: tag.trim() } : null;
      case 'remove_tag':
        return tagId ? { type: 'remove_tag', tagId } : null;
      case 'add_to_list':
        return listId ? { type: 'add_to_list', listId } : null;
      case 'remove_from_list':
        return listId ? { type: 'remove_from_list', listId } : null;
      case 'archive':
      case 'restore':
      case 'do_not_contact':
        return { type: kind };
      default:
        return null;
    }
  })();

  const allOnPageSelected = props.pageIds.length > 0 && props.pageIds.every((id) => selected.has(id));
  return (
    <div className="bulkbar" role="region" aria-label="Selected leads">
      <p className="bulkbar__count">
        <strong>{n(count)}</strong> {count === 1 ? 'lead' : 'leads'} selected
        {allMatching ? ' (every lead matching these filters)' : ''}
      </p>
      {!allMatching && allOnPageSelected && total > selected.size ? (
        <button
          type="button"
          className="link"
          onClick={() => {
            props.setAllMatching(true);
          }}
        >
          Select all {n(total)} matching
        </button>
      ) : null}
      <button
        type="button"
        className="link"
        onClick={() => {
          props.setSelected(new Set());
          props.setAllMatching(false);
        }}
      >
        Clear selection
      </button>
      <div className="bulkbar__action">
        <label htmlFor={selectId} className="visually-hidden">
          Action for the selected leads
        </label>
        <select
          id={selectId}
          className="select select--compact"
          value={kind}
          onChange={(e) => {
            setKind(e.target.value as ActionKind | '');
          }}
        >
          <option value="">Choose an action…</option>
          {kinds.map((k) => (
            <option key={k} value={k}>
              {ACTION_LABELS[k]}
            </option>
          ))}
        </select>
        {kind === 'set_stage' ? (
          <select
            aria-label="Stage for the selected leads"
            id={valueId}
            className="select select--compact"
            value={stageId}
            onChange={(e) => {
              setStageId(e.target.value);
            }}
          >
            <option value="">No stage</option>
            {settings?.stages.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        ) : kind === 'set_priority' ? (
          <select
            aria-label="Priority for the selected leads"
            className="select select--compact"
            value={priority}
            onChange={(e) => {
              setPriority(e.target.value);
            }}
          >
            {([3, 2, 1, 0] as const).map((p) => (
              <option key={p} value={p}>
                {PRIORITY_LABELS[p]}
              </option>
            ))}
          </select>
        ) : kind === 'add_tag' ? (
          <input
            aria-label="Tag to add to the selected leads"
            className="input input--compact"
            value={tag}
            maxLength={50}
            onChange={(e) => {
              setTag(e.target.value);
            }}
            placeholder="Tag name"
          />
        ) : kind === 'remove_tag' ? (
          <select
            aria-label="Tag to remove from the selected leads"
            className="select select--compact"
            value={tagId}
            onChange={(e) => {
              setTagId(e.target.value);
            }}
          >
            <option value="">Choose a tag…</option>
            {facets?.tags.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        ) : kind === 'add_to_list' || kind === 'remove_from_list' ? (
          <select
            aria-label="List for the selected leads"
            className="select select--compact"
            value={listId}
            onChange={(e) => {
              setListId(e.target.value);
            }}
          >
            <option value="">Choose a list…</option>
            {settings?.lists.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
        ) : null}
        {kind === 'export' ? (
          <button
            type="button"
            className="btn btn--primary btn--small"
            disabled={exporting.isPending}
            onClick={() => {
              exporting.mutate();
            }}
          >
            {exporting.isPending ? 'Preparing…' : `Download ${plural(count, 'lead')}`}
          </button>
        ) : (
          <button
            type="button"
            className="btn btn--primary btn--small"
            disabled={!action}
            onClick={() => {
              if (action) setReviewing({ action, selection });
            }}
          >
            Review change
          </button>
        )}
      </div>
      {exporting.isError ? <ErrorNotice error={exporting.error} /> : null}
      {reviewing ? (
        <BulkReview
          workspaceId={workspaceId}
          action={reviewing.action}
          selection={reviewing.selection}
          settings={settings}
          facets={facets}
          onClose={() => {
            setReviewing(null);
          }}
          onDone={(message) => {
            setReviewing(null);
            setKind('');
            props.setSelected(new Set());
            props.setAllMatching(false);
            props.onDone(message);
          }}
        />
      ) : null}
    </div>
  );
}

function BulkReview({
  workspaceId,
  action,
  selection,
  settings,
  facets,
  onClose,
  onDone,
}: {
  workspaceId: string;
  action: BulkActionInput;
  selection: SelectionInput;
  settings: LeadSettings | undefined;
  facets: LeadFacetsView | undefined;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const preview = useQuery({
    queryKey: ['bulk-preview', workspaceId, action, selection],
    queryFn: () => previewBulk(workspaceId, selection, action),
    gcTime: 0,
  });
  const apply = useMutation({
    mutationFn: () =>
      applyBulk(workspaceId, selection, action, preview.data?.matched ?? 0, preview.data?.selectionKey ?? ''),
    onSuccess: (result) => {
      onDone(
        result.willChange === 0
          ? `Nothing changed: ${result.matched === 1 ? 'the lead already matches' : `all ${n(result.matched)} leads already match`}.`
          : `Done: ${plural(result.willChange, 'lead')} changed${result.unchanged > 0 ? `, ${n(result.unchanged)} already matched` : ''}.`,
      );
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === 'selection_changed') void preview.refetch();
    },
  });
  const p = preview.data;
  return (
    <ConfirmDialog
      open
      title="Review the change"
      confirmLabel={p ? `Apply to ${plural(p.matched, 'lead')}` : 'Apply'}
      tone={action.type === 'do_not_contact' || action.type === 'archive' ? 'danger' : 'primary'}
      busy={apply.isPending}
      confirmDisabled={preview.isPending || !p || p.matched === 0}
      error={apply.isError ? errorText(apply.error) : null}
      onConfirm={() => {
        apply.mutate();
      }}
      onClose={onClose}
    >
      {preview.isPending ? (
        <p role="status">Counting the leads this would change…</p>
      ) : preview.isError ? (
        <ErrorNotice error={preview.error} onRetry={() => void preview.refetch()} />
      ) : p ? (
        <p role="status">
          This will {describeAction(action, settings, facets)} for <strong>{plural(p.matched, 'lead')}</strong>.{' '}
          {p.unchanged > 0
            ? `${plural(p.unchanged, 'lead')} already ${agree(p.unchanged, 'matches', 'match')}, so ${plural(p.willChange, 'lead')} ${agree(p.willChange, 'changes', 'change')}.`
            : ''}
          {p.matched === 0 ? 'Nothing is selected any more.' : ''}
        </p>
      ) : null}
    </ConfirmDialog>
  );
}

// ---------------------------------------------------------------------------
// More filters
// ---------------------------------------------------------------------------

type Update = (change: Record<string, string | null>) => void;

export function FilterPanel({
  params,
  update,
  toggle,
  settings,
}: {
  params: URLSearchParams;
  update: Update;
  toggle: (key: string, value: string) => void;
  settings: LeadSettings | undefined;
}) {
  const values = (key: string) => new Set((params.get(key) ?? '').split(',').filter(Boolean));
  const text = (key: 'title' | 'company' | 'location', label: string) => (
    <TextFilter
      key={`${key}-${params.get(key) ?? ''}`}
      label={label}
      value={params.get(key) ?? ''}
      onCommit={(v) => {
        update({ [key]: v || null });
      }}
    />
  );
  const checks = (key: string, options: [string, string][]) => (
    <div className="filter-checks">
      {options.map(([value, label]) => (
        <label key={value} className="check">
          <input
            type="checkbox"
            checked={values(key).has(value)}
            onChange={() => {
              toggle(key, value);
            }}
          />
          {label}
        </label>
      ))}
    </div>
  );
  return (
    <details className="menu menu--wide">
      <summary className="btn btn--secondary btn--small">More filters</summary>
      <div className="menu__panel filter-panel">
        {text('title', 'Job title contains')}
        {text('company', 'Company or domain contains')}
        {text('location', 'Location contains')}
        <fieldset className="filter-group">
          <legend>Stage</legend>
          {checks('stage', [
            ['none', 'No stage'],
            ...(settings?.stages.map((s) => [s.id, s.name] as [string, string]) ?? []),
          ])}
        </fieldset>
        {settings && settings.lists.length > 0 ? (
          <fieldset className="filter-group">
            <legend>List</legend>
            {checks(
              'list',
              settings.lists.map((l) => [l.id, l.name] as [string, string]),
            )}
          </fieldset>
        ) : null}
        <fieldset className="filter-group">
          <legend>Priority</legend>
          {checks(
            'priority',
            ([3, 2, 1, 0] as const).map((p) => [String(p), PRIORITY_LABELS[p]] as [string, string]),
          )}
        </fieldset>
        <fieldset className="filter-group">
          <legend>Supplier result</legend>
          {checks(
            'supplier',
            (Object.keys(SUPPLIER_CLASS_LABELS) as SupplierClass[]).map(
              (s) => [s, SUPPLIER_CLASS_LABELS[s]] as [string, string],
            ),
          )}
        </fieldset>
        <fieldset className="filter-group">
          <legend>Outreach before import</legend>
          {checks(
            'prior',
            (Object.keys(PRIOR_STATE_LABELS) as PriorState[]).map(
              (s) => [s, PRIOR_STATE_LABELS[s]] as [string, string],
            ),
          )}
        </fieldset>
      </div>
    </details>
  );
}

function TextFilter({ label, value, onCommit }: { label: string; value: string; onCommit: (v: string) => void }) {
  const id = useId();
  const [draft, setDraft] = useState(value);
  return (
    <form
      className="field"
      onSubmit={(e) => {
        e.preventDefault();
        onCommit(draft.trim());
      }}
    >
      <label htmlFor={id}>{label}</label>
      <span className="filter-text">
        <input
          id={id}
          className="input input--compact"
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
          }}
          maxLength={200}
        />
        <button type="submit" className="btn btn--secondary btn--small">
          Apply
        </button>
      </span>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Add a lead, save a view, export the current filter
// ---------------------------------------------------------------------------

export function AddLeadButton({ workspaceId, onAdded }: { workspaceId: string; onAdded: (leadId: string) => void }) {
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [first, setFirst] = useState('');
  const [last, setLast] = useState('');
  const [company, setCompany] = useState('');
  const [title, setTitle] = useState('');
  const [touched, setTouched] = useState(false);
  const ids = { email: useId(), first: useId(), last: useId(), company: useId(), title: useId(), form: useId() };
  const emailMissing = touched && !isFilled(email);
  const add = useMutation({
    mutationFn: () =>
      createLead(workspaceId, {
        email,
        fields: { firstName: first || null, lastName: last || null, company: company || null, title: title || null },
      }),
    onSuccess: (lead) => {
      setOpen(false);
      setEmail('');
      setFirst('');
      setLast('');
      setCompany('');
      setTitle('');
      setTouched(false);
      onAdded(lead.id);
    },
  });
  return (
    <>
      <button
        type="button"
        className="btn btn--secondary"
        onClick={() => {
          setOpen(true);
        }}
      >
        Add a lead
      </button>
      <ConfirmDialog
        open={open}
        title="Add a lead"
        confirmLabel="Add lead"
        tone="primary"
        formId={ids.form}
        busy={add.isPending}
        confirmDisabled={!isFilled(email)}
        error={add.isError ? errorText(add.error) : null}
        onConfirm={() => {
          add.mutate();
        }}
        onClose={() => {
          setOpen(false);
          setTouched(false);
          add.reset();
        }}
      >
        <form
          id={ids.form}
          className="form-grid"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            setTouched(true);
            if (isFilled(email)) add.mutate();
          }}
        >
          <div className="field field--wide">
            <RequiredLabel htmlFor={ids.email}>Email address</RequiredLabel>
            <input
              id={ids.email}
              className="input"
              type="email"
              autoComplete="off"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
              }}
              onBlur={() => {
                setTouched(true);
              }}
              {...requiredInputProps({ invalid: emailMissing, errorId: `${ids.email}-error` })}
            />
            <FieldError
              id={`${ids.email}-error`}
              message={emailMissing ? 'Enter the email address of the lead.' : null}
            />
          </div>
          <div className="field">
            <label htmlFor={ids.first}>First name</label>
            <input
              id={ids.first}
              className="input"
              value={first}
              onChange={(e) => {
                setFirst(e.target.value);
              }}
            />
          </div>
          <div className="field">
            <label htmlFor={ids.last}>Last name</label>
            <input
              id={ids.last}
              className="input"
              value={last}
              onChange={(e) => {
                setLast(e.target.value);
              }}
            />
          </div>
          <div className="field">
            <label htmlFor={ids.company}>Company</label>
            <input
              id={ids.company}
              className="input"
              value={company}
              onChange={(e) => {
                setCompany(e.target.value);
              }}
            />
          </div>
          <div className="field">
            <label htmlFor={ids.title}>Job title</label>
            <input
              id={ids.title}
              className="input"
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
              }}
            />
          </div>
        </form>
        <p className="field__hint">The source record says “Added by hand”. Adding a lead never schedules email.</p>
      </ConfirmDialog>
    </>
  );
}

export function SaveViewButton({
  workspaceId,
  query,
  onSaved,
}: {
  workspaceId: string;
  query: LeadQueryInput;
  onSaved: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [touched, setTouched] = useState(false);
  const id = useId();
  const formId = useId();
  const missing = touched && !isFilled(name);
  const save = useMutation({
    mutationFn: () => saveView(workspaceId, name, query),
    onSuccess: () => {
      setOpen(false);
      setName('');
      setTouched(false);
      onSaved();
    },
  });
  return (
    <>
      <button
        type="button"
        className="btn btn--secondary btn--small"
        onClick={() => {
          setOpen(true);
        }}
      >
        Save view
      </button>
      <ConfirmDialog
        open={open}
        title="Save these filters as a view"
        confirmLabel="Save view"
        tone="primary"
        formId={formId}
        busy={save.isPending}
        confirmDisabled={!isFilled(name)}
        error={save.isError ? errorText(save.error) : null}
        onConfirm={() => {
          save.mutate();
        }}
        onClose={() => {
          setOpen(false);
          setTouched(false);
          save.reset();
        }}
      >
        <form
          id={formId}
          className="field"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            setTouched(true);
            if (isFilled(name)) save.mutate();
          }}
        >
          <RequiredLabel htmlFor={id}>View name</RequiredLabel>
          <input
            id={id}
            className="input"
            value={name}
            maxLength={60}
            onChange={(e) => {
              setName(e.target.value);
            }}
            onBlur={() => {
              setTouched(true);
            }}
            {...requiredInputProps({ invalid: missing, errorId: `${id}-error`, hintId: `${id}-hint` })}
          />
          <p id={`${id}-hint`} className="field__hint">
            A saved view stores these filters for everyone in the workspace. Saving with an existing name replaces it.
          </p>
          <FieldError id={`${id}-error`} message={missing ? 'Enter a name for the view.' : null} />
        </form>
      </ConfirmDialog>
    </>
  );
}

export function ExportButton({
  workspaceId,
  filter,
  total,
}: {
  workspaceId: string;
  filter: LeadQueryInput;
  total: number;
}) {
  const exporting = useMutation({ mutationFn: () => exportLeads(workspaceId, { kind: 'filter', filter }) });
  return (
    <>
      <button
        type="button"
        className="btn btn--secondary"
        disabled={exporting.isPending || total === 0}
        onClick={() => {
          exporting.mutate();
        }}
      >
        {exporting.isPending ? 'Preparing…' : `Export ${plural(total, 'lead')}`}
      </button>
      {exporting.isError ? <ErrorNotice error={exporting.error} /> : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// Editing one lead in the side panel
// ---------------------------------------------------------------------------

const MULTILINE: ReadonlySet<LeadTextField> = new Set(['notes']);

export function LeadEditor({
  lead,
  workspaceId,
  settings,
  onSaved,
}: {
  lead: LeadDetail;
  workspaceId: string;
  settings: LeadSettings | undefined;
  onSaved: (next: LeadDetail) => void;
}) {
  const client = useQueryClient();
  const textOf = (l: LeadDetail) =>
    Object.fromEntries(LEAD_TEXT_FIELDS.map((f) => [f, l.fields[f] ?? ''])) as Record<LeadTextField, string>;
  // The form keeps its own copy and the version it was loaded from, so saving does not remount it
  // (focus and the "Saved." message stay) and a change by someone else is refused, not overwritten.
  const [version, setVersion] = useState(lead.version);
  const [fields, setFields] = useState<Record<LeadTextField, string>>(() => textOf(lead));
  const [priority, setPriority] = useState(String(lead.priority));
  const [stageId, setStageId] = useState(lead.stageId ?? '');
  const [tags, setTags] = useState(lead.tags.map((t) => t.name).join(', '));
  const [custom, setCustom] = useState<[string, string][]>(Object.entries(lead.customFields));
  const [saved, setSaved] = useState('');
  const baseId = useId();
  const loadFrom = (l: LeadDetail) => {
    setVersion(l.version);
    setFields(textOf(l));
    setPriority(String(l.priority));
    setStageId(l.stageId ?? '');
    setTags(l.tags.map((t) => t.name).join(', '));
    setCustom(Object.entries(l.customFields));
  };
  const save = useMutation({
    mutationFn: () =>
      updateLead(workspaceId, lead.id, {
        version,
        fields: Object.fromEntries(LEAD_TEXT_FIELDS.map((f) => [f, fields[f].trim() === '' ? null : fields[f]])),
        priority: Number(priority),
        stageId: stageId || null,
        tags: tags
          .split(/[,;]/)
          .map((t) => t.trim())
          .filter(Boolean),
        customFields: Object.fromEntries(custom.filter(([k, v]) => k.trim() !== '' && v.trim() !== '')),
      }),
    onSuccess: (next) => {
      loadFrom(next);
      setSaved('Saved.');
      onSaved(next);
    },
  });
  const stale = save.error instanceof ApiError && save.error.code === 'lead_changed';
  const section = (title: string, children: ReactNode) => (
    <fieldset className="editor__group">
      <legend>{title}</legend>
      {children}
    </fieldset>
  );
  const input = (f: LeadTextField) => {
    const id = `${baseId}-${f}`;
    return (
      <div key={f} className={MULTILINE.has(f) ? 'field field--wide' : 'field'}>
        <label htmlFor={id}>{FIELD_LABELS[f]}</label>
        {MULTILINE.has(f) ? (
          <textarea
            id={id}
            className="input textarea"
            rows={4}
            value={fields[f]}
            onChange={(e) => {
              setFields({ ...fields, [f]: e.target.value });
            }}
          />
        ) : (
          <input
            id={id}
            className="input"
            value={fields[f]}
            onChange={(e) => {
              setFields({ ...fields, [f]: e.target.value });
            }}
          />
        )}
      </div>
    );
  };
  return (
    <form
      className="editor"
      aria-label="Edit lead"
      onSubmit={(e) => {
        e.preventDefault();
        setSaved('');
        save.mutate();
      }}
    >
      {section(
        'Pipeline',
        <div className="form-grid">
          <div className="field">
            <label htmlFor={`${baseId}-stage`}>Stage</label>
            <select
              id={`${baseId}-stage`}
              className="select select--field"
              value={stageId}
              onChange={(e) => {
                setStageId(e.target.value);
              }}
            >
              <option value="">No stage</option>
              {settings?.stages.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={`${baseId}-priority`}>Priority</label>
            <select
              id={`${baseId}-priority`}
              className="select select--field"
              value={priority}
              onChange={(e) => {
                setPriority(e.target.value);
              }}
            >
              {([3, 2, 1, 0] as const).map((p) => (
                <option key={p} value={p}>
                  {PRIORITY_LABELS[p]}
                </option>
              ))}
            </select>
          </div>
          <div className="field field--wide">
            <label htmlFor={`${baseId}-tags`}>Tags</label>
            <input
              id={`${baseId}-tags`}
              className="input"
              value={tags}
              onChange={(e) => {
                setTags(e.target.value);
              }}
              aria-describedby={`${baseId}-tags-hint`}
            />
            <p id={`${baseId}-tags-hint`} className="field__hint">
              Separate tags with commas. Stage and tags never change whether a lead may be contacted.
            </p>
          </div>
        </div>,
      )}
      {section(
        'Person',
        <div className="form-grid">
          {(['firstName', 'lastName', 'fullName', 'title', 'linkedinUrl', 'phone'] as const).map(input)}
        </div>,
      )}
      {section(
        'Company and place',
        <div className="form-grid">
          {(
            [
              'company',
              'companyDomain',
              'website',
              'industry',
              'companySize',
              'city',
              'region',
              'country',
              'location',
            ] as const
          ).map(input)}
        </div>,
      )}
      {section('Notes and category', <div className="form-grid">{(['category', 'notes'] as const).map(input)}</div>)}
      {section(
        'Custom fields',
        <div className="custom-fields">
          {custom.map(([k, v], i) => (
            <div key={i} className="custom-fields__row">
              <input
                aria-label={`Custom field ${String(i + 1)} name`}
                className="input"
                value={k}
                maxLength={60}
                onChange={(e) => {
                  setCustom(custom.map((c, j) => (j === i ? [e.target.value, c[1]] : c)));
                }}
              />
              <input
                aria-label={`Custom field ${String(i + 1)} value`}
                className="input"
                value={v}
                onChange={(e) => {
                  setCustom(custom.map((c, j) => (j === i ? [c[0], e.target.value] : c)));
                }}
              />
              <button
                type="button"
                className="btn btn--secondary btn--small"
                aria-label={`Remove custom field ${String(i + 1)}${k ? ` (${k})` : ''}`}
                onClick={() => {
                  setCustom(custom.filter((_, j) => j !== i));
                }}
              >
                Remove
              </button>
            </div>
          ))}
          <button
            type="button"
            className="link"
            onClick={() => {
              setCustom([...custom, ['', '']]);
            }}
          >
            Add a custom field
          </button>
        </div>,
      )}
      <p className="field__hint">
        The address is this lead’s identity and cannot be edited. To correct it, add the right address as a new lead and
        archive this one.
      </p>
      <div className="actions">
        <button type="submit" className="btn btn--primary" disabled={save.isPending}>
          {save.isPending ? 'Saving…' : 'Save changes'}
        </button>
        <span role="status" className="faint">
          {saved}
        </span>
      </div>
      {stale ? (
        <div className="notice notice--warn" role="alert">
          <p>Someone changed this lead while you were editing. Your changes were not saved.</p>
          <button
            type="button"
            className="btn btn--secondary btn--small"
            onClick={() => {
              const key = [...workspaceKey(workspaceId), 'lead', lead.id];
              void client.refetchQueries({ queryKey: key }).then(() => {
                const latest = client.getQueryData<LeadDetail>(key);
                if (latest) loadFrom(latest);
                save.reset();
              });
            }}
          >
            Load the latest version
          </button>
        </div>
      ) : save.isError ? (
        <ErrorNotice error={save.error} />
      ) : null}
    </form>
  );
}
