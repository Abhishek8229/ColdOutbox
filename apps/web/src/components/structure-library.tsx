import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import type { StructureView } from '@coldoutbox/contracts';
import {
  STRUCTURE_CATEGORIES,
  STRUCTURE_CATEGORY_LABELS,
  STRUCTURE_LIMITS,
  adaptStructure,
  countWebsitePlaceholders,
  websiteLinkSentence,
  type CampaignStructure,
  type EmailStructure,
  type StructureCategory,
} from '@coldoutbox/core';
import { createStructure, deleteStructure, getStructures, updateStructureById } from '../api.ts';
import { ErrorNotice, SkeletonRows, errorText } from './common.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { InlineIssues } from './draft-problems.tsx';
import { CopyIcon, EditIcon, EyeIcon, PlusIcon, TrashIcon } from './icons.ts';

/**
 * The email structure library (final revamp, round 2): predefined structures
 * per outreach category, the workspace's own saved ones, and a campaign copy.
 * Using a structure copies it into the campaign, so editing it there never
 * changes the library or another campaign.
 */

export const structuresKey = (workspaceId: string) => ['workspace', workspaceId, 'structures'] as const;

const BLANK = (category: StructureCategory): EmailStructure => ({
  name: '',
  category,
  description: '',
  subject: '',
  body: '',
  signature: '',
  followUps: [
    { subject: '', body: '' },
    { subject: '', body: '' },
  ],
});

const plainOf = (s: StructureView | EmailStructure): EmailStructure => ({
  name: s.name,
  category: s.category,
  description: s.description,
  subject: s.subject,
  body: s.body,
  signature: s.signature,
  followUps: [0, 1].map((i) => s.followUps[i] ?? { subject: '', body: '' }),
});

/** Highlight [[writing notes]] and {{placeholders}} in a preview. Plain text only; nothing is rendered as HTML. */
export function MarkedText({ text }: { text: string }) {
  const parts = text.split(/(\[\[[^[\]\n]+\]\]|\{\{[^{}]+\}\})/g);
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith('[[') ? (
          <mark key={i} className="mark-note">
            {p}
          </mark>
        ) : p.startsWith('{{') ? (
          <mark key={i} className="mark-field">
            {p}
          </mark>
        ) : (
          <span key={i}>{p}</span>
        ),
      )}
    </>
  );
}

export function StructurePreview({ s, followUps }: { s: EmailStructure; followUps: number }) {
  return (
    <div className="structure-preview">
      <p className="structure-preview__label">Initial email</p>
      <p className="structure-preview__subject">
        <MarkedText text={s.subject || 'No subject yet'} />
      </p>
      <pre className="structure-preview__body">
        <MarkedText text={s.body || 'No body yet'} />
      </pre>
      {s.followUps.slice(0, followUps).map((f, i) =>
        f.body.trim() ? (
          <div key={i}>
            <p className="structure-preview__label">Follow-up {i + 1}</p>
            {f.subject.trim() ? <p className="structure-preview__subject">{f.subject}</p> : null}
            <pre className="structure-preview__body">
              <MarkedText text={f.body} />
            </pre>
          </div>
        ) : null,
      )}
      {s.signature.trim() ? (
        <>
          <p className="structure-preview__label">Signature</p>
          <pre className="structure-preview__body">
            <MarkedText text={s.signature} />
          </pre>
        </>
      ) : null}
      <p className="faint structure-preview__legend">
        <mark className="mark-field">{'{{field}}'}</mark> filled from each lead ·{' '}
        <mark className="mark-note">[[note]]</mark> replace with your own words
      </p>
    </div>
  );
}

/** Edit a structure: the campaign's copy, or a saved one. */
export function StructureEditor({
  open,
  title,
  initial,
  followUps,
  confirmLabel,
  offerSave,
  busy = false,
  error = null,
  onSave,
  onClose,
}: {
  open: boolean;
  title: string;
  initial: EmailStructure;
  followUps: number;
  confirmLabel: string;
  /** Offer "also save to my structures". */
  offerSave: boolean;
  busy?: boolean;
  error?: string | null;
  onSave: (s: EmailStructure, alsoSave: boolean) => void;
  onClose: () => void;
}) {
  // Callers mount the editor only while it is open, so it always starts from initial.
  const [s, setS] = useState<EmailStructure>(() => plainOf(initial));
  const [alsoSave, setAlsoSave] = useState(false);
  const ids = { name: useId(), cat: useId(), subject: useId(), body: useId(), sig: useId(), desc: useId() };
  const setFollow = (i: number, key: 'subject' | 'body', v: string) => {
    setS((cur) => ({
      ...cur,
      followUps: [0, 1].map((k) =>
        k === i
          ? { ...(cur.followUps[k] ?? { subject: '', body: '' }), [key]: v }
          : (cur.followUps[k] ?? { subject: '', body: '' }),
      ),
    }));
  };
  const named = s.name.trim().length > 0;
  return (
    <ConfirmDialog
      open={open}
      title={title}
      confirmLabel={confirmLabel}
      tone="primary"
      wide
      busy={busy}
      error={error}
      confirmDisabled={(offerSave && alsoSave && !named) || (!offerSave && !named)}
      onConfirm={() => {
        onSave(s, alsoSave);
      }}
      onClose={onClose}
    >
      <div className="structure-editor">
        <div className="structure-editor__row">
          <div className="field">
            <label htmlFor={ids.name}>Name</label>
            <input
              id={ids.name}
              className="input"
              value={s.name}
              maxLength={STRUCTURE_LIMITS.name}
              placeholder="For example: Project-led introduction"
              onChange={(e) => {
                setS({ ...s, name: e.target.value });
              }}
            />
          </div>
          <div className="field">
            <label htmlFor={ids.cat}>Outreach type</label>
            <select
              id={ids.cat}
              className="select"
              value={s.category}
              onChange={(e) => {
                setS({ ...s, category: e.target.value as StructureCategory });
              }}
            >
              {STRUCTURE_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {STRUCTURE_CATEGORY_LABELS[c]}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="field">
          <label htmlFor={ids.desc}>Short description</label>
          <input
            id={ids.desc}
            className="input"
            value={s.description}
            maxLength={STRUCTURE_LIMITS.description}
            onChange={(e) => {
              setS({ ...s, description: e.target.value });
            }}
          />
        </div>
        <div className="field">
          <label htmlFor={ids.subject}>Subject or subject guidance</label>
          <input
            id={ids.subject}
            className="input"
            value={s.subject}
            maxLength={STRUCTURE_LIMITS.subject}
            onChange={(e) => {
              setS({ ...s, subject: e.target.value });
            }}
          />
          <InlineIssues id={`${ids.subject}-issues`} step="initial" field="subject" value={s.subject} allowNotes />
        </div>
        <div className="field">
          <label htmlFor={ids.body}>Initial email</label>
          <textarea
            id={ids.body}
            className="textarea textarea--mail"
            rows={9}
            value={s.body}
            maxLength={STRUCTURE_LIMITS.body}
            onChange={(e) => {
              setS({ ...s, body: e.target.value });
            }}
          />
          <InlineIssues id={`${ids.body}-issues`} step="initial" field="body" value={s.body} allowNotes />
          <p className="field__hint">
            Use {'{{first_name|there}}'} style fields for lead details and [[notes]] for parts you or an AI fill in. A
            note left in a draft blocks its approval.
          </p>
        </div>
        {[0, 1].slice(0, Math.max(0, followUps)).map((i) => (
          <div key={i} className="structure-editor__follow">
            <div className="field">
              <label htmlFor={`${ids.body}-f${String(i)}s`}>Follow-up {i + 1} subject</label>
              <input
                id={`${ids.body}-f${String(i)}s`}
                className="input"
                value={s.followUps[i]?.subject ?? ''}
                maxLength={STRUCTURE_LIMITS.subject}
                placeholder="Leave empty to reply in the same thread"
                onChange={(e) => {
                  setFollow(i, 'subject', e.target.value);
                }}
              />
            </div>
            <div className="field">
              <label htmlFor={`${ids.body}-f${String(i)}b`}>Follow-up {i + 1}</label>
              <textarea
                id={`${ids.body}-f${String(i)}b`}
                className="textarea textarea--mail"
                rows={4}
                value={s.followUps[i]?.body ?? ''}
                maxLength={STRUCTURE_LIMITS.body}
                onChange={(e) => {
                  setFollow(i, 'body', e.target.value);
                }}
              />
            </div>
          </div>
        ))}
        <div className="field">
          <label htmlFor={ids.sig}>Signature</label>
          <textarea
            id={ids.sig}
            className="textarea textarea--mail"
            rows={3}
            value={s.signature}
            maxLength={STRUCTURE_LIMITS.signature}
            onChange={(e) => {
              setS({ ...s, signature: e.target.value });
            }}
          />
          <InlineIssues id={`${ids.sig}-issues`} step="initial" field="signature" value={s.signature} />
          <p className="field__hint">Using this structure sets the campaign signature when it has none yet.</p>
        </div>
        {offerSave ? (
          <label className="check">
            <input
              type="checkbox"
              checked={alsoSave}
              onChange={(e) => {
                setAlsoSave(e.target.checked);
              }}
            />{' '}
            Also save it to my structures for other campaigns
          </label>
        ) : null}
      </div>
    </ConfirmDialog>
  );
}

/**
 * Browse, preview and pick a structure. Predefined ones stay unchanged; the
 * workspace's own can be edited, duplicated and deleted here.
 */
export function StructureLibrary({
  workspaceId,
  category,
  onCategory,
  followUps,
  selectedId,
  canEdit,
  websiteLink = false,
  onUse,
  onCancel,
}: {
  workspaceId: string;
  category: StructureCategory;
  onCategory: (c: StructureCategory) => void;
  followUps: number;
  selectedId: string | null;
  canEdit: boolean;
  /**
   * The campaign uses mailbox-specific website attribution: every card, preview and use shows the
   * structure with {{portfolio_link}} worded for its purpose. The library itself never changes.
   */
  websiteLink?: boolean;
  onUse: (s: CampaignStructure) => void;
  onCancel?: () => void;
}) {
  const client = useQueryClient();
  const catId = useId();
  const list = useQuery({ queryKey: structuresKey(workspaceId), queryFn: () => getStructures(workspaceId) });
  const [preview, setPreview] = useState<StructureView | null>(null);
  const [editing, setEditing] = useState<{ id: string | null; s: EmailStructure } | null>(null);
  const [removing, setRemoving] = useState<StructureView | null>(null);
  const refresh = () => client.invalidateQueries({ queryKey: structuresKey(workspaceId) });
  const save = useMutation({
    mutationFn: (v: { id: string | null; s: EmailStructure }) =>
      v.id ? updateStructureById(workspaceId, v.id, v.s) : createStructure(workspaceId, v.s),
    onSuccess: () => {
      setEditing(null);
      void refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => deleteStructure(workspaceId, id),
    onSuccess: () => {
      setRemoving(null);
      void refresh();
    },
  });
  const shown = (s: StructureView): CampaignStructure =>
    adaptStructure({ ...plainOf(s), source: { kind: s.kind, id: s.id } }, websiteLink);
  const use = (s: StructureView) => {
    onUse(shown(s));
  };
  const cards = [
    ...(list.data?.custom.filter((s) => s.category === category) ?? []),
    ...(list.data?.presets.filter((s) => s.category === category) ?? []),
  ];
  const manage = list.data?.canManage === true && canEdit;
  return (
    <div className="structure-library">
      <div className="structure-library__bar">
        <div className="field structure-library__cat">
          <label htmlFor={catId}>Outreach type</label>
          <select
            id={catId}
            className="select"
            value={category}
            onChange={(e) => {
              onCategory(e.target.value as StructureCategory);
            }}
          >
            {STRUCTURE_CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {STRUCTURE_CATEGORY_LABELS[c]}
              </option>
            ))}
          </select>
        </div>
        {onCancel ? (
          <button type="button" className="btn btn--ghost btn--small" onClick={onCancel}>
            Keep the current structure
          </button>
        ) : null}
      </div>
      {list.isPending ? (
        <SkeletonRows rows={3} label="Loading structures" />
      ) : list.isError ? (
        <ErrorNotice error={list.error} onRetry={() => void list.refetch()} />
      ) : (
        <ul className="structure-grid">
          <li>
            <button
              type="button"
              className="structure-card structure-card--new"
              disabled={!canEdit}
              onClick={() => {
                onUse(
                  adaptStructure(
                    { ...BLANK(category), name: 'My structure', source: { kind: 'blank', id: null } },
                    websiteLink,
                  ),
                );
              }}
            >
              <PlusIcon size={18} aria-hidden="true" />
              <span className="structure-card__title">Create your own</span>
              <span className="structure-card__desc">Start from a blank structure, or write each email yourself.</span>
            </button>
          </li>
          {cards.map((s) => (
            <li key={s.id}>
              <article className="structure-card" data-selected={s.id === selectedId || undefined}>
                <header className="structure-card__head">
                  <h4 className="structure-card__title">{s.name}</h4>
                  {s.kind === 'custom' ? <span className="option-card__badge">Saved</span> : null}
                </header>
                <p className="structure-card__desc">{s.description}</p>
                <p className="structure-card__sample">
                  <strong>{s.subject}</strong>
                  <span>{s.body.split('\n').filter(Boolean).slice(1, 3).join(' ')}</span>
                  {websiteLink ? (
                    <span className="structure-card__link">
                      {countWebsitePlaceholders(s.body) > 0
                        ? 'Uses its own {{portfolio_link}}'
                        : `+ ${websiteLinkSentence({ category: s.category, source: { kind: s.kind, id: s.id } })}`}
                    </span>
                  ) : null}
                </p>
                <div className="structure-card__actions">
                  <button
                    type="button"
                    className="btn btn--ghost btn--small"
                    onClick={() => {
                      setPreview(s);
                    }}
                  >
                    <EyeIcon size={14} aria-hidden="true" /> Preview
                  </button>
                  <button
                    type="button"
                    className="btn btn--primary btn--small"
                    disabled={!canEdit}
                    onClick={() => {
                      use(s);
                    }}
                  >
                    {s.id === selectedId ? 'Use again' : 'Use structure'}
                  </button>
                  {s.kind === 'custom' && manage ? (
                    <span className="structure-card__own">
                      <button
                        type="button"
                        className="btn btn--ghost btn--icon btn--small"
                        aria-label={`Edit ${s.name}`}
                        onClick={() => {
                          setEditing({ id: s.id, s: plainOf(s) });
                        }}
                      >
                        <EditIcon size={14} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="btn btn--ghost btn--icon btn--small"
                        aria-label={`Duplicate ${s.name}`}
                        disabled={save.isPending}
                        onClick={() => {
                          save.mutate({ id: null, s: { ...plainOf(s), name: `${s.name} (copy)`.slice(0, 80) } });
                        }}
                      >
                        <CopyIcon size={14} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="btn btn--ghost btn--icon btn--small"
                        aria-label={`Delete ${s.name}`}
                        onClick={() => {
                          setRemoving(s);
                        }}
                      >
                        <TrashIcon size={14} aria-hidden="true" />
                      </button>
                    </span>
                  ) : null}
                </div>
              </article>
            </li>
          ))}
        </ul>
      )}
      {save.isError && !editing ? <ErrorNotice error={save.error} /> : null}
      <ConfirmDialog
        open={preview !== null}
        title={preview?.name ?? 'Structure'}
        confirmLabel="Use structure"
        tone="primary"
        wide
        confirmDisabled={!canEdit}
        onConfirm={() => {
          if (preview) use(preview);
          setPreview(null);
        }}
        onClose={() => {
          setPreview(null);
        }}
      >
        {preview ? (
          <div className="stack stack--tight">
            <p className="faint">{preview.description}</p>
            <StructurePreview s={shown(preview)} followUps={followUps} />
          </div>
        ) : null}
      </ConfirmDialog>
      {editing ? (
        <StructureEditor
          open
          title="Edit saved structure"
          initial={editing.s}
          followUps={2}
          confirmLabel="Save structure"
          offerSave={false}
          busy={save.isPending}
          error={save.error ? errorText(save.error) : null}
          onSave={(s) => {
            save.mutate({ id: editing.id, s });
          }}
          onClose={() => {
            setEditing(null);
            save.reset();
          }}
        />
      ) : null}
      <ConfirmDialog
        open={removing !== null}
        title="Delete saved structure"
        confirmLabel="Delete"
        busy={remove.isPending}
        error={remove.error ? errorText(remove.error) : null}
        onConfirm={() => {
          if (removing) remove.mutate(removing.id);
        }}
        onClose={() => {
          setRemoving(null);
        }}
      >
        <p>
          Delete “{removing?.name}” from your structures? Campaigns that use it keep their own copy and their drafts.
        </p>
      </ConfirmDialog>
    </div>
  );
}

/** Save the campaign's structure as a new saved structure. */
export function useSaveStructure(workspaceId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (s: EmailStructure) => createStructure(workspaceId, s),
    onSuccess: () => void client.invalidateQueries({ queryKey: structuresKey(workspaceId) }),
  });
}
