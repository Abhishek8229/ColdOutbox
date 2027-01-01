import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { getCredits } from '../api.ts';
import { useAiOffered } from '../components/ai-offered.ts';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { useDocumentTitle } from '../components/common.tsx';
import {
  BookIcon,
  CampaignIcon,
  DeliverabilityIcon,
  ExternalIcon,
  ImportIcon,
  InboxIcon,
  MailboxIcon,
  PenIcon,
  SparklesIcon,
  StopIcon,
  SupportIcon,
} from '../components/icons.ts';
import { OperatorContact, useOperatorContact } from '../components/operator-contact.tsx';

const DOCS = 'https://github.com/Abhishek8229/ColdOutbox/blob/main';

/** Documents that exist in the repository. */
const DOC_LINKS: [string, string][] = [
  ['Overview and setup', 'README.md'],
  ['Mailboxes', 'docs/mailboxes.md'],
  ['Campaigns', 'docs/campaigns.md'],
  ['Sending, stops and holds', 'docs/sending.md'],
  ['Deliverability', 'docs/deliverability.md'],
  ['AI and results', 'docs/ai-and-results.md'],
  ['Credits and payments', 'docs/credits-and-payments.md'],
  ['Security', 'SECURITY.md'],
];

interface Guide {
  icon: typeof MailboxIcon;
  title: string;
  points: string[];
  doc: string;
  to: string;
  label: string;
}

const GUIDES: Guide[] = [
  {
    icon: MailboxIcon,
    title: 'Connect a mailbox',
    points: [
      'Google Workspace or Microsoft 365 work mailboxes. Signing in never gives mail access.',
      'Reading replies and sending are separate permissions, granted per mailbox.',
      'Connected mailboxes are checked about every five minutes. Disconnect any time; work for that mailbox stops.',
    ],
    doc: 'docs/mailboxes.md',
    to: 'mailboxes',
    label: 'Open Mailboxes',
  },
  {
    icon: ImportIcon,
    title: 'Import leads',
    points: [
      'CSV or Excel. Match columns, then review repeats and exclusions before saving.',
      'Importing never schedules email.',
      'Opt-outs and holds survive every later import.',
    ],
    doc: 'README.md',
    to: 'imports/new',
    label: 'Import a file',
  },
  {
    icon: CampaignIcon,
    title: 'Campaigns and approvals',
    points: [
      'Each new campaign reviews every exact draft by default.',
      'Pre-launch checks run first. Nothing is sent until you launch and confirm the count.',
      'Editing a message or plan sends it back for approval.',
      'Only email people you have permission to email, and follow your provider’s rules (Google or Microsoft).',
    ],
    doc: 'docs/campaigns.md',
    to: 'campaigns',
    label: 'Open Campaigns',
  },
  {
    icon: StopIcon,
    title: 'Stopping and holds',
    points: [
      'Emergency stop halts new sending in the whole workspace at once.',
      'A message with an unknown outcome is held, never resent.',
      'Resuming shows what will happen before anything restarts.',
      'Daily limits apply per mailbox, sending domain, campaign, company and person.',
      'An opt-out or a permanent bounce stops further messages to that address.',
    ],
    doc: 'docs/sending.md',
    to: 'protection',
    label: 'Open Protection',
  },
  {
    icon: InboxIcon,
    title: 'Replies',
    points: [
      'A reply cancels every remaining follow-up for that person.',
      'You write and send every reply yourself. Nothing replies automatically.',
    ],
    doc: 'docs/sending.md',
    to: 'inbox',
    label: 'Open Inbox',
  },
  {
    icon: DeliverabilityIcon,
    title: 'Monitoring',
    points: [
      'DNS checks read the SPF, DKIM, DMARC and MX records of your sending domains.',
      'Blocklist results and Google Postmaster Tools statistics are optional and come from your own accounts.',
      'Website visits are counted by your own Simple Analytics account. Emails are never tracked.',
    ],
    doc: 'docs/deliverability.md',
    to: 'deliverability',
    label: 'Open Deliverability',
  },
];

const AI_GUIDE: Guide = {
  icon: SparklesIcon,
  title: 'AI and credits',
  points: [
    'Manual writing always works and costs nothing.',
    'A draft says who pays before it starts. A failed draft costs nothing.',
  ],
  doc: 'docs/credits-and-payments.md',
  to: 'campaigns',
  label: 'Open Campaigns',
};

const WRITING_GUIDE: Guide = {
  icon: PenIcon,
  title: 'Writing your emails',
  points: [
    'Write each email yourself, with optional structures and lead fields.',
    'Or copy a prepared prompt into your own AI tool and import the answer. ColdOutbox sends nothing to it.',
  ],
  doc: 'docs/campaigns.md',
  to: 'campaigns',
  label: 'Open Campaigns',
};

/** How ColdOutbox works, where the documentation lives and who runs this server. */
export function HelpPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle('Help and support');
  const credits = useQuery({
    queryKey: ['workspace', workspace.id, 'credits'],
    queryFn: () => getCredits(workspace.id),
    enabled: workspace.permissions.includes('credits.view'),
  });
  const billingContact =
    credits.data && credits.data.payments.mode !== 'off' ? credits.data.payments.supportContact : null;
  const aiOffered = useAiOffered(workspace) === true;
  const guides = [...GUIDES, aiOffered ? AI_GUIDE : WRITING_GUIDE];
  const docs = aiOffered
    ? DOC_LINKS
    : DOC_LINKS.filter(([, path]) => path !== 'docs/credits-and-payments.md').map(([title, path]): [string, string] => [
        path === 'docs/ai-and-results.md' ? 'Results' : title,
        path,
      ]);
  const operatorContact = useOperatorContact();
  return (
    <div className="stack sec-narrow sec-help">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Help and support</h1>
          <p className="tool-head__lead">
            Short guides to the parts that matter most, with the full documentation a click away.
          </p>
        </div>
      </header>
      <ul className="sec-guides" aria-label="Guides">
        {guides.map((g) => {
          const Icon = g.icon;
          return (
            <li key={g.title} className="sec-guide">
              <h2 className="sec-guide__title">
                <span className="sec-guide__icon" aria-hidden="true">
                  <Icon />
                </span>
                {g.title}
              </h2>
              <ul className="sec-guide__points">
                {g.points.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
              <div className="actions sec-guide__actions">
                <Link className="btn btn--secondary btn--small" to={`/w/${workspace.id}/${g.to}`}>
                  {g.label}
                </Link>
                <a
                  className="btn btn--ghost btn--small"
                  href={`${DOCS}/${g.doc}`}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  Documentation <ExternalIcon aria-hidden />
                  <span className="visually-hidden"> (opens in a new tab)</span>
                </a>
              </div>
            </li>
          );
        })}
      </ul>
      <section className="sec-panel" aria-labelledby="help-docs">
        <h2 id="help-docs" className="sec-panel__title">
          <BookIcon aria-hidden className="inline-icon" /> Documentation
        </h2>
        <ul className="sec-docs">
          {docs.map(([title, path]) => (
            <li key={path}>
              <a href={`${DOCS}/${path}`} rel="noopener noreferrer" target="_blank" className="sec-doc">
                <span className="sec-doc__title">{title}</span>
                <span className="sec-doc__path">{path}</span>
                <ExternalIcon aria-hidden />
                <span className="visually-hidden"> (opens in a new tab)</span>
              </a>
            </li>
          ))}
        </ul>
      </section>
      <section className="sec-panel" aria-labelledby="help-support">
        <h2 id="help-support" className="sec-panel__title">
          <SupportIcon aria-hidden className="inline-icon" /> Support
        </h2>
        {operatorContact ? (
          <p>
            For help, privacy requests, deleting your account or data, or to report abuse, contact the operator of this
            ColdOutbox server: <OperatorContact contact={operatorContact} />.
          </p>
        ) : null}
        {billingContact ? (
          <p>
            The operator of this ColdOutbox server lists <strong>{billingContact}</strong> for help with payments and
            accounts.
          </p>
        ) : null}
        {!operatorContact && !billingContact ? (
          <p>
            This server is run by whoever installed it. ColdOutbox is open source, so the project itself has no support
            desk. Ask the person or team that gave you access.
          </p>
        ) : null}
      </section>
    </div>
  );
}
