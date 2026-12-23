import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import type { CreditsOverview, OrderView } from '@coldoutbox/contracts';
import { AI_PAYER_TEXT, STEP_LABELS } from '@coldoutbox/core';
import {
  cancelOrder,
  checkAiTask,
  checkOrder,
  claimTrial,
  getCreditHistory,
  getCredits,
  getOrders,
  newOperationKey,
  resolveAiTask,
  startCheckout,
} from '../api.ts';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { CreditsIcon, ReceiptIcon, SparklesIcon } from '../components/icons.ts';
import { Badge } from '../components/leads.tsx';
import { EmptyArt } from '../components/protection.tsx';
import { WritingTabs } from './WritingPage.tsx';

export const creditsKey = (workspaceId: string) => ['workspace', workspaceId, 'credits'] as const;
const ordersKey = (workspaceId: string) => ['workspace', workspaceId, 'orders'] as const;
const historyKey = (workspaceId: string) => ['workspace', workspaceId, 'credit-history'] as const;

/**
 * Credits and purchases (S08: TRY, PAY, BUD), under Writing and AI: the free
 * trial, drafting-unit balances and their history, hosted requests still in
 * progress, one-time packs and receipts. Manual writing and pasted text are
 * always free and never need anything on this page.
 */
export function CreditsPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Credits and purchases · ${workspace.name}`);
  const can = (p: string) => workspace.permissions.includes(p as never);
  const overview = useQuery({
    queryKey: creditsKey(workspace.id),
    queryFn: () => getCredits(workspace.id),
    enabled: can('credits.view'),
  });
  if (!can('credits.view')) {
    return (
      <section className="empty-state empty-state--art" aria-labelledby="no-credits">
        <EmptyArt kind="credits" />
        <h1 id="no-credits">Your role does not include drafting units or purchases.</h1>
        <p>Manual writing and pasted text never need them.</p>
      </section>
    );
  }
  return (
    <div className="stack cr-page">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Credits and purchases</h1>
          <p className="tool-head__lead">
            Drafting units pay for hosted AI drafts only. Writing by hand, editing and pasting text from another tool
            are always free.
          </p>
        </div>
      </header>
      <WritingTabs workspaceId={workspace.id} />
      {overview.isPending ? (
        <SkeletonRows rows={5} label="Loading credits" />
      ) : overview.isError ? (
        <ErrorNotice error={overview.error} onRetry={() => void overview.refetch()} />
      ) : (
        <>
          {can('billing.manage') ? <ReturnFromCheckout workspaceId={workspace.id} /> : null}
          <div className="cr-overview">
            <Trial workspaceId={workspace.id} o={overview.data} />
            <Balances o={overview.data} />
          </div>
          <ul className="cr-rules" aria-label="How drafting units are used">
            <li>One usable new draft uses one unit; writing it again uses another.</li>
            <li>A failed or empty draft uses nothing.</li>
            <li>
              Who pays is shown before each draft is written, and a request never switches to another way of paying.
            </li>
          </ul>
          {overview.data.pending.length > 0 ? <Pending workspaceId={workspace.id} o={overview.data} /> : null}
          {can('billing.manage') ? <Buy workspaceId={workspace.id} o={overview.data} /> : null}
          {can('billing.manage') ? <Orders workspaceId={workspace.id} /> : null}
          <History workspaceId={workspace.id} />
        </>
      )}
    </div>
  );
}

/** The figure people look for first, with its parts beside it. */
function Balance({
  left,
  leftLabel,
  parts,
  label,
}: {
  left: number;
  leftLabel: string;
  parts: { label: string; value: number }[];
  label: string;
}) {
  return (
    <div className="cr-balance">
      <p className="cr-balance__left">
        <strong>{left.toLocaleString('en')}</strong> <span>{leftLabel}</span>
      </p>
      <dl className="cr-balance__parts" aria-label={label}>
        {parts.map((p) => (
          <div key={p.label}>
            <dt>{p.label}</dt>
            <dd>{p.value.toLocaleString('en')}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function Trial({ workspaceId, o }: { workspaceId: string; o: CreditsOverview }) {
  const client = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const claim = useMutation({
    mutationFn: () => claimTrial(workspaceId),
    onSuccess: (next) => {
      setConfirming(false);
      client.setQueryData(creditsKey(workspaceId), next);
      void client.invalidateQueries({ queryKey: historyKey(workspaceId) });
    },
  });
  const t = o.trial;
  const tone = t.state === 'claimed' || t.state === 'available' ? 'ok' : t.state === 'off' ? 'muted' : 'warn';
  const label: Record<CreditsOverview['trial']['state'], string> = {
    off: 'Not offered',
    available: 'Available',
    claimed: 'Claimed',
    claimed_elsewhere: 'Claimed elsewhere',
    identity_used: 'Already used',
    network_used: 'Used on this network',
    unfunded: 'No funding left',
    paused: 'Paused',
    not_owner: 'Owner only',
  };
  const used = t.balance.consumed;
  const granted = t.balance.available + t.balance.reserved + t.balance.consumed + t.balance.frozen;
  return (
    <section className="card cr-card" data-kind="trial" aria-labelledby="trial-title">
      <div className="card__head">
        <h2 id="trial-title" className="card__title cr-card__title">
          <SparklesIcon size={16} aria-hidden="true" />
          Free trial
        </h2>
        <Badge tone={tone}>{label[t.state]}</Badge>
      </div>
      {granted > 0 ? (
        <Balance
          left={t.balance.available}
          leftLabel={t.balance.available === 1 ? 'free draft left' : 'free drafts left'}
          label="Free trial drafts in this workspace"
          parts={[
            { label: 'Received', value: granted },
            { label: 'Used', value: used },
            { label: 'In progress', value: t.balance.reserved },
          ]}
        />
      ) : null}
      <p className="cr-card__text">{t.explanation}</p>
      {granted > 0 && t.balance.available === 0 && t.balance.reserved === 0 ? (
        <div className="cr-after">
          <p>
            <strong>All free trial drafts are used.</strong> You can keep going without paying anything:
          </p>
          <ul>
            {o.afterTrial.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {t.canClaim ? (
        <div className="actions">
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => {
              setConfirming(true);
            }}
          >
            Claim {t.drafts} free drafts
          </button>
        </div>
      ) : null}
      <ConfirmDialog
        open={confirming}
        title="Claim the free trial"
        confirmLabel="Claim the trial"
        busy={claim.isPending}
        error={claim.error ? errorText(claim.error) : null}
        onConfirm={() => {
          claim.mutate();
        }}
        onClose={() => {
          setConfirming(false);
        }}
      >
        <p>
          This workspace receives {t.drafts} hosted AI drafts, paid by ColdOutbox from a separate trial allowance. The
          trial is given once per Google account and once per network, for good; creating another workspace does not
          renew it. A keyed digest of your network address is kept for the retention period, never the address itself.
        </p>
      </ConfirmDialog>
    </section>
  );
}

function Balances({ o }: { o: CreditsOverview }) {
  const p = o.purchased;
  return (
    <section className="card cr-card" data-kind="purchased" aria-labelledby="units-title">
      <div className="card__head">
        <h2 id="units-title" className="card__title cr-card__title">
          <CreditsIcon size={16} aria-hidden="true" />
          Purchased drafting units
        </h2>
        <Badge tone={o.hosted.available ? 'ok' : 'muted'}>
          {o.hosted.mode === 'off' ? 'Hosted AI off' : o.hosted.available ? 'Usable now' : 'Not usable now'}
        </Badge>
      </div>
      <Balance
        left={p.available}
        leftLabel={p.available === 1 ? 'unit left' : 'units left'}
        label="Purchased drafting units"
        parts={[
          { label: 'In progress', value: p.reserved },
          { label: 'Used', value: p.consumed },
          { label: 'Held in a dispute', value: p.frozen },
        ]}
      />
      {o.hosted.reason ? <p className="cr-card__text">{o.hosted.reason}</p> : null}
      <p className="faint">Units belong to this workspace and never expire on their own.</p>
    </section>
  );
}

function Pending({ workspaceId, o }: { workspaceId: string; o: CreditsOverview }) {
  const client = useQueryClient();
  const [closing, setClosing] = useState<string | null>(null);
  const refresh = () => {
    void client.invalidateQueries({ queryKey: creditsKey(workspaceId) });
    void client.invalidateQueries({ queryKey: historyKey(workspaceId) });
  };
  const check = useMutation({ mutationFn: (id: string) => checkAiTask(workspaceId, id), onSuccess: refresh });
  const resolve = useMutation({
    mutationFn: (id: string) => resolveAiTask(workspaceId, id),
    onSuccess: () => {
      setClosing(null);
      refresh();
    },
  });
  return (
    <section className="card" aria-labelledby="pending-title">
      <div className="card__head">
        <h2 id="pending-title" className="card__title">
          Hosted drafts in progress
        </h2>
        <p className="readout">{o.pending.length}</p>
      </div>
      <p className="faint">
        Each holds one reserved unit until it ends. An uncertain request is never sent again by itself: its result can
        be read again, or an owner can close it and get the unit back.
        {o.payments.supportContact ? ` Questions: ${o.payments.supportContact}.` : ''}
      </p>
      <ul className="cr-pending">
        {o.pending.map((t) => (
          <li key={t.id} className="cr-pending__row">
            <div>
              <strong>{t.statusText}</strong>
              <p className="meta-line">
                <span>{t.step ? STEP_LABELS[t.step] : 'Draft'}</span>
                {t.campaignName ? <span>{t.campaignName}</span> : null}
                <span>{AI_PAYER_TEXT[t.payer].label}</span>
                <span>{formatDateTime(t.createdAt)}</span>
              </p>
            </div>
            <span className="actions">
              {t.checkable ? (
                <button
                  type="button"
                  className="btn btn--secondary btn--small"
                  disabled={check.isPending}
                  onClick={() => {
                    check.mutate(t.id);
                  }}
                >
                  Read the result again
                </button>
              ) : null}
              {t.resolvable ? (
                <button
                  type="button"
                  className="btn btn--secondary btn--small"
                  onClick={() => {
                    setClosing(t.id);
                  }}
                >
                  Close and return the unit
                </button>
              ) : null}
            </span>
          </li>
        ))}
      </ul>
      {check.isError ? <ErrorNotice error={check.error} /> : null}
      <ConfirmDialog
        open={closing !== null}
        title="Close this uncertain request"
        confirmLabel="Close it"
        busy={resolve.isPending}
        error={resolve.error ? errorText(resolve.error) : null}
        onConfirm={() => {
          if (closing) resolve.mutate(closing);
        }}
        onClose={() => {
          setClosing(null);
        }}
      >
        <p>
          The unit returns to the balance and the request is never sent again. If the provider finished it after all,
          its result is not used. Write the draft by hand or ask for a new one.
        </p>
      </ConfirmDialog>
    </section>
  );
}

function Buy({ workspaceId, o }: { workspaceId: string; o: CreditsOverview }) {
  const [pack, setPack] = useState<string>(o.payments.packs[0]?.id ?? '');
  const [operationKey, setOperationKey] = useState(newOperationKey);
  const [confirming, setConfirming] = useState(false);
  const name = useId();
  const chosen = o.payments.packs.find((p) => p.id === pack) ?? null;
  const start = useMutation({
    mutationFn: () => startCheckout(workspaceId, pack, operationKey),
    onSuccess: (order) => {
      setOperationKey(newOperationKey());
      if (order.checkoutUrl) window.location.assign(order.checkoutUrl);
    },
  });
  return (
    <section className="card" aria-labelledby="buy-title">
      <div className="card__head">
        <h2 id="buy-title" className="card__title">
          Buy drafting units
        </h2>
        <Badge tone={o.payments.available ? 'ok' : 'muted'}>
          {o.payments.mode === 'off' ? 'Off' : o.payments.mode === 'simulated' ? 'Simulated' : 'Live'}
        </Badge>
      </div>
      {!o.payments.available ? (
        <p className="quiet-empty">{o.payments.reason}</p>
      ) : (
        <form
          className="stack stack--tight"
          onSubmit={(e) => {
            e.preventDefault();
            setConfirming(true);
          }}
        >
          <fieldset className="cr-packs">
            <legend className="subhead">Choose a one-time pack</legend>
            {o.payments.packs.map((p) => (
              <label key={p.id} className="cr-pack">
                <input
                  type="radio"
                  name={name}
                  value={p.id}
                  checked={pack === p.id}
                  onChange={() => {
                    setPack(p.id);
                  }}
                />
                <span className="cr-pack__name">{p.label}</span>
                <span className="cr-pack__units">
                  <strong>{p.units.toLocaleString('en')}</strong> drafting units
                </span>
                <span className="cr-pack__price">{p.priceText}</span>
              </label>
            ))}
          </fieldset>
          <p className="faint">{o.payments.disclosure}</p>
          <div className="actions">
            <button type="submit" className="btn btn--primary" disabled={!chosen || start.isPending}>
              Continue to checkout
            </button>
          </div>
        </form>
      )}
      <ConfirmDialog
        open={confirming}
        title="Go to checkout"
        confirmLabel={o.payments.mode === 'simulated' ? 'Open the simulated checkout' : 'Open checkout'}
        busy={start.isPending}
        error={start.error ? errorText(start.error) : null}
        onConfirm={() => {
          start.mutate();
        }}
        onClose={() => {
          setConfirming(false);
        }}
      >
        <p>
          {chosen ? `${chosen.label}: ${String(chosen.units)} units for ${chosen.priceText}, paid once.` : ''} You go to
          the payment provider’s page and come back here. The units are added when the provider confirms the payment to
          ColdOutbox, which can take a moment.
          {o.payments.mode === 'simulated' ? ' This is the local simulator: no money moves.' : ''}
        </p>
      </ConfirmDialog>
    </section>
  );
}

/** Coming back from checkout: ask the server to confirm with the provider. The return page itself grants nothing. */
function ReturnFromCheckout({ workspaceId }: { workspaceId: string }) {
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const orderId = params.get('order');
  const tries = useRef(0);
  const [order, setOrder] = useState<OrderView | null>(null);
  const check = useMutation({
    mutationFn: (id: string) => checkOrder(workspaceId, id),
    onSuccess: (o) => {
      setOrder(o);
      void client.invalidateQueries({ queryKey: creditsKey(workspaceId) });
      void client.invalidateQueries({ queryKey: ordersKey(workspaceId) });
      void client.invalidateQueries({ queryKey: historyKey(workspaceId) });
    },
  });
  const { mutate } = check;
  useEffect(() => {
    if (!orderId || !/^[0-9a-f-]{36}$/i.test(orderId)) return;
    mutate(orderId);
  }, [orderId, mutate]);
  useEffect(() => {
    if (!orderId || order?.status !== 'pending' || tries.current >= 10) return;
    const t = setTimeout(() => {
      tries.current += 1;
      mutate(orderId);
    }, 3_000);
    return () => {
      clearTimeout(t);
    };
  }, [order, orderId, mutate]);
  if (!orderId) return null;
  const tone = order?.status === 'paid' ? 'notice--ok' : order && order.status !== 'pending' ? 'notice--warn' : '';
  return (
    <div className={`notice ${tone}`} role="status">
      <p>
        {!order
          ? 'Checking the payment with the provider…'
          : order.status === 'paid'
            ? `Payment confirmed: ${String(order.units)} drafting units were added. Receipt ${order.receiptNumber ?? ''}.`
            : order.status === 'pending'
              ? `${order.statusText}. This page checks again for a short while; you can also check later under Purchases.`
              : `${order.statusText}.`}
      </p>
      {check.isError ? <ErrorNotice error={check.error} /> : null}
      <button
        type="button"
        className="btn btn--secondary btn--small"
        onClick={() => {
          setParams({});
        }}
      >
        Dismiss
      </button>
    </div>
  );
}

function Orders({ workspaceId }: { workspaceId: string }) {
  const client = useQueryClient();
  const list = useQuery({ queryKey: ordersKey(workspaceId), queryFn: () => getOrders(workspaceId) });
  const [open, setOpen] = useState<string | null>(null);
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ordersKey(workspaceId) });
    void client.invalidateQueries({ queryKey: creditsKey(workspaceId) });
    void client.invalidateQueries({ queryKey: historyKey(workspaceId) });
  };
  const check = useMutation({ mutationFn: (id: string) => checkOrder(workspaceId, id), onSuccess: refresh });
  const cancel = useMutation({ mutationFn: (id: string) => cancelOrder(workspaceId, id), onSuccess: refresh });
  return (
    <section className="card" aria-labelledby="orders-title">
      <div className="card__head">
        <h2 id="orders-title" className="card__title cr-card__title">
          <ReceiptIcon size={16} aria-hidden="true" />
          Purchases and receipts
        </h2>
      </div>
      {list.isPending ? (
        <SkeletonRows rows={2} label="Loading purchases" />
      ) : list.isError ? (
        <ErrorNotice error={list.error} onRetry={() => void list.refetch()} />
      ) : list.data.orders.length === 0 ? (
        <p className="quiet-empty">No purchases yet.</p>
      ) : (
        <div className="table-scroll" tabIndex={0} role="region" aria-label="Purchases">
          <table className="grid">
            <thead>
              <tr>
                <th scope="col">Started</th>
                <th scope="col">Pack</th>
                <th scope="col">Amount</th>
                <th scope="col">Status</th>
                <th scope="col">Receipt</th>
                <th scope="col">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {list.data.orders.map((o) => (
                <OrderRowView
                  key={o.id}
                  o={o}
                  open={open === o.id}
                  onToggle={() => {
                    setOpen(open === o.id ? null : o.id);
                  }}
                  busy={check.isPending || cancel.isPending}
                  onCheck={() => {
                    check.mutate(o.id);
                  }}
                  onCancel={() => {
                    cancel.mutate(o.id);
                  }}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {check.isError ? <ErrorNotice error={check.error} /> : null}
      {cancel.isError ? <ErrorNotice error={cancel.error} /> : null}
    </section>
  );
}

function OrderRowView({
  o,
  open,
  onToggle,
  busy,
  onCheck,
  onCancel,
}: {
  o: OrderView;
  open: boolean;
  onToggle: () => void;
  busy: boolean;
  onCheck: () => void;
  onCancel: () => void;
}) {
  const tone = o.status === 'paid' ? 'ok' : o.status === 'pending' || o.status === 'creating' ? 'info' : 'warn';
  return (
    <>
      <tr>
        <td>{formatDateTime(o.createdAt)}</td>
        <td>
          {o.units.toLocaleString('en')} units{o.environment === 'test' ? ' (test)' : ''}
        </td>
        <td>{o.priceText}</td>
        <td>
          <Badge tone={tone}>{o.status}</Badge> <span className="cell-sub">{o.statusText}</span>
        </td>
        <td className="cell-mono">{o.receiptNumber ?? '—'}</td>
        <td>
          <span className="actions">
            <button type="button" className="btn btn--secondary btn--small" aria-expanded={open} onClick={onToggle}>
              {open ? 'Hide' : 'Details'}
            </button>
            {o.status === 'pending' && o.checkoutUrl ? (
              <a className="btn btn--secondary btn--small" href={o.checkoutUrl}>
                Open checkout
              </a>
            ) : null}
            {o.status === 'pending' || o.status === 'paid' || o.status === 'review' ? (
              <button type="button" className="btn btn--secondary btn--small" disabled={busy} onClick={onCheck}>
                Check with the provider
              </button>
            ) : null}
            {o.status === 'pending' ? (
              <button type="button" className="btn btn--secondary btn--small" disabled={busy} onClick={onCancel}>
                Cancel
              </button>
            ) : null}
          </span>
        </td>
      </tr>
      {open ? (
        <tr>
          <td colSpan={6}>
            <dl className="facts">
              <div>
                <dt>Receipt</dt>
                <dd>
                  {o.receiptNumber
                    ? `${o.receiptNumber}, paid ${o.paidAt ? formatDateTime(o.paidAt) : ''}, ${o.priceText} for ${String(o.units)} drafting units`
                    : 'Issued when the payment is confirmed'}
                </dd>
              </div>
              <div>
                <dt>Provider references</dt>
                <dd className="cell-mono">
                  {o.providerReference ?? '—'}
                  {o.providerPaymentId ? ` · ${o.providerPaymentId}` : ''}
                </dd>
              </div>
              <div>
                <dt>Bought by</dt>
                <dd>{o.createdBy ?? 'An owner'}</dd>
              </div>
              {o.refunds.length > 0 ? (
                <div>
                  <dt>Refunds</dt>
                  <dd>
                    {o.refunds
                      .map(
                        (r) =>
                          `${(r.amountMinor / 100).toFixed(2)} ${o.currency}: ${String(r.unitsReversed)} units taken back${r.unitsUnrecovered > 0 ? `, ${String(r.unitsUnrecovered)} already used` : ''}`,
                      )
                      .join('; ')}
                  </dd>
                </div>
              ) : null}
              {o.disputes.length > 0 ? (
                <div>
                  <dt>Disputes</dt>
                  <dd>
                    {o.disputes
                      .map((d) => `${d.status}${d.unitsFrozen > 0 ? `, ${String(d.unitsFrozen)} units held` : ''}`)
                      .join('; ')}
                  </dd>
                </div>
              ) : null}
              <div>
                <dt>Payment notices</dt>
                <dd>
                  {o.events.length === 0
                    ? 'None yet'
                    : o.events.map((e) => `${e.eventType} (${e.outcome}, ${formatDateTime(e.receivedAt)})`).join('; ')}
                </dd>
              </div>
            </dl>
          </td>
        </tr>
      ) : null}
    </>
  );
}

function History({ workspaceId }: { workspaceId: string }) {
  const list = useQuery({ queryKey: historyKey(workspaceId), queryFn: () => getCreditHistory(workspaceId) });
  return (
    <section className="card" aria-labelledby="history-title">
      <div className="card__head">
        <h2 id="history-title" className="card__title">
          Usage history
        </h2>
      </div>
      {list.isPending ? (
        <SkeletonRows rows={3} label="Loading usage history" />
      ) : list.isError ? (
        <ErrorNotice error={list.error} onRetry={() => void list.refetch()} />
      ) : list.data.entries.length === 0 ? (
        <p className="quiet-empty">No units have been added or used yet.</p>
      ) : (
        <div className="table-scroll table-scroll--short" tabIndex={0} role="region" aria-label="Usage history">
          <table className="grid">
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">Units</th>
                <th scope="col">What happened</th>
                <th scope="col" className="num">
                  Change
                </th>
                <th scope="col" className="num">
                  Left after
                </th>
              </tr>
            </thead>
            <tbody>
              {list.data.entries.map((e) => (
                <tr key={e.id}>
                  <td>{formatDateTime(e.createdAt)}</td>
                  <td>{e.pool === 'trial' ? 'Free trial' : 'Purchased'}</td>
                  <td>
                    {e.kindText}
                    {e.step || e.campaignName || e.receiptNumber ? (
                      <span className="meta-line cr-history__meta">
                        {e.step ? <span>{STEP_LABELS[e.step]}</span> : null}
                        {e.campaignName ? <span>{e.campaignName}</span> : null}
                        {e.receiptNumber ? <span className="cell-mono">{e.receiptNumber}</span> : null}
                      </span>
                    ) : null}
                    {e.taskStatusText && e.kind === 'reserve' ? (
                      <span className="cell-sub">Request: {e.taskStatusText}</span>
                    ) : null}
                  </td>
                  <td className="num">{e.change > 0 ? `+${String(e.change)}` : String(e.change)}</td>
                  <td className="num">{e.availableAfter}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
