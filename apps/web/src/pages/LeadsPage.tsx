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
  LeadEditor,
  LeadLists,
  NewListForm,
  SaveViewButton,
  settingsKey,
  useLeadSettings,
} from '../components/tracker.tsx';
import { leadKey } from './LeadDrawer.tsx';
import {
  PRIORITY_LABELS,
  PRIOR_STATE_LABELS,
  SUPPLIER_CLASS_LABELS,
  type PriorState,
  type SupplierClass,
} from '@coldoutbox/core';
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
import {
  ArchiveIcon,
  TrashIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  BadgeCheckIcon,
  BriefcaseIcon,
  CalendarIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  ColumnsIcon,
  CompanyIcon,
  FilterIcon,
  FlagIcon,
  GlobeIcon,
  GridIcon,
  HashIcon,
  ImportIcon,
  LayersIcon,
  LeadsIcon,
  ListIcon,
  MapPinIcon,
  MailIcon,
  MoreIcon,
  RefreshIcon,
  SettingsIcon,
  ShieldIcon,
  SortIcon,
  TagIcon,
  TagsIcon,
  UserIcon,
} from '../components/icons.ts';
import { PopoverPanel, useIds, usePopover } from '../components/ui/Popover.tsx';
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
import { useDeleteLeads } from '../components/lead-delete.tsx';
import { RemoveFromList } from '../components/list-tools.tsx';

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
  if (ids('origin').length) q.originListIds = ids('origin');
  if (ids('campaign').length) q.campaignIds = ids('campaign');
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
  set('origin', q.originListIds?.join(','));
  set('campaign', q.campaignIds?.join(','));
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

type Icon = typeof LeadsIcon;

interface Column {
  key: string;
  label: string;
  icon: Icon;
  sort?: LeadSortKey;
  /** Shown on phones too. */
  core?: boolean;
  render: (lead: LeadListItem) => ReactNode;
  /** Full text for the tooltip when the cell is cut short. */
  title?: (lead: LeadListItem) => string | undefined;
  className?: string;
}

const none = <span className="faint">—</span>;

/** "List: Mailbox 1", "Campaign: February", a file name, or "Added by hand". */
export function originText(l: LeadListItem): string | null {
  if (l.origin.kind === 'manual') return 'Added by hand';
  if (!l.origin.label) return null;
  return l.origin.kind === 'list'
    ? `List: ${l.origin.label}`
    : l.origin.kind === 'campaign'
      ? `Campaign: ${l.origin.label}`
      : l.origin.label;
}

export const COLUMNS: Column[] = [
  {
    // Company and job title share one column by default, as name and address do: two short lines
    // instead of two wide columns, so the table fits a laptop screen without scrolling sideways.
    key: 'role',
    label: 'Company and title',
    icon: BriefcaseIcon,
    sort: 'company',
    core: true,
    title: (l) => [l.company, l.title, l.companyDomain].filter(Boolean).join(', ') || undefined,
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
    icon: CompanyIcon,
    sort: 'company',
    title: (l) => [l.company, l.companyDomain].filter(Boolean).join(', ') || undefined,
    render: (l) => (
      <>
        {l.company ?? none}
        {l.companyDomain ? <span className="cell-sub cell-mono">{l.companyDomain}</span> : null}
      </>
    ),
  },
  {
    key: 'title',
    label: 'Title',
    icon: BriefcaseIcon,
    sort: 'title',
    title: (l) => l.title ?? undefined,
    render: (l) => l.title ?? none,
  },
  {
    key: 'location',
    label: 'Location',
    icon: MapPinIcon,
    sort: 'country',
    title: (l) => l.location ?? undefined,
    render: (l) => l.location ?? none,
  },
  {
    key: 'sources',
    label: 'Source',
    icon: ImportIcon,
    title: (l) => (l.sources.length > 0 ? l.sources.join(', ') : undefined),
    render: (l) => (l.sources.length > 0 ? l.sources.join(', ') : none),
  },
  {
    key: 'tags',
    label: 'Tags',
    icon: TagIcon,
    title: (l) => (l.tags.length > 3 ? l.tags.join(', ') : undefined),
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
        none
      ),
  },
  {
    key: 'supplier',
    label: 'Supplier',
    icon: BadgeCheckIcon,
    render: (l) => <SupplierBadge supplier={l.supplier} />,
  },
  { key: 'checks', label: 'Checks', icon: ShieldIcon, core: true, render: (l) => <CheckBadges lead={l} /> },
  {
    // Stage and lists side by side in one column by default: a stage pill, then list chips.
    key: 'pipeline',
    label: 'Stage, lists',
    icon: LayersIcon,
    sort: 'stage',
    core: true,
    title: (l) => [l.stage?.name, ...l.lists].filter(Boolean).join(', ') || undefined,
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
        none
      ),
  },
  {
    key: 'stage',
    label: 'Stage',
    icon: LayersIcon,
    sort: 'stage',
    core: true,
    render: (l) => (l.stage ? <span className="tag tag--stage">{l.stage.name}</span> : none),
  },
  {
    key: 'lists',
    label: 'Lists',
    icon: ListIcon,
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
        none
      ),
  },
  {
    // The original source: the list or campaign the first import was started from, else the file.
    key: 'origin',
    label: 'Imported through',
    icon: ImportIcon,
    title: (l) => originText(l) ?? undefined,
    render: (l) => originText(l) ?? none,
  },
  {
    // Membership only: being in a campaign is not the same as having been emailed.
    key: 'campaigns',
    label: 'Campaigns',
    icon: LayersIcon,
    title: (l) => (l.campaigns.length > 0 ? l.campaigns.join(', ') : undefined),
    render: (l) =>
      l.campaigns.length > 0 ? (
        <span className="badges">
          <span className="tag">{l.campaigns[0]}</span>
          {l.campaigns.length > 1 ? <span className="faint">+{l.campaigns.length - 1}</span> : null}
        </span>
      ) : (
        none
      ),
  },
  {
    key: 'priority',
    label: 'Priority',
    icon: FlagIcon,
    sort: 'priority',
    render: (l) => (l.priority > 0 ? priorityLabel(l.priority) : none),
  },
  { key: 'industry', label: 'Industry', icon: GridIcon, render: (l) => l.industry ?? none },
  { key: 'category', label: 'Category', icon: TagsIcon, render: (l) => l.category ?? none },
  { key: 'phone', label: 'Phone', icon: HashIcon, render: (l) => l.phone ?? none },
  {
    key: 'created',
    label: 'Added',
    icon: CalendarIcon,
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
// Filters: one button opens every facet with its count; what is on shows as chips.
// ---------------------------------------------------------------------------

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
  origin: null,
  campaign: null,
};

/** The keys a filter (not paging, sorting or the open lead) puts in the address. */
const FILTER_KEYS = Object.keys(CLEAR_FILTERS);

function Facet({
  active,
  count,
  onClick,
  children,
  title,
  context,
}: {
  active: boolean;
  count?: number;
  onClick: () => void;
  children: ReactNode;
  title?: string;
  /** Read before the label by screen readers, when the same name appears in another group (a list and its origin). */
  context?: string;
}) {
  return (
    <li>
      <button type="button" className="facet" aria-pressed={active} onClick={onClick} title={title}>
        <span className="facet__box" aria-hidden="true">
          <CheckIcon />
        </span>
        <span className="facet__label">
          {context ? <span className="visually-hidden">{context} </span> : null}
          {children}
        </span>
        {count !== undefined ? <span className="facet__count num">{n(count)}</span> : null}
      </button>
    </li>
  );
}

function FacetGroup({ title, children, after }: { title: string; children: ReactNode; after?: ReactNode }) {
  const id = useId();
  return (
    <section className="facet-group" aria-labelledby={id}>
      <h2 id={id} className="facet-group__title">
        {title}
      </h2>
      <ul className="facet-group__list">{children}</ul>
      {after}
    </section>
  );
}

function TextFilter({ label, value, onCommit }: { label: string; value: string; onCommit: (v: string) => void }) {
  const id = useId();
  const [draft, setDraft] = useState(value);
  return (
    <form
      className="field text-filter"
      onSubmit={(e) => {
        e.preventDefault();
        onCommit(draft.trim());
      }}
    >
      <label htmlFor={id}>{label}</label>
      <span className="text-filter__row">
        <input
          id={id}
          className="input input--compact"
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
          }}
          maxLength={200}
        />
        <button type="submit" className="btn btn--secondary btn--small">
          Apply
        </button>
      </span>
    </form>
  );
}

function FilterFacets({
  facets,
  settings,
  params,
  toggle,
  update,
  workspaceId,
  canEdit,
}: {
  facets: LeadFacetsView | undefined;
  settings: LeadSettings | undefined;
  workspaceId: string;
  canEdit: boolean;
} & ReturnType<typeof useLeadParams>) {
  const on = (key: string) => new Set(list(params.get(key)));
  const stagesOn = on('stage');
  const listsOn = on('list');
  const originOn = on('origin');
  const attention = on('attention');
  const sources = on('source');
  const tags = on('tag');
  const imports = on('import');
  const priorities = on('priority');
  const suppliers = on('supplier');
  const prior = on('prior');
  const [moreTags, setMoreTags] = useState(false);
  if (!facets) return <SkeletonRows rows={6} label="Loading counts" />;
  const tagList = moreTags ? facets.tags : facets.tags.slice(0, 12);
  const text = (key: 'title' | 'company' | 'location', label: string) => (
    <TextFilter
      key={`${key}-${params.get(key) ?? ''}`}
      label={label}
      value={params.get(key) ?? ''}
      onCommit={(v) => {
        update({ [key]: v || null });
      }}
    />
  );
  return (
    <nav className="filters" aria-label="Lead views and filters">
      <div className="filters__text">
        {text('title', 'Job title contains')}
        {text('company', 'Company or domain contains')}
        {text('location', 'Location contains')}
      </div>
      <div className="filters__groups">
        {settings && (settings.lists.length > 0 || canEdit) ? (
          <FacetGroup title="Lists" after={canEdit ? <NewListForm workspaceId={workspaceId} /> : null}>
            {settings.lists.map((l) => (
              <Facet
                key={l.id}
                active={listsOn.has(l.id)}
                count={l.count}
                onClick={() => {
                  toggle('list', l.id);
                }}
              >
                {l.name}
              </Facet>
            ))}
            {settings.lists.length === 0 ? (
              <li className="faint facet-group__empty">
                No lists yet. Tick leads in the table to add them to a new list.
              </li>
            ) : null}
          </FacetGroup>
        ) : null}
        {settings && settings.lists.length > 0 ? (
          <FacetGroup title="Imported through">
            {settings.lists.map((l) => (
              <Facet
                key={l.id}
                active={originOn.has(l.id)}
                title={`First imported into ${l.name}; kept when they join other lists`}
                context="Imported through"
                onClick={() => {
                  toggle('origin', l.id);
                }}
              >
                {l.name}
              </Facet>
            ))}
          </FacetGroup>
        ) : null}
        <FacetGroup title="Needs attention">
          {ATTENTION.filter((a) => facets.attention[a] > 0 || attention.has(a)).map((a) => (
            <Facet
              key={a}
              active={attention.has(a)}
              count={facets.attention[a]}
              title={ATTENTION_HELP[a]}
              onClick={() => {
                toggle('attention', a);
              }}
            >
              {ATTENTION_LABELS[a]}
            </Facet>
          ))}
          {ATTENTION.every((a) => facets.attention[a] === 0) ? (
            <li className="faint facet-group__empty">Nothing flagged.</li>
          ) : null}
        </FacetGroup>
        {settings ? (
          <FacetGroup title="Stage">
            {settings.stages.map((s) => (
              <Facet
                key={s.id}
                active={stagesOn.has(s.id)}
                count={s.count}
                onClick={() => {
                  toggle('stage', s.id);
                }}
              >
                {s.name}
              </Facet>
            ))}
            <Facet
              active={stagesOn.has('none')}
              onClick={() => {
                toggle('stage', 'none');
              }}
            >
              No stage
            </Facet>
          </FacetGroup>
        ) : null}
        {facets.sources.length > 0 ? (
          <FacetGroup title="Sources">
            {facets.sources
              .filter((s) => s.count > 0 || sources.has(s.id))
              .map((s) => (
                <Facet
                  key={s.id}
                  active={sources.has(s.id)}
                  count={s.count}
                  onClick={() => {
                    toggle('source', s.id);
                  }}
                >
                  {s.name}
                </Facet>
              ))}
          </FacetGroup>
        ) : null}
        {facets.tags.length > 0 ? (
          <FacetGroup
            title="Tags"
            after={
              facets.tags.length > 12 ? (
                <button
                  type="button"
                  className="link facet-group__more"
                  onClick={() => {
                    setMoreTags(!moreTags);
                  }}
                >
                  {moreTags ? 'Fewer tags' : `All ${String(facets.tags.length)} tags`}
                </button>
              ) : null
            }
          >
            {tagList.map((t) => (
              <Facet
                key={t.id}
                active={tags.has(t.id)}
                count={t.count}
                onClick={() => {
                  toggle('tag', t.id);
                }}
              >
                {t.name}
              </Facet>
            ))}
          </FacetGroup>
        ) : null}
        {facets.imports.length > 0 ? (
          <FacetGroup title="Recent imports">
            {facets.imports.slice(0, 8).map((i) => (
              <Facet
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
                <span className="facet__sub">
                  <time dateTime={i.createdAt}>{formatDateTime(i.createdAt)}</time>
                </span>
              </Facet>
            ))}
          </FacetGroup>
        ) : null}
        <FacetGroup title="Priority">
          {([3, 2, 1, 0] as const).map((p) => (
            <Facet
              key={p}
              active={priorities.has(String(p))}
              onClick={() => {
                toggle('priority', String(p));
              }}
            >
              {PRIORITY_LABELS[p]}
            </Facet>
          ))}
        </FacetGroup>
        <FacetGroup title="Supplier result">
          {(Object.keys(SUPPLIER_CLASS_LABELS) as SupplierClass[]).map((s) => (
            <Facet
              key={s}
              active={suppliers.has(s)}
              onClick={() => {
                toggle('supplier', s);
              }}
            >
              {SUPPLIER_CLASS_LABELS[s]}
            </Facet>
          ))}
        </FacetGroup>
        <FacetGroup title="Outreach before import">
          {(Object.keys(PRIOR_STATE_LABELS) as PriorState[]).map((s) => (
            <Facet
              key={s}
              active={prior.has(s)}
              onClick={() => {
                toggle('prior', s);
              }}
            >
              {PRIOR_STATE_LABELS[s]}
            </Facet>
          ))}
        </FacetGroup>
      </div>
    </nav>
  );
}

interface Chip {
  key: string;
  label: string;
  remove: () => void;
}

/** Every filter that is on, in words, each with the change that takes it off. */
function filterChips(
  query: LeadQueryInput,
  facets: LeadFacetsView | undefined,
  settings: LeadSettings | undefined,
  update: ReturnType<typeof useLeadParams>['update'],
  toggle: ReturnType<typeof useLeadParams>['toggle'],
): Chip[] {
  const chips: Chip[] = [];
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
  for (const id of query.originListIds ?? [])
    chips.push({
      key: `o-${id}`,
      label: `Imported through: ${settings?.lists.find((l) => l.id === id)?.name ?? 'Unknown'}`,
      remove: () => {
        toggle('origin', id);
      },
    });
  for (const id of query.campaignIds ?? [])
    chips.push({
      key: `c-${id}`,
      label: 'Campaign member',
      remove: () => {
        toggle('campaign', id);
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
  return chips;
}

function FiltersButton({ count, onClear, children }: { count: number; onClear: () => void; children: ReactNode }) {
  const [pop, trigger, panel] = usePopover();
  const id = useIds('lead-filters');
  return (
    <div className="pop-anchor">
      <button
        ref={trigger}
        type="button"
        className="btn btn--secondary filters-button"
        aria-expanded={pop.open}
        aria-controls={id}
        data-active={count > 0 || undefined}
        onClick={pop.toggle}
      >
        <FilterIcon aria-hidden />
        Filters
        {count > 0 ? (
          <>
            <span className="filters-button__count num" aria-hidden="true">
              {n(count)}
            </span>
            <span className="visually-hidden">, {plural(count, 'filter')} on</span>
          </>
        ) : null}
      </button>
      <PopoverPanel state={pop} panel={panel} id={id} label="Filters" align="start" className="filters-pop">
        <div className="filters-pop__head">
          <p className="popover__title">Filters</p>
          {count > 0 ? (
            <button type="button" className="link" onClick={onClear}>
              Clear all
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn--ghost btn--icon btn--small filters-pop__close"
            aria-label="Close filters"
            onClick={() => {
              pop.close();
            }}
          >
            <CloseIcon aria-hidden />
          </button>
        </div>
        {children}
      </PopoverPanel>
    </div>
  );
}

/** Secondary actions in one menu, so Add a lead and Import stay the visible ones. */
function MoreActions({ children }: { children: ReactNode }) {
  const [pop, trigger, panel] = usePopover();
  const id = useIds('lead-more');
  return (
    <div className="pop-anchor">
      <button
        ref={trigger}
        type="button"
        className="btn btn--secondary btn--icon"
        aria-label="More actions"
        data-tip="More actions"
        data-tip-side="bottom"
        aria-expanded={pop.open}
        aria-controls={id}
        onClick={pop.toggle}
      >
        <MoreIcon aria-hidden />
      </button>
      <PopoverPanel state={pop} panel={panel} id={id} label="More actions" className="more-pop">
        <div className="more-pop__list">{children}</div>
      </PopoverPanel>
    </div>
  );
}

function ColumnMenu({ keys, setKeys }: { keys: string[]; setKeys: (k: string[]) => void }) {
  const [pop, trigger, panel] = usePopover();
  const id = useIds('lead-columns');
  return (
    <div className="pop-anchor">
      <button
        ref={trigger}
        type="button"
        className="btn btn--secondary"
        aria-expanded={pop.open}
        aria-controls={id}
        onClick={pop.toggle}
      >
        <ColumnsIcon aria-hidden />
        Columns
      </button>
      <PopoverPanel state={pop} panel={panel} id={id} label="Columns" className="columns-pop">
        <fieldset className="columns-pop__set">
          <legend className="popover__label">Show columns</legend>
          {COLUMNS.map((c) => {
            const Icon = c.icon;
            return (
              <label key={c.key} className="columns-pop__item">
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
                <Icon aria-hidden />
                {c.label}
              </label>
            );
          })}
        </fieldset>
        <div className="popover__foot">
          <button
            type="button"
            className="link"
            onClick={() => {
              setKeys(DEFAULT_COLUMNS);
            }}
          >
            Reset columns
          </button>
        </div>
      </PopoverPanel>
    </div>
  );
}

/** A saved view's filters, written the same way whatever their order, to compare with the screen. */
const filterKeyOf = (q: LeadQueryInput) => {
  const p = paramsFromQuery(filterOnly(q));
  p.sort();
  return p.toString();
};

/** Views as tabs across the top: every lead, the saved views and the archive, with counts where they are known. */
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
  const filtered = FILTER_KEYS.some((k) => params.has(k));
  const nothing = !filtered;
  // A saved view is shown as current when the filters on screen are exactly its filters.
  const current = filterKeyOf(queryFromParams(params));
  const currentView = settings?.views.find((v) => filterKeyOf(v.query) === current);
  // The view the person last opened: Discard goes back to it instead of to every lead.
  const [base, setBase] = useState<string | null>(null);
  const baseView = settings?.views.find((v) => v.id === base);
  const changed = filtered && !archived && !currentView;
  return (
    <div className="view-bar">
      <div className="view-tabs" role="group" aria-label="Lead views">
        <button
          type="button"
          className="tab"
          aria-pressed={nothing}
          onClick={() => {
            setBase(null);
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
            aria-pressed={filtered && currentView?.id === v.id}
            onClick={() => {
              setBase(v.id);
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
            setBase(null);
            update({ view: archived ? null : 'archived' });
          }}
        >
          <ArchiveIcon aria-hidden />
          Archived
          {facets ? <span className="tab__count">{n(facets.archived)}</span> : null}
        </button>
      </div>
      {changed ? (
        <div className="view-bar__save">
          <button
            type="button"
            className="btn btn--ghost btn--small"
            onClick={() => {
              if (baseView) replace(paramsFromQuery(baseView.query));
              else update(CLEAR_FILTERS);
            }}
          >
            Discard
          </button>
          {canSave ? saveButton : null}
        </div>
      ) : null}
    </div>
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

/**
 * One list's members inside the Lists section: the same table, filters and drawer, always limited to
 * the list, with the list's own header and empty state. Leads stay in the workspace table.
 */
export interface ListScope {
  listId: string;
  listName: string;
  header: ReactNode;
  empty: ReactNode;
  onChanged?: () => void;
}

export function LeadsPage({ extras = {}, scope }: { extras?: LeadsPageExtras; scope?: ListScope }) {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Leads · ${workspace.name}`);
  const lp = useLeadParams();
  const { params, update } = lp;
  const baseQuery = useMemo(() => queryFromParams(params), [params]);
  const scopeId = scope?.listId;
  const query = useMemo(() => (scopeId ? { ...baseQuery, listIds: [scopeId] } : baseQuery), [baseQuery, scopeId]);
  const [columnKeys, setColumnKeys] = useColumns();
  const searchId = useId();
  const baseId = useId();
  const [search, setSearch] = useState(query.search ?? '');
  const [followed, setFollowed] = useState(query.search ?? '');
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
    scope?.onChanged?.();
  };
  // Delete from a row: the same preview and confirmation as Delete selected.
  const remove = useDeleteLeads(workspace.id, (result) => {
    setDone(
      `${plural(result.willChange, 'lead')} moved to the Recycle Bin.${result.stopped && result.stopped.cancelled + result.stopped.held > 0 ? ` ${plural(result.stopped.cancelled + result.stopped.held, 'unsent message')} stopped.` : ''}`,
    );
    setFocusDone((x) => x + 1);
    refreshAll();
  });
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

  // The first rows of the first load rise in once; later pages and filters swap without motion.
  const [entering, setEntering] = useState(true);
  const firstRows = page.data !== undefined;
  useEffect(() => {
    if (!firstRows) return;
    const timer = setTimeout(() => {
      setEntering(false);
    }, 700);
    return () => {
      clearTimeout(timer);
    };
  }, [firstRows]);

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
  const chips = filterChips(baseQuery, facets.data, settings.data, update, lp.toggle);
  const filterCount = chips.filter((c) => c.key !== 'q' && c.key !== 'view').length;
  const filtered = chips.length > 0;
  const empty = !scope && (facets.data ? facets.data.active + facets.data.archived === 0 : false);
  const selecting = canSelect && (allMatching || selected.size > 0);

  const domainDue = facets.data?.domains.enabled && canEdit && facets.data.domains.dueDomains > 0;
  const canExport = perms.includes('leads.export') && data !== undefined;
  const moreItems = canEdit || canExport || domainDue;

  return (
    <div className="leads" data-selecting={selecting || undefined}>
      <p className="visually-hidden" role="status" aria-live="polite">
        {announce}
      </p>
      {scope ? (
        scope.header
      ) : (
        <header className="tool-head">
          <div>
            <h1 className="tool-head__title">Leads</h1>
            <p className="tool-head__lead lead-meta">
              <span>
                {facets.data ? `${plural(facets.data.active, 'lead')} in this workspace` : 'Loading…'}
                {data && filtered ? `, ${plural(data.total, 'match', 'matches')}` : ''}
              </span>
              {facets.data ? <DomainStatus facets={facets.data} /> : null}
            </p>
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
            <Link className="btn btn--secondary btn--small" to={`/w/${workspace.id}/leads/manual`}>
              <MailIcon aria-hidden /> Manually saved leads
            </Link>
            {moreItems ? (
              <MoreActions>
                {canEdit ? (
                  <Link className="popover__item" to={`/w/${workspace.id}/leads/settings`}>
                    <SettingsIcon aria-hidden />
                    Stages and lists
                  </Link>
                ) : null}
                {canExport ? (
                  <ExportButton
                    className="popover__item"
                    workspaceId={workspace.id}
                    filter={filterOnly(query)}
                    total={data.total}
                    onExported={(message) => {
                      setDone(message);
                    }}
                  />
                ) : null}
                {domainDue ? (
                  <button
                    type="button"
                    className="popover__item"
                    disabled={checks.isPending}
                    onClick={() => {
                      checks.mutate();
                    }}
                  >
                    <RefreshIcon aria-hidden />
                    Check domains
                  </button>
                ) : null}
              </MoreActions>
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
            {canImport ? (
              <Link className="btn btn--primary" to={`/w/${workspace.id}/imports/new`}>
                <ImportIcon aria-hidden />
                Import a file
              </Link>
            ) : null}
          </div>
        </header>
      )}

      {empty ? (
        <section className="empty-state leads-empty" aria-labelledby="no-leads">
          <span className="empty-tile" aria-hidden="true">
            <LeadsIcon />
          </span>
          <h2 id="no-leads">No leads yet.</h2>
          <p>
            Import a CSV or .xlsx file from a supplier or another tool. ColdOutbox never finds or scrapes contacts for
            you, and importing never schedules email.
          </p>
          {canImport ? (
            <Link className="btn btn--primary" to={`/w/${workspace.id}/imports/new`}>
              <ImportIcon aria-hidden />
              Import a file
            </Link>
          ) : (
            <p className="faint">An owner or operator can import leads.</p>
          )}
        </section>
      ) : (
        <>
          {scope ? null : (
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
          )}
          <section className="leads__main" aria-label="Lead table">
            <div className="toolbar leads__toolbar">
              <div className="toolbar__search">
                <label htmlFor={searchId} className="visually-hidden">
                  Search leads
                </label>
                <input
                  id={searchId}
                  type="search"
                  className="input"
                  placeholder="Search leads"
                  title="Name, address, company, title or place"
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                  }}
                />
              </div>
              <FiltersButton
                count={filterCount}
                onClear={() => {
                  update(CLEAR_FILTERS);
                }}
              >
                {facets.isError ? <ErrorNotice error={facets.error} onRetry={() => void facets.refetch()} /> : null}
                <FilterFacets
                  facets={facets.data}
                  settings={settings.data}
                  workspaceId={workspace.id}
                  canEdit={canEdit}
                  {...lp}
                />
              </FiltersButton>
              {extras.filters?.(lp)}
              <span className="toolbar__spacer" />
              <ColumnMenu keys={columnKeys} setKeys={setColumnKeys} />
            </div>
            <ActiveFilters
              chips={chips}
              onClear={() => {
                update(CLEAR_FILTERS);
              }}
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
            {scope && canEdit && selected.size > 0 ? (
              <RemoveFromList
                workspaceId={workspace.id}
                listId={scope.listId}
                listName={scope.listName}
                ids={[...selected]}
                onDone={(message) => {
                  setSelected(new Set());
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
            ) : data && data.total === 0 && scope && chips.length === 0 ? (
              scope.empty
            ) : data && data.total === 0 ? (
              <div className="empty-state empty-state--inline leads-empty">
                <span className="empty-tile" aria-hidden="true">
                  <FilterIcon />
                </span>
                <h2>No leads match.</h2>
                <p>Change or clear the filters to see more.</p>
                <button
                  type="button"
                  className="btn btn--secondary"
                  onClick={() => {
                    update(CLEAR_FILTERS);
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
                        <SortHeader
                          label="Name and address"
                          icon={UserIcon}
                          sortKey="name"
                          sort={sort}
                          dir={dir}
                          onSort={setSort}
                        />
                        {columns.map((c) => {
                          const Icon = c.icon;
                          return c.sort ? (
                            <SortHeader
                              key={c.key}
                              col={c.key}
                              label={c.label}
                              icon={c.icon}
                              sortKey={c.sort}
                              sort={sort}
                              dir={dir}
                              onSort={setSort}
                              className={c.core ? '' : 'col--extra'}
                            />
                          ) : (
                            <th key={c.key} scope="col" data-col={c.key} className={c.core ? '' : 'col--extra'}>
                              <span className="th-label">
                                <Icon aria-hidden />
                                {c.label}
                              </span>
                            </th>
                          );
                        })}
                        {canEdit ? (
                          <th scope="col" className="cell-actions">
                            <span className="visually-hidden">Actions</span>
                          </th>
                        ) : null}
                      </tr>
                    </thead>
                    <tbody data-enter={entering || undefined}>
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
                          {canEdit ? (
                            <td className="cell-actions">
                              {lead.deleted ? null : (
                                <button
                                  type="button"
                                  className="btn btn--ghost btn--icon btn--small row-delete"
                                  aria-label={`Delete ${lead.name ?? lead.email}`}
                                  title="Delete"
                                  onClick={() => {
                                    remove.start({ ids: [lead.id], one: { name: lead.name, email: lead.email } });
                                  }}
                                >
                                  <TrashIcon aria-hidden />
                                </button>
                              )}
                            </td>
                          ) : null}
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
                  size={query.pageSize ?? 50}
                  onSize={(s) => {
                    update({ size: String(s) });
                  }}
                  onPage={(p) => {
                    update({ page: p > 1 ? String(p) : null });
                  }}
                />
              </>
            ) : null}
          </section>
        </>
      )}
      {remove.dialog}
      {remove.previewError ? <p className="notice notice--error">{remove.previewError}</p> : null}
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
  icon: Icon,
  col,
  sortKey,
  sort,
  dir,
  onSort,
  className,
}: {
  label: string;
  icon: Icon;
  col?: string;
  sortKey: LeadSortKey;
  sort: LeadSortKey;
  dir: 'asc' | 'desc';
  onSort: (key: LeadSortKey) => void;
  className?: string;
}) {
  const active = sort === sortKey;
  const Mark = active ? (dir === 'asc' ? ArrowUpIcon : ArrowDownIcon) : SortIcon;
  return (
    <th
      scope="col"
      data-col={col}
      aria-sort={active ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}
      className={className || undefined}
    >
      <button
        type="button"
        className="sort"
        onClick={() => {
          onSort(sortKey);
        }}
      >
        <Icon aria-hidden className="th-icon" />
        {label}
        <Mark aria-hidden className="sort__mark" data-active={active || undefined} />
      </button>
    </th>
  );
}

function Pager({
  page,
  pageCount,
  total,
  pageSize,
  size,
  onSize,
  onPage,
}: {
  page: number;
  pageCount: number;
  total: number;
  pageSize: number;
  size: number;
  onSize: (s: number) => void;
  onPage: (p: number) => void;
}) {
  const [jump, setJump] = useState('');
  const sizeId = useId();
  const from = (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  return (
    <nav className="pager leads-pager" aria-label="Pages">
      <p className="readout">
        {n(from)}–{n(to)} of {n(total)}
      </p>
      <div className="pager__controls">
        {/* Rows per page only matters once there is more than the smallest page. */}
        {total > PAGE_SIZES[0] ? (
          <span className="pager__size">
            <label htmlFor={sizeId}>Rows per page</label>
            <select
              id={sizeId}
              className="select select--compact"
              value={size}
              onChange={(e) => {
                onSize(Number(e.target.value));
              }}
            >
              {PAGE_SIZES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </span>
        ) : null}
        {pageCount > 1 ? (
          <>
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
              <ChevronLeftIcon aria-hidden />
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
              <ChevronRightIcon aria-hidden />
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
          </>
        ) : null}
      </div>
    </nav>
  );
}

function ActiveFilters({ chips, onClear }: { chips: Chip[]; onClear: () => void }) {
  if (chips.length === 0) return null;
  return (
    <div className="active-filters">
      <ul className="chips" aria-label="Active filters">
        {chips.map((c) => (
          <li key={c.key}>
            <button
              type="button"
              className="chip filter-chip"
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
              {c.label}
              <CloseIcon aria-hidden />
            </button>
          </li>
        ))}
      </ul>
      {chips.length > 1 ? (
        <button
          type="button"
          className="link active-filters__clear"
          onClick={() => {
            onClear();
            setTimeout(() => document.querySelector<HTMLElement>('input[type="search"]')?.focus(), 0);
          }}
        >
          Clear all
        </button>
      ) : null}
    </div>
  );
}

/** Domain checks in one short line beside the count; the explanation is in the tooltip and for screen readers. */
function DomainStatus({ facets }: { facets: LeadFacetsView }) {
  const d = facets.domains;
  if (!d.enabled) {
    return (
      <span className="domain-status faint">
        Domain checks are turned off on this server. The server operator turns them on with DOMAIN_CHECKS=dns.
      </span>
    );
  }
  if (d.checkedDomains === 0 && d.dueDomains === 0) return null;
  const detail = `${d.lastCheckedAt ? `Last checked ${formatDate(d.lastCheckedAt)}. ` : ''}Checks look at domains only, never one mailbox.`;
  return (
    <span className="domain-status" data-tip={detail} data-tip-side="bottom">
      <GlobeIcon aria-hidden />
      <span>{`Domains checked: ${n(d.checkedDomains)}${d.dueDomains > 0 ? `, ${n(d.dueDomains)} waiting` : ''}`}</span>
      <span className="visually-hidden">. {detail}</span>
    </span>
  );
}
