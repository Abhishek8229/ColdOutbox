import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { BulkResult, SelectionInput } from '@coldoutbox/contracts';
import { applyBulk, previewBulk } from '../api.ts';
import { workspaceKey } from './AppShell.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { errorText } from './common.tsx';
import { plural } from './leads.tsx';

/** Who is being deleted, for the dialog: one named lead, or a count. */
export interface DeleteTarget {
  ids: string[];
  /** One lead: its name and address, shown in the dialog. */
  one?: { name: string | null; email: string };
}

/**
 * Moving leads to the Recycle Bin, with a preview first. The preview counts
 * exactly the selected leads and what deleting them stops (campaign messages
 * not sent yet, confirmed manual emails, and anything already being handed to
 * the provider, which cannot be called back). Confirming applies only to the
 * same leads; Cancel is the default button.
 */
export function useDeleteLeads(workspaceId: string, onDeleted?: (result: BulkResult) => void) {
  const client = useQueryClient();
  const [pending, setPending] = useState<{ target: DeleteTarget; preview: BulkResult } | null>(null);
  const [done, setDone] = useState('');
  const selection = (ids: string[]): SelectionInput => ({ kind: 'ids', ids });
  const preview = useMutation({
    mutationFn: async (target: DeleteTarget) => ({
      target,
      preview: await previewBulk(workspaceId, selection(target.ids), { type: 'delete' }),
    }),
    onSuccess: setPending,
  });
  const apply = useMutation({
    mutationFn: (p: { target: DeleteTarget; preview: BulkResult }) =>
      applyBulk(workspaceId, selection(p.target.ids), { type: 'delete' }, p.preview.matched, p.preview.selectionKey),
    onSuccess: async (result) => {
      setPending(null);
      const stopped = result.stopped;
      setDone(
        `${plural(result.willChange, 'lead')} moved to the Recycle Bin.${
          stopped && stopped.cancelled + stopped.held > 0
            ? ` ${plural(stopped.cancelled + stopped.held, 'unsent message')} stopped.`
            : ''
        }${stopped && stopped.inFlight > 0 ? ` ${plural(stopped.inFlight, 'message was', 'messages were')} already being sent and could not be stopped.` : ''}`,
      );
      await client.invalidateQueries({ queryKey: workspaceKey(workspaceId) });
      onDeleted?.(result);
    },
  });

  const start = (target: DeleteTarget) => {
    if (target.ids.length === 0 || preview.isPending) return;
    apply.reset();
    preview.mutate(target);
  };

  const p = pending;
  const count = p?.preview.willChange ?? 0;
  const impact = p?.preview.impact;
  const dialog = (
    <ConfirmDialog
      open={p !== null}
      title={p?.target.one ? 'Move this lead to the Recycle Bin?' : `Move ${plural(count, 'lead')} to the Recycle Bin?`}
      confirmLabel="Move to Recycle Bin"
      tone="danger"
      busy={apply.isPending}
      confirmDisabled={count === 0}
      error={apply.isError ? errorText(apply.error) : null}
      onConfirm={() => {
        if (p && !apply.isPending) apply.mutate(p);
      }}
      onClose={() => {
        if (!apply.isPending) setPending(null);
      }}
    >
      {p ? (
        <>
          {p.target.one ? (
            <>
              <p>Are you sure you want to delete this lead? You can restore it from the Recycle Bin.</p>
              <p className="delete-who">
                <strong>{p.target.one.name ?? p.target.one.email}</strong>
                {p.target.one.name ? <span className="cell-mono"> {p.target.one.email}</span> : null}
              </p>
            </>
          ) : (
            <p>
              {count === 1 ? 'This lead' : `These ${String(count)} leads`} will be removed from your active leads. You
              can restore {count === 1 ? 'it' : 'them'} from the Recycle Bin.
            </p>
          )}
          {count === 0 ? <p className="notice">The selected leads are already in the Recycle Bin.</p> : null}
          {p.preview.unchanged > 0 && count > 0 ? (
            <p className="faint">
              {plural(p.preview.unchanged, 'selected lead is', 'selected leads are')} already there.
            </p>
          ) : null}
          {impact && (impact.campaigns > 0 || impact.campaignMessages > 0 || impact.manualMessages > 0) ? (
            <div className="notice notice--warn" role="note">
              <p>
                <strong>Sending stops for {count === 1 ? 'this lead' : 'these leads'}.</strong>
              </p>
              <ul className="plain-list">
                {impact.campaigns > 0 ? (
                  <li>
                    In {plural(impact.campaigns, 'campaign')}
                    {impact.runningCampaigns > 0 ? ` (${String(impact.runningCampaigns)} sending now)` : ''}. They stay
                    in the audience but are skipped.
                  </li>
                ) : null}
                {impact.campaignMessages > 0 ? (
                  <li>{plural(impact.campaignMessages, 'scheduled or waiting campaign message')} will be cancelled.</li>
                ) : null}
                {impact.manualMessages > 0 ? (
                  <li>
                    {plural(impact.manualMessages, 'confirmed manual email')} will be put on hold. You can send{' '}
                    {impact.manualMessages === 1 ? 'it' : 'them'} later from Compose.
                  </li>
                ) : null}
              </ul>
              <p className="field__hint">Restoring does not restart cancelled messages.</p>
            </div>
          ) : null}
          {impact && impact.inFlight > 0 ? (
            <p className="notice notice--error" role="note">
              {plural(impact.inFlight, 'message is', 'messages are')} being handed to the email provider right now and
              cannot be called back.
            </p>
          ) : null}
          <p className="faint">
            Do-not-contact entries, unsubscribes, bounces, sent messages and conversations are kept. Deleting is
            different from Archive.
          </p>
        </>
      ) : null}
    </ConfirmDialog>
  );
  return {
    start,
    dialog,
    starting: preview.isPending,
    previewError: preview.isError ? errorText(preview.error) : null,
    done,
    clearDone: () => {
      setDone('');
    },
  };
}
