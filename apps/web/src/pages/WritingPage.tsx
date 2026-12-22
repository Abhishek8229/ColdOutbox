import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { NavLink } from 'react-router';
import type { AiOverview } from '@coldoutbox/contracts';
import { SAMPLE_LIMITS } from '@coldoutbox/core';
import {
  addSample,
  deleteSample,
  getAiOverview,
  getSamples,
  removeAiKey,
  saveAiKey,
  setReplySuggestions,
} from '../api.ts';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { Badge } from '../components/leads.tsx';

export const aiKey = (workspaceId: string) => ['workspace', workspaceId, 'ai'] as const;
export const samplesKey = (workspaceId: string) => ['workspace', workspaceId, 'samples'] as const;

/** The two screens under the Writing and AI tab: samples and keys, and (S08) credits and purchases. */
export function WritingTabs({ workspaceId }: { workspaceId: string }) {
  return (
    <nav className="subtabs" aria-label="Writing and AI">
      <NavLink end to={`/w/${workspaceId}/writing`} className="subtab">
        Samples and keys
      </NavLink>
      <NavLink to={`/w/${workspaceId}/writing/credits`} className="subtab">
        Credits and purchases
      </NavLink>
    </nav>
  );
}

/**
 * Writing and AI (1.43, 1.44, KEY): what AI help is available on this
 * server and who would pay, the workspace's own provider key, whether
 * replies may get AI label suggestions, and the writing samples the team
 * supplied. Everything works without AI: drafts can always be written by
 * hand or pasted from another tool.
 */
export function WritingPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Writing and AI · ${workspace.name}`);
  const overview = useQuery({ queryKey: aiKey(workspace.id), queryFn: () => getAiOverview(workspace.id) });
  if (!workspace.permissions.includes('samples.manage')) {
    return (
      <section className="empty-state" aria-labelledby="no-writing">
        <h1 id="no-writing">Your role does not include writing samples or AI settings.</h1>
      </section>
    );
  }
  return (
    <div className="stack">
      <header className="page-head">
        <p className="eyebrow">{workspace.name}</p>
        <h1>Writing and AI</h1>
        <p className="lead">
          AI help is optional. Every draft can be written by hand or pasted from another tool, and every AI draft is
          reviewed and approved like a hand edit. AI never approves, schedules or sends anything.
        </p>
        {workspace.permissions.includes('credits.view') ? <WritingTabs workspaceId={workspace.id} /> : null}
      </header>
      {overview.isPending ? (
        <SkeletonRows rows={4} label="Loading AI settings" />
      ) : overview.isError ? (
        <ErrorNotice error={overview.error} onRetry={() => void overview.refetch()} />
      ) : (
        <AiSection workspaceId={workspace.id} o={overview.data} />
      )}
      <Samples workspaceId={workspace.id} />
    </div>
  );
}

function AiSection({ workspaceId, o }: { workspaceId: string; o: AiOverview }) {
  const client = useQueryClient();
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const [removing, setRemoving] = useState(false);
  const ids = { key: useId(), secret: useId(), suggest: useId() };
  const update = (next: AiOverview) => {
    client.setQueryData(aiKey(workspaceId), next);
  };
  const save = useMutation({
    mutationFn: () => saveAiKey(workspaceId, apiKey.trim(), apiSecret.trim() || undefined),
    onSuccess: (next) => {
      setApiKey('');
      setApiSecret('');
      update(next);
    },
  });
  const remove = useMutation({
    mutationFn: () => removeAiKey(workspaceId),
    onSuccess: (next) => {
      setRemoving(false);
      update(next);
    },
  });
  const suggestions = useMutation({
    mutationFn: (on: boolean) => setReplySuggestions(workspaceId, on),
    onSuccess: update,
  });
  return (
    <>
      <section className="card" aria-labelledby="ai-title">
        <div className="card__head">
          <h2 id="ai-title" className="card__title">
            AI writing on this server
          </h2>
          <Badge tone={o.mode === 'off' ? 'muted' : o.mode === 'simulated' ? 'info' : 'ok'}>
            {o.mode === 'off' ? 'Off' : o.mode === 'simulated' ? 'Simulated' : 'Live'}
          </Badge>
        </div>
        <p>{o.explanation}</p>
        <h3 className="subhead">Who would pay for an AI draft</h3>
        <ul className="plain-list payer-list">
          {o.payers.map((p) => (
            <li key={p.payer}>
              <strong>{p.label}</strong>{' '}
              <Badge tone={p.available ? 'ok' : 'muted'}>{p.available ? 'Available' : 'Not available'}</Badge>
              <span className="cell-sub">{p.explanation}</span>
              <span className="cell-sub">{p.costText}</span>
              {p.reason ? <span className="cell-sub">{p.reason}</span> : null}
              <span className="cell-sub">
                Provider: {p.provider}
                {p.model ? ` · model ${p.model}` : ''} ·{' '}
                {p.external ? 'the request leaves this server' : 'nothing leaves this server'}
              </span>
            </li>
          ))}
        </ul>
        <p className="faint">
          A draft request uses only the lead fields the campaign allows, your own brief, approved research facts and the
          samples you choose. It never includes credentials, other people’s data or your inbox. If the chosen way to pay
          fails, nothing else is tried. The free trial and purchased drafting units are under Credits and purchases.
        </p>
      </section>

      <section className="card" aria-labelledby="key-title">
        <div className="card__head">
          <h2 id="key-title" className="card__title">
            Your own Wiro key
          </h2>
        </div>
        {o.credential ? (
          <div className="well">
            <p>
              Key ending <span className="cell-mono">…{o.credential.hint}</span> saved by{' '}
              {o.credential.configuredBy ?? 'an owner'} on {formatDateTime(o.credential.configuredAt)}.
            </p>
            {o.credential.lastStatus ? (
              <p className="faint">
                Last result:{' '}
                {o.credential.lastStatus === 'auth_failed' ? 'Wiro refused the key' : o.credential.lastStatus}
                {o.credential.lastUsedAt ? ` (${formatDateTime(o.credential.lastUsedAt)})` : ''}.
              </p>
            ) : null}
            {o.can.manage ? (
              <button
                type="button"
                className="btn btn--secondary btn--small"
                onClick={() => {
                  setRemoving(true);
                }}
              >
                Remove key
              </button>
            ) : null}
          </div>
        ) : (
          <p className="faint">No key saved.</p>
        )}
        {o.can.manage && o.credentialAllowed ? (
          <form
            className="form-row"
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate();
            }}
          >
            <div className="field">
              <label htmlFor={ids.key}>API key</label>
              <input
                id={ids.key}
                className="input"
                autoComplete="off"
                spellCheck={false}
                value={apiKey}
                maxLength={200}
                onChange={(e) => {
                  setApiKey(e.target.value);
                }}
              />
            </div>
            <div className="field">
              <label htmlFor={ids.secret}>API secret (for signature authentication)</label>
              <input
                id={ids.secret}
                className="input"
                type="password"
                autoComplete="off"
                value={apiSecret}
                maxLength={200}
                onChange={(e) => {
                  setApiSecret(e.target.value);
                }}
              />
            </div>
            <button type="submit" className="btn btn--primary" disabled={save.isPending || apiKey.trim().length < 8}>
              {o.credential ? 'Replace key' : 'Save key'}
            </button>
            {save.isError ? <ErrorNotice error={save.error} /> : null}
          </form>
        ) : (
          <p className="faint">
            {o.credentialAllowed
              ? 'Only an owner can save or remove the workspace’s key.'
              : 'Personal keys can be saved only when the server runs with AI_DRAFTS=live.'}
          </p>
        )}
        <p className="faint">
          The key is sealed on the server and never shown again or sent to the browser. Wiro charges your Wiro account
          for each request; check Wiro’s terms and prices before using it.
        </p>
        <ConfirmDialog
          open={removing}
          title="Remove the Wiro key"
          confirmLabel="Remove"
          busy={remove.isPending}
          error={remove.error ? errorText(remove.error) : null}
          onConfirm={() => {
            remove.mutate();
          }}
          onClose={() => {
            setRemoving(false);
          }}
        >
          <p>AI drafts with your own key stop working until a key is saved again. Manual writing keeps working.</p>
        </ConfirmDialog>
      </section>

      <section className="card" aria-labelledby="labels-title">
        <div className="card__head">
          <h2 id="labels-title" className="card__title">
            Reply labels
          </h2>
        </div>
        <p>
          Anyone who can read a mailbox can label its human replies as interested, not interested, referral or unclear.
          Labels never send a reply, never restart a stopped sequence and never change opt-out handling.
        </p>
        <label className="check" htmlFor={ids.suggest}>
          <input
            id={ids.suggest}
            type="checkbox"
            checked={o.replySuggestions.enabled}
            disabled={!o.can.manage || suggestions.isPending}
            onChange={(e) => {
              suggestions.mutate(e.target.checked);
            }}
          />{' '}
          Offer AI label suggestions in the inbox (a person still confirms each label)
        </label>
        {o.replySuggestions.reason ? <p className="faint">{o.replySuggestions.reason}</p> : null}
        {suggestions.isError ? <ErrorNotice error={suggestions.error} /> : null}
      </section>
    </>
  );
}

function Samples({ workspaceId }: { workspaceId: string }) {
  const client = useQueryClient();
  const list = useQuery({ queryKey: samplesKey(workspaceId), queryFn: () => getSamples(workspaceId) });
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const ids = { title: useId(), body: useId() };
  const add = useMutation({
    mutationFn: () => addSample(workspaceId, title.trim(), body),
    onSuccess: (next) => {
      setTitle('');
      setBody('');
      client.setQueryData(samplesKey(workspaceId), next);
      void client.invalidateQueries({ queryKey: aiKey(workspaceId) });
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => deleteSample(workspaceId, id),
    onSuccess: (next) => {
      setRemoving(null);
      client.setQueryData(samplesKey(workspaceId), next);
      void client.invalidateQueries({ queryKey: aiKey(workspaceId) });
    },
  });
  return (
    <section className="card" aria-labelledby="samples-title">
      <div className="card__head">
        <h2 id="samples-title" className="card__title">
          Writing samples
        </h2>
        {list.data ? (
          <p className="readout">
            {list.data.samples.length} of {list.data.limit}
          </p>
        ) : null}
      </div>
      <p className="faint">
        Paste a few emails you wrote yourself so AI drafts can match your tone and length. Samples are never collected
        from your inbox. A campaign uses only the samples chosen for it, and only their style, never their facts.
      </p>
      {list.isPending ? (
        <SkeletonRows rows={3} label="Loading samples" />
      ) : list.isError ? (
        <ErrorNotice error={list.error} onRetry={() => void list.refetch()} />
      ) : list.data.samples.length === 0 ? (
        <p className="faint">No samples yet.</p>
      ) : (
        <ul className="plain-list sample-list">
          {list.data.samples.map((s) => (
            <li key={s.id} className="sample">
              <div className="sample__head">
                <strong>{s.title}</strong>
                <span className="faint">
                  {s.createdBy ?? 'A member'} · {formatDateTime(s.createdAt)}
                </span>
              </div>
              <div className="actions">
                <button
                  type="button"
                  className="btn btn--secondary btn--small"
                  aria-expanded={open === s.id}
                  onClick={() => {
                    setOpen(open === s.id ? null : s.id);
                  }}
                >
                  {open === s.id ? 'Hide' : 'Read'}
                </button>
                <button
                  type="button"
                  className="btn btn--secondary btn--small"
                  onClick={() => {
                    setRemoving(s.id);
                  }}
                >
                  Remove
                </button>
              </div>
              {open === s.id ? <pre className="well well--message sample__body">{s.body}</pre> : null}
            </li>
          ))}
        </ul>
      )}
      <form
        className="stack stack--tight"
        onSubmit={(e) => {
          e.preventDefault();
          add.mutate();
        }}
      >
        <h3 className="subhead">Add a sample</h3>
        <div className="field">
          <label htmlFor={ids.title}>Title</label>
          <input
            id={ids.title}
            className="input"
            value={title}
            maxLength={SAMPLE_LIMITS.title}
            onChange={(e) => {
              setTitle(e.target.value);
            }}
          />
        </div>
        <div className="field">
          <label htmlFor={ids.body}>Text</label>
          <textarea
            id={ids.body}
            className="textarea textarea--mail"
            rows={8}
            value={body}
            maxLength={SAMPLE_LIMITS.body}
            onChange={(e) => {
              setBody(e.target.value);
            }}
          />
          <p className="field__hint">Plain text. Remove other people’s names and addresses before pasting.</p>
        </div>
        <div className="actions">
          <button
            type="submit"
            className="btn btn--primary"
            disabled={add.isPending || !title.trim() || body.trim().length < 20}
          >
            Add sample
          </button>
        </div>
        {add.isError ? <ErrorNotice error={add.error} /> : null}
      </form>
      <ConfirmDialog
        open={removing !== null}
        title="Remove this sample"
        confirmLabel="Remove"
        busy={remove.isPending}
        error={remove.error ? errorText(remove.error) : null}
        onConfirm={() => {
          if (removing) remove.mutate(removing);
        }}
        onClose={() => {
          setRemoving(null);
        }}
      >
        <p>
          Its text is deleted. Drafts already written keep their text; their history says a removed sample was used.
        </p>
      </ConfirmDialog>
    </section>
  );
}
