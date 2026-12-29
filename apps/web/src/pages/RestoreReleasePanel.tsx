import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { getRestoreReview, releaseRestored } from '../api.ts';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { ErrorNotice, SkeletonRows, errorText } from '../components/common.tsx';
import { n, plural } from '../components/leads.tsx';

/**
 * Follow-ups a restore from a backup put on hold. The server decides which have evidence that they never went
 * out; a person releases those, and every other one stays held with its reason.
 */
export function RestoreReleasePanel({
  workspaceId,
  campaignId,
  queryKey,
  onDone,
}: {
  workspaceId: string;
  campaignId: string;
  queryKey: readonly string[];
  onDone: () => Promise<void>;
}) {
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState(false);
  const review = useQuery({
    queryKey: [...queryKey, 'restore-review', page],
    queryFn: () => getRestoreReview(workspaceId, campaignId, page),
  });
  const ready = review.data?.steps.filter((s) => s.releasable) ?? [];
  const release = useMutation({
    mutationFn: () =>
      releaseRestored(
        workspaceId,
        campaignId,
        ready.map((s) => s.intentId),
      ),
    onSuccess: async () => {
      setOpen(false);
      await onDone();
    },
    // A refused release shows the current review.
    onError: () => void review.refetch(),
  });
  // An uncertain initial email is recorded by hand instead, so there may be nothing to review here.
  if (review.data?.people === 0) return null;
  return (
    <section className="sending-panel" aria-labelledby="restore-title">
      <div className="sending-panel__head">
        <h2 id="restore-title" className="sending-panel__title">
          Held after a restore
        </h2>
        <button
          type="button"
          className="btn btn--secondary btn--small"
          disabled={review.isFetching}
          onClick={() => void review.refetch()}
        >
          Check again
        </button>
      </div>
      <p>
        These follow-ups may have gone out after the backup was taken. One can be released only when the refreshed Sent
        folder shows no copy of it.
      </p>
      {review.isPending ? (
        <SkeletonRows rows={3} label="Checking held follow-ups" />
      ) : review.isError ? (
        <ErrorNotice error={review.error} onRetry={() => void review.refetch()} />
      ) : (
        <>
          <div className="table-scroll sending-table" tabIndex={0} role="region" aria-label="Held follow-ups">
            <table className="grid">
              <thead>
                <tr>
                  <th scope="col">Person</th>
                  <th scope="col">Step</th>
                  <th scope="col">Review</th>
                </tr>
              </thead>
              <tbody>
                {review.data.steps.map((s) => (
                  <tr key={s.intentId}>
                    <th scope="row">
                      {s.recipientEmail}
                      <span className="cell-sub">From {s.senderEmail}</span>
                    </th>
                    <td>{s.label}</td>
                    <td>{s.releasable ? 'No sent copy found. Can be released.' : s.reasons.join(' ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="actions">
            {ready.length > 0 ? (
              <button
                type="button"
                className="btn btn--primary btn--small"
                disabled={review.isFetching}
                onClick={() => {
                  release.reset();
                  setOpen(true);
                }}
              >
                Release {plural(ready.length, 'follow-up')}
              </button>
            ) : null}
            {/* A release can empty the last page, so the way back stays. */}
            {review.data.pageCount > 1 || page > 1 ? (
              <>
                <button
                  type="button"
                  className="btn btn--secondary btn--small"
                  disabled={page <= 1}
                  onClick={() => {
                    setPage(page - 1);
                  }}
                >
                  Previous
                </button>
                <span className="readout">
                  Page {n(page)} of {n(review.data.pageCount)}
                </span>
                <button
                  type="button"
                  className="btn btn--secondary btn--small"
                  disabled={page >= review.data.pageCount}
                  onClick={() => {
                    setPage(page + 1);
                  }}
                >
                  Next
                </button>
              </>
            ) : null}
          </div>
        </>
      )}
      <ConfirmDialog
        open={open}
        title={`Release ${plural(ready.length, 'follow-up')}?`}
        confirmLabel="Release"
        tone="primary"
        busy={release.isPending}
        confirmDisabled={ready.length === 0}
        error={release.isError ? errorText(release.error) : null}
        onConfirm={() => {
          release.mutate();
        }}
        onClose={() => {
          setOpen(false);
        }}
      >
        <p>
          Confirm that the Sent folder shows none of these. A copy someone deleted permanently cannot be detected. Each
          keeps its delay after the previous message and is checked again before it goes out.
        </p>
      </ConfirmDialog>
    </section>
  );
}
