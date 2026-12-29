import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState, type DragEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { ColumnMappingInput, ImportDetail, ImportPreview } from '@coldoutbox/contracts';
import {
  IMPORT_TARGETS,
  ROW_FLAG_TEXT,
  SHARED_TARGETS,
  ROW_OUTCOME_TEXT,
  TARGETS,
  summarizeMapping,
  type FieldGroup,
  type ImportTarget,
  type RowFlag,
} from '@coldoutbox/core';
import {
  cancelImport,
  confirmImport,
  downloadFile,
  getImportDetail,
  getImportPreview,
  retryImport,
  saveImportMapping,
  uploadImportFile,
} from '../api.ts';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import {
  ArrowRightIcon,
  BadgeCheckIcon,
  CheckIcon,
  ClockIcon,
  CloudUploadIcon,
  CompanyIcon,
  EyeOffIcon,
  HashIcon,
  SpreadsheetIcon,
  TagIcon,
  UserIcon,
} from '../components/icons.ts';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import { FieldError, RequiredLabel, isFilled, requiredInputProps } from '../components/fields.tsx';
import { Badge, agree, n, plural } from '../components/leads.tsx';
import { IMPORT_STATUS, importsKey } from './ImportsPage.tsx';
import {
  DestinationNote,
  destinationBack,
  useDestinationNames,
  useImportDestination,
} from '../components/import-destination.tsx';
import { useLeadSettings } from '../components/tracker.tsx';

const MAX_MB = 25;
const ACCEPT = '.csv,.tsv,.txt,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const GROUP_LABELS: Record<FieldGroup, string> = {
  person: 'Person',
  company: 'Company and location',
  context: 'Your notes and classification',
  evidence: 'Source and supplier evidence',
  history: 'Earlier outreach history',
};

/** Shown under an empty lead source field; the server refuses an empty source with the same words. */
export const SOURCE_REQUIRED =
  'Source name is required. Please enter where these leads came from before proceeding with the import.';

const importKey = (workspaceId: string, importId: string) => [...importsKey(workspaceId), importId] as const;

// ---------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------

export function NewImportPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Import a file · ${workspace.name}`);
  const navigate = useNavigate();
  const client = useQueryClient();
  const inputId = useId();
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [uploaded, setUploaded] = useState<ImportDetail | null>(null);
  const [sheet, setSheet] = useState('');
  const [dragging, setDragging] = useState(false);
  const destination = useImportDestination();
  const back = destinationBack(workspace.id, destination);

  const upload = useMutation({
    mutationFn: async ({ chosen, sheetName }: { chosen: File; sheetName?: string }) => {
      setProgress(0);
      return uploadImportFile(workspace.id, chosen, setProgress, sheetName);
    },
    onSuccess: async (detail) => {
      setProgress(null);
      await client.invalidateQueries({ queryKey: importsKey(workspace.id) });
      if (detail.sheetNames.length > 1) {
        setUploaded(detail);
        setSheet(detail.sheetName ?? '');
        return;
      }
      await navigate(`/w/${workspace.id}/imports/${detail.id}${destination.query}`);
    },
    onError: () => {
      setProgress(null);
    },
  });

  const choose = (chosen: File | undefined) => {
    setProblem(null);
    setUploaded(null);
    upload.reset();
    if (!chosen) return;
    if (!/\.(csv|tsv|txt|xlsx)$/i.test(chosen.name)) {
      setProblem('Choose a CSV file or an .xlsx workbook. Older .xls files and macro workbooks are not read.');
      return;
    }
    if (chosen.size > MAX_MB * 1_048_576) {
      setProblem(`This file is larger than ${String(MAX_MB)} MB. Split it into smaller files.`);
      return;
    }
    if (chosen.size === 0) {
      setProblem('This file is empty.');
      return;
    }
    setFile(chosen);
    upload.mutate({ chosen });
  };

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    choose(event.dataTransfer.files[0]);
  };

  const busy = upload.isPending || progress !== null;
  const state = dragging ? 'over' : busy ? 'busy' : problem || upload.isError ? 'error' : 'idle';
  const pct = progress === null ? 0 : Math.round(progress * 100);

  return (
    <div className="import-flow">
      <header className="tool-head">
        <div>
          <p className="crumbs">
            <Link to={`/w/${workspace.id}/imports`}>Imports</Link> / New
          </p>
          <h1 className="tool-head__title">Import a file</h1>
          <p className="tool-head__lead">
            Choosing a file uploads it and keeps a temporary copy of its rows so you can match the columns. Nothing is
            added to your leads until you press Import, and importing never schedules email. Cancel removes the copy; an
            unfinished upload is removed after 24 hours.
          </p>
        </div>
      </header>
      <DestinationNote workspaceId={workspace.id} destination={destination} />
      <ImportSteps current={1} />

      <section
        className="dropzone"
        data-state={state}
        aria-labelledby="upload-title"
        aria-busy={busy || undefined}
        onDragEnter={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragOver={(e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = busy ? 'none' : 'copy';
          if (!dragging) setDragging(true);
        }}
        onDragLeave={(e) => {
          // Moving over the text inside the zone is not leaving it.
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={(e) => {
          if (busy) {
            e.preventDefault();
            setDragging(false);
            return;
          }
          onDrop(e);
        }}
      >
        <h2 id="upload-title" className="visually-hidden">
          Upload your file
        </h2>
        <span className="dropzone__tile" aria-hidden="true">
          {busy ? <SpreadsheetIcon /> : <CloudUploadIcon />}
        </span>
        {busy && file ? (
          <div className="dropzone__file">
            <p className="dropzone__name">{file.name}</p>
            <div
              className="progress dropzone__progress"
              role="progressbar"
              aria-label="Uploading"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={pct}
            >
              <span style={{ transform: `scaleX(${String(Math.max(pct, 2) / 100)})` }} />
              <p className="readout">
                {progress !== null && progress < 1 ? `Uploading: ${String(pct)}%` : 'Reading the file…'}
              </p>
            </div>
          </div>
        ) : (
          <>
            <p className="dropzone__title">
              <label htmlFor={inputId} className="dropzone__pick">
                Click to upload
              </label>{' '}
              or drag and drop a file
            </p>
            <p className="dropzone__hint">
              CSV, TSV or .xlsx, up to {MAX_MB} MB and 25,000 rows. Formulas are never run; every value is read as text.
            </p>
          </>
        )}
        <input
          id={inputId}
          className="visually-hidden"
          type="file"
          accept={ACCEPT}
          disabled={upload.isPending}
          onChange={(e) => {
            choose(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        {problem ? (
          <p className="notice notice--error dropzone__problem" role="alert">
            {problem}
          </p>
        ) : null}
        {upload.isError ? <ErrorNotice error={upload.error} /> : null}
      </section>

      {uploaded ? (
        <section className="card" aria-labelledby="sheet-title">
          <h2 id="sheet-title" className="card__title">
            This workbook has {uploaded.sheetNames.length} sheets
          </h2>
          <p className="tile__text">ColdOutbox read “{uploaded.sheetName}”. Continue with it, or read another sheet.</p>
          <div className="form form--inline">
            <div className="field">
              <label htmlFor="sheet-pick">Sheet</label>
              <select
                id="sheet-pick"
                className="select"
                value={sheet}
                onChange={(e) => {
                  setSheet(e.target.value);
                }}
              >
                {uploaded.sheetNames.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => {
                if (sheet === uploaded.sheetName)
                  void navigate(`/w/${workspace.id}/imports/${uploaded.id}${destination.query}`);
                else if (file) {
                  void cancelImport(workspace.id, uploaded.id).catch(() => undefined);
                  upload.mutate({ chosen: file, sheetName: sheet });
                }
              }}
            >
              {sheet === uploaded.sheetName ? 'Continue' : 'Read this sheet'}
            </button>
          </div>
        </section>
      ) : null}

      <footer className="import-foot">
        <Link className="btn btn--ghost" to={back.to}>
          Cancel
        </Link>
        <p className="faint">Next: match the columns, then review every change before importing.</p>
      </footer>
    </div>
  );
}

/** Where the import is: upload, match columns, review, import. */
export function ImportSteps({ current }: { current: 1 | 2 | 3 | 4 }) {
  const steps = ['Upload', 'Match columns', 'Review', 'Import'];
  return (
    <ol className="import-steps" aria-label="Import steps">
      {steps.map((label, i) => {
        const done = i + 1 < current;
        return (
          <li key={label} data-done={done || undefined} aria-current={i + 1 === current ? 'step' : undefined}>
            <span className="import-steps__mark" aria-hidden="true">
              {done ? <CheckIcon /> : String(i + 1)}
            </span>
            {label}
            {done ? <span className="visually-hidden">, done</span> : null}
          </li>
        );
      })}
    </ol>
  );
}

// ---------------------------------------------------------------------------
// Review and progress
// ---------------------------------------------------------------------------

export function ImportPage() {
  const { workspace } = useWorkspaceOutlet();
  const { importId = '' } = useParams();
  const fromUrl = useImportDestination();
  const detail = useQuery({
    queryKey: importKey(workspace.id, importId),
    queryFn: () => getImportDetail(workspace.id, importId),
    refetchInterval: (q) => (q.state.data?.status === 'queued' || q.state.data?.status === 'running' ? 1_000 : false),
  });
  useDocumentTitle(`${detail.data?.fileName ?? 'Import'} · ${workspace.name}`);

  if (detail.isPending) return <SkeletonRows rows={5} label="Loading the import" />;
  if (detail.isError) return <ErrorNotice error={detail.error} onRetry={() => void detail.refetch()} />;
  const d = detail.data;
  const status = IMPORT_STATUS[d.status];
  const canImport = workspace.permissions.includes('leads.import');
  const announcement =
    d.status === 'queued' || d.status === 'running'
      ? 'Importing.'
      : d.status === 'completed'
        ? 'Import finished.'
        : d.status === 'failed'
          ? 'The import did not finish. Nothing was changed.'
          : '';

  return (
    <div className="import-flow">
      <p className="visually-hidden" role="status">
        {announcement}
      </p>
      <header className="tool-head">
        <div>
          <p className="crumbs">
            <Link to={`/w/${workspace.id}/imports`}>Imports</Link> / {d.fileName}
          </p>
          <h1 className="tool-head__title import-title">
            <span className="import-title__icon" aria-hidden="true">
              <SpreadsheetIcon />
            </span>
            {d.fileName}
          </h1>
          <p className="tool-head__lead import-meta">
            <Badge tone={status.tone}>{status.label}</Badge>
            <span>
              {plural(d.rowCount, 'row')}
              {d.blankRows > 0 ? `, ${plural(d.blankRows, 'blank row')} skipped` : ''}
            </span>
            <span className="cell-mono">{d.fileKind.toUpperCase()}</span>
            {d.sheetName ? <span>Sheet “{d.sheetName}”</span> : null}
            <span>
              Uploaded by {d.createdBy} <time dateTime={d.createdAt}>{formatDateTime(d.createdAt)}</time>
            </span>
          </p>
        </div>
      </header>
      {d.notes.map((note) => (
        <p key={note} className="notice">
          {note}
        </p>
      ))}
      <DestinationNote
        workspaceId={workspace.id}
        destination={
          d.options?.destination
            ? {
                listId: d.options.destination.listId,
                campaignId: d.options.destination.campaignId,
                query: '',
              }
            : fromUrl
        }
      />
      <ImportSteps current={d.status === 'uploaded' ? 2 : 4} />
      {d.status === 'uploaded' && canImport ? (
        <ReviewImport detail={d} destination={fromUrl} />
      ) : d.status === 'uploaded' ? (
        <p className="notice">Waiting for an owner or operator to review and confirm this import.</p>
      ) : d.status === 'queued' || d.status === 'running' ? (
        <ImportProgress detail={d} canImport={canImport} />
      ) : d.status === 'completed' ? (
        <ImportSummary detail={d} />
      ) : d.status === 'failed' ? (
        <ImportFailed detail={d} canImport={canImport} />
      ) : (
        <div className="notice">
          <p>This import was cancelled. Nothing from it was saved to your leads, lists or campaigns.</p>
          <Link className="btn btn--secondary btn--small" to={destinationBack(workspace.id, fromUrl).to}>
            {destinationBack(workspace.id, fromUrl).label}
          </Link>
        </div>
      )}
    </div>
  );
}

function sampleValues(detail: ImportDetail, column: number): string[] {
  return detail.sample
    .map((row) => (row[column] ?? '').trim())
    .filter(Boolean)
    .slice(0, 3);
}

const GROUP_ICONS: Record<FieldGroup, typeof UserIcon> = {
  person: UserIcon,
  company: CompanyIcon,
  context: TagIcon,
  evidence: BadgeCheckIcon,
  history: ClockIcon,
};

/** The icon beside a column's choice: the field group, a custom field or left out. */
function targetIcon(target: ColumnMappingInput['target']) {
  if (target === 'ignore') return EyeOffIcon;
  if (target === 'custom') return HashIcon;
  return GROUP_ICONS[TARGETS[target].group];
}

function TargetSelect({
  id,
  value,
  onChange,
  taken,
}: {
  id: string;
  value: ColumnMappingInput;
  onChange: (next: ColumnMappingInput) => void;
  taken: Set<string>;
}) {
  const groups = useMemo(() => {
    const map = new Map<FieldGroup, ImportTarget[]>();
    for (const t of IMPORT_TARGETS) map.set(TARGETS[t].group, [...(map.get(TARGETS[t].group) ?? []), t]);
    return [...map.entries()];
  }, []);
  return (
    <select
      id={id}
      className="select select--cell"
      value={value.target}
      onChange={(e) => {
        const target = e.target.value as ColumnMappingInput['target'];
        onChange(target === 'custom' ? { target, customLabel: value.customLabel ?? '' } : { target });
      }}
    >
      <option value="custom">Extra Information</option>
      <option value="ignore">Discard (leave out)</option>
      {groups.map(([group, targets]) => (
        <optgroup key={group} label={GROUP_LABELS[group]}>
          {targets.map((t) => (
            <option key={t} value={t} disabled={taken.has(t) && value.target !== t}>
              {TARGETS[t].label}
              {taken.has(t) && value.target !== t ? ' (already used)' : ''}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

function ReviewImport({
  detail,
  destination,
}: {
  detail: ImportDetail;
  destination: { listId: string | null; campaignId: string | null };
}) {
  const { workspace } = useWorkspaceOutlet();
  const client = useQueryClient();
  const navigate = useNavigate();
  const [draft, setDraft] = useState<ColumnMappingInput[]>(detail.mapping);
  const [retain, setRetain] = useState(detail.retainUnmapped);
  const [policy, setPolicy] = useState<Record<string, 'keep' | 'replace'>>({});
  const [sourceName, setSourceName] = useState(detail.options?.sourceName ?? '');
  const [tags, setTags] = useState('');
  const [listId, setListId] = useState(destination.listId ?? '');
  const lists = useLeadSettings(workspace.id).data?.lists ?? [];
  const names = useDestinationNames(workspace.id, destination);
  const listFieldId = useId();
  const [cancelOpen, setCancelOpen] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [sourceTouched, setSourceTouched] = useState(false);
  const sourceId = useId();
  const tagsId = useId();
  const versionRef = useRef(detail.mappingVersion);

  // A newer version from elsewhere (another tab or person) replaces the draft.
  useEffect(() => {
    if (detail.mappingVersion !== versionRef.current) {
      versionRef.current = detail.mappingVersion;
      setDraft(detail.mapping);
      setRetain(detail.retainUnmapped);
    }
  }, [detail.mappingVersion, detail.mapping, detail.retainUnmapped]);

  const dirty = JSON.stringify(draft) !== JSON.stringify(detail.mapping) || retain !== detail.retainUnmapped;
  const taken = new Set(
    draft.map((m) => m.target).filter((t) => t !== 'ignore' && t !== 'custom' && !SHARED_TARGETS.has(t)),
  );
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [colFilter, setColFilter] = useState<'all' | 'extra' | 'discarded' | 'review'>('all');
  const summary = summarizeMapping(draft);
  // Columns to decide on: only until the mapping is saved once (a decision either way).
  const review = new Set(detail.mappingVersion === 1 ? detail.reviewColumns : []);
  const extraLabel = (column: number) => detail.suggestions[column]?.customLabel ?? detail.headers[column] ?? '';
  const asExtra = (mapping: ColumnMappingInput[], columns: number[]) => {
    const used = new Set(
      mapping.flatMap((m, i) =>
        m.target === 'custom' && !columns.includes(i) ? [(m.customLabel ?? '').toLowerCase()] : [],
      ),
    );
    return mapping.map((m, i) => {
      if (!columns.includes(i) || m.target === 'custom') return m;
      let label = extraLabel(i).slice(0, 60);
      for (let k = 2; used.has(label.toLowerCase()); k += 1) label = `${extraLabel(i).slice(0, 55)} (${String(k)})`;
      used.add(label.toLowerCase());
      return { target: 'custom' as const, customLabel: label };
    });
  };
  // Discarded columns that match no standard field: the ones "Keep all unmatched" brings back.
  const unmatchedOut = draft.flatMap((m, i) =>
    m.target === 'ignore' && detail.suggestions[i]?.target === 'custom' ? [i] : [],
  );
  const visible = detail.headers
    .map((_, i) => i)
    .filter((i) =>
      colFilter === 'extra'
        ? draft[i]?.target === 'custom'
        : colFilter === 'discarded'
          ? draft[i]?.target === 'ignore'
          : colFilter === 'review'
            ? review.has(i)
            : true,
    );
  const customMissing = draft.some((m) => m.target === 'custom' && !isFilled(m.customLabel ?? ''));

  const preview = useQuery({
    queryKey: [...importKey(workspace.id, detail.id), 'preview', detail.mappingVersion, policy],
    queryFn: () => getImportPreview(workspace.id, detail.id, policy),
    placeholderData: (previous) => previous,
  });

  const save = useMutation({
    mutationFn: (mapping: ColumnMappingInput[]) =>
      saveImportMapping(workspace.id, detail.id, {
        mappingVersion: detail.mappingVersion,
        mapping,
        retainUnmapped: retain,
      }),
    onSuccess: (next) => {
      versionRef.current = next.mappingVersion;
      client.setQueryData(importKey(workspace.id, detail.id), next);
      setSavedNotice(true);
    },
  });

  const start = useMutation({
    mutationFn: () =>
      confirmImport(workspace.id, detail.id, {
        mappingVersion: detail.mappingVersion,
        sourceName,
        tags: tags
          .split(/[,;]/)
          .map((t) => t.trim())
          .filter(Boolean),
        policy,
        ...(listId || destination.campaignId
          ? {
              destination: {
                ...(listId ? { listId } : {}),
                ...(destination.campaignId ? { campaignId: destination.campaignId } : {}),
              },
            }
          : {}),
      }),
    onSuccess: async (next) => {
      client.setQueryData(importKey(workspace.id, detail.id), next);
      await client.invalidateQueries({ queryKey: importsKey(workspace.id) });
    },
  });

  const cancel = useMutation({
    mutationFn: () => cancelImport(workspace.id, detail.id),
    onSuccess: async () => {
      setCancelOpen(false);
      await client.invalidateQueries({ queryKey: importsKey(workspace.id) });
      await navigate(destinationBack(workspace.id, destination).to);
    },
  });

  const p = preview.data;
  const counts = p?.counts ?? null;
  const notImported = counts ? counts.invalid_email + counts.missing_email + counts.unreadable : 0;
  const sourceOk = isFilled(sourceName);
  const ready = !dirty && counts !== null && sourceOk && !preview.isFetching && review.size === 0;
  const nothingChanges = counts !== null && counts.leads > 0 && counts.created === 0 && counts.updated === 0;

  return (
    <>
      {detail.sameFile ? (
        <p className="notice notice--warn" role="note">
          This exact file was uploaded before, on {formatDateTime(detail.sameFile.createdAt)} (
          {IMPORT_STATUS[detail.sameFile.status].label.toLowerCase()}). Importing it again creates no duplicates: rows
          that match existing leads only add missing details.{' '}
          <Link to={`/w/${workspace.id}/imports/${detail.sameFile.id}`}>Open the earlier import</Link>
        </p>
      ) : null}

      <section className="card" aria-labelledby="map-title">
        <div className="card__head">
          <h2 id="map-title" className="card__title">
            Step 2 of 4: match columns
          </h2>
          {detail.rememberedMapping ? (
            <p className="readout">Using the choices from your last import with these columns.</p>
          ) : null}
        </div>
        <dl className="map-summary" aria-label="What happens to the columns">
          <div className="map-summary__item">
            <dt>Columns detected</dt>
            <dd className="num">{n(summary.columns)}</dd>
          </div>
          <div className="map-summary__item" data-tone="ok">
            <dt>Mapped to standard fields</dt>
            <dd className="num">{n(summary.standard + summary.history)}</dd>
          </div>
          <div className="map-summary__item" data-tone="info">
            <dt>Saved as Extra Information</dt>
            <dd className="num">{n(summary.extra)}</dd>
          </div>
          <div className="map-summary__item" data-tone={summary.discarded > 0 ? 'warn' : undefined}>
            <dt>Discarded</dt>
            <dd className="num">{n(summary.discarded)}</dd>
          </div>
        </dl>
        <p className="tile__text">
          Columns that match no standard field are kept as Extra Information, so nothing is lost. Discard a column only
          if you do not want it. Nothing is imported until you press <strong>Import</strong> in step 4.
        </p>
        {review.size > 0 ? (
          <div className="notice notice--warn" role="note">
            <p>
              <strong>
                Your last import with these columns left {plural(review.size, 'column')} out. Decide what to do with{' '}
                {review.size === 1 ? 'it' : 'them'} before importing.
              </strong>{' '}
              ColdOutbox now keeps unmatched columns as Extra Information instead of leaving them out.
            </p>
            <div className="actions">
              <button
                type="button"
                className="btn btn--primary btn--small"
                disabled={save.isPending}
                onClick={() => {
                  const next = asExtra(draft, [...review]);
                  setDraft(next);
                  save.mutate(next);
                }}
              >
                Keep {review.size === 1 ? 'it' : 'them'} as Extra Information
              </button>
              <button
                type="button"
                className="btn btn--secondary btn--small"
                disabled={save.isPending}
                onClick={() => {
                  save.mutate(draft);
                }}
              >
                Leave {review.size === 1 ? 'it' : 'them'} out again
              </button>
              <button
                type="button"
                className="btn btn--ghost btn--small"
                onClick={() => {
                  setColFilter('review');
                }}
              >
                Show {review.size === 1 ? 'it' : 'them'}
              </button>
            </div>
          </div>
        ) : null}
        <div className="map-tools" role="group" aria-label="Column tools">
          <fieldset className="segmented segmented--small">
            <legend className="visually-hidden">Show columns</legend>
            {(
              [
                ['all', `All (${String(summary.columns)})`],
                ['extra', `Extra Information (${String(summary.extra)})`],
                ['discarded', `Discarded (${String(summary.discarded)})`],
                ...(review.size > 0 ? [['review', `To review (${String(review.size)})`] as const] : []),
              ] as const
            ).map(([key, label]) => (
              <label key={key}>
                <input
                  type="radio"
                  name="column-filter"
                  checked={colFilter === key}
                  onChange={() => {
                    setColFilter(key);
                  }}
                />
                {label}
              </label>
            ))}
          </fieldset>
          <span className="toolbar__spacer" />
          {unmatchedOut.length > 0 ? (
            <button
              type="button"
              className="btn btn--secondary btn--small"
              onClick={() => {
                setDraft((d) => asExtra(d, unmatchedOut));
                setSavedNotice(false);
              }}
            >
              <HashIcon aria-hidden /> Keep all unmatched as Extra Information
            </button>
          ) : null}
          {picked.size > 0 ? (
            <>
              <span className="readout">{plural(picked.size, 'column')} selected</span>
              <button
                type="button"
                className="btn btn--secondary btn--small"
                onClick={() => {
                  setDraft((d) => asExtra(d, [...picked]));
                  setPicked(new Set());
                  setSavedNotice(false);
                }}
              >
                Keep as Extra Information
              </button>
              <button
                type="button"
                className="btn btn--danger btn--small"
                onClick={() => {
                  setDraft((d) => d.map((m, i) => (picked.has(i) ? { target: 'ignore' } : m)));
                  setPicked(new Set());
                  setSavedNotice(false);
                }}
              >
                <EyeOffIcon aria-hidden /> Discard selected
              </button>
            </>
          ) : null}
        </div>
        {summary.discarded > 0 ? (
          <p className="field__hint" role="note">
            {plural(summary.discarded, 'discarded column is', 'discarded columns are')} not imported
            {retain ? ', except as read-only source evidence (below).' : '. Their values are not saved anywhere.'}
          </p>
        ) : null}
        <div className="table-scroll" role="region" aria-label="Column matching" tabIndex={0}>
          <table className="grid grid--mapping">
            <thead>
              <tr>
                <th scope="col" className="cell-check">
                  <input
                    type="checkbox"
                    aria-label="Select every column shown"
                    checked={visible.length > 0 && visible.every((i) => picked.has(i))}
                    onChange={(e) => {
                      const next = new Set(picked);
                      for (const i of visible) {
                        if (e.target.checked) next.add(i);
                        else next.delete(i);
                      }
                      setPicked(next);
                    }}
                  />
                </th>
                <th scope="col">Column in the file</th>
                <th scope="col">Goes to</th>
                <th scope="col">Sample values</th>
                <th scope="col">Match</th>
              </tr>
            </thead>
            <tbody>
              {visible.length === 0 ? (
                <tr>
                  <td colSpan={5} className="faint">
                    No columns in this view.
                  </td>
                </tr>
              ) : null}
              {visible.map((column) => {
                const header = detail.headers[column] ?? '';
                const value = draft[column] ?? { target: 'ignore' };
                const suggestion = detail.suggestions[column];
                const selectId = `map-${String(column)}`;
                const samples = sampleValues(detail, column);
                const Icon = targetIcon(value.target);
                const changed = (draft[column]?.target ?? 'ignore') !== (detail.mapping[column]?.target ?? 'ignore');
                return (
                  <tr
                    key={`${header}-${String(column)}`}
                    data-ignored={value.target === 'ignore' || undefined}
                    data-changed={changed || undefined}
                  >
                    <td className="cell-check">
                      <input
                        type="checkbox"
                        aria-label={`Select column ${header}`}
                        checked={picked.has(column)}
                        onChange={() => {
                          const next = new Set(picked);
                          if (next.has(column)) next.delete(column);
                          else next.add(column);
                          setPicked(next);
                        }}
                      />
                    </td>
                    <th scope="row" data-label="Column">
                      <label htmlFor={selectId} className="map-column">
                        {header}
                      </label>
                    </th>
                    <td data-label="Goes to" className="cell-target">
                      <span className="target-select">
                        <Icon aria-hidden className="target-select__icon" />
                        <TargetSelect
                          id={selectId}
                          value={value}
                          taken={taken}
                          onChange={(next) => {
                            setDraft((d) =>
                              d.map((m, i) =>
                                i === column
                                  ? next.target === 'custom' && !isFilled(next.customLabel ?? '')
                                    ? { target: 'custom', customLabel: extraLabel(column) }
                                    : next
                                  : m,
                              ),
                            );
                            setSavedNotice(false);
                          }}
                        />
                      </span>
                      {value.target === 'custom' ? (
                        <>
                          <input
                            className="input input--cell"
                            aria-label={`Extra Information name for ${header} (Required)`}
                            value={value.customLabel ?? ''}
                            placeholder="Field name"
                            maxLength={60}
                            {...requiredInputProps({
                              invalid: !isFilled(value.customLabel ?? ''),
                              errorId: `${selectId}-error`,
                            })}
                            onChange={(e) => {
                              const label = e.target.value;
                              setSavedNotice(false);
                              setDraft((d) =>
                                d.map((m, i) => (i === column ? { target: 'custom', customLabel: label } : m)),
                              );
                            }}
                          />
                          <FieldError
                            id={`${selectId}-error`}
                            message={isFilled(value.customLabel ?? '') ? null : 'Name this Extra Information field.'}
                          />
                        </>
                      ) : null}
                    </td>
                    <td data-label="Samples" className="cell-sample">
                      {samples.length > 0 ? (
                        <span className="samples">
                          {samples.map((s, i) => (
                            <span key={`${String(i)}-${s}`} className="sample">
                              {s}
                            </span>
                          ))}
                        </span>
                      ) : (
                        <span className="faint">Empty in the first rows</span>
                      )}
                    </td>
                    <td data-label="Match" className="cell-why">
                      {review.has(column) && value.target === 'ignore' ? (
                        <span className="match">
                          <Badge tone="warn">Review</Badge>{' '}
                          <span className="match__why">Left out in your last import. Keep it or discard it.</span>
                        </span>
                      ) : value.target === 'ignore' ? (
                        <span className="match">
                          <Badge tone="muted">Discarded</Badge>{' '}
                          <span className="match__why">
                            {suggestion?.target === 'ignore' ? suggestion.reason : 'Not imported.'}
                          </span>
                        </span>
                      ) : suggestion && suggestion.target === value.target && suggestion.confidence === 'extra' ? (
                        <span className="match">
                          <Badge tone="info">Extra Information</Badge>{' '}
                          <span className="match__why">{suggestion.reason}</span>
                        </span>
                      ) : suggestion && suggestion.target === value.target && suggestion.confidence !== 'none' ? (
                        <span className="match">
                          <Badge tone={suggestion.confidence === 'exact' ? 'ok' : 'warn'}>
                            {suggestion.confidence === 'exact' ? 'Matched' : 'Check'}
                          </Badge>{' '}
                          <span className="match__why">{suggestion.reason}</span>
                        </span>
                      ) : value.target === 'custom' ? (
                        <span className="match">
                          <Badge tone="info">Extra Information</Badge> <span className="faint">Your choice</span>
                        </span>
                      ) : (
                        <span className="faint">Your choice</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="field">
          <label className="check">
            <input
              type="checkbox"
              checked={retain}
              aria-describedby={`${sourceId}-retain-hint`}
              onChange={(e) => {
                setRetain(e.target.checked);
                setSavedNotice(false);
              }}
            />
            Also keep discarded columns with each lead’s source record
          </label>
          <p id={`${sourceId}-retain-hint`} className="field__hint">
            Read-only, in the lead panel under “Where this lead came from”. They are not Extra Information and are never
            shared with AI.
          </p>
        </div>
        <div className="actions">
          <button
            type="button"
            className="btn btn--secondary"
            disabled={!dirty || save.isPending || customMissing}
            onClick={() => {
              save.mutate(draft);
            }}
          >
            {save.isPending ? 'Saving…' : 'Save column choices and update the preview'}
          </button>
          {dirty ? (
            <button
              type="button"
              className="btn btn--secondary"
              onClick={() => {
                setDraft(detail.mapping);
                setRetain(detail.retainUnmapped);
              }}
            >
              Undo changes
            </button>
          ) : null}
          {dirty ? (
            <span className="faint">
              {customMissing
                ? 'Name every Extra Information field before saving.'
                : 'Unsaved column choices. The preview still shows the saved ones.'}
            </span>
          ) : null}
        </div>
        {savedNotice && !dirty ? (
          <p className="notice notice--ok" role="status">
            Column choices saved. The preview in step 3 now uses them. Nothing has been imported yet.
          </p>
        ) : null}
        {save.isError ? <ErrorNotice error={save.error} /> : null}
      </section>

      <section className="card" aria-labelledby="review-title" aria-busy={preview.isFetching}>
        <div className="card__head">
          <h2 id="review-title" className="card__title">
            Step 3 of 4: review what would change
          </h2>
          {preview.isFetching ? <p className="readout">Updating…</p> : null}
        </div>
        {preview.isPending ? (
          <SkeletonRows rows={3} label="Working out the preview" />
        ) : preview.isError ? (
          <ErrorNotice error={preview.error} onRetry={() => void preview.refetch()} />
        ) : p && p.mappingProblems.length > 0 ? (
          <div className="notice notice--error" role="alert">
            {p.mappingProblems.map((m) => (
              <p key={m.code}>{m.message}</p>
            ))}
          </div>
        ) : counts && p ? (
          <PreviewBody
            preview={p}
            policy={policy}
            setPolicy={setPolicy}
            workspaceId={workspace.id}
            importId={detail.id}
          />
        ) : null}
      </section>

      <section className="card" aria-labelledby="confirm-title">
        <h2 id="confirm-title" className="card__title">
          Step 4 of 4: name the source and import
        </h2>
        <div className="form form--two">
          <div className="field">
            <RequiredLabel htmlFor={sourceId}>Lead source</RequiredLabel>
            <input
              id={sourceId}
              className="input"
              list={`${sourceId}-list`}
              value={sourceName}
              maxLength={80}
              {...requiredInputProps({
                invalid: !sourceOk,
                errorId: `${sourceId}-error`,
                hintId: `${sourceId}-hint`,
              })}
              onChange={(e) => {
                setSourceName(e.target.value);
              }}
              onBlur={() => {
                setSourceTouched(true);
              }}
              placeholder="For example GetLeads"
            />
            <datalist id={`${sourceId}-list`}>
              {(p?.sourceNames ?? []).map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
            <FieldError id={`${sourceId}-error`} message={sourceOk ? null : SOURCE_REQUIRED} announce={sourceTouched} />
            <p id={`${sourceId}-hint`} className="field__hint">
              Where these leads came from, for example GetLeads, Instantly, LinkedIn or Manual Research. Rows with their
              own Source column keep that value; this name is used for the rest. Sources are separate from tags.
            </p>
          </div>
          <div className="field">
            <label htmlFor={tagsId}>Tags for every row (optional)</label>
            <input
              id={tagsId}
              className="input"
              value={tags}
              onChange={(e) => {
                setTags(e.target.value);
              }}
              placeholder="remote-friendly, batch 3"
              aria-describedby={`${tagsId}-hint`}
            />
            <p id={`${tagsId}-hint`} className="field__hint">
              Separate tags with commas.
            </p>
          </div>
          <div className="field">
            <label htmlFor={listFieldId}>Add every imported lead to a list (optional)</label>
            <select
              id={listFieldId}
              className="select"
              value={listId}
              aria-describedby={`${listFieldId}-hint`}
              onChange={(e) => {
                setListId(e.target.value);
              }}
            >
              <option value="">No list</option>
              {lists.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
            <p id={`${listFieldId}-hint`} className="field__hint">
              Leads already on the list stay; nobody is added twice. Every lead also stays in your workspace leads.
            </p>
          </div>
        </div>
        {destination.campaignId ? (
          <p className="notice" role="note">
            After importing, you review who joins <strong>{names.campaignName ?? 'the campaign'}</strong>: new people,
            people in other campaigns, people contacted before and people who cannot be contacted. Nobody joins before
            you confirm, and nothing is sent or scheduled.
          </p>
        ) : null}
        {counts && nothingChanges ? (
          <p className="notice" role="note">
            Importing this file changes no lead: every row {notImported > 0 ? 'that can be imported ' : ''}matches a
            lead you already have, with nothing new to add
            {counts.flags.notes_not_appended > 0 ? ' apart from notes that did not fit' : ''}. You can still import it
            to record this file as a source of those leads.
          </p>
        ) : counts ? (
          <p className="tile__text">
            This adds <strong>{plural(counts.created, 'new lead')}</strong> and adds details to{' '}
            <strong>{plural(counts.updated, 'existing lead')}</strong>.{' '}
            {counts.unchanged > 0
              ? `${plural(counts.unchanged, 'row')} ${agree(counts.unchanged, 'matches', 'match')} a lead already and ${agree(counts.unchanged, 'changes', 'change')} nothing. `
              : ''}
            {notImported > 0
              ? `${plural(notImported, 'row')} cannot be imported and ${agree(notImported, 'stays', 'stay')} in the problem report. `
              : ''}
            Nothing is sent and no email is scheduled.
          </p>
        ) : null}
        <div className="actions">
          <button
            type="button"
            className="btn btn--primary"
            disabled={!ready || start.isPending}
            onClick={() => {
              start.mutate();
            }}
          >
            {start.isPending ? 'Starting…' : `Import ${plural(detail.rowCount, 'row')}`}
          </button>
          <button
            type="button"
            className="btn btn--secondary"
            onClick={() => {
              setCancelOpen(true);
            }}
          >
            Cancel import
          </button>
          {!ready && !start.isPending ? (
            <span className="faint">
              {dirty
                ? 'Save your column choices in step 2 first.'
                : review.size > 0
                  ? 'Decide on the columns left out last time (step 2) first.'
                  : !sourceOk
                    ? 'Enter the lead source first.'
                    : counts === null
                      ? 'Fix the column choices first.'
                      : ''}
            </span>
          ) : null}
        </div>
        {start.isError ? <ErrorNotice error={start.error} /> : null}
      </section>
      <ConfirmDialog
        open={cancelOpen}
        title="Cancel this import?"
        confirmLabel="Cancel import"
        busy={cancel.isPending}
        error={cancel.isError ? errorText(cancel.error) : null}
        onConfirm={() => {
          cancel.mutate();
        }}
        onClose={() => {
          setCancelOpen(false);
        }}
      >
        The uploaded rows are removed. Nothing has been saved to your leads, so nothing else changes.
      </ConfirmDialog>
    </>
  );
}

const COUNT_ROWS: {
  key: 'created' | 'updated' | 'unchanged' | 'repeat' | 'invalid_email' | 'missing_email' | 'unreadable';
  tone: 'ok' | 'warn' | 'down' | 'muted';
}[] = [
  { key: 'created', tone: 'ok' },
  { key: 'updated', tone: 'ok' },
  { key: 'unchanged', tone: 'muted' },
  { key: 'repeat', tone: 'muted' },
  { key: 'invalid_email', tone: 'down' },
  { key: 'missing_email', tone: 'down' },
  { key: 'unreadable', tone: 'down' },
];

function PreviewBody({
  preview,
  policy,
  setPolicy,
  workspaceId,
  importId,
}: {
  preview: ImportPreview;
  policy: Record<string, 'keep' | 'replace'>;
  setPolicy: (p: Record<string, 'keep' | 'replace'>) => void;
  workspaceId: string;
  importId: string;
}) {
  const counts = preview.counts;
  const [downloadError, setDownloadError] = useState<unknown>(null);
  if (!counts) return null;
  const flags = (Object.entries(counts.flags) as [RowFlag, number][]).filter(([, v]) => v > 0);
  return (
    <>
      <dl className="tally">
        {COUNT_ROWS.map(({ key, tone }) => (
          <div key={key} className="tally__item" data-tone={tone}>
            <dt>{ROW_OUTCOME_TEXT[key]}</dt>
            <dd className="num">{n(counts[key])}</dd>
          </div>
        ))}
        <div className="tally__item">
          <dt>Distinct people in this file</dt>
          <dd className="num">{n(counts.leads)}</dd>
        </div>
      </dl>

      {flags.length > 0 ? (
        <div>
          <h3 className="subhead">Worth a look</h3>
          <ul className="flag-list">
            {flags.map(([flag, count]) => (
              <li key={flag}>
                <span className="num flag-list__count">{n(count)}</span> {ROW_FLAG_TEXT[flag]}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="notice notice--ok">No row needs attention.</p>
      )}

      {preview.newStageCount > 0 || preview.newListCount > 0 ? (
        <div className="notice" role="note">
          <p>
            <strong>Importing creates</strong>{' '}
            {[
              preview.newStageCount > 0
                ? `${plural(preview.newStageCount, 'new stage')}: ${preview.newStages.join(', ')}${preview.newStageCount > preview.newStages.length ? ', …' : ''}`
                : '',
              preview.newListCount > 0
                ? `${plural(preview.newListCount, 'new list')}: ${preview.newLists.join(', ')}${preview.newListCount > preview.newLists.length ? ', …' : ''}`
                : '',
            ]
              .filter(Boolean)
              .join('; ')}
            .
          </p>
          <p className="field__hint">
            Names are matched to your stages and lists whatever their case, so nothing is created twice. To skip them,
            set the Stage or Lists column to Leave out in step 2.
          </p>
        </div>
      ) : null}

      {preview.shortened.length > 0 || preview.skipped.length > 0 ? (
        <div className="notice notice--warn" role="note">
          <p>
            <strong>Some information will be shortened or left out.</strong> Values over ColdOutbox’s limits are cut to
            fit, except that notes are appended whole or not at all. A note too long for the Notes field is kept whole
            under Additional imported notes on the lead.
          </p>
          <ul className="plain-list">
            {preview.shortened.map((s) => (
              <li key={`s-${s.field}`}>
                {s.label}: shortened in {plural(s.count, 'row')}
              </li>
            ))}
            {preview.skipped.map((s) => (
              <li key={`k-${s.field}`}>
                {s.field === 'notes' ? (
                  <>
                    {s.label}: not appended for {plural(s.count, 'row')} (the lead’s notes would pass 10,000
                    characters). The lead’s notes stay unchanged and the new note is kept under Additional imported
                    notes.
                  </>
                ) : (
                  <>
                    {s.label}: not added for {plural(s.count, 'lead')} (the lead already holds 100 Extra Information
                    fields or 100,000 characters)
                  </>
                )}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {preview.repeatConflicts.length > 0 ? (
        <details className="disclosure">
          <summary>
            Repeated rows with different values ({n(preview.repeatConflicts.reduce((a, c) => a + c.count, 0))})
          </summary>
          <p className="field__hint">
            The same address appears more than once in this file. The first row’s values are kept; these differences are
            not imported.
          </p>
          <ul className="plain-list">
            {preview.repeatConflicts.map((c) => {
              const s = c.samples[0];
              return (
                <li key={c.field}>
                  <strong>{c.label}</strong> ({plural(c.count, 'row')})
                  {s ? (
                    <span className="faint">
                      {' '}
                      · line {s.rowNumber}: “{s.existing}” kept, “{s.incoming}” not imported
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </details>
      ) : null}

      {preview.conflicts.length > 0 ? (
        <div>
          <h3 className="subhead">Values that differ from existing leads</h3>
          <p className="tile__text">
            By default ColdOutbox keeps what your leads already have, including values you edited by hand. Choose per
            field whether this file’s value should win instead. Blank cells never erase anything, and notes are added,
            never replaced. One choice covers all Extra Information fields.
          </p>
          <div className="table-scroll" role="region" aria-label="Conflicting values" tabIndex={0}>
            <table className="grid">
              <thead>
                <tr>
                  <th scope="col">Field</th>
                  <th scope="col" className="num">
                    Leads
                  </th>
                  <th scope="col">Example: existing → file</th>
                  <th scope="col">Keep</th>
                </tr>
              </thead>
              <tbody>
                {preview.conflicts.map((c) => {
                  const key = c.field.startsWith('custom:') ? 'custom' : c.field;
                  const choice = policy[key] ?? 'keep';
                  const sample = c.samples[0];
                  return (
                    <tr key={c.field}>
                      <th scope="row" data-label="Field">
                        {c.label}
                      </th>
                      <td data-label="Leads" className="num">
                        {n(c.count)}
                      </td>
                      <td data-label="Example">
                        {sample ? (
                          <>
                            <span className="faint">{sample.email}:</span> {sample.existing} → {sample.incoming}
                          </>
                        ) : null}
                      </td>
                      <td data-label="Keep">
                        <fieldset className="segmented">
                          <legend className="visually-hidden">Which value to keep for {c.label}</legend>
                          <label>
                            <input
                              type="radio"
                              name={`policy-${c.field}`}
                              checked={choice === 'keep'}
                              onChange={() => {
                                setPolicy(Object.fromEntries(Object.entries(policy).filter(([k]) => k !== key)));
                              }}
                            />
                            Existing
                          </label>
                          <label>
                            <input
                              type="radio"
                              name={`policy-${c.field}`}
                              checked={choice === 'replace'}
                              onChange={() => {
                                setPolicy({ ...policy, [key]: 'replace' });
                              }}
                            />
                            This file
                          </label>
                        </fieldset>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {preview.problemRows.length > 0 ? (
        <div>
          <div className="card__head">
            <h3 className="subhead">Rows to check</h3>
            <button
              type="button"
              className="btn btn--secondary btn--small"
              onClick={() => {
                setDownloadError(null);
                downloadFile(`/workspaces/${workspaceId}/imports/${importId}/problems.csv`).catch(setDownloadError);
              }}
            >
              Download all as CSV
            </button>
          </div>
          {downloadError ? <ErrorNotice error={downloadError} /> : null}
          <div className="table-scroll table-scroll--short" role="region" aria-label="Rows to check" tabIndex={0}>
            <table className="grid">
              <thead>
                <tr>
                  <th scope="col" className="num">
                    Line
                  </th>
                  <th scope="col">Email in the file</th>
                  <th scope="col">Result</th>
                  <th scope="col">Why</th>
                </tr>
              </thead>
              <tbody>
                {preview.problemRows.map((r) => (
                  <tr key={r.rowNumber}>
                    <td data-label="Line" className="num">
                      {r.line}
                    </td>
                    <td data-label="Email" className="cell-mono">
                      {r.email || <span className="faint">Blank</span>}
                    </td>
                    <td data-label="Result">{ROW_OUTCOME_TEXT[r.outcome]}</td>
                    <td data-label="Why">{r.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {preview.problemRows.length >= 100 ? (
            <p className="faint">Showing the first 100. The CSV has every row with its reason.</p>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function ImportProgress({ detail, canImport }: { detail: ImportDetail; canImport: boolean }) {
  const { workspace } = useWorkspaceOutlet();
  const client = useQueryClient();
  const retry = useMutation({
    mutationFn: () => retryImport(workspace.id, detail.id),
    onSuccess: (next) => {
      client.setQueryData(importKey(workspace.id, detail.id), next);
    },
  });
  const pct = detail.rowCount > 0 ? Math.round((detail.processedRows / detail.rowCount) * 100) : 0;
  return (
    <section className="card import-progress" aria-labelledby="progress-title" data-status={detail.status}>
      <div className="card__head">
        <h2 id="progress-title" className="card__title">
          {detail.status === 'queued' ? 'Waiting to start' : 'Importing'}
        </h2>
        <p className="readout">{detail.status === 'queued' ? 'Queued' : `${String(pct)}%`}</p>
      </div>
      <div
        className="progress import-progress__bar"
        role="progressbar"
        aria-label="Import progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
      >
        <span style={{ transform: `scaleX(${String(Math.max(pct, 2) / 100)})` }} />
      </div>
      {/* Not a live region: it changes every second. The page announces only the start and the end. */}
      <p className="tile__text">
        {detail.failureMessage ??
          (detail.status === 'queued'
            ? 'The import is queued. You can leave this page; it continues in the background.'
            : `${n(detail.processedRows)} of ${plural(detail.rowCount, 'row')}. You can leave this page; the import continues in the background and either finishes completely or changes nothing.`)}
      </p>
      {detail.stalled && canImport ? (
        <div className="notice notice--warn">
          <p>
            This import has not made progress for a while. Starting it again is safe: an unfinished import changes
            nothing.
          </p>
          <button
            type="button"
            className="btn btn--secondary"
            disabled={retry.isPending}
            onClick={() => {
              retry.mutate();
            }}
          >
            Start again
          </button>
          {retry.isError ? <ErrorNotice error={retry.error} /> : null}
        </div>
      ) : null}
    </section>
  );
}

function ImportSummary({ detail }: { detail: ImportDetail }) {
  const { workspace } = useWorkspaceOutlet();
  const canExport = workspace.permissions.includes('leads.export');
  const [downloadError, setDownloadError] = useState<unknown>(null);
  const s = detail.summary;
  if (!s) return null;
  const notImported = s.invalid_email + s.missing_email + s.unreadable;
  const flags = (Object.entries(s.flags) as [RowFlag, number][]).filter(([, v]) => v > 0);
  const nothingChanged = s.leads > 0 && s.created === 0 && s.updated === 0;
  const notesLeftOut = s.flags.notes_not_appended;
  return (
    <section className="card import-done" aria-labelledby="summary-title">
      <div className="import-done__head">
        <span className="import-done__tile" data-tone={nothingChanged ? 'muted' : 'ok'} aria-hidden="true">
          <CheckIcon />
        </span>
        <div className="import-done__titles">
          <h2 id="summary-title" className="card__title">
            {nothingChanged ? 'Imported: no leads changed' : 'Imported'}
          </h2>
          {detail.finishedAt ? (
            <p className="readout">
              Finished <time dateTime={detail.finishedAt}>{formatDateTime(detail.finishedAt)}</time> in{' '}
              {(s.durationMs / 1000).toFixed(1)} s
            </p>
          ) : null}
        </div>
      </div>
      {nothingChanged ? (
        <p className="notice notice--ok">
          Every {notImported > 0 ? 'readable ' : ''}row matched a lead you already have, with nothing new to add
          {notesLeftOut > 0 ? ' apart from notes that did not fit' : ''}, so no lead changed. The file is recorded as a
          source of {plural(s.leads, 'lead')}
          {detail.options?.sourceName ? ` under “${detail.options.sourceName}”` : ''}.
          {notImported > 0 ? ` ${plural(notImported, 'row')} could not be imported.` : ''}
        </p>
      ) : (
        <p className="tile__text">
          {plural(s.created, 'new lead')}, {plural(s.updated, 'lead')} updated with new details,{' '}
          {plural(s.unchanged, 'row')} already up to date
          {notImported > 0 ? `, ${plural(notImported, 'row')} not imported` : ''}
          {detail.options?.sourceName ? `. Source: “${detail.options.sourceName}”` : ''}.
        </p>
      )}
      <dl className="tally">
        {COUNT_ROWS.map(({ key, tone }) => (
          <div key={key} className="tally__item" data-tone={tone}>
            <dt>{ROW_OUTCOME_TEXT[key]}</dt>
            <dd className="num">{n(s[key])}</dd>
          </div>
        ))}
        <div className="tally__item">
          <dt>Added to the do-not-contact list</dt>
          <dd className="num">{n(s.suppressionsAdded)}</dd>
        </div>
      </dl>
      {flags.length > 0 ? (
        <ul className="flag-list">
          {flags.map(([flag, count]) => (
            <li key={flag}>
              <span className="num flag-list__count">{n(count)}</span> {ROW_FLAG_TEXT[flag]}
            </li>
          ))}
        </ul>
      ) : null}
      {s.list ? (
        <p className={s.list.missing ? 'notice notice--warn' : 'notice notice--ok'} role="status">
          {s.list.missing
            ? `The list “${s.list.name}” was removed before the import ran, so no list membership was added. The leads are in your workspace leads.`
            : `List “${s.list.name}”: ${plural(s.list.added, 'lead')} added${s.list.alreadyMembers > 0 ? `, ${plural(s.list.alreadyMembers, 'lead')} already on it` : ''}. Earlier members stay.`}
        </p>
      ) : null}
      <div className="actions">
        {detail.options?.destination?.campaignId ? (
          <Link
            className="btn btn--primary"
            to={`/w/${workspace.id}/campaigns/${detail.options.destination.campaignId}?step=audience&import=${detail.id}`}
          >
            Review who joins {detail.options.destination.campaignName ?? 'the campaign'}
            <ArrowRightIcon aria-hidden />
          </Link>
        ) : null}
        {s.list && !s.list.missing ? (
          <Link
            className={detail.options?.destination?.campaignId ? 'btn btn--secondary' : 'btn btn--primary'}
            to={`/w/${workspace.id}/lists/${s.list.listId}`}
          >
            Open the list
            <ArrowRightIcon aria-hidden />
          </Link>
        ) : null}
        <Link
          className={detail.options?.destination ? 'btn btn--secondary' : 'btn btn--primary'}
          to={`/w/${workspace.id}/leads?import=${detail.id}`}
        >
          View these leads
          {detail.options?.destination ? null : <ArrowRightIcon aria-hidden />}
        </Link>
        {(notImported > 0 || flags.length > 0) && detail.rowsAvailable && canExport ? (
          <button
            type="button"
            className="btn btn--secondary"
            onClick={() => {
              setDownloadError(null);
              downloadFile(`/workspaces/${workspace.id}/imports/${detail.id}/problems.csv`).catch(setDownloadError);
            }}
          >
            Download rows to check
          </button>
        ) : null}
      </div>
      {!detail.rowsAvailable ? (
        <p className="faint">
          The rows of this file were removed a day after it finished. The leads and their sources stay.
        </p>
      ) : null}
      {downloadError ? <ErrorNotice error={downloadError} /> : null}
    </section>
  );
}

function ImportFailed({ detail, canImport }: { detail: ImportDetail; canImport: boolean }) {
  const { workspace } = useWorkspaceOutlet();
  const client = useQueryClient();
  const retry = useMutation({
    mutationFn: () => retryImport(workspace.id, detail.id),
    onSuccess: (next) => {
      client.setQueryData(importKey(workspace.id, detail.id), next);
    },
  });
  return (
    <section className="notice notice--error" aria-labelledby="failed-title">
      <h2 id="failed-title" className="card__title">
        The import failed
      </h2>
      <p>{detail.failureMessage ?? 'The import failed and changed nothing.'}</p>
      {canImport ? (
        <button
          type="button"
          className="btn btn--secondary"
          disabled={retry.isPending}
          onClick={() => {
            retry.mutate();
          }}
        >
          {retry.isPending ? 'Starting…' : 'Try the import again'}
        </button>
      ) : null}
      {retry.isError ? <ErrorNotice error={retry.error} /> : null}
      {detail.options?.destination ? (
        <p>
          <Link to={destinationBack(workspace.id, detail.options.destination).to}>
            {destinationBack(workspace.id, detail.options.destination).label}
          </Link>
          . The list and campaign are unchanged until an import finishes.
        </p>
      ) : null}
    </section>
  );
}
