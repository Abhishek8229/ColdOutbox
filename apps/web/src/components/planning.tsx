import { useId, useState } from 'react';
import type { PlanningCapacity } from '@coldoutbox/contracts';

/** Preparing a campaign before any mailbox is connected: what works, and what still needs one. */
export function PlanningNotice() {
  return (
    <p className="notice">
      <strong>Planning mode.</strong> No mailbox is connected. You can prepare, approve and simulate this campaign, and
      it is saved for later. Sending needs an eligible mailbox: once you choose one, review the drafts and approve them
      again. Nothing launches by itself.
    </p>
  );
}

const STORE = 'coldoutbox:planning-capacity';
const clamp = (value: number, max: number) => Math.max(1, Math.min(max, Math.round(value) || 1));

function remembered(fallbackDaily: number): PlanningCapacity {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE) ?? 'null') as Partial<PlanningCapacity> | null;
    if (saved)
      return {
        mailboxes: clamp(Number(saved.mailboxes), 10),
        perMailboxDaily: clamp(Number(saved.perMailboxDaily), 200),
      };
  } catch {
    // Unreadable or blocked storage: start from the campaign's own limit.
  }
  return { mailboxes: 1, perMailboxDaily: clamp(fallbackDaily, 200) };
}

/** The assumed capacity of a simulation. A display preference only, kept in this browser. */
export function usePlanningCapacity(campaignDailyPerMailbox: number) {
  const [capacity, setCapacity] = useState(() => remembered(campaignDailyPerMailbox));
  const change = (next: PlanningCapacity) => {
    setCapacity(next);
    try {
      localStorage.setItem(STORE, JSON.stringify(next));
    } catch {
      // Not remembered; applies to this page only.
    }
  };
  return [capacity, change] as const;
}

/** A whole number field that can be cleared and retyped; only a number in range is passed on. */
function CountField({
  label,
  value,
  max,
  onChange,
}: {
  label: string;
  value: number;
  max: number;
  onChange: (next: number) => void;
}) {
  const id = useId();
  const [text, setText] = useState(String(value));
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className="input input--mono"
        type="number"
        inputMode="numeric"
        min={1}
        max={max}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          const next = Number(e.target.value);
          if (Number.isInteger(next) && next >= 1 && next <= max) onChange(next);
        }}
        onBlur={() => {
          setText(String(value));
        }}
      />
    </div>
  );
}

export function PlanningCapacityFields({
  value,
  onChange,
}: {
  value: PlanningCapacity;
  onChange: (next: PlanningCapacity) => void;
}) {
  return (
    <fieldset className="stack stack--tight">
      <legend className="subhead">Assumed capacity</legend>
      <p className="faint">
        Hypothetical figures for the simulation, not real mailboxes or provider allowances. The campaign’s own limits
        still apply.
      </p>
      <div className="filters-row">
        <CountField
          label="Mailboxes"
          value={value.mailboxes}
          max={10}
          onChange={(mailboxes) => {
            onChange({ ...value, mailboxes });
          }}
        />
        <CountField
          label="Emails per mailbox per day"
          value={value.perMailboxDaily}
          max={200}
          onChange={(perMailboxDaily) => {
            onChange({ ...value, perMailboxDaily });
          }}
        />
      </div>
    </fieldset>
  );
}
