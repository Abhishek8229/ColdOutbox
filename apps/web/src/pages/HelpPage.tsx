import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { getCredits } from '../api.ts';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { useDocumentTitle } from '../components/common.tsx';
import {
  CampaignIcon,
  ExternalIcon,
  ImportIcon,
  InboxIcon,
  MailboxIcon,
  SparklesIcon,
  StopIcon,
  SupportIcon,
} from '../components/icons.ts';

const DOCS = 'https://github.com/Abhishek8229/ColdOutbox/blob/main';

const GUIDES: { icon: typeof MailboxIcon; title: string; points: string[]; doc: string; to: string; label: string }[] =
  [
    {
      icon: MailboxIcon,
      title: 'Connect a mailbox',
      points: [
        'Signing in never gives mail access. Connecting is a separate permission per mailbox.',
        'Reading replies and sending are granted separately.',
        'Disconnect any time; work for that mailbox stops.',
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
        'Simulate first; launch asks you to confirm the count.',
        'Editing a message or plan sends it back for approval.',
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
      icon: SparklesIcon,
      title: 'AI and credits',
      points: [
        'Manual writing always works and costs nothing.',
        'A draft says who pays before it starts. A failed draft costs nothing.',
      ],
      doc: 'docs/credits-and-payments.md',
      to: 'writing',
      label: 'Open Writing and AI',
    },
  ];

/** How ColdOutbox works, where the documentation lives and who runs this server. */
export function HelpPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle('Help and support');
  const credits = useQuery({
    queryKey: ['workspace', workspace.id, 'credits'],
    queryFn: () => getCredits(workspace.id),
    enabled: workspace.permissions.includes('credits.view'),
  });
  const contact = credits.data?.payments.supportContact ?? null;
  return (
    <div className="stack">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Help and support</h1>
          <p className="tool-head__lead">
            Short guides to the parts that matter most, with the full documentation one click away.
          </p>
        </div>
      </header>
      <ul className="guide-grid" aria-label="Guides">
        {GUIDES.map((g) => {
          const Icon = g.icon;
          return (
            <li key={g.title} className="guide">
              <h2>
                <Icon aria-hidden />
                {g.title}
              </h2>
              <ul>
                {g.points.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
              <div className="actions">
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
      <section className="settings-rows" aria-labelledby="help-support">
        <div className="settings-row">
          <div className="settings-row__label">
            <h2 id="help-support">
              <SupportIcon aria-hidden className="inline-icon" /> Support
            </h2>
            <p>Who to contact about this server.</p>
          </div>
          <div className="settings-row__value">
            {contact ? (
              <p>
                The operator of this ColdOutbox server lists <strong>{contact}</strong> for help with payments and
                accounts.
              </p>
            ) : (
              <p>
                This server is run by whoever installed it. ColdOutbox is open source, so the project itself has no
                support desk. Ask the person or team that gave you access.
              </p>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
