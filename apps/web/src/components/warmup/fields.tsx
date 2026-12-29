import { useId, useMemo, type ReactNode } from 'react';
import { ALL_WEEKDAYS } from '@coldoutbox/core';

const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export const browserZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

/** Minutes after midnight as HH:MM. Midnight at the end of a window is shown as 00:00. */
export const clock = (minutes: number): string =>
  `${String(Math.floor(minutes / 60) % 24).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

const minutesFrom = (value: string): number => {
  const [h, m] = value.split(':');
  return Number(h) * 60 + Number(m);
};

export interface WindowValues {
  sendDays: number[];
  windowStart: string;
  windowEnd: string;
  timeZone: string;
}

/** The form's times as the server's minutes. An end of 00:00 means the end of the day. */
export const toWindow = (v: WindowValues) => ({
  sendDays: [...v.sendDays].sort((a, b) => a - b),
  windowStart: minutesFrom(v.windowStart),
  windowEnd: minutesFrom(v.windowEnd) || 1440,
  timeZone: v.timeZone,
});

export const daysText = (days: readonly number[]): string =>
  [...days]
    .sort((a, b) => a - b)
    .map((d) => DAY_NAMES[d - 1])
    .join(', ');

export function NumberField({
  label,
  value,
  onChange,
  hint,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint?: ReactNode;
}) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className="input"
        type="number"
        inputMode="numeric"
        min={0}
        step={1}
        value={value}
        aria-describedby={hint ? `${id}-hint` : undefined}
        onChange={(e) => {
          onChange(e.target.value);
        }}
      />
      {hint ? (
        <p className="field__hint" id={`${id}-hint`}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export function DateField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className="input"
        type="date"
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
        }}
      />
    </div>
  );
}

export function DayChecks({
  legend,
  days,
  onChange,
}: {
  legend: string;
  days: number[];
  onChange: (days: number[]) => void;
}) {
  return (
    <fieldset className="field">
      <legend className="field__label">{legend}</legend>
      <div className="segmented">
        {ALL_WEEKDAYS.map((day) => (
          <label key={day}>
            <input
              type="checkbox"
              checked={days.includes(day)}
              onChange={(e) => {
                onChange(e.target.checked ? [...days, day].sort((a, b) => a - b) : days.filter((d) => d !== day));
              }}
            />
            {DAY_NAMES[day - 1]}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** Sending days, the daily window and its time zone. */
export function WindowFields({
  value,
  onChange,
}: {
  value: WindowValues;
  onChange: (patch: Partial<WindowValues>) => void;
}) {
  const id = useId();
  const zones = useMemo(() => {
    let all: string[];
    try {
      all = Intl.supportedValuesOf('timeZone');
    } catch {
      all = [];
    }
    return [...new Set(['UTC', value.timeZone, ...all])];
  }, [value.timeZone]);
  return (
    <>
      <DayChecks
        legend="Sending days"
        days={value.sendDays}
        onChange={(sendDays) => {
          onChange({ sendDays });
        }}
      />
      <div className="form-grid">
        <div className="field">
          <label htmlFor={`${id}-from`}>Window opens</label>
          <input
            id={`${id}-from`}
            className="input"
            type="time"
            value={value.windowStart}
            onChange={(e) => {
              if (e.target.value) onChange({ windowStart: e.target.value.slice(0, 5) });
            }}
          />
        </div>
        <div className="field">
          <label htmlFor={`${id}-to`}>Window closes</label>
          <input
            id={`${id}-to`}
            className="input"
            type="time"
            value={value.windowEnd}
            onChange={(e) => {
              if (e.target.value) onChange({ windowEnd: e.target.value.slice(0, 5) });
            }}
          />
        </div>
        <div className="field">
          <label htmlFor={`${id}-tz`}>Time zone</label>
          <select
            id={`${id}-tz`}
            className="select"
            value={value.timeZone}
            onChange={(e) => {
              onChange({ timeZone: e.target.value });
            }}
          >
            {zones.map((z) => (
              <option key={z} value={z}>
                {z}
              </option>
            ))}
          </select>
        </div>
      </div>
    </>
  );
}

export function MailboxChecks({
  legend,
  mailboxes,
  selected,
  onChange,
}: {
  legend: string;
  mailboxes: { id: string; email: string; note: string | null }[];
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  return (
    <fieldset className="field">
      <legend className="field__label">{legend}</legend>
      {mailboxes.length === 0 ? (
        <p className="faint">No connected mailbox yet.</p>
      ) : (
        <>
          {mailboxes.length > 1 ? (
            <div className="actions">
              <button
                type="button"
                className="btn btn--ghost btn--small"
                onClick={() => {
                  onChange(selected.length === mailboxes.length ? [] : mailboxes.map((m) => m.id));
                }}
              >
                {selected.length === mailboxes.length ? 'Clear all mailboxes' : 'Select all mailboxes'}
              </button>
            </div>
          ) : null}
          <div className="warmup-checks">
            {mailboxes.map((m) => (
              <label key={m.id} className="choice">
                <input
                  type="checkbox"
                  checked={selected.includes(m.id)}
                  onChange={(e) => {
                    onChange(e.target.checked ? [...selected, m.id] : selected.filter((id) => id !== m.id));
                  }}
                />
                <span>
                  {m.email}
                  {m.note ? <span className="cell-sub">{m.note}</span> : null}
                </span>
              </label>
            ))}
          </div>
        </>
      )}
    </fieldset>
  );
}
