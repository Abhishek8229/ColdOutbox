import { useMutation } from '@tanstack/react-query';
import { useId, useState } from 'react';
import type { LeadDetail } from '@coldoutbox/contracts';
import { MAX_CUSTOM_FIELDS, MAX_CUSTOM_LABEL, MAX_CUSTOM_VALUE } from '@coldoutbox/core';
import { updateLead } from '../api.ts';
import { ErrorNotice } from './common.tsx';
import { PlusIcon, TrashIcon } from './icons.ts';
import { plural } from './leads.tsx';

/** Longer values start shortened, with Show more. */
const LONG = 220;

function LongValue({ value }: { value: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  if (value.length <= LONG) return <span className="extra-info__value">{value}</span>;
  return (
    <span className="extra-info__value">
      <span id={id}>{open ? value : `${value.slice(0, LONG).trimEnd()}…`}</span>{' '}
      <button
        type="button"
        className="btn btn--ghost btn--small extra-info__more"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          setOpen(!open);
        }}
      >
        {open ? 'Show less' : 'Show more'}
      </button>
    </span>
  );
}

/**
 * Extra Information (custom fields) of one lead: every imported column that is
 * not a standard field, by name. Collapsed by default so the panel stays short.
 * Saving sends only the Extra Information, from the version the person saw.
 * Template placeholders keep working as {{custom.Field name}}.
 */
export function ExtraInformation({
  workspaceId,
  lead,
  canEdit,
  onSaved,
}: {
  workspaceId: string;
  lead: LeadDetail;
  canEdit: boolean;
  onSaved: (next: LeadDetail) => void;
}) {
  const entries = Object.entries(lead.customFields);
  const [editing, setEditing] = useState(false);
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<[string, string][]>(entries);
  const baseId = useId();
  const save = useMutation({
    mutationFn: () =>
      updateLead(workspaceId, lead.id, {
        version: lead.version,
        customFields: Object.fromEntries(rows.filter(([k, v]) => k.trim() !== '' && v.trim() !== '')),
      }),
    onSuccess: (next) => {
      setEditing(false);
      onSaved(next);
    },
  });
  const labels = rows.map(([k]) => k.trim().toLowerCase()).filter(Boolean);
  const duplicate = labels.some((l, i) => labels.indexOf(l) !== i);
  const blankLabel = rows.some(([k, v]) => v.trim() !== '' && k.trim() === '');
  const editable = canEdit && !lead.deleted;

  return (
    <details
      className="disclosure extra-info"
      open={open}
      onToggle={(e) => {
        setOpen(e.currentTarget.open);
      }}
    >
      <summary>
        Extra Information ({entries.length}){' '}
        <span className="faint extra-info__hint">Imported details beyond the standard fields</span>
      </summary>
      <div className="disclosure__body">
        {!editing ? (
          <>
            {entries.length === 0 ? (
              <p className="faint">
                No Extra Information yet. Columns that match no standard field are saved here when you import a file.
              </p>
            ) : (
              <dl className="facts extra-info__list">
                {entries.map(([k, v]) => (
                  <div key={k}>
                    <dt>{k}</dt>
                    <dd>
                      <LongValue value={v} />
                    </dd>
                  </div>
                ))}
              </dl>
            )}
            {editable ? (
              <button
                type="button"
                className="btn btn--secondary btn--small"
                onClick={() => {
                  setRows(entries.length > 0 ? entries : [['', '']]);
                  save.reset();
                  setEditing(true);
                }}
              >
                {entries.length > 0 ? 'Edit Extra Information' : 'Add Extra Information'}
              </button>
            ) : null}
            <p className="field__hint">
              Use a field in a template as {'{{custom.Field name}}'}. Saving a field here never shares it with AI; that
              is chosen per campaign.
            </p>
          </>
        ) : (
          <form
            className="extra-info__form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!duplicate && !blankLabel && !save.isPending) save.mutate();
            }}
          >
            {rows.map(([k, v], i) => (
              <div key={i} className="extra-info__row">
                <input
                  className="input"
                  aria-label={`Extra Information ${String(i + 1)} name`}
                  placeholder="Field name"
                  value={k}
                  maxLength={MAX_CUSTOM_LABEL}
                  onChange={(e) => {
                    setRows(rows.map((r, j) => (j === i ? [e.target.value, r[1]] : r)));
                  }}
                />
                <textarea
                  className="textarea"
                  aria-label={`Extra Information ${String(i + 1)} value${k ? ` (${k})` : ''}`}
                  placeholder="Value"
                  rows={v.length > 80 ? 3 : 1}
                  value={v}
                  maxLength={MAX_CUSTOM_VALUE}
                  onChange={(e) => {
                    setRows(rows.map((r, j) => (j === i ? [r[0], e.target.value] : r)));
                  }}
                />
                <button
                  type="button"
                  className="btn btn--ghost btn--icon btn--small"
                  aria-label={`Remove Extra Information ${String(i + 1)}${k ? ` (${k})` : ''}`}
                  onClick={() => {
                    setRows(rows.filter((_, j) => j !== i));
                  }}
                >
                  <TrashIcon aria-hidden />
                </button>
              </div>
            ))}
            <div className="actions">
              <button
                type="button"
                className="btn btn--ghost btn--small"
                disabled={rows.length >= MAX_CUSTOM_FIELDS}
                onClick={() => {
                  setRows([...rows, ['', '']]);
                }}
              >
                <PlusIcon aria-hidden /> Add a field
              </button>
              <span className="faint">
                {plural(rows.length, 'field')} · at most {MAX_CUSTOM_FIELDS}
              </span>
            </div>
            {duplicate ? (
              <p className="notice notice--error" id={`${baseId}-dup`}>
                Two fields have the same name. Rename one.
              </p>
            ) : null}
            {blankLabel ? <p className="notice notice--error">Give every field with a value a name.</p> : null}
            {save.isError ? <ErrorNotice error={save.error} /> : null}
            <div className="actions">
              <button
                type="submit"
                className="btn btn--primary btn--small"
                disabled={save.isPending || duplicate || blankLabel}
                aria-busy={save.isPending}
              >
                {save.isPending ? 'Saving…' : 'Save Extra Information'}
              </button>
              <button
                type="button"
                className="btn btn--secondary btn--small"
                disabled={save.isPending}
                onClick={() => {
                  setEditing(false);
                  setRows(entries);
                }}
              >
                Cancel
              </button>
            </div>
          </form>
        )}
      </div>
    </details>
  );
}
