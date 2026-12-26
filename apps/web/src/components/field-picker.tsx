import { useQuery } from '@tanstack/react-query';
import { useId, useMemo, useState } from 'react';
import type { ShareFieldView } from '@coldoutbox/contracts';
import {
  ESSENTIAL_SHARE_FIELDS,
  LARGE_PROMPT,
  SHARE_GROUPS,
  SHARE_GROUP_LABELS,
  estimateOutputTokens,
  estimateTokens,
  missingPlaceholders,
  nameKey,
  perRecipientChars,
  recommendedBatchSize,
  type AiFactField,
  type ShareGroup,
} from '@coldoutbox/core';
import { getShareFields } from '../api.ts';
import { workspaceKey } from './AppShell.tsx';
import { ErrorNotice, SkeletonRows } from './common.tsx';
import { LockIcon, SearchIcon, WarnIcon } from './icons.ts';
import { Badge, n, plural } from './leads.tsx';

export interface PickerSelection {
  fields: AiFactField[];
  extraFields: string[];
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));
const isEssentialOnly = (s: PickerSelection) => sameSet(s.fields, ESSENTIAL_SHARE_FIELDS) && s.extraFields.length === 0;

/** Approximate size of one batch under a selection, from the server's coverage (no request per click). */
export function liveEstimate(
  fields: readonly ShareFieldView[],
  total: number,
  fixedChars: number,
  recipients: number,
  steps: { initial: boolean; followUps: number },
  selection: PickerSelection,
) {
  const per = perRecipientChars(fields, selection, total);
  const chars = fixedChars + per * recipients;
  const inputTokens = estimateTokens(chars);
  const outputTokens = estimateOutputTokens(recipients, steps);
  const large = inputTokens > LARGE_PROMPT.inputTokens || outputTokens > LARGE_PROMPT.outputTokens;
  return {
    chars,
    inputTokens,
    outputTokens,
    large,
    recommended: large
      ? recommendedBatchSize({ fixedChars, perRecipientChars: per, steps, max: Math.max(1, recipients - 1) })
      : recipients,
  };
}

/**
 * What a writer may know about each person: "Essential fields" (the default)
 * or a customised selection with search, groups, coverage over the eligible
 * audience and a preview of one person exactly as shared. Coverage comes from
 * one server request; ticking boxes recalculates the estimate locally. The
 * server applies the same privacy checks whatever is sent from here.
 */
export function FieldPicker({
  workspaceId,
  campaignId,
  writer,
  selection,
  onChange,
  canEdit,
  include = 'all',
  batchSize,
  onBatchSize,
  structureTexts = [],
}: {
  workspaceId: string;
  campaignId: string;
  writer: 'external' | 'builtin';
  selection: PickerSelection;
  onChange: (next: PickerSelection) => void;
  canEdit: boolean;
  include?: 'all' | 'initial' | 'follow_ups';
  batchSize?: number;
  onBatchSize?: (size: number) => void;
  structureTexts?: string[];
}) {
  const ids = { mode: useId(), search: useId(), preview: useId() };
  const [mode, setMode] = useState<'essential' | 'custom'>(isEssentialOnly(selection) ? 'essential' : 'custom');
  const [search, setSearch] = useState('');
  const q = useQuery({
    queryKey: [...workspaceKey(workspaceId), 'campaign', campaignId, 'share-fields', writer, include],
    queryFn: () => getShareFields(workspaceId, campaignId, { writer, include }),
    staleTime: 60_000,
  });
  const data = q.data;
  const selectedKeys = useMemo(
    () => new Set([...selection.fields, ...selection.extraFields.map((l) => `x:${nameKey(l)}`)]),
    [selection],
  );
  const idOf = (f: ShareFieldView) => (f.extra ? `x:${nameKey(f.key)}` : f.key);
  const toggle = (f: ShareFieldView, on: boolean) => {
    onChange(applyToggle(selection, f, on));
  };
  const eligible = (f: ShareFieldView) => f.privacy === 'ok' || f.privacy === 'personal';
  const recipients = data ? Math.min(batchSize ?? data.batchSize, data.candidates) : 0;
  const est = data ? liveEstimate(data.fields, data.total, data.fixedChars, recipients, data.steps, selection) : null;
  const missing = missingPlaceholders(structureTexts, selection);
  const count = selection.fields.length + selection.extraFields.length;
  const words = search.trim().toLowerCase();
  const shown = (data?.fields ?? []).filter((f) => eligible(f) && (!words || f.label.toLowerCase().includes(words)));
  const blocked = (data?.fields ?? []).filter((f) => !eligible(f));
  const personalOn = selection.fields.includes('linkedin');
  // The preview for any selection, from one person's already-checked values (no request per click).
  const sample: Record<string, unknown> | null = (() => {
    if (!data) return null;
    const out: Record<string, unknown> = { ref: 'SAMPLE-01' };
    const extra: Record<string, string> = {};
    for (const v of data.sampleValues) {
      if (v.extra) {
        if (selectedKeys.has(`x:${nameKey(v.key)}`)) extra[v.label] = v.value;
      } else if (selectedKeys.has(v.key)) out[v.key] = v.value;
    }
    if (Object.keys(extra).length > 0) out.extra_information = extra;
    return out;
  })();

  return (
    <div className="share-picker">
      <fieldset className="share-picker__modes">
        <legend className="subhead">
          {writer === 'external' ? 'Information shared with the AI tool' : 'Information the AI writer may use'}
        </legend>
        <label className="option-card" data-selected={mode === 'essential' || undefined}>
          <input
            type="radio"
            name={ids.mode}
            checked={mode === 'essential'}
            disabled={!canEdit}
            onChange={() => {
              setMode('essential');
              onChange({ fields: [...ESSENTIAL_SHARE_FIELDS], extraFields: [] });
            }}
          />
          <span className="option-card__text">
            <span className="option-card__title">
              Essential fields <Badge tone="info">Recommended</Badge>
            </span>
            <span className="faint">
              First name, last name, job title, company, company domain, website and industry. A smaller prompt for
              basic personalisation.
            </span>
          </span>
        </label>
        <label className="option-card" data-selected={mode === 'custom' || undefined}>
          <input
            type="radio"
            name={ids.mode}
            checked={mode === 'custom'}
            disabled={!canEdit}
            onChange={() => {
              setMode('custom');
            }}
          />
          <span className="option-card__text">
            <span className="option-card__title">Customize fields</span>
            <span className="faint">
              Add professional, company and location details, or your imported Extra Information.
            </span>
          </span>
        </label>
      </fieldset>

      {mode === 'custom' ? (
        q.isPending ? (
          <SkeletonRows rows={3} label="Loading the available fields" />
        ) : q.isError ? (
          <ErrorNotice error={q.error} onRetry={() => void q.refetch()} />
        ) : data ? (
          <div className="share-picker__custom">
            <div className="share-picker__bar">
              <label htmlFor={ids.search} className="visually-hidden">
                Search fields
              </label>
              <span className="share-picker__search">
                <SearchIcon aria-hidden />
                <input
                  id={ids.search}
                  className="input"
                  type="search"
                  placeholder="Search fields"
                  value={search}
                  maxLength={60}
                  onChange={(e) => {
                    setSearch(e.target.value);
                  }}
                />
              </span>
              <span className="readout" aria-live="polite">
                {plural(count, 'field')} selected
              </span>
              <button
                type="button"
                className="btn btn--ghost btn--small"
                disabled={!canEdit}
                onClick={() => {
                  onChange({
                    fields: selection.fields.filter((k) => ESSENTIAL_SHARE_FIELDS.includes(k)),
                    extraFields: [],
                  });
                }}
              >
                Clear optional
              </button>
              <button
                type="button"
                className="btn btn--ghost btn--small"
                disabled={!canEdit}
                onClick={() => {
                  onChange({ fields: [...ESSENTIAL_SHARE_FIELDS], extraFields: [] });
                }}
              >
                Reset to essentials
              </button>
            </div>
            <p className="faint">
              Counts show how many of the {n(data.total)} eligible people have each field. Empty fields are never sent.
            </p>
            {SHARE_GROUPS.map((group) => {
              const rows = shown.filter((f) => f.group === group);
              if (rows.length === 0) return null;
              const open = group === 'essential' || words !== '';
              return (
                <PickerGroup
                  key={group}
                  group={group}
                  rows={rows}
                  total={data.total}
                  defaultOpen={open}
                  canEdit={canEdit}
                  isSelected={(f) => selectedKeys.has(idOf(f))}
                  onToggle={toggle}
                  onAll={(on) => {
                    // "Select all" never includes personal data; that stays an explicit, single choice.
                    const pick = rows.filter((f) => f.privacy === 'ok' && f.available > 0);
                    let next = selection;
                    for (const f of pick) {
                      const has = selectedKeys.has(idOf(f));
                      if (on && !has) next = applyToggle(next, f, true);
                      if (!on && has) next = applyToggle(next, f, false);
                    }
                    onChange(next);
                  }}
                />
              );
            })}
            {shown.length === 0 ? <p className="faint">No field matches “{search}”.</p> : null}
            {personalOn ? (
              <p className="notice notice--warn" role="note">
                Personal LinkedIn is a person’s own profile. Selecting it shares each profile link with the AI provider.
                Prefer company information when it is enough.
              </p>
            ) : null}
            {blocked.length > 0 ? (
              <details className="disclosure">
                <summary>
                  <LockIcon size={14} aria-hidden /> Never shared with AI ({blocked.length})
                </summary>
                <div className="disclosure__body">
                  <ul className="plain-list share-picker__blocked">
                    {blocked.map((f) => (
                      <li key={idOf(f)}>
                        <strong>{f.label}</strong> <span className="faint">{f.reason}</span>
                      </li>
                    ))}
                  </ul>
                  <p className="field__hint">
                    These stay in ColdOutbox. Email addresses, phone numbers and similar details are also removed from
                    every value that is shared.
                  </p>
                </div>
              </details>
            ) : null}
          </div>
        ) : null
      ) : null}

      {missing.length > 0 ? (
        <p className="notice notice--warn" role="note">
          Your structure uses {missing.join(', ')}, which {missing.length === 1 ? 'is' : 'are'} not shared. The AI is
          told to write around missing details, never to invent them.
        </p>
      ) : null}

      {data && est ? (
        <div className="share-estimate" aria-live="polite">
          <dl className="share-estimate__list">
            <div>
              <dt>{writer === 'external' ? 'Recipients per batch' : 'Recipients per draft'}</dt>
              <dd className="num">{n(recipients)}</dd>
            </div>
            <div>
              <dt>Selected fields</dt>
              <dd className="num">{n(count)}</dd>
            </div>
            <div>
              <dt>Estimated input tokens</dt>
              <dd className="num">≈ {n(est.inputTokens)}</dd>
            </div>
            <div>
              <dt>Estimated output tokens</dt>
              <dd className="num">≈ {n(est.outputTokens)}</dd>
            </div>
          </dl>
          <p className="faint">
            Approximate, counted without asking any AI.
            {writer === 'builtin'
              ? ' Each draft still uses one credit; with your own key, more fields mean more tokens per draft.'
              : ''}
          </p>
          {writer === 'external' && est.large ? (
            <div className="notice notice--warn" role="alert">
              <p>
                <WarnIcon aria-hidden /> <strong>This prompt is large.</strong> AI chats often stop early or cut long
                answers, and a cut answer cannot be imported. Smaller batches are safer.
              </p>
              {onBatchSize && est.recommended < recipients ? (
                <button
                  type="button"
                  className="btn btn--secondary btn--small"
                  disabled={!canEdit}
                  onClick={() => {
                    onBatchSize(est.recommended);
                  }}
                >
                  Use {plural(est.recommended, 'recipient')} per batch
                </button>
              ) : null}
            </div>
          ) : null}
          {sample ? (
            <details className="disclosure">
              <summary>Preview what is shared for one recipient</summary>
              <div className="disclosure__body">
                <pre className="share-sample" aria-describedby={ids.preview}>
                  {JSON.stringify(sample, null, 2)}
                </pre>
                <p id={ids.preview} className="field__hint">
                  One eligible person, after privacy checks. Each person is named only by a short reference.
                </p>
              </div>
            </details>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function applyToggle(selection: PickerSelection, f: ShareFieldView, on: boolean): PickerSelection {
  if (f.extra) {
    const rest = selection.extraFields.filter((l) => nameKey(l) !== nameKey(f.key));
    return { ...selection, extraFields: on ? [...rest, f.key] : rest };
  }
  const key = f.key as AiFactField;
  const rest = selection.fields.filter((k) => k !== key);
  return { ...selection, fields: on ? [...rest, key] : rest };
}

function PickerGroup({
  group,
  rows,
  total,
  defaultOpen,
  canEdit,
  isSelected,
  onToggle,
  onAll,
}: {
  group: ShareGroup;
  rows: ShareFieldView[];
  total: number;
  defaultOpen: boolean;
  canEdit: boolean;
  isSelected: (f: ShareFieldView) => boolean;
  onToggle: (f: ShareFieldView, on: boolean) => void;
  onAll: (on: boolean) => void;
}) {
  const picked = rows.filter(isSelected).length;
  const all = rows.filter((f) => f.privacy === 'ok' && f.available > 0);
  const allOn = all.length > 0 && all.every(isSelected);
  return (
    <details className="disclosure share-group" open={defaultOpen}>
      <summary>
        {SHARE_GROUP_LABELS[group]}{' '}
        <span className="faint">
          ({picked} of {rows.length})
        </span>
      </summary>
      <div className="disclosure__body">
        {all.length > 1 ? (
          <button
            type="button"
            className="btn btn--ghost btn--small share-group__all"
            disabled={!canEdit}
            onClick={() => {
              onAll(!allOn);
            }}
          >
            {allOn ? 'Clear this group' : 'Select all eligible'}
          </button>
        ) : null}
        <ul className="share-group__rows">
          {rows.map((f) => (
            <li key={`${f.extra ? 'x' : 's'}:${f.key}`}>
              <label className="check share-row">
                <input
                  type="checkbox"
                  checked={isSelected(f)}
                  disabled={!canEdit}
                  onChange={(e) => {
                    onToggle(f, e.target.checked);
                  }}
                />
                <span className="share-row__label">
                  {f.label}
                  {f.extra ? <span className="share-row__tag">Extra</span> : null}
                  {f.privacy === 'personal' ? <Badge tone="warn">Personal</Badge> : null}
                </span>
                <span className="share-row__count num" data-empty={f.available === 0 || undefined}>
                  {n(f.available)}/{n(total)} leads
                </span>
              </label>
            </li>
          ))}
        </ul>
      </div>
    </details>
  );
}
