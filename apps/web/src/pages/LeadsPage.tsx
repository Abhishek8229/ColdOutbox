import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import {
  ATTENTION,
  SORTS,
  type LeadFacetsView,
  type LeadListItem,
  type LeadQueryInput,
  type LeadSettings,
  type LeadSortKey,
} from '@coldoutbox/contracts';
import {
  AddLeadButton,
  BulkBar,
  ExportButton,
  FilterPanel,
  LeadEditor,
  LeadLists,
  NewListForm,
  SaveViewButton,
  settingsKey,
  useLeadSettings,
} from '../components/tracker.tsx';
import { leadKey } from './LeadDrawer.tsx';
import { PRIOR_STATE_LABELS, SUPPLIER_CLASS_LABELS, type PriorState, type SupplierClass } from '@coldoutbox/core';
import { getLeadFacets, queryLeads, requestDomainChecks } from '../api.ts';
import { useWorkspaceOutlet, workspaceKey } from '../components/AppShell.tsx';
import {
  ErrorNotice,
  LeadAvatar,
  SkeletonRows,
  formatDate,
  formatDateTime,
  useDocumentTitle,
} from '../components/common.tsx';
import { ArchiveIcon, ImportIcon, LayersIcon, LeadsIcon, ListIcon, SettingsIcon } from '../components/icons.ts';
import {
  ATTENTION_HELP,
  ATTENTION_LABELS,
  CheckBadges,
  SupplierBadge,
  n,
  plural,
  priorityLabel,
} from '../components/leads.tsx';
import { LeadDrawer, type DrawerExtras } from './LeadDrawer.tsx';

export const leadsKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'leads'] as const;

// ---------------------------------------------------------------------------
// Filters live in the address, so a view can be bookmarked, shared and undone with Back.
// ---------------------------------------------------------------------------

const PAGE_SIZES = [25, 50, 100, 200] as const;
type PageSize = (typeof PAGE_SIZES)[number];

const list = (value: string | null) => (value ? value.split(',').filter(Boolean) : []);

export function queryFromParams(params: URLSearchParams): LeadQueryInput {
  const q: LeadQueryInput = {};
  const search = params.get('q');
  if (search) q.search = search.slice(0, 200);
  const view = params.get('view');
  if (view === 'archived') q.archived = 'only';
  const attention = list(params.get('attention')).filter((a): a is (typeof ATTENTION)[number] =>
    (ATTENTION as readonly string[]).includes(a),
  );
  if (attention.length) q.attention = attention;
  const ids = (key: string) =>
    list(params.get(key))
      .filter((v) => /^[0-9a-f-]{36}$/i.test(v))
      .slice(0, 50);
  if (ids('source').length) q.sourceIds = ids('source');
  if (ids('tag').length) q.tagIds = ids('tag');
  if (ids('import').length) q.importIds = ids('import');
  const supplier = list(params.get('supplier')).filter((s): s is SupplierClass => s in SUPPLIER_CLASS_LABELS);
  if (supplier.length) q.supplier = supplier;
  const prior = list(params.get('prior')).filter((s): s is PriorState => s in PRIOR_STATE_LABELS);
  if (prior.length) q.prior = prior;
  const priorities = list(params.get('priority'))
    .map(Number)
    .filter((p) => Number.isInteger(p) && p >= 0 && p <= 3);
  if (priorities.length) q.priorities = priorities;
  const stages = list(params.get('stage'));
  const stageIds = stages.filter((v) => /^[0-9a-f-]{36}$/i.test(v)).slice(0, 50);
  if (stageIds.length) q.stageIds = stageIds;
  if (stages.includes('none')) q.noStage = true;
  if (ids('list').length) q.listIds = ids('list');
  for (const key of ['title', 'company', 'location'] as const) {
    const v = params.get(key);
    if (v) q[key] = v.slice(0, 200);
  }
  const sort = params.get('sort');
  if (sort && (SORTS as readonly string[]).includes(sort)) q.sort = sort as LeadSortKey;
  const dir = params.get('dir');
  if (dir === 'asc' || dir === 'desc') q.direction = dir;
  const page = Number(params.get('page'));
  if (Number.isInteger(page) && page > 1) q.page = page;
  const size = Number(params.get('size'));
  if ((PAGE_SIZES as readonly number[]).includes(size)) q.pageSize = size as PageSize;
  return q;
}

/** The address for a saved view's filter and sort. */
export function paramsFromQuery(q: LeadQueryInput): URLSearchParams {
  const p = new URLSearchParams();
  const set = (key: string, value: string | undefined) => {
    if (value) p.set(key, value);
  };
  set('q', q.search);
  if (q.archived === 'only') p.set('view', 'archived');
  set('attention', q.attention?.join(','));
  set('source', q.sourceIds?.join(','));
  set('tag', q.tagIds?.join(','));
  set('import', q.importIds?.join(','));
  set('supplier', q.supplier?.join(','));
  set('prior', q.prior?.join(','));
  set('priority', q.priorities?.join(','));
  set('stage', [...(q.stageIds ?? []), ...(q.noStage ? ['none'] : [])].join(','));
  set('list', q.listIds?.join(','));
  set('title', q.title);
  set('company', q.company);
  set('location', q.location);
  set('sort', q.sort);
  set('dir', q.direction);
  if (q.pageSize) p.set('size', String(q.pageSize));
  return p;
}

/** Everything except paging and sorting: the selection a filter describes. */
export function filterOnly(q: LeadQueryInput): LeadQueryInput {
  const { page: _page, pageSize: _size, sort: _sort, direction: _dir, ...filter } = q;
  return filter;
}

function useLeadParams() {
  const [params, setParams] = useSearchParams();
  const update = useCallback(
    (change: Record<string, string | null>, options: { keepPage?: boolean } = {}) => {
      setParams((current) => {
        const next = new URLSearchParams(current);
        for (const [k, v] of Object.entries(change)) {
          if (v === null || v === '') next.delete(k);
          else next.set(k, v);
        }
        if (!options.keepPage && !('page' in change)) next.delete('page');
        return next;
      });
    },
    [setParams],
  );
  const replace = (next: URLSearchParams) => {
    setParams(next);
  };
  const toggle = (key: string, value: string) => {
    const values = new Set(list(params.get(key)));
    if (values.has(value)) values.delete(value);
    else values.add(value);
    update({ [key]: [...values].join(',') || null });
  };
  return { params, update, toggle, replace };
}

// ---------------------------------------------------------------------------
// Columns
// ---------------------------------------------------------------------------

interface Column {
  key: string;
  label: string;
  sort?: LeadSortKey;
  /** Shown on phones too. */
  core?: boolean;
  render: (lead: LeadListItem) => ReactNode;
  /** Full text for the tooltip when the cell is cut short. */
  title?: (lead: LeadListItem) => string | undefined;
  className?: string;
}

export const COLUMNS: Column[] = [
  {
    // Company and job title share one column by default, as name and address do: two short lines
    // instead of two wide columns, so the table fits a laptop screen without scrolling sideways.
    key: 'role',
    label: 'Company and title',
    sort: 'company',
    core: true,
    title: (l) => [l.company, l.title, l.companyDomain].filter(Boolean).join(' · ') || undefined,
    render: (l) => (
      <span className="cell-stack">
        <span className="cell-name">{l.company ?? <span className="faint">—</span>}</span>
        {l.title ? <span className="cell-sub">{l.title}</span> : null}
      </span>
    ),
  },
  {
    key: 'company',
    label: 'Company',
    sort: 'company',
    title: (l) => [l.company, l.companyDomain].filter(Boolean).join(' · ') || undefined,
    render: (l) => (
      <>
        {l.company ?? <span className="faint">—</span>}
        {l.companyDomain ? <span className="cell-sub">{l.companyDomain}</span> : null}
      </>
    ),
  },
  {
    key: 'title',
    label: 'Title',
    sort: 'title',
    title: (l) => l.title ?? undefined,
    render: (l) => l.title ?? <span className="faint">—</span>,
  },
  {
    key: 'location',
    label: 'Location',
    sort: 'country',
    title: (l) => l.location ?? undefined,
    render: (l) => l.location ?? <span className="faint">—</span>,
  },
  {
    key: 'sources',
    label: 'Source',
    render: (l) => (l.sources.length > 0 ? l.sources.join(', ') : <span className="faint">—</span>),
  },
  {
    key: 'tags',
    label: 'Tags',
    render: (l) =>
      l.tags.length > 0 ? (
        <span className="badges">
          {l.tags.slice(0, 3).map((t) => (
            <span key={t} className="tag tag--tag">
              {t}
            </span>
          ))}
          {l.tags.length > 3 ? <span className="faint">+{l.tags.length - 3}</span> : null}
        </span>
      ) : (
        <span className="faint">—</span>
      ),
  },
  { key: 'supplier', label: 'Supplier', render: (l) => <SupplierBadge supplier={l.supplier} /> },
  { key: 'checks', label: 'Checks', core: true, render: (l) => <CheckBadges lead={l} /> },
  {
    // Stage and lists side by side in one column by default: a stage pill, then list chips.
    key: 'pipeline',
    label: 'Stage, lists',
    sort: 'stage',
    core: true,
    title: (l) => [l.stage?.name, ...l.lists].filter(Boolean).join(' · ') || undefined,
    render: (l) =>
      l.stage || l.lists.length > 0 ? (
        <span className="badges">
          {l.stage ? <span className="tag tag--stage">{l.stage.name}</span> : null}
          {l.lists.slice(0, 2).map((name) => (
            <span key={name} className="tag tag--list">
              {name}
            </span>
          ))}
          {l.lists.length > 2 ? <span className="faint">+{l.lists.length - 2}</span> : null}
        </span>
      ) : (
        <span className="faint">-</span>
      ),
  },
  {
    key: 'stage',
    label: 'Stage',
    sort: 'stage',
    core: true,
    render: (l) =>
      l.stage ? <span className="tag tag--stage">{l.stage.name}</span> : <span className="faint">-</span>,
  },
  {
    key: 'lists',
    label: 'Lists',
    title: (l) => (l.lists.length > 0 ? l.lists.join(', ') : undefined),
    render: (l) =>
      l.lists.length > 0 ? (
        <span className="badges">
          {l.lists.slice(0, 2).map((name) => (
            <span key={name} className="tag tag--list">
              {name}
            </span>
          ))}
          {l.lists.length > 2 ? <span className="faint">+{l.lists.length - 2}</span> : null}
        </span>
      ) : (
        <span className="faint">-</span>
      ),
  },
  {
    key: 'priority',
    label: 'Priority',
    sort: 'priority',
    render: (l) => (l.priority > 0 ? priorityLabel(l.priority) : <span className="faint">—</span>),
  },
  { key: 'industry', label: 'Industry', render: (l) => l.industry ?? <span className="faint">—</span> },
  { key: 'category', label: 'Category', render: (l) => l.category ?? <span className="faint">—</span> },
  { key: 'phone', label: 'Phone', render: (l) => l.phone ?? <span className="faint">—</span> },
  {
    key: 'created',
    label: 'Added',
    sort: 'created',
    render: (l) => <time dateTime={l.createdAt}>{formatDate(l.createdAt)}</time>,
  },
];

/** Phones have no table heading to sort from, so they get a sort menu with the same keys. */
const SORT_OPTIONS: [LeadSortKey, string][] = [
  ['name', 'Name and address'],
  ...COLUMNS.flatMap((c): [LeadSortKey, string][] =>
    c.sort && c.key !== 'role' && c.key !== 'pipeline' ? [[c.sort, c.label]] : [],
  ),
];

const WIDE_STORE = 'coldoutbox.leads.hideFilters';
const DEFAULT_COLUMNS = ['role', 'location', 'sources', 'pipeline', 'tags', 'checks', 'supplier', 'created'];
const COLUMN_STORE = 'coldoutbox.leads.columns';

/** Column choice is presentation only, so it stays in this browser. */
export function useColumns(): [string[], (keys: string[]) => void] {
  const [keys, setKeys] = useState<string[]>(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(COLUMN_STORE) ?? 'null') as unknown;
      if (Array.isArray(stored) && stored.every((k) => typeof k === 'string')) {
        const known = stored.filter((k) => COLUMNS.some((c) => c.key === k));
        if (known.length > 0) return known;
      }
    } catch {
      // Ignore unreadable storage and use the defaults.
    }
    return DEFAULT_COLUMNS;
  });
  const save = (next: string[]) => {
    setKeys(next);
    try {
      localStorage.setItem(COLUMN_STORE, JSON.stringify(next));
    } catch {
      // Private browsing may refuse storage; the choice still applies to this page.
    }
  };
  return [keys, save];
}

// ---------------------------------------------------------------------------
// Sidebar
// ---------------------------------------------------------------------------

function SideLink({
  active,
  count,
  onClick,
  children,
  title,
}: {
  active: boolean;
  count?: number;
  onClick: () => void;
  children: ReactNode;
  title?: string;
}) {
  return (
    <li>
      <button type="button" className="side__item" aria-pressed={active} onClick={onClick} title={title}>
        <span className="side__label">{children}</span>
        {count !== undefined ? <span className="side__count num">{n(count)}</span> : null}
      </button>
    </li>
  );
}

const CLEAR_FILTERS: Record<string, null> = {
  view: null,
  attention: null,
  source: null,
  tag: null,
  import: null,
  supplier: null,
  prior: null,
  priority: null,
  q: null,
  title: null,
  company: null,
  location: null,
  stage: null,
  list: null,
};

/** Views as tabs across the top: every lead, the archive and the saved views, each with its count. */
function ViewTabs({
  facets,
  settings,
  params,
  update,
  replace,
  canSave,
  saveButton,
}: {
  facets: LeadFacetsView | undefined;
  settings: LeadSettings | undefined;
  canSave: boolean;
  saveButton: ReactNode;
} & ReturnType<typeof useLeadParams>) {
  const archived = params.get('view') === 'archived';
  const nothing = !archived && [...params.keys()].every((k) => ['sort', 'dir', 'size', 'lead', 'page'].includes(k));
  // A saved view is shown as current when the filters on screen are exactly its filters.
  const filterKey = (q: LeadQueryInput) => {
    const p = paramsFromQuery(filterOnly(q));
    p.sort();
    return p.toString();
  };
  const current = filterKey(queryFromParams(params));
  return (
    <div className="view-tabs" role="group" aria-label="Lead views">
      <button
        type="button"
        className="tab"
        aria-pressed={nothing}
        onClick={() => {
          update(CLEAR_FILTERS);
        }}
      >
        <LeadsIcon aria-hidden />
        All leads
        {facets ? <span className="tab__count">{n(facets.active)}</span> : null}
      </button>
      {settings?.views.map((v) => (
        <button
          key={v.id}
          type="button"
          className="tab"
          aria-pressed={!nothing && filterKey(v.query) === current}
          onClick={() => {
            replace(paramsFromQuery(v.query));
          }}
        >
          <ListIcon aria-hidden />
          {v.name}
        </button>
      ))}
      <button
        type="button"
        className="tab"
        aria-pressed={archived}
        onClick={() => {
          update({ view: archived ? null : 'archived' });
        }}
      >
        <ArchiveIcon aria-hidden />
        Archived
        {facets ? <span className="tab__count">{n(facets.archived)}</span> : null}
      </button>
      {canSave ? <span className="view-tabs__save">{saveButton}</span> : null}
    </div>
  );
}
function Sidebar({
  facets,
  settings,
  params,
  toggle,
  workspaceId,
  canEdit,
}: {
  facets: LeadFacetsView | undefined;
  settings: LeadSettings | undefined;
  workspaceId: string;
  canEdit: boolean;
} & ReturnType<typeof useLeadParams>) {
  const stagesOn = new Set(list(params.get('stage')));
  const listsOn = new Set(list(params.get('list')));
  const attention = new Set(list(params.get('attention')));
  const sources = new Set(list(params.get('source')));
  const tags = new Set(list(params.get('tag')));
  const imports = new Set(list(params.get('import')));
  const [moreTags, setMoreTags] = useState(false);
  if (!facets) return <SkeletonRows rows={6} label="Loading counts" />;
  const tagList = moreTags ? facets.tags : facets.tags.slice(0, 12);
  return (
    <nav className="side" aria-label="Lead views and filters">
      {settings && (settings.lists.length > 0 || canEdit) ? (
        <>
          <h2 className="side__heading">Lists</h2>
          <ul className="side__list">
            {settings.lists.map((l) => (
              <SideLink
                key={l.id}
                active={listsOn.has(l.id)}
                count={l.count}
                onClick={() => {
                  toggle('list', l.id);
                }}
              >
                {l.name}
              </SideLink>
            ))}
            {settings.lists.length === 0 ? (
              <li className="faint side__empty">No lists yet. Tick leads in the table to add them to a new list.</li>
            ) : null}
          </ul>
          {canEdit ? <NewListForm workspaceId={workspaceId} /> : null}
        </>
      ) : null}
      {settings && settings.stages.some((s) => s.count > 0) ? (
        <>
          <h2 className="side__heading">Stages</h2>
          <ul className="side__list">
            {settings.stages
              .filter((s) => s.count > 0 || stagesOn.has(s.id))
              .map((s) => (
                <SideLink
                  key={s.id}
                  active={stagesOn.has(s.id)}
                  count={s.count}
                  onClick={() => {
                    toggle('stage', s.id);
                  }}
                >
                  {s.name}
                </SideLink>
              ))}
          </ul>
        </>
      ) : null}
      <h2 className="side__heading">Needs attention</h2>
      <ul className="side__list">
        {ATTENTION.filter((a) => facets.attention[a] > 0 || attention.has(a)).map((a) => (
          <SideLink
            key={a}
            active={attention.has(a)}
            count={facets.attention[a]}
            title={ATTENTION_HELP[a]}
            onClick={() => {
              toggle('attention', a);
            }}
          >
            {ATTENTION_LABELS[a]}
          </SideLink>
        ))}
        {ATTENTION.every((a) => facets.attention[a] === 0) ? (
          <li className="faint side__empty">Nothing flagged.</li>
        ) : null}
      </ul>
      {facets.sources.length > 0 ? (
        <>
          <h2 className="side__heading">Sources</h2>
          <ul className="side__list">
            {facets.sources
              .filter((s) => s.count > 0 || sources.has(s.id))
              .map((s) => (
                <SideLink
                  key={s.id}
                  active={sources.has(s.id)}
                  count={s.count}
                  onClick={() => {
                    toggle('source', s.id);
                  }}
                >
                  {s.name}
                </SideLink>
              ))}
          </ul>
        </>
      ) : null}
      {facets.tags.length > 0 ? (
        <>
          <h2 className="side__heading">Tags</h2>
          <ul className="side__list">
            {tagList.map((t) => (
              <SideLink
                key={t.id}
                active={tags.has(t.id)}
                count={t.count}
                onClick={() => {
                  toggle('tag', t.id);
                }}
              >
                {t.name}
              </SideLink>
            ))}
          </ul>
          {facets.tags.length > 12 ? (
            <button
              type="button"
              className="link side__more"
              onClick={() => {
                setMoreTags(!moreTags);
              }}
            >
              {moreTags ? 'Fewer tags' : `All ${String(facets.tags.length)} tags`}
            </button>
          ) : null}
        </>
      ) : null}
      {facets.imports.length > 0 ? (
        <>
          <h2 className="side__heading">Recent imports</h2>
          <ul className="side__list">
            {facets.imports.slice(0, 8).map((i) => (
              <SideLink
                key={i.id}
                active={imports.has(i.id)}
                count={i.count}
                onClick={() => {
                  toggle('import', i.id);
                }}
                title={`Imported ${formatDateTime(i.createdAt)}`}
              >
                {i.fileName}
                {/* The same file name can appear several times; the time tells the imports apart. */}
                <span className="side__sub">
                  <time dateTime={i.createdAt}>{formatDateTime(i.createdAt)}</time>
                </span>
              </SideLink>
            ))}
          </ul>
        </>
      ) : null}
    </nav>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export interface LeadsPageExtras {
  /** Selection, bulk actions and editing, added where the role allows them. */
  selection?: {
    selected: Set<string>;
    setSelected: (next: Set<string>) => void;
  };
  toolbar?: (ctx: { query: LeadQueryInput; total: number; rows: LeadListItem[] }) => ReactNode;
  drawer?: DrawerExtras;
  headActions?: ReactNode;
  filters?: (ctx: ReturnType<typeof useLeadParams>) => ReactNode;
}

export function LeadsPage({ extras = {} }: { extras?: LeadsPageExtras }) {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Leads · ${workspace.name}`);
  const lp = useLeadParams();
  const { params, update } = lp;
  const query = useMemo(() => queryFromParams(params), [params]);
  const [columnKeys, setColumnKeys] = useColumns();
  const searchId = useId();
  const baseId = useId();
  const [search, setSearch] = useState(query.search ?? '');
  const [followed, setFollowed] = useState(query.search ?? '');
  // Filters start folded away on narrow screens, so the table comes first.
  const [sideOpen, setSideOpen] = useState(() => !window.matchMedia('(max-width: 60rem)').matches);
  const [wide, setWide] = useState(() => {
    try {
      const saved = localStorage.getItem(WIDE_STORE);
      if (saved === '1') return true;
      if (saved === '0') return false;
    } catch {
      // No stored choice.
    }
    return false;
  });
  const toggleWide = () => {
    setWide(!wide);
    try {
      localStorage.setItem(WIDE_STORE, wide ? '0' : '1');
    } catch {
      // Not remembered; the choice still applies on this page.
    }
  };
  const sideId = useId();
  const openedFrom = useRef<HTMLElement | null>(null);
  const canImport = workspace.permissions.includes('leads.import');
  const client = useQueryClient();
  const refreshLeads = () => {
    void client.invalidateQueries({ queryKey: leadsKey(workspace.id) });
  };
  const checks = useMutation({
    mutationFn: () => requestDomainChecks(workspace.id),
    onSuccess: refreshLeads,
  });
  const settings = useLeadSettings(workspace.id);
  const perms = workspace.permissions;
  const canEdit = perms.includes('leads.edit');
  const canSelect = canEdit || perms.includes('leads.suppress') || perms.includes('leads.export');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [allMatching, setAllMatching] = useState(false);
  const [done, setDone] = useState('');
  // A bulk change removes the bar that had focus; the result notice takes focus instead (and is read out).
  const doneRef = useRef<HTMLParagraphElement>(null);
  const [focusDone, setFocusDone] = useState(0);
  useEffect(() => {
    if (focusDone > 0) doneRef.current?.focus();
  }, [focusDone]);
  const refreshAll = () => {
    refreshLeads();
    void client.invalidateQueries({ queryKey: settingsKey(workspace.id) });
  };
  // A different filter is a different selection: never carry 'all matching' across.
  const filterKey = JSON.stringify(filterOnly(query));
  const [selectionFilter, setSelectionFilter] = useState(filterKey);
  if (selectionFilter !== filterKey) {
    setSelectionFilter(filterKey);
    setAllMatching(false);
    // Leads ticked under another filter may be out of sight now; a bulk change must never reach them unseen.
    setSelected(new Set());
  }

  // Follow the address when something else changes the search (Back, All leads, a chip).
  if ((query.search ?? '') !== followed) {
    setFollowed(query.search ?? '');
    setSearch(query.search ?? '');
  }

  // Search as you type, after a short pause.
  useEffect(() => {
    if ((query.search ?? '') === search) return;
    const timer = setTimeout(() => {
      update({ q: search || null });
    }, 250);
    return () => {
      clearTimeout(timer);
    };
  }, [search, query.search, update]);

  const page = useQuery({
    queryKey: [...leadsKey(workspace.id), query],
    queryFn: () => queryLeads(workspace.id, query),
    placeholderData: keepPreviousData,
  });
  const facets = useQuery({
    queryKey: [...leadsKey(workspace.id), 'facets'],
    queryFn: () => getLeadFacets(workspace.id),
    refetchInterval: 60_000,
    // Counts change with every import and bulk change elsewhere; always read them fresh on arrival.
    refetchOnMount: 'always',
  });

  const announce = page.data && !page.isPlaceholderData ? `${plural(page.data.total, 'lead')} match.` : '';

  const leadId = params.get('lead');
  const openLead = (id: string, from: HTMLElement | null) => {
    openedFrom.current = from;
    update({ lead: id }, { keepPage: true });
  };
  const closeLead = () => {
    update({ lead: null }, { keepPage: true });
    setTimeout(() => openedFrom.current?.focus(), 0);
  };

  const columns = COLUMNS.filter((c) => columnKeys.includes(c.key));
  const sort = query.sort ?? 'created';
  const dir = query.direction ?? (sort === 'created' || sort === 'updated' || sort === 'priority' ? 'desc' : 'asc');
  const setSort = (key: LeadSortKey) => {
    const nextDir =
      sort === key ? (dir === 'asc' ? 'desc' : 'asc') : key === 'created' || key === 'priority' ? 'desc' : 'asc';
    update({ sort: key, dir: nextDir });
  };
  const data = page.data;
  const selection = canSelect ? { selected, setSelected } : extras.selection;
  const allOnPage = data ? data.rows.every((r) => selection?.selected.has(r.id)) && data.rows.length > 0 : false;
  const activeFilters = Object.keys(filterOnly(query)).length;
  const empty = facets.data ? facets.data.active + facets.data.archived === 0 : false;

  return (
    <div className="leads">
      <p className="visually-hidden" role="status" aria-live="polite">
        {announce}
      </p>
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Leads</h1>
          <p className="tool-head__lead">
            {facets.data ? `${plural(facets.data.active, 'lead')} in this workspace` : 'Loading…'}
            {data && activeFilters > 0 ? ` · ${plural(data.total, 'match', 'matches')}` : ''}
          </p>
          {facets.data ? (
            <DomainStatus facets={facets.data} />
          ) : (
            <p className="tool-head__lead" aria-hidden="true">
              &nbsp;
            </p>
          )}
          {checks.isSuccess ? (
            <p className="tool-head__lead" role="status">
              {checks.data.dueDomains > 0
                ? `Checking ${plural(checks.data.dueDomains, 'domain')} in the background.`
                : 'Every domain already has a current result.'}
            </p>
          ) : null}
          {checks.isError ? <ErrorNotice error={checks.error} /> : null}
        </div>
        <div className="actions">
          {extras.headActions}
          {canEdit ? (
            <Link className="btn btn--ghost" to={`/w/${workspace.id}/leads/settings`}>
              <SettingsIcon aria-hidden />
              Stages and lists
            </Link>
          ) : null}
          {canEdit ? (
            <AddLeadButton
              workspaceId={workspace.id}
              onAdded={(id) => {
                refreshAll();
                setDone('Lead added.');
                update({ lead: id }, { keepPage: true });
              }}
            />
          ) : null}
          {perms.includes('leads.export') && data ? (
            <ExportButton
              workspaceId={workspace.id}
              filter={filterOnly(query)}
              total={data.total}
              onExported={(message) => {
                setDone(message);
              }}
            />
          ) : null}
          {facets.data?.domains.enabled &&
          workspace.permissions.includes('leads.edit') &&
          facets.data.domains.dueDomains > 0 ? (
            <button
              type="button"
              className="btn btn--secondary"
              disabled={checks.isPending}
              onClick={() => {
                checks.mutate();
              }}
            >
              Check domains
            </button>
          ) : null}
          {canImport ? (
            <Link className="btn btn--primary" to={`/w/${workspace.id}/imports/new`}>
              <ImportIcon aria-hidden />
              Import a file
            </Link>
          ) : null}
        </div>
      </header>

      {empty ? (
        <section className="empty-state" aria-labelledby="no-leads">
          <h2 id="no-leads">No leads yet.</h2>
          <p>
            Import a CSV or .xlsx file from a supplier or another tool. ColdOutbox never finds or scrapes contacts for
            you, and importing never schedules email.
          </p>
          {canImport ? (
            <Link className="btn btn--primary" to={`/w/${workspace.id}/imports/new`}>
              Import a file
            </Link>
          ) : (
            <p className="faint">An owner or operator can import leads.</p>
          )}
        </section>
      ) : (
        <>
          <ViewTabs
            facets={facets.data}
            settings={settings.data}
            canSave={canEdit}
            saveButton={
              <SaveViewButton
                workspaceId={workspace.id}
                query={{
                  ...filterOnly(query),
                  ...(query.sort ? { sort: query.sort } : {}),
                  ...(query.direction ? { direction: query.direction } : {}),
                }}
                onSaved={() => {
                  void client.invalidateQueries({ queryKey: settingsKey(workspace.id) });
                  setDone('View saved.');
                }}
              />
            }
            {...lp}
          />
          <div className={wide ? 'leads__layout leads__layout--wide' : 'leads__layout'}>
            <details
              id={sideId}
              className="leads__side"
              open={sideOpen}
              onToggle={(e) => {
                setSideOpen(e.currentTarget.open);
              }}
            >
              <summary className="leads__side-toggle">Lists and filters</summary>
              {facets.isError ? <ErrorNotice error={facets.error} onRetry={() => void facets.refetch()} /> : null}
              <Sidebar
                facets={facets.data}
                settings={settings.data}
                workspaceId={workspace.id}
                canEdit={canEdit}
                {...lp}
              />
            </details>
            <section className="leads__main" aria-label="Lead table">
              <div className="toolbar">
                <div className="toolbar__search">
                  <label htmlFor={searchId} className="visually-hidden">
                    Search leads
                  </label>
                  <input
                    id={searchId}
                    type="search"
                    className="input"
                    placeholder="Search name, address, company, title, place"
                    value={search}
                    onChange={(e) => {
                      setSearch(e.target.value);
                    }}
                  />
                </div>
                <FilterPanel params={params} update={update} toggle={lp.toggle} settings={settings.data} />
                <button
                  type="button"
                  className="btn btn--secondary side-switch"
                  aria-controls={sideId}
                  aria-expanded={!wide}
                  onClick={toggleWide}
                >
                  <LayersIcon aria-hidden />
                  {wide ? 'Show filters' : 'Hide filters'}
                </button>
                {extras.filters?.(lp)}
                <span className="toolbar__spacer" />
                <ColumnMenu keys={columnKeys} setKeys={setColumnKeys} />
                <label className="toolbar__size">
                  <span className="visually-hidden">Rows per page</span>
                  <select
                    className="select select--compact"
                    value={query.pageSize ?? 50}
                    onChange={(e) => {
                      update({ size: e.target.value });
                    }}
                  >
                    {PAGE_SIZES.map((s) => (
                      <option key={s} value={s}>
                        {s} per page
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <ActiveFilters
                query={query}
                facets={facets.data}
                settings={settings.data}
                update={update}
                toggle={lp.toggle}
              />
              {done ? (
                <div className="notice notice--ok notice--dismissable">
                  <p key={focusDone} ref={doneRef} role="status" tabIndex={-1}>
                    {done}
                  </p>
                  <button
                    type="button"
                    className="btn btn--secondary btn--small"
                    onClick={() => {
                      setDone('');
                    }}
                  >
                    Dismiss
                  </button>
                </div>
              ) : null}
              {canSelect && data && data.rows.length > 0 ? (
                <label className="check phone-only">
                  <input
                    type="checkbox"
                    checked={allOnPage}
                    onChange={() => {
                      const next = new Set(selected);
                      for (const r of data.rows) {
                        if (allOnPage) next.delete(r.id);
                        else next.add(r.id);
                      }
                      setSelected(next);
                    }}
                  />
                  Select the leads on this page
                </label>
              ) : null}
              {data && data.rows.length > 1 ? (
                <div className="phone-only phone-sort">
                  <label htmlFor={`${baseId}-sort`}>Sort by</label>
                  <select
                    id={`${baseId}-sort`}
                    className="select select--compact"
                    value={sort}
                    onChange={(e) => {
                      const key = e.target.value as LeadSortKey;
                      update({ sort: key, dir: key === 'created' || key === 'priority' ? 'desc' : 'asc' });
                    }}
                  >
                    {SORT_OPTIONS.map(([key, label]) => (
                      <option key={key} value={key}>
                        {label}
                      </option>
                    ))}
                  </select>
                  <label htmlFor={`${baseId}-dir`} className="visually-hidden">
                    Sort direction
                  </label>
                  <select
                    id={`${baseId}-dir`}
                    className="select select--compact"
                    value={dir}
                    onChange={(e) => {
                      update({ sort, dir: e.target.value });
                    }}
                  >
                    <option value="asc">Ascending</option>
                    <option value="desc">Descending</option>
                  </select>
                </div>
              ) : null}
              {canSelect && data ? (
                <BulkBar
                  workspaceId={workspace.id}
                  permissions={perms}
                  selected={selected}
                  setSelected={setSelected}
                  allMatching={allMatching}
                  setAllMatching={setAllMatching}
                  query={query}
                  filter={filterOnly(query)}
                  total={data.total}
                  pageIds={data.rows.map((r) => r.id)}
                  settings={settings.data}
                  facets={facets.data}
                  onDone={(message) => {
                    setDone(message);
                    setFocusDone((x) => x + 1);
                    refreshAll();
                  }}
                />
              ) : null}
              {data ? extras.toolbar?.({ query, total: data.total, rows: data.rows }) : null}
              {page.isPending ? (
                <SkeletonRows rows={10} label="Loading leads" />
              ) : page.isError && !data ? (
                <ErrorNotice error={page.error} onRetry={() => void page.refetch()} />
              ) : data && data.total === 0 ? (
                <div className="empty-state empty-state--inline">
                  <h2>No leads match.</h2>
                  <p>Change or clear the filters to see more.</p>
                  <button
                    type="button"
                    className="btn btn--secondary"
                    onClick={() => {
                      update({
                        view: null,
                        attention: null,
                        source: null,
                        tag: null,
                        import: null,
                        supplier: null,
                        prior: null,
                        priority: null,
                        q: null,
                        title: null,
                        company: null,
                        location: null,
                        stage: null,
                        list: null,
                      });
                    }}
                  >
                    Clear all filters
                  </button>
                </div>
              ) : data ? (
                <>
                  <div
                    className="table-scroll table-scroll--leads"
                    role="region"
                    aria-label={`Leads, ${plural(data.total, 'result')}`}
                    tabIndex={0}
                    aria-busy={page.isFetching}
                  >
                    <table className="grid grid--leads" aria-rowcount={data.total + 1}>
                      <thead>
                        <tr>
                          {selection ? (
                            <th scope="col" className="cell-check">
                              <input
                                type="checkbox"
                                aria-label="Select every lead on this page"
                                checked={allOnPage}
                                onChange={() => {
                                  const next = new Set(selection.selected);
                                  for (const r of data.rows) {
                                    if (allOnPage) next.delete(r.id);
                                    else next.add(r.id);
                                  }
                                  selection.setSelected(next);
                                }}
                              />
                            </th>
                          ) : null}
                          <SortHeader label="Name and address" sortKey="name" sort={sort} dir={dir} onSort={setSort} />
                          {columns.map((c) =>
                            c.sort ? (
                              <SortHeader
                                key={c.key}
                                label={c.label}
                                sortKey={c.sort}
                                sort={sort}
                                dir={dir}
                                onSort={setSort}
                                className={c.core ? '' : 'col--extra'}
                              />
                            ) : (
                              <th key={c.key} scope="col" data-col={c.key} className={c.core ? '' : 'col--extra'}>
                                {c.label}
                              </th>
                            ),
                          )}
                        </tr>
                      </thead>
                      <tbody>
                        {data.rows.map((lead, index) => (
                          <tr
                            key={lead.id}
                            aria-rowindex={(data.page - 1) * data.pageSize + index + 2}
                            data-selected={selection?.selected.has(lead.id) || undefined}
                          >
                            {selection ? (
                              <td className="cell-check">
                                <input
                                  type="checkbox"
                                  aria-label={`Select ${lead.name ?? lead.email}`}
                                  checked={selection.selected.has(lead.id)}
                                  onChange={() => {
                                    const next = new Set(selection.selected);
                                    if (next.has(lead.id)) next.delete(lead.id);
                                    else next.add(lead.id);
                                    selection.setSelected(next);
                                  }}
                                />
                              </td>
                            ) : null}
                            <th scope="row" className="cell-lead">
                              <button
                                type="button"
                                className="cell-open"
                                title={[lead.name, lead.email].filter(Boolean).join(' ')}
                                onClick={(e) => {
                                  openLead(lead.id, e.currentTarget);
                                }}
                              >
                                <LeadAvatar name={lead.name ?? lead.email} />
                                <span className="cell-stack">
                                  <span className="cell-name">{lead.name ?? lead.email}</span>
                                  <span className="cell-sub cell-mono">{lead.email}</span>
                                </span>
                              </button>
                            </th>
                            {columns.map((c) => (
                              <td
                                key={c.key}
                                data-col={c.key}
                                data-label={c.label}
                                title={c.title?.(lead)}
                                className={`${c.className ?? ''} ${c.core ? '' : 'col--extra'}`.trim() || undefined}
                              >
                                {c.render(lead)}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <Pager
                    page={data.page}
                    pageCount={data.pageCount}
                    total={data.total}
                    pageSize={data.pageSize}
                    onPage={(p) => {
                      update({ page: p > 1 ? String(p) : null });
                    }}
                  />
                </>
              ) : null}
            </section>
          </div>
        </>
      )}
      <LeadDrawer
        workspaceId={workspace.id}
        leadId={leadId}
        onClose={closeLead}
        permissions={workspace.permissions}
        onChanged={refreshLeads}
        extras={
          canEdit
            ? {
                renderLists: (lead) => (
                  <LeadLists
                    lead={lead}
                    workspaceId={workspace.id}
                    settings={settings.data}
                    onChanged={(next) => {
                      client.setQueryData(leadKey(workspace.id, next.id), next);
                      refreshAll();
                    }}
                  />
                ),
                renderEditor: (lead) => (
                  <LeadEditor
                    key={lead.id}
                    lead={lead}
                    workspaceId={workspace.id}
                    settings={settings.data}
                    onSaved={(next) => {
                      client.setQueryData(leadKey(workspace.id, next.id), next);
                      setDone('Lead saved.');
                      refreshAll();
                    }}
                  />
                ),
              }
            : (extras.drawer ?? {})
        }
      />
    </div>
  );
}

function SortHeader({
  label,
  sortKey,
  sort,
  dir,
  onSort,
  className,
}: {
  label: string;
  sortKey: LeadSortKey;
  sort: LeadSortKey;
  dir: 'asc' | 'desc';
  onSort: (key: LeadSortKey) => void;
  className?: string;
}) {
  const active = sort === sortKey;
  return (
    <th scope="col" aria-sort={active ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'} className={className}>
      <button
        type="button"
        className="sort"
        onClick={() => {
          onSort(sortKey);
        }}
      >
        {label}
        <span aria-hidden="true" className="sort__mark">
          {active ? (dir === 'asc' ? '▲' : '▼') : '↕'}
        </span>
      </button>
    </th>
  );
}

function Pager({
  page,
  pageCount,
  total,
  pageSize,
  onPage,
}: {
  page: number;
  pageCount: number;
  total: number;
  pageSize: number;
  onPage: (p: number) => void;
}) {
  const [jump, setJump] = useState('');
  const from = (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  return (
    <nav className="pager" aria-label="Pages">
      <p className="readout">
        {n(from)}–{n(to)} of {n(total)}
      </p>
      <div className="pager__controls">
        <button
          type="button"
          className="btn btn--secondary btn--small"
          disabled={page <= 1}
          onClick={() => {
            onPage(1);
          }}
        >
          First
        </button>
        <button
          type="button"
          className="btn btn--secondary btn--small"
          disabled={page <= 1}
          onClick={() => {
            onPage(page - 1);
          }}
        >
          Previous
        </button>
        <span className="readout">
          Page {n(page)} of {n(pageCount)}
        </span>
        <button
          type="button"
          className="btn btn--secondary btn--small"
          disabled={page >= pageCount}
          onClick={() => {
            onPage(page + 1);
          }}
        >
          Next
        </button>
        <form
          className="pager__jump"
          onSubmit={(e) => {
            e.preventDefault();
            const target = Number(jump);
            if (Number.isInteger(target) && target >= 1 && target <= pageCount) onPage(target);
            setJump('');
          }}
        >
          <label>
            <span className="visually-hidden">Go to page</span>
            <input
              className="input input--page"
              inputMode="numeric"
              placeholder="Page"
              value={jump}
              onChange={(e) => {
                setJump(e.target.value.replace(/\D/g, ''));
              }}
            />
          </label>
          <button type="submit" className="btn btn--secondary btn--small">
            Go
          </button>
        </form>
      </div>
    </nav>
  );
}

function ColumnMenu({ keys, setKeys }: { keys: string[]; setKeys: (k: string[]) => void }) {
  return (
    <details className="menu">
      <summary className="btn btn--secondary btn--small">Columns</summary>
      <fieldset className="menu__panel">
        <legend className="menu__legend">Show columns</legend>
        {COLUMNS.map((c) => (
          <label key={c.key} className="check">
            <input
              type="checkbox"
              checked={keys.includes(c.key)}
              onChange={() => {
                const next = keys.includes(c.key)
                  ? keys.filter((k) => k !== c.key)
                  : COLUMNS.map((x) => x.key).filter((k) => k === c.key || keys.includes(k));
                setKeys(next.length > 0 ? next : DEFAULT_COLUMNS);
              }}
            />
            {c.label}
          </label>
        ))}
        <button
          type="button"
          className="link"
          onClick={() => {
            setKeys(DEFAULT_COLUMNS);
          }}
        >
          Reset columns
        </button>
      </fieldset>
    </details>
  );
}

function ActiveFilters({
  query,
  facets,
  settings,
  update,
  toggle,
}: {
  query: LeadQueryInput;
  facets: LeadFacetsView | undefined;
  settings: LeadSettings | undefined;
} & Pick<ReturnType<typeof useLeadParams>, 'update' | 'toggle'>) {
  const chips: { key: string; label: string; remove: () => void }[] = [];
  const nameOf = (items: { id: string; name: string }[] | undefined, id: string) =>
    items?.find((i) => i.id === id)?.name ?? 'Unknown';
  if (query.archived === 'only')
    chips.push({
      key: 'view',
      label: 'Archived',
      remove: () => {
        update({ view: null });
      },
    });
  for (const a of query.attention ?? [])
    chips.push({
      key: `a-${a}`,
      label: ATTENTION_LABELS[a] ?? a,
      remove: () => {
        toggle('attention', a);
      },
    });
  for (const id of query.sourceIds ?? [])
    chips.push({
      key: `s-${id}`,
      label: `Source: ${nameOf(facets?.sources, id)}`,
      remove: () => {
        toggle('source', id);
      },
    });
  for (const id of query.tagIds ?? [])
    chips.push({
      key: `t-${id}`,
      label: `Tag: ${nameOf(facets?.tags, id)}`,
      remove: () => {
        toggle('tag', id);
      },
    });
  for (const id of query.importIds ?? []) {
    const imp = facets?.imports.find((i) => i.id === id);
    chips.push({
      key: `i-${id}`,
      label: imp ? `Import: ${imp.fileName}, ${formatDateTime(imp.createdAt)}` : 'Import: file',
      remove: () => {
        toggle('import', id);
      },
    });
  }
  for (const s of query.supplier ?? [])
    chips.push({
      key: `sup-${s}`,
      label: SUPPLIER_CLASS_LABELS[s],
      remove: () => {
        toggle('supplier', s);
      },
    });
  for (const p of query.prior ?? [])
    chips.push({
      key: `p-${p}`,
      label: PRIOR_STATE_LABELS[p],
      remove: () => {
        toggle('prior', p);
      },
    });
  for (const p of query.priorities ?? [])
    chips.push({
      key: `pr-${String(p)}`,
      label: `Priority: ${priorityLabel(p)}`,
      remove: () => {
        toggle('priority', String(p));
      },
    });
  for (const id of query.stageIds ?? [])
    chips.push({
      key: `st-${id}`,
      label: `Stage: ${settings?.stages.find((s) => s.id === id)?.name ?? 'Unknown'}`,
      remove: () => {
        toggle('stage', id);
      },
    });
  if (query.noStage)
    chips.push({
      key: 'st-none',
      label: 'Stage: none',
      remove: () => {
        toggle('stage', 'none');
      },
    });
  for (const id of query.listIds ?? [])
    chips.push({
      key: `l-${id}`,
      label: `List: ${settings?.lists.find((l) => l.id === id)?.name ?? 'Unknown'}`,
      remove: () => {
        toggle('list', id);
      },
    });
  for (const key of ['title', 'company', 'location'] as const) {
    const v = query[key];
    if (v)
      chips.push({
        key,
        label: `${key[0]?.toUpperCase() ?? ''}${key.slice(1)} contains “${v}”`,
        remove: () => {
          update({ [key]: null });
        },
      });
  }
  if (query.search)
    chips.push({
      key: 'q',
      label: `Search: “${query.search}”`,
      remove: () => {
        update({ q: null });
      },
    });
  if (chips.length === 0) return null;
  return (
    <ul className="chips" aria-label="Active filters">
      {chips.map((c) => (
        <li key={c.key}>
          <button
            type="button"
            className="chip"
            data-chip={c.key}
            onClick={() => {
              // The removed chip disappears; focus moves to its neighbour, or to the search field.
              const keys = chips.map((x) => x.key);
              const at = keys.indexOf(c.key);
              const next = keys[at + 1] ?? keys[at - 1];
              c.remove();
              setTimeout(() => {
                const target = next
                  ? document.querySelector<HTMLElement>(`[data-chip="${CSS.escape(next)}"]`)
                  : document.querySelector<HTMLElement>('input[type="search"]');
                target?.focus();
              }, 0);
            }}
            aria-label={`Remove filter ${c.label}`}
          >
            {c.label} <span aria-hidden="true">×</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function DomainStatus({ facets }: { facets: LeadFacetsView }) {
  const d = facets.domains;
  if (!d.enabled) {
    return <p className="tool-head__lead faint">Domain checks are turned off on this server.</p>;
  }
  if (d.checkedDomains === 0 && d.dueDomains === 0) return null;
  return (
    <p className="tool-head__lead faint">
      Domains checked: {n(d.checkedDomains)}
      {d.dueDomains > 0 ? ` · ${n(d.dueDomains)} waiting` : ''}
      {d.lastCheckedAt ? ` · last ${formatDate(d.lastCheckedAt)}` : ''}. Checks look at domains only, never one mailbox.
    </p>
  );
}
