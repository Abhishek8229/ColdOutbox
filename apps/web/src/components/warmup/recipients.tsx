import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import type {
  PlacementOverview,
  TestRecipientRequest,
  TestRecipientUpdate,
  WarmupOverview,
} from '@coldoutbox/contracts';
import { getPlacementTests, removeWarmupRecipient, saveWarmupRecipient, updateWarmupRecipient } from '../../api.ts';
import { PlacementResults } from '../../pages/PlacementTestsPage.tsx';
import { workspaceKey } from '../AppShell.tsx';
import { ConfirmDialog } from '../ConfirmDialog.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDate } from '../common.tsx';
import { Badge, n } from '../leads.tsx';
import { useWarmupMutation, warmupKey, type WarmupRecipient } from './data.ts';
import { TestSchedule } from './schedule.tsx';

const SHOWN = 100;

export function Recipients({ workspaceId, data }: { workspaceId: string; data: WarmupOverview }) {
  return (
    <div className="stack">
      <RecipientList workspaceId={workspaceId} data={data} />
      <TestSchedule workspaceId={workspaceId} data={data} />
      <RecordedResults workspaceId={workspaceId} />
    </div>
  );
}

type Asking = { kind: 'label' | 'consent' | 'remove'; recipient: WarmupRecipient } | null;

function RecipientList({ workspaceId, data }: { workspaceId: string; data: WarmupOverview }) {
  const id = useId();
  const [address, setAddress] = useState('');
  const [label, setLabel] = useState('');
  const [consent, setConsent] = useState(false);
  const [asking, setAsking] = useState<Asking>(null);
  const [newLabel, setNewLabel] = useState('');
  const [all, setAll] = useState(false);
  const add = useWarmupMutation(
    workspaceId,
    (input: TestRecipientRequest) => saveWarmupRecipient(workspaceId, input),
    () => {
      setAddress('');
      setLabel('');
      setConsent(false);
    },
  );
  const act = useWarmupMutation(
    workspaceId,
    (
      input:
        | { kind: 'update'; id: string; change: TestRecipientUpdate }
        | { kind: 'consent' | 'remove'; r: WarmupRecipient },
    ) =>
      input.kind === 'update'
        ? updateWarmupRecipient(workspaceId, input.id, input.change)
        : input.kind === 'remove'
          ? removeWarmupRecipient(workspaceId, input.r.id)
          : saveWarmupRecipient(workspaceId, {
              address: input.r.address,
              ...(input.r.label ? { label: input.r.label } : {}),
              consent: true,
            }),
    () => {
      setAsking(null);
    },
  );
  const open = (kind: NonNullable<Asking>['kind'], recipient: WarmupRecipient) => {
    act.reset();
    setNewLabel(recipient.label ?? '');
    setAsking({ kind, recipient });
  };
  const confirm = () => {
    if (!asking || act.isPending) return;
    const r = asking.recipient;
    if (asking.kind === 'label') act.mutate({ kind: 'update', id: r.id, change: { label: newLabel.trim() || null } });
    else act.mutate({ kind: asking.kind, r });
  };
  const shown = all ? data.recipients : data.recipients.slice(0, SHOWN);

  return (
    <section className="card" aria-labelledby={`${id}-t`}>
      <h2 id={`${id}-t`} className="card__title">
        Test recipients
      </h2>
      <p className="faint">
        People who agreed to receive your test messages, including your own personal Gmail or Outlook addresses. Leads
        cannot be test recipients.
      </p>
      {data.can.manage ? (
        <form
          className="stack stack--tight"
          onSubmit={(e) => {
            e.preventDefault();
            if (address.trim() && consent && !add.isPending)
              add.mutate({ address: address.trim(), ...(label.trim() ? { label: label.trim() } : {}), consent: true });
          }}
        >
          <div className="form-grid">
            <div className="field">
              <label htmlFor={`${id}-a`}>Email address</label>
              <input
                id={`${id}-a`}
                className="input"
                type="email"
                required
                maxLength={254}
                value={address}
                onChange={(e) => {
                  setAddress(e.target.value);
                }}
              />
            </div>
            <div className="field">
              <label htmlFor={`${id}-n`}>Name (optional)</label>
              <input
                id={`${id}-n`}
                className="input"
                maxLength={100}
                value={label}
                onChange={(e) => {
                  setLabel(e.target.value);
                }}
              />
            </div>
          </div>
          <label className="choice">
            <input
              type="checkbox"
              required
              checked={consent}
              onChange={(e) => {
                setConsent(e.target.checked);
              }}
            />
            <span>This person agreed to receive test messages</span>
          </label>
          {add.isError ? (
            <p className="notice notice--error" role="alert">
              {errorText(add.error)}
            </p>
          ) : null}
          <div className="actions">
            <button
              type="submit"
              className="btn btn--secondary"
              disabled={!address.trim() || !consent || add.isPending}
            >
              Add recipient
            </button>
          </div>
        </form>
      ) : (
        <p className="faint">Only an owner can add test recipients.</p>
      )}
      {act.isError && !asking ? (
        <p className="notice notice--error" role="alert">
          {errorText(act.error)}
        </p>
      ) : null}
      {data.recipients.length === 0 ? (
        <p className="faint">No test recipients yet.</p>
      ) : (
        <ul className="warmup-list" aria-label="Test recipient list">
          {shown.map((r) => (
            <li key={r.id} aria-label={r.address}>
              <div className="warmup-list__text">
                <strong>{r.label ?? r.address}</strong>
                {r.label ? <span className="cell-mono">{r.address}</span> : null}
                <span className="badges">
                  {r.disabledAt ? <Badge tone="muted">Disabled</Badge> : null}
                  {r.blocked ? <Badge tone="down">Opted out / blocked</Badge> : null}
                  {r.isLead ? <Badge tone="warn">Is a lead</Badge> : null}
                  {r.consentAt ? null : <Badge tone="warn">No recorded consent</Badge>}
                </span>
                <span className="faint">
                  {r.lastTestedAt ? `Last tested ${formatDate(r.lastTestedAt)}` : 'Never tested'}
                </span>
              </div>
              <div className="actions">
                {data.can.manage && !r.consentAt && !r.isLead ? (
                  <button
                    type="button"
                    className="btn btn--secondary btn--small"
                    aria-label={`Record consent for ${r.address}`}
                    onClick={() => {
                      open('consent', r);
                    }}
                  >
                    Record consent
                  </button>
                ) : null}
                {data.can.manage ? (
                  <button
                    type="button"
                    className="btn btn--ghost btn--small"
                    aria-label={`Edit name for ${r.address}`}
                    onClick={() => {
                      open('label', r);
                    }}
                  >
                    Edit name
                  </button>
                ) : null}
                {(r.disabledAt ? data.can.manage : data.can.pause) ? (
                  <button
                    type="button"
                    className="btn btn--ghost btn--small"
                    disabled={act.isPending}
                    aria-label={`${r.disabledAt ? 'Enable' : 'Disable'} ${r.address}`}
                    onClick={() => {
                      act.mutate({ kind: 'update', id: r.id, change: { enabled: r.disabledAt !== null } });
                    }}
                  >
                    {r.disabledAt ? 'Enable' : 'Disable'}
                  </button>
                ) : null}
                {data.can.manage ? (
                  <button
                    type="button"
                    className="btn btn--ghost btn--small"
                    aria-label={`Remove ${r.address}`}
                    onClick={() => {
                      open('remove', r);
                    }}
                  >
                    Remove
                  </button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
      {data.recipients.length > SHOWN ? (
        <div className="actions">
          <button
            type="button"
            className="btn btn--ghost btn--small"
            onClick={() => {
              setAll((v) => !v);
            }}
          >
            {all ? `Show first ${String(SHOWN)}` : `Show all ${n(data.recipients.length)} recipients`}
          </button>
        </div>
      ) : null}
      <ConfirmDialog
        open={asking !== null}
        title={
          asking?.kind === 'remove'
            ? 'Remove this test recipient?'
            : asking?.kind === 'consent'
              ? 'Record consent?'
              : 'Edit name'
        }
        confirmLabel={
          asking?.kind === 'remove' ? 'Remove' : asking?.kind === 'consent' ? 'Record consent' : 'Save name'
        }
        tone={asking?.kind === 'remove' ? 'danger' : 'primary'}
        busy={act.isPending}
        error={act.isError ? errorText(act.error) : null}
        onConfirm={confirm}
        onClose={() => {
          setAsking(null);
        }}
      >
        {asking?.kind === 'remove' ? (
          <p>{asking.recipient.address} will no longer receive test messages.</p>
        ) : asking?.kind === 'consent' ? (
          <p>Confirm that {asking.recipient.address} agreed to receive test messages. The recipient is also enabled.</p>
        ) : (
          <div className="field">
            <label htmlFor={`${id}-edit`}>Recipient name</label>
            <input
              id={`${id}-edit`}
              className="input"
              maxLength={100}
              value={newLabel}
              onChange={(e) => {
                setNewLabel(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') confirm();
              }}
            />
          </div>
        )}
      </ConfirmDialog>
    </section>
  );
}

/** The same recorded tests as the placement tests page: a person says where each one arrived. */
function RecordedResults({ workspaceId }: { workspaceId: string }) {
  const client = useQueryClient();
  const key = [...workspaceKey(workspaceId), 'placement-tests'] as const;
  const data = useQuery({ queryKey: key, queryFn: () => getPlacementTests(workspaceId), refetchInterval: 15_000 });
  return (
    <section className="stack stack--tight" aria-labelledby="recorded-title">
      <h2 id="recorded-title" className="card__title">
        Recorded results
      </h2>
      <p className="faint">
        Open the test mailbox, look where the message arrived and record Inbox, Promotions, Spam or Not received. A test
        stays pending until you record it.
      </p>
      {data.isPending ? (
        <SkeletonRows rows={3} label="Loading recorded results" />
      ) : data.isError ? (
        <ErrorNotice error={data.error} onRetry={() => void data.refetch()} />
      ) : (
        <PlacementResults
          workspaceId={workspaceId}
          data={data.data}
          onChange={(next: PlacementOverview) => {
            client.setQueryData(key, next);
            void client.invalidateQueries({ queryKey: warmupKey(workspaceId) });
          }}
        />
      )}
    </section>
  );
}
