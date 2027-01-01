import { useQuery } from '@tanstack/react-query';
import { useId, useState, type ReactNode } from 'react';
import {
  APPROVAL_MODES,
  WRITING_METHODS,
  WRITING_METHOD_TEXT,
  type ApprovalMode,
  type WritingMethod,
} from '@coldoutbox/core';
import { getAiOverview } from '../api.ts';
import { useAiOffered } from './ai-offered.ts';
import { useWorkspaceOutlet } from './AppShell.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import {
  ApprovalsIcon,
  ChecklistIcon,
  ExternalIcon,
  LayersIcon,
  PenIcon,
  SparklesIcon,
  UserCheckIcon,
} from './icons.ts';

/**
 * Compact radio cards for the campaign's supervision and writing method
 * (final revamp, round 2). Native radio inputs keep arrow-key navigation and
 * screen reader semantics; the card is only their visual frame.
 */

export interface OptionCard<T extends string> {
  value: T;
  title: string;
  description: string;
  icon: ReactNode;
  badge?: string | null;
  note?: string | null;
}

export function OptionCards<T extends string>({
  legend,
  name,
  options,
  value,
  onChange,
  disabled = false,
  columns = 3,
}: {
  legend: string;
  name: string;
  options: OptionCard<T>[];
  value: T;
  onChange: (v: T) => void;
  disabled?: boolean;
  columns?: 1 | 2 | 3;
}) {
  const legendId = useId();
  return (
    <fieldset className="option-cards" data-columns={columns} aria-labelledby={legendId}>
      <legend id={legendId} className="option-cards__legend">
        {legend}
      </legend>
      <div className="option-cards__grid">
        {options.map((o) => {
          const id = `${legendId}-${o.value}`;
          return (
            <label key={o.value} className="option-card" data-selected={o.value === value || undefined}>
              <input
                type="radio"
                className="visually-hidden"
                name={name}
                value={o.value}
                checked={o.value === value}
                disabled={disabled}
                aria-labelledby={`${id}-t`}
                aria-describedby={[o.badge ? `${id}-b` : '', `${id}-d`, o.note ? `${id}-n` : '']
                  .filter(Boolean)
                  .join(' ')}
                onChange={() => {
                  onChange(o.value);
                }}
              />
              <span className="option-card__icon" aria-hidden="true">
                {o.icon}
              </span>
              <span className="option-card__text">
                <span className="option-card__title">
                  <span id={`${id}-t`}>{o.title}</span>
                  {o.badge ? (
                    <span id={`${id}-b`} className="option-card__badge">
                      {o.badge}
                    </span>
                  ) : null}
                </span>
                <span id={`${id}-d`} className="option-card__desc">
                  {o.description}
                </span>
                {o.note ? (
                  <span id={`${id}-n`} className="option-card__note">
                    {o.note}
                  </span>
                ) : null}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

/** Short explanations for the picker. The full rules are unchanged and explained where approval happens. */
export const SUPERVISION_CARDS: Record<ApprovalMode, { title: string; description: string }> = {
  individual: {
    title: 'Individual approval',
    description: 'Review and approve every email and follow-up individually.',
  },
  batch: { title: 'Batch approval', description: 'Select multiple drafts and approve them together.' },
  campaign: {
    title: 'Campaign approval',
    description: 'Approve the campaign plan together. Changes may require approval again.',
  },
};

const SUPERVISION_ICONS: Record<ApprovalMode, ReactNode> = {
  individual: <UserCheckIcon size={16} />,
  batch: <ChecklistIcon size={16} />,
  campaign: <ApprovalsIcon size={16} />,
};

export const METHOD_ICONS: Record<WritingMethod, ReactNode> = {
  builtin_ai: <SparklesIcon size={16} />,
  manual: <PenIcon size={16} />,
  external_ai: <ExternalIcon size={16} />,
};

export function SupervisionPicker({
  value,
  onChange,
  disabled,
}: {
  value: ApprovalMode;
  onChange: (v: ApprovalMode) => void;
  disabled?: boolean;
}) {
  return (
    <OptionCards
      legend="Supervision"
      name="supervision"
      value={value}
      onChange={onChange}
      disabled={disabled}
      options={APPROVAL_MODES.map((m) => ({
        value: m,
        title: SUPERVISION_CARDS[m].title,
        description: SUPERVISION_CARDS[m].description,
        icon: SUPERVISION_ICONS[m],
        badge: m === 'individual' ? 'Default' : null,
      }))}
    />
  );
}

/** Whether ColdOutbox's own AI writer can be used here now, in plain words. Never turns anything on. */
export function useBuiltinAvailability(workspaceId: string): { available: boolean | null; reason: string | null } {
  const overview = useQuery({ queryKey: ['workspace', workspaceId, 'ai'], queryFn: () => getAiOverview(workspaceId) });
  if (!overview.data) return { available: null, reason: null };
  const ok = overview.data.payers.some((p) => p.available);
  return {
    available: ok,
    reason: ok ? null : 'Not available on this server right now. Manual and External AI always work.',
  };
}

/** The short cost line of a method. A server without built-in AI mentions no credits. */
export function methodCost(method: WritingMethod, aiOffered: boolean | null): string {
  if (aiOffered !== false) return WRITING_METHOD_TEXT[method].cost;
  if (method === 'manual') return 'No AI needed';
  if (method === 'external_ai') return 'Your own AI tool';
  return 'Not offered on this server';
}

export function WritingMethodPicker({
  workspaceId,
  value,
  onChange,
  disabled,
  legend = 'How would you like to write your emails?',
}: {
  workspaceId: string;
  value: WritingMethod;
  onChange: (v: WritingMethod) => void;
  disabled?: boolean;
  legend?: string;
}) {
  const builtin = useBuiltinAvailability(workspaceId);
  const { workspace } = useWorkspaceOutlet();
  const aiOffered = useAiOffered(workspace);
  // Built-in AI is a choice only where the server offers it; a campaign already using it still shows it.
  const methods = WRITING_METHODS.filter((m) => m !== 'builtin_ai' || aiOffered === true || value === 'builtin_ai');
  return (
    <OptionCards
      columns={methods.length === 2 ? 2 : 3}
      legend={legend}
      name="writing-method"
      value={value}
      onChange={onChange}
      disabled={disabled}
      options={methods.map((m) => ({
        value: m,
        title: WRITING_METHOD_TEXT[m].label,
        description: WRITING_METHOD_TEXT[m].description,
        icon: METHOD_ICONS[m],
        badge: methodCost(m, aiOffered),
        note:
          m !== 'builtin_ai'
            ? null
            : aiOffered === false
              ? 'Built-in AI is off on this server. Choose Manual or External AI.'
              : builtin.reason,
      }))}
    />
  );
}

/** One line naming the current method, for headers. */
export function MethodChip({ method }: { method: WritingMethod | null }) {
  return (
    <span className="method-chip">
      <span aria-hidden="true">{method ? METHOD_ICONS[method] : <LayersIcon size={14} />}</span>
      {method ? WRITING_METHOD_TEXT[method].label : 'Shared template'}
    </span>
  );
}

/**
 * Change a campaign's writing method. Drafts are never deleted, regenerated
 * or approved by a change; the dialog says what happens before it is applied.
 */
export function ChangeMethodDialog({
  open,
  workspaceId,
  current,
  hasTemplate,
  running,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  open: boolean;
  workspaceId: string;
  /** null: the campaign still uses one shared template. */
  current: WritingMethod | null;
  hasTemplate: boolean;
  running: boolean;
  busy: boolean;
  error: string | null;
  onConfirm: (m: WritingMethod) => void;
  onClose: () => void;
}) {
  // Mounted only while open, so it always starts from the current method.
  const [method, setMethod] = useState<WritingMethod>(current ?? 'manual');
  const same = method === current;
  return (
    <ConfirmDialog
      open={open}
      title="Change writing method"
      confirmLabel={same ? 'Keep method' : `Switch to ${WRITING_METHOD_TEXT[method].label}`}
      tone="primary"
      wide
      busy={busy}
      error={error}
      confirmDisabled={same}
      onConfirm={() => {
        onConfirm(method);
      }}
      onClose={onClose}
    >
      <div className="stack stack--tight">
        <WritingMethodPicker workspaceId={workspaceId} value={method} onChange={setMethod} legend="Writing method" />
        <ul className="plain-list method-consequences">
          {current === null ? (
            <>
              <li>
                Each person will need their own draft. People without one are not sent anything; the shared template is
                never used as a fallback.
              </li>
              <li>
                {hasTemplate
                  ? 'Your shared template becomes this campaign’s structure, so you can fill everyone’s drafts from it.'
                  : 'Your signature, follow-ups and delays stay as they are.'}
              </li>
            </>
          ) : (
            <li>Every draft you already have stays as it is: written by hand, filled, imported or generated.</li>
          )}
          <li>Nothing is regenerated or approved by this change. Changed messages need approval again as usual.</li>
          {running ? <li>This campaign is sending. Drafts already sent are not changed.</li> : null}
        </ul>
      </div>
    </ConfirmDialog>
  );
}
