import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import type { WebsiteSettingsView } from '@coldoutbox/contracts';
import { displayWebsiteLink, parseWebsiteLink } from '@coldoutbox/core';
import { disableMailboxWebsiteLink, setMailboxWebsiteLink } from '../api.ts';
import { workspaceKey } from './AppShell.tsx';
import { errorText } from './common.tsx';
import { useWebsiteSettings, websiteKey } from './website-settings.tsx';

/**
 * Mailbox-level website attribution, one compact line per mailbox under
 * Mailboxes: off until an owner turns it on and enters the mailbox's own
 * website link with one static reference code. Saving never turns it on for
 * a campaign; each campaign chooses separately. Turning it off keeps the
 * mailbox connected and the link for later.
 */
export function MailboxAttribution({
  workspaceId,
  mailboxId,
  email,
}: {
  workspaceId: string;
  mailboxId: string;
  email: string;
}) {
  const settings = useWebsiteSettings(workspaceId);
  const client = useQueryClient();
  const ids = useId();
  const [editing, setEditing] = useState(false);
  const [url, setUrl] = useState('');
  const [touched, setTouched] = useState(false);
  const store = (next: WebsiteSettingsView) => {
    client.setQueryData(websiteKey(workspaceId), next);
    // Campaigns show each sender's link (distribution tables, previews): read them again.
    void client.invalidateQueries({ queryKey: [...workspaceKey(workspaceId), 'campaign'] });
  };
  const save = useMutation({
    mutationFn: (value: string) => setMailboxWebsiteLink(workspaceId, mailboxId, value),
    onSuccess: (next) => {
      store(next);
      setEditing(false);
      setTouched(false);
    },
  });
  const off = useMutation({
    mutationFn: () => disableMailboxWebsiteLink(workspaceId, mailboxId),
    onSuccess: store,
  });
  const s = settings.data;
  if (!s) return null;
  const row = s.codes.find((c) => c.mailboxId === mailboxId) ?? null;
  const on = row?.enabled === true && row.url !== null;
  const manage = s.can.manage;
  if (!manage && !on) return null;
  const site = s.attribution?.siteHost ?? null;
  const check = parseWebsiteLink(url, site);
  const problem = touched && !check.ok ? check.message : null;
  const busy = save.isPending || off.isPending;
  const open = () => {
    // An earlier link, or the workspace website with this mailbox's existing code, so nothing is retyped.
    setUrl(row?.url ?? (site && row ? `https://${site}/?ref=${row.code}` : ''));
    setTouched(false);
    save.reset();
    setEditing(true);
  };
  const serverError = save.isError ? errorText(save.error) : off.isError ? errorText(off.error) : null;
  return (
    <div className="mailbox__attr" data-on={on || undefined}>
      <div className="mailbox__attr-line">
        <label className="toggle">
          <input
            type="checkbox"
            role="switch"
            className="toggle__input"
            checked={on || editing}
            disabled={!manage || busy}
            aria-describedby={`${ids}-state`}
            onChange={(e) => {
              if (e.target.checked) open();
              else if (editing && !on) setEditing(false);
              else off.mutate();
            }}
          />
          <span className="toggle__track" aria-hidden="true" />
          <span className="toggle__label">Website attribution</span>
        </label>
        <span id={`${ids}-state`} className="mailbox__attr-state">
          {on && row.url ? (
            <span className="cell-mono mailbox__attr-url" title={row.url}>
              {displayWebsiteLink(row.url)}
            </span>
          ) : editing ? null : (
            <span className="faint">Off</span>
          )}
        </span>
        {on && manage && !editing ? (
          <span className="mailbox__attr-actions">
            <button type="button" className="btn btn--ghost btn--small" disabled={busy} onClick={open}>
              Edit
            </button>
            <button
              type="button"
              className="btn btn--ghost btn--small"
              disabled={busy}
              onClick={() => {
                off.mutate();
              }}
            >
              {off.isPending ? 'Turning off…' : 'Disable'}
            </button>
          </span>
        ) : null}
      </div>
      {on && row.outdated && !editing ? (
        <p className="mailbox__problem">
          This link points to another website than {site}. It is not used until you edit and save it again.
        </p>
      ) : null}
      {editing ? (
        <form
          className="mailbox__attr-form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            setTouched(true);
            if (check.ok) save.mutate(check.url);
          }}
        >
          <div className="field">
            <label htmlFor={`${ids}-url`}>Website URL with reference code</label>
            <input
              id={`${ids}-url`}
              className="input cell-mono"
              type="url"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              value={url}
              maxLength={300}
              placeholder={`https://${site ?? 'portfolio.example'}/?ref=m1`}
              aria-invalid={problem ? true : undefined}
              aria-describedby={`${ids}-hint`}
              onChange={(e) => {
                setUrl(e.target.value);
              }}
              onBlur={() => {
                if (url.trim()) setTouched(true);
              }}
            />
            <p id={`${ids}-hint`} className={problem || serverError ? 'field__error' : 'field__hint'} role="status">
              {problem ??
                serverError ??
                `A direct https link with one ref code that names ${email}, never a recipient. Campaigns use it only where you turn attribution on.`}
            </p>
          </div>
          <div className="actions">
            <button type="submit" className="btn btn--primary btn--small" disabled={busy || !url.trim()}>
              {save.isPending ? 'Saving…' : 'Save'}
            </button>
            <button
              type="button"
              className="btn btn--ghost btn--small"
              disabled={busy}
              onClick={() => {
                setEditing(false);
                save.reset();
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : null}
      {!editing && off.isError ? <p className="mailbox__problem">{errorText(off.error)}</p> : null}
    </div>
  );
}
