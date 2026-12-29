import { useId, useState, type ReactNode } from 'react';
import { Mark } from '../../components/shell/Brand.tsx';
import {
  ActivityIcon,
  ApprovalsIcon,
  BellIcon,
  CampaignIcon,
  CheckIcon,
  CompanyIcon,
  CreditsIcon,
  HomeIcon,
  InboxIcon,
  LeadsIcon,
  ListIcon,
  MailboxIcon,
  ResultsIcon,
  StopIcon,
  TrashIcon,
} from '../../components/icons.ts';

/**
 * The product, built at small scale with sample data (reserved example
 * domains, invented people). This area is reserved for the Stageshow walk-through
 * planned before production; until then it is a working preview you can click.
 */
type View = 'campaigns' | 'approvals' | 'inbox' | 'leads';
const VIEWS: { id: View; label: string }[] = [
  { id: 'campaigns', label: 'Campaigns' },
  { id: 'approvals', label: 'Approvals' },
  { id: 'inbox', label: 'Inbox' },
  { id: 'leads', label: 'Leads' },
];

/** The same groups as the app's sidebar, shortened to what fits the window. */
const NAV: {
  heading: string | null;
  items: { icon: typeof HomeIcon; label: string; view?: View; count?: number }[];
}[] = [
  { heading: null, items: [{ icon: HomeIcon, label: 'Home' }] },
  {
    heading: 'Engage',
    items: [
      { icon: CampaignIcon, label: 'Campaigns', view: 'campaigns' },
      { icon: ApprovalsIcon, label: 'Approvals', view: 'approvals', count: 4 },
      { icon: InboxIcon, label: 'Inbox', view: 'inbox' },
    ],
  },
  {
    heading: 'Manage leads',
    items: [
      { icon: LeadsIcon, label: 'Leads', view: 'leads' },
      { icon: CompanyIcon, label: 'Companies' },
      { icon: ListIcon, label: 'Lists' },
    ],
  },
  { heading: 'Inbox health', items: [{ icon: MailboxIcon, label: 'Mailboxes' }] },
  { heading: 'Performance', items: [{ icon: ResultsIcon, label: 'Results' }] },
];

function Row({ children, i }: { children: ReactNode; i: number }) {
  return (
    <div className="pv-row" style={{ '--i': i } as React.CSSProperties}>
      {children}
    </div>
  );
}

function CampaignsView() {
  const rows = [
    ['Platform roles, Q1', 'Sending', '240 people', 'Initial + 2 follow-ups', 'ok'],
    ['Referral thank-you notes', 'Paused', '18 people', 'Initial only', 'warn'],
    ['Design leads, Berlin', 'Draft', '96 people', 'Initial + 1 follow-up', 'muted'],
  ] as const;
  return (
    <>
      <div className="pv-head">
        <p className="pv-title">Campaigns</p>
        <span className="pv-key pv-key--primary" aria-hidden="true">
          New campaign
        </span>
      </div>
      <div className="pv-tabs" aria-hidden="true">
        <span data-on="">All 3</span>
        <span>Sending 1</span>
        <span>Paused 1</span>
        <span>Drafts 1</span>
      </div>
      <div className="pv-table">
        <div className="pv-row pv-row--head">
          <span>Campaign</span>
          <span>Status</span>
          <span>Audience</span>
          <span>Sequence</span>
        </div>
        {rows.map((r, i) => (
          <Row key={r[0]} i={i}>
            <span className="pv-strong">{r[0]}</span>
            <span className="pv-status" data-tone={r[4]}>
              {r[1]}
            </span>
            <span>{r[2]}</span>
            <span className="pv-faint">{r[3]}</span>
          </Row>
        ))}
      </div>
    </>
  );
}

function ApprovalsView() {
  return (
    <div className="pv-split">
      <div className="pv-list">
        {[
          ['Priya Shah', 'Demo Cedar', true],
          ['Daniel Costa', 'Demo Maple', false],
          ['Sofía López', 'Demo Willow', false],
          ['Kabir Rao', 'Northwind', false],
        ].map(([name, co, on], i) => (
          <Row key={String(name)} i={i}>
            <span className="pv-avatar">{String(name).charAt(0)}</span>
            <span className="pv-stack">
              <span className="pv-strong">{name}</span>
              <span className="pv-faint">{co}</span>
            </span>
            {on ? <span className="pv-pill">Reviewing</span> : <span className="pv-faint">Waiting</span>}
          </Row>
        ))}
      </div>
      <div className="pv-mail">
        <p className="pv-meta">To priya.shah@cedar.example.com</p>
        <p className="pv-meta">From outreach@sender.example.com</p>
        <p className="pv-subject">Platform roles at Demo Cedar</p>
        <p className="pv-body">
          Hi Priya, I saw Demo Cedar is growing its platform team. Would you be open to a short conversation next week?
        </p>
        <p className="pv-warn">Subject is fine. No placeholders left. One direct link.</p>
        <div className="pv-actions">
          <span className="pv-key" aria-hidden="true">
            Edit
          </span>
          <span className="pv-key pv-key--primary" aria-hidden="true">
            <CheckIcon aria-hidden /> Approve this draft
          </span>
        </div>
      </div>
    </div>
  );
}

function InboxView() {
  return (
    <div className="pv-split pv-split--inbox">
      <div className="pv-list">
        {[
          ['Priya Shah', 'Re: Platform roles at Demo Cedar', 'Happy to talk next week.', 'Interested'],
          ['Daniel Costa', 'Re: Quick question', 'Passing this to a colleague.', 'Referral'],
          ['Kabir Rao', 'Out of office', 'Back on Monday.', 'Automatic'],
        ].map(([name, subject, preview, label], i) => (
          <Row key={name} i={i}>
            <span className="pv-avatar">{name?.charAt(0)}</span>
            <span className="pv-stack">
              <span className="pv-strong">{name}</span>
              <span className="pv-line">{subject}</span>
              <span className="pv-faint">{preview}</span>
            </span>
            <span className="pv-pill" data-tone={label === 'Automatic' ? 'muted' : 'ok'}>
              {label}
            </span>
          </Row>
        ))}
      </div>
      <div className="pv-mail">
        <p className="pv-subject">Re: Platform roles at Demo Cedar</p>
        <p className="pv-meta">Priya Shah, 9:42</p>
        <p className="pv-body">Thanks for reaching out. I am happy to talk next week. Could you share your CV?</p>
        <p className="pv-note">Follow-ups for Priya were cancelled when this reply arrived.</p>
        <div className="pv-reply">Write your reply. You review it, then send it from the same mailbox.</div>
      </div>
    </div>
  );
}

function LeadsView() {
  const rows = [
    ['Priya Shah', 'priya.shah@cedar.example.com', 'Demo Cedar', 'Recruiter'],
    ['Daniel Costa', 'daniel.costa@maple.example.org', 'Demo Maple', 'Engineering Manager'],
    ['Maya Lee', 'maya.lee@willow.example.net', 'Demo Willow', 'Hiring Manager'],
    ['Kabir Rao', 'kabir.rao@northwind.example.com', 'Northwind', 'Head of Talent'],
    ['Sofía López', 'sofia.lopez@contoso.example.org', 'Contoso Research', 'HR Lead'],
  ];
  return (
    <>
      <div className="pv-head">
        <p className="pv-title">Leads</p>
        <span className="pv-key pv-key--primary" aria-hidden="true">
          Import a file
        </span>
      </div>
      <div className="pv-tabs" aria-hidden="true">
        <span data-on="">All leads 1,204</span>
        <span>Recruiters 312</span>
        <span>Needs review 9</span>
      </div>
      <div className="pv-table pv-table--leads">
        <div className="pv-row pv-row--head">
          <span>Name</span>
          <span>Email</span>
          <span>Company</span>
          <span>Title</span>
        </div>
        {rows.map((r, i) => (
          <Row key={r[0]} i={i}>
            <span className="pv-person">
              <span className="pv-avatar">{r[0]?.charAt(0)}</span>
              <span className="pv-strong">{r[0]}</span>
            </span>
            <span className="pv-mono">{r[1]}</span>
            <span>{r[2]}</span>
            <span className="pv-faint">{r[3]}</span>
          </Row>
        ))}
      </div>
    </>
  );
}

export function ProductPreview() {
  const [view, setView] = useState<View>('campaigns');
  const tabsId = useId();
  return (
    <div className="preview" data-stageshow-slot="product-demo">
      <div
        className="preview__tabs"
        role="tablist"
        aria-label="Product views"
        onKeyDown={(e) => {
          // Arrow keys, Home and End move between the tabs; only the selected tab is a Tab stop.
          const at = VIEWS.findIndex((v) => v.id === view);
          const next =
            e.key === 'ArrowRight'
              ? (at + 1) % VIEWS.length
              : e.key === 'ArrowLeft'
                ? (at - 1 + VIEWS.length) % VIEWS.length
                : e.key === 'Home'
                  ? 0
                  : e.key === 'End'
                    ? VIEWS.length - 1
                    : -1;
          const target = VIEWS[next];
          if (!target) return;
          e.preventDefault();
          setView(target.id);
          document.getElementById(`${tabsId}-${target.id}`)?.focus();
        }}
      >
        {VIEWS.map((v) => (
          <button
            key={v.id}
            id={`${tabsId}-${v.id}`}
            type="button"
            role="tab"
            className="preview__tab"
            aria-selected={view === v.id}
            aria-controls={`${tabsId}-panel`}
            tabIndex={view === v.id ? 0 : -1}
            onClick={() => {
              setView(v.id);
            }}
          >
            {v.label}
          </button>
        ))}
      </div>
      <div className="pv-window">
        <div className="pv-side" aria-hidden="true">
          <div className="pv-brand">
            <Mark size={16} />
            <span>ColdOutbox</span>
          </div>
          <div className="pv-ws">
            <span className="pv-ws__badge">S</span>
            <span>Sample workspace</span>
          </div>
          {NAV.map((group) => (
            <div key={group.heading ?? 'top'} className="pv-group">
              {group.heading ? <span className="pv-group__heading">{group.heading}</span> : null}
              {group.items.map(({ icon: Icon, label, view: target, count }) => (
                <span key={label} className="pv-nav" data-on={target === view || undefined}>
                  <Icon aria-hidden />
                  {label}
                  {count ? <span className="pv-nav__count">{count}</span> : null}
                </span>
              ))}
            </div>
          ))}
        </div>
        <div className="pv-main">
          <div className="pv-top" aria-hidden="true">
            <span className="pv-crumb">
              Sample workspace <span className="pv-crumb__sep">/</span>{' '}
              <span className="pv-crumb__here">{VIEWS.find((v) => v.id === view)?.label}</span>
            </span>
            <span className="pv-stop">
              <StopIcon aria-hidden /> Emergency stop
            </span>
            <TrashIcon aria-hidden />
            <ActivityIcon aria-hidden />
            <BellIcon aria-hidden />
            <span className="pv-credits">
              <CreditsIcon aria-hidden /> 10
            </span>
            <span className="pv-me">PS</span>
          </div>
          <div
            className="pv-body-area"
            id={`${tabsId}-panel`}
            role="tabpanel"
            aria-labelledby={`${tabsId}-${view}`}
            key={view}
          >
            {view === 'campaigns' ? <CampaignsView /> : null}
            {view === 'approvals' ? <ApprovalsView /> : null}
            {view === 'inbox' ? <InboxView /> : null}
            {view === 'leads' ? <LeadsView /> : null}
          </div>
        </div>
      </div>
      <p className="preview__caption">Sample workspace. Reserved example domains, invented people.</p>
    </div>
  );
}
