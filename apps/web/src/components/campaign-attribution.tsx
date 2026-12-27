import { useId, useState } from 'react';
import { Link } from 'react-router';
import {
  WEBSITE_LINK_PLACEHOLDER,
  countWebsitePlaceholders,
  websiteLinkSentence,
  type CampaignStructure,
} from '@coldoutbox/core';

/**
 * The campaign's own choice to use mailbox-specific website attribution, shown above the structure
 * cards only when a chosen mailbox has a link (or the campaign already uses it). Off by default;
 * setting up a mailbox never turns it on. Turning it on needs a link for every chosen mailbox, so no
 * mailbox ever sends another mailbox's link.
 */
export function CampaignAttribution({
  workspaceId,
  on,
  canEdit,
  missing,
  structure,
  onToggle,
  onAddSentence,
}: {
  workspaceId: string;
  on: boolean;
  canEdit: boolean;
  /** Chosen mailboxes without their own link, by address. */
  missing: string[];
  structure: CampaignStructure | null;
  onToggle: (on: boolean) => void;
  onAddSentence: (sentence: string) => void;
}) {
  const ids = useId();
  const blocked = !on && missing.length > 0;
  const placeholders = structure ? countWebsitePlaceholders(structure.body) : 0;
  const [sentence, setSentence] = useState(() => (structure ? websiteLinkSentence(structure) : ''));
  const leftOver =
    !on &&
    structure !== null &&
    countWebsitePlaceholders(
      `${structure.body}\n${structure.followUps.map((f) => f.body).join('\n')}\n${structure.subject}`,
    ) > 0;
  return (
    <div className="attr-campaign" data-on={on || undefined}>
      <label className="toggle">
        <input
          type="checkbox"
          role="switch"
          className="toggle__input"
          checked={on}
          disabled={!canEdit || blocked}
          aria-describedby={`${ids}-help${missing.length > 0 ? ` ${ids}-missing` : ''}`}
          onChange={(e) => {
            onToggle(e.target.checked);
          }}
        />
        <span className="toggle__track" aria-hidden="true" />
        <span className="toggle__label">Use mailbox-specific website attribution</span>
      </label>
      <p id={`${ids}-help`} className="faint">
        Automatically include the website link configured for each sending mailbox in your email structure.
        {on
          ? ` Each recipient gets the link of the mailbox assigned to them, shown in their preview before approval. Drafts written before keep their text; add ${WEBSITE_LINK_PLACEHOLDER} to them where you want it.`
          : ''}
      </p>
      {missing.length > 0 ? (
        <p id={`${ids}-missing`} className="attr-campaign__missing" role={on ? 'alert' : undefined}>
          {on
            ? `No website link for ${missing.join(', ')}. Their messages that use ${WEBSITE_LINK_PLACEHOLDER} wait until it is set up; no other mailbox’s link is used instead. `
            : `Every chosen mailbox needs its own link first. Not set up: ${missing.join(', ')}. `}
          <Link to={`/w/${workspaceId}/mailboxes`}>Set up under Mailboxes</Link>
        </p>
      ) : null}
      {leftOver ? (
        <p className="attr-campaign__missing">
          The structure still uses {WEBSITE_LINK_PLACEHOLDER} (you edited that sentence, so it was kept). Remove it or
          turn attribution on again.
        </p>
      ) : null}
      {on && structure && placeholders === 0 && canEdit ? (
        <form
          className="attr-campaign__sentence"
          onSubmit={(e) => {
            e.preventDefault();
            onAddSentence(sentence);
          }}
        >
          <div className="field">
            <label htmlFor={`${ids}-sentence`}>Suggested sentence for this structure</label>
            <input
              id={`${ids}-sentence`}
              className="input"
              value={sentence}
              maxLength={300}
              onChange={(e) => {
                setSentence(e.target.value);
              }}
            />
          </div>
          <button
            type="submit"
            className="btn btn--secondary btn--small"
            disabled={countWebsitePlaceholders(sentence) !== 1}
          >
            Add to the initial email
          </button>
          <p className="field__hint">
            Keep {WEBSITE_LINK_PLACEHOLDER} once. You can move it anywhere with Edit; it is filled per sending mailbox.
          </p>
        </form>
      ) : null}
    </div>
  );
}
