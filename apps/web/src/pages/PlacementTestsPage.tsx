import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { Link } from 'react-router';
import type { PlacementOverview } from '@coldoutbox/contracts';
import {
  AUTH_RESULTS,
  PLACEMENT_CHOICES,
  PLACEMENT_FOLDER_TEXT,
  TEST_PROVIDERS,
  TEST_PROVIDER_TEXT,
} from '@coldoutbox/core';
import {
  addTestAddress,
  getPlacementTests,
  newOperationKey,
  recordPlacementObservation,
  removeTestAddress,
  sendPlacementTest,
} from '../api.ts';
import { useWorkspaceOutlet, workspaceKey } from '../components/AppShell.tsx';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import { BanIcon, GaugeIcon, LockIcon } from '../components/icons.ts';
import { Badge, formatDay } from '../components/leads.tsx';
import { EmptyArt } from '../components/protection.tsx';

const AUTH_TEXT: Record<(typeof AUTH_RESULTS)[number], string> = {
  pass: 'Pass',
  fail: 'Fail',
  none: 'None',
  not_checked: 'Not checked',
};

/**
 * Optional manual inbox placement tests (2.04): a person sends one plain
 * message to an address an owner authorized for tests, opens that mailbox
 * themselves and records the folder, the provider, the date and the SPF, DKIM
 * and DMARC results they saw in the headers. A provider acceptance is never
 * recorded as "Inbox"; only a person's observation is.
 */
export function PlacementTestsPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Placement tests · ${workspace.name}`);
  const client = useQueryClient();
  const key = [...workspaceKey(workspace.id), 'placement-tests'] as const;
  const data = useQuery({
    queryKey: key,
    queryFn: () => getPlacementTests(workspace.id),
    refetchInterval: 15_000,
  });
  const set = (next: PlacementOverview) => {
    client.setQueryData(key, next);
  };
  return (
    <div className="stack plc-page">
      <header className="tool-head">
        <div>
          <p className="crumbs">
            <Link to={`/w/${workspace.id}/deliverability`}>Deliverability</Link>
          </p>
          <h1 className="tool-head__title">Manual placement tests</h1>
          <p className="tool-head__lead">
            Optional. Send one plain message to a test mailbox you control, open it yourself and record where it landed
            and what its authentication results said.
          </p>
        </div>
      </header>
      <ul className="plc-rules" aria-label="Rules for placement tests">
        <li>
          <LockIcon size={14} aria-hidden="true" />
          Only to addresses an owner authorized here
        </li>
        <li>
          <BanIcon size={14} aria-hidden="true" />
          Never to leads or personal Gmail
        </li>
        <li>
          <GaugeIcon size={14} aria-hidden="true" />
          Counts against the same limits as every other message
        </li>
      </ul>
      {data.isPending ? (
        <SkeletonRows rows={4} label="Loading placement tests" />
      ) : data.isError ? (
        <ErrorNotice error={data.error} onRetry={() => void data.refetch()} />
      ) : (
        <>
          <div className="plc-grid">
            <Addresses workspaceId={workspace.id} data={data.data} onChange={set} />
            <SendTest workspaceId={workspace.id} data={data.data} onSent={() => void data.refetch()} />
          </div>
          <PlacementResults workspaceId={workspace.id} data={data.data} onChange={set} />
        </>
      )}
    </div>
  );
}

function Addresses({
  workspaceId,
  data,
  onChange,
}: {
  workspaceId: string;
  data: PlacementOverview;
  onChange: (d: PlacementOverview) => void;
}) {
  const id = useId();
  const [address, setAddress] = useState('');
  const add = useMutation({
    mutationFn: () => addTestAddress(workspaceId, address.trim()),
    onSuccess: (d) => {
      setAddress('');
      onChange(d);
    },
  });
  const remove = useMutation({
    mutationFn: (addressId: string) => removeTestAddress(workspaceId, addressId),
    onSuccess: onChange,
  });
  return (
    <section className="card" aria-labelledby={`${id}-t`}>
      <div className="card__head">
        <h2 id={`${id}-t`} className="card__title">
          Authorized test addresses
        </h2>
      </div>
      {data.addresses.length === 0 ? (
        <p className="quiet-empty">
          None yet.{data.can.manageAddresses ? ' Add a test mailbox you control.' : ' An owner adds them.'}
        </p>
      ) : (
        <ul className="plc-addresses">
          {data.addresses.map((a) => (
            <li key={a.id} className="plc-address">
              <div>
                <span className="cell-mono">{a.address}</span>
                <span className="faint">
                  Added {formatDateTime(a.addedAt)}
                  {a.addedBy ? ` by ${a.addedBy}` : ''}
                </span>
              </div>
              {data.can.manageAddresses ? (
                <button
                  type="button"
                  className="btn btn--ghost btn--small"
                  disabled={remove.isPending}
                  aria-label={`Remove ${a.address}`}
                  onClick={() => {
                    remove.mutate(a.id);
                  }}
                >
                  Remove
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {data.can.manageAddresses ? (
        <form
          className="form form--inline"
          onSubmit={(e) => {
            e.preventDefault();
            if (address.trim() && !add.isPending) add.mutate();
          }}
        >
          <div className="field">
            <label htmlFor={`${id}-a`}>Test address</label>
            <input
              id={`${id}-a`}
              className="input"
              type="email"
              maxLength={254}
              value={address}
              onChange={(e) => {
                setAddress(e.target.value);
              }}
            />
          </div>
          <button type="submit" className="btn btn--secondary" disabled={!address.trim() || add.isPending}>
            Authorize address
          </button>
        </form>
      ) : null}
      {add.isError ? <p className="notice notice--error">{errorText(add.error)}</p> : null}
    </section>
  );
}

function SendTest({ workspaceId, data, onSent }: { workspaceId: string; data: PlacementOverview; onSent: () => void }) {
  const id = useId();
  const usable = data.mailboxes.filter((m) => m.connected && m.canSend);
  const [mailboxId, setMailboxId] = useState('');
  const [address, setAddress] = useState('');
  const [subject, setSubject] = useState('Placement test');
  const [body, setBody] = useState('This is a manual placement test. No reply is needed.');
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState(newOperationKey);
  const send = useMutation({
    mutationFn: () => sendPlacementTest(workspaceId, { operationKey: key, mailboxId, address, subject, body }),
    onSuccess: () => {
      setOpen(false);
      setKey(newOperationKey());
      onSent();
    },
  });
  if (!data.can.send) {
    return (
      <section className="card" aria-labelledby={`${id}-t`}>
        <div className="card__head">
          <h2 id={`${id}-t`} className="card__title">
            Send a test
          </h2>
          <Badge tone="muted">{data.outbound === 'off' ? 'Sending off' : 'Not your role'}</Badge>
        </div>
        <p className="quiet-empty">
          {data.outbound === 'off'
            ? 'Sending is turned off on this server, so no test can be sent.'
            : 'Your role cannot send placement tests.'}
        </p>
      </section>
    );
  }
  const sender = usable.find((m) => m.id === mailboxId);
  const ready = Boolean(sender && address && subject.trim() && body.trim());
  return (
    <section className="card" aria-labelledby={`${id}-t`}>
      <div className="card__head">
        <h2 id={`${id}-t`} className="card__title">
          Send a test
        </h2>
      </div>
      <div className="form-grid">
        <div className="field">
          <label htmlFor={`${id}-m`}>From mailbox</label>
          <select
            id={`${id}-m`}
            className="select"
            value={mailboxId}
            onChange={(e) => {
              setMailboxId(e.target.value);
            }}
          >
            <option value="">Choose a mailbox with send permission</option>
            {usable.map((m) => (
              <option key={m.id} value={m.id}>
                {m.email}
                {m.simulated ? ' (simulated)' : ''}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${id}-to`}>To test address</label>
          <select
            id={`${id}-to`}
            className="select"
            value={address}
            onChange={(e) => {
              setAddress(e.target.value);
            }}
          >
            <option value="">Choose an authorized address</option>
            {data.addresses.map((a) => (
              <option key={a.id} value={a.address}>
                {a.address}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${id}-s`}>Subject</label>
          <input
            id={`${id}-s`}
            className="input"
            maxLength={200}
            value={subject}
            onChange={(e) => {
              setSubject(e.target.value);
            }}
          />
        </div>
      </div>
      <div className="field">
        <label htmlFor={`${id}-b`}>Plain text</label>
        <textarea
          id={`${id}-b`}
          className="input"
          rows={4}
          maxLength={5000}
          value={body}
          onChange={(e) => {
            setBody(e.target.value);
          }}
        />
      </div>
      <div className="actions">
        <button
          type="button"
          className="btn btn--primary"
          disabled={!ready}
          onClick={() => {
            setOpen(true);
          }}
        >
          Review and send test
        </button>
      </div>
      <ConfirmDialog
        open={open}
        title="Send this placement test?"
        confirmLabel="Send test"
        tone="primary"
        busy={send.isPending}
        error={send.isError ? errorText(send.error) : null}
        onConfirm={() => {
          send.mutate();
        }}
        onClose={() => {
          setOpen(false);
        }}
      >
        <dl className="facts">
          <div>
            <dt>From</dt>
            <dd>{sender?.email}</dd>
          </div>
          <div>
            <dt>To</dt>
            <dd>{address}</dd>
          </div>
          <div>
            <dt>Subject</dt>
            <dd>{subject}</dd>
          </div>
        </dl>
        <pre className="mail-body">{body}</pre>
        <p className="faint">
          One message, sent by the worker after the same checks as every other message, and counted against the
          mailbox’s limits.
        </p>
      </ConfirmDialog>
    </section>
  );
}

/** The recorded tests with the dialog to record what a person saw. Also shown on the Warm-up page. */
export function PlacementResults({
  workspaceId,
  data,
  onChange,
}: {
  workspaceId: string;
  data: PlacementOverview;
  onChange: (d: PlacementOverview) => void;
}) {
  if (data.tests.length === 0) {
    return (
      <section className="card" aria-label="Test results">
        <div className="empty-state empty-state--art empty-state--inline">
          <EmptyArt kind="mailbox" chips={['SPF', 'DKIM', 'DMARC']} />
          <p>No tests yet.</p>
        </div>
      </section>
    );
  }
  return (
    <section className="card" aria-label="Test results">
      <div className="card__head">
        <h2 className="card__title">Tests and what was observed</h2>
      </div>
      <div className="table-scroll">
        <table className="grid">
          <thead>
            <tr>
              <th scope="col">Test</th>
              <th scope="col">Sending</th>
              <th scope="col">Observed by a person</th>
              <th scope="col">
                <span className="visually-hidden">Record</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {data.tests.map((t) => (
              <tr key={t.id}>
                <th scope="row">
                  {t.sender} → {t.address}
                  <span className="cell-sub">{formatDateTime(t.createdAt)}</span>
                </th>
                <td>
                  <Badge
                    tone={
                      t.status === 'accepted' || t.status === 'sent'
                        ? 'info'
                        : t.status === 'unknown' || t.status === 'failed'
                          ? 'down'
                          : 'muted'
                    }
                  >
                    {t.statusLabel}
                  </Badge>
                  {t.reasonText ? <span className="cell-sub">{t.reasonText}</span> : null}
                </td>
                <td>
                  {t.observed ? (
                    <>
                      {t.observed.folderLabel} at {t.observed.testProvider}, {formatDay(t.observed.observedOn)}
                      <span className="plc-auth">
                        {(['spf', 'dkim', 'dmarc'] as const).map((k) => (
                          <Badge
                            key={k}
                            tone={t.observed?.[k] === 'pass' ? 'ok' : t.observed?.[k] === 'fail' ? 'down' : 'muted'}
                          >
                            {k.toUpperCase()} {AUTH_TEXT[t.observed?.[k] ?? 'not_checked']}
                          </Badge>
                        ))}
                      </span>
                      {t.observed.observedBy ? (
                        <span className="cell-sub">Recorded by {t.observed.observedBy}</span>
                      ) : null}
                    </>
                  ) : (
                    <span className="faint">Not recorded yet</span>
                  )}
                </td>
                <td>
                  {data.can.send && (t.status === 'accepted' || t.status === 'sent') ? (
                    <Observe workspaceId={workspaceId} testId={t.id} onChange={onChange} />
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Observe({
  workspaceId,
  testId,
  onChange,
}: {
  workspaceId: string;
  testId: string;
  onChange: (d: PlacementOverview) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [folder, setFolder] = useState<(typeof PLACEMENT_CHOICES)[number]>('inbox');
  const [provider, setProvider] = useState<(typeof TEST_PROVIDERS)[number]>('google_workspace');
  const [day, setDay] = useState(() => new Date().toISOString().slice(0, 10));
  const [auth, setAuth] = useState({ spf: 'not_checked', dkim: 'not_checked', dmarc: 'not_checked' });
  const [note, setNote] = useState('');
  const save = useMutation({
    mutationFn: () =>
      recordPlacementObservation(workspaceId, testId, {
        folder,
        testProvider: provider,
        observedOn: day,
        ...auth,
        ...(note.trim() ? { note: note.trim() } : {}),
      }),
    onSuccess: (d) => {
      setOpen(false);
      onChange(d);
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
        Record what you saw
      </button>
      <ConfirmDialog
        open={open}
        title="Record the observed placement"
        confirmLabel="Record"
        tone="primary"
        busy={save.isPending}
        error={save.isError ? errorText(save.error) : null}
        onConfirm={() => {
          save.mutate();
        }}
        onClose={() => {
          setOpen(false);
        }}
      >
        <div className="form-grid">
          <div className="field">
            <label htmlFor={`${id}-f`}>Folder you found it in</label>
            <select
              id={`${id}-f`}
              className="select"
              value={folder}
              onChange={(e) => {
                setFolder(e.target.value as typeof folder);
              }}
            >
              {PLACEMENT_CHOICES.map((f) => (
                <option key={f} value={f}>
                  {PLACEMENT_FOLDER_TEXT[f]}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={`${id}-p`}>Test mailbox provider</label>
            <select
              id={`${id}-p`}
              className="select"
              value={provider}
              onChange={(e) => {
                setProvider(e.target.value as typeof provider);
              }}
            >
              {TEST_PROVIDERS.map((p) => (
                <option key={p} value={p}>
                  {TEST_PROVIDER_TEXT[p]}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={`${id}-d`}>Date observed</label>
            <input
              id={`${id}-d`}
              className="input"
              type="date"
              value={day}
              onChange={(e) => {
                setDay(e.target.value);
              }}
            />
          </div>
          {(['spf', 'dkim', 'dmarc'] as const).map((k) => (
            <div key={k} className="field">
              <label htmlFor={`${id}-${k}`}>{k.toUpperCase()} in the headers</label>
              <select
                id={`${id}-${k}`}
                className="select"
                value={auth[k]}
                onChange={(e) => {
                  setAuth((a) => ({ ...a, [k]: e.target.value }));
                }}
              >
                {AUTH_RESULTS.map((r) => (
                  <option key={r} value={r}>
                    {AUTH_TEXT[r]}
                  </option>
                ))}
              </select>
            </div>
          ))}
        </div>
        <div className="field">
          <label htmlFor={`${id}-n`}>Note (optional)</label>
          <input
            id={`${id}-n`}
            className="input"
            maxLength={300}
            value={note}
            onChange={(e) => {
              setNote(e.target.value);
            }}
          />
        </div>
      </ConfirmDialog>
    </>
  );
}
