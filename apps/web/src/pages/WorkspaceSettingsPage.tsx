import { Link } from 'react-router';
import { ROLE_DESCRIPTIONS, ROLE_LABELS } from '@coldoutbox/core';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { RenameWorkspace } from '../components/RenameWorkspace.tsx';
import { formatDate, useDocumentTitle } from '../components/common.tsx';
import { ArrowRightIcon } from '../components/icons.ts';
import { plural } from '../components/leads.tsx';
import { WebsiteSettings } from '../components/website-settings.tsx';

/** One place for the workspace's own settings, linking to the screens that own the rest. */
export function WorkspaceSettingsPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Workspace settings · ${workspace.name}`);
  const can = new Set(workspace.permissions);
  const base = `/w/${workspace.id}`;
  const links: [string, string, string, boolean][] = [
    ['Team and roles', 'Invite people, change roles, transfer ownership.', `${base}/team`, true],
    [
      'Stages, lists and tags',
      'The labels leads carry in this workspace.',
      `${base}/leads/settings`,
      can.has('leads.edit'),
    ],
    ['Mailboxes', 'Connected senders, their permissions and health.', `${base}/mailboxes`, can.has('mailboxes.view')],
    ['Protection', 'Do-not-contact list, holds and bounces.', `${base}/protection`, can.has('leads.view')],
  ];
  return (
    <div className="stack sec-narrow">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Workspace settings</h1>
          <p className="tool-head__lead">The name, your role and links to everything else you can configure.</p>
        </div>
      </header>
      <div className="settings-rows sec-rows">
        <section className="settings-row" aria-labelledby="ws-name">
          <div className="settings-row__label">
            <h2 id="ws-name">Name</h2>
            <p>Shown to everyone in the workspace.</p>
          </div>
          <div className="settings-row__value">
            <div className="sec-name">
              <p className="sec-name__value">{workspace.name}</p>
              {can.has('workspace.rename') ? (
                <RenameWorkspace workspaceId={workspace.id} name={workspace.name} />
              ) : null}
            </div>
            {!can.has('workspace.rename') ? <p className="faint">Only owners rename the workspace.</p> : null}
          </div>
        </section>
        <section className="settings-row" aria-labelledby="ws-role">
          <div className="settings-row__label">
            <h2 id="ws-role">Your role</h2>
          </div>
          <div className="settings-row__value">
            <p>
              You are {workspace.role === 'owner' || workspace.role === 'operator' ? 'an' : 'a'}{' '}
              <strong>{ROLE_LABELS[workspace.role]}</strong> here. {ROLE_DESCRIPTIONS[workspace.role]}
            </p>
          </div>
        </section>
        <section className="settings-row" aria-labelledby="ws-facts">
          <div className="settings-row__label">
            <h2 id="ws-facts">About</h2>
          </div>
          <div className="settings-row__value">
            <dl className="facts">
              <div>
                <dt>Created</dt>
                <dd>{formatDate(workspace.createdAt)}</dd>
              </div>
              <div>
                <dt>Members</dt>
                <dd>{plural(workspace.memberCount, 'member')}</dd>
              </div>
            </dl>
          </div>
        </section>
      </div>
      {can.has('results.view') ? (
        <section id="website" className="sec-website" aria-labelledby="ws-website">
          <h2 id="ws-website" className="sec-links__title">
            Website attribution and analytics
          </h2>
          <WebsiteSettings workspaceId={workspace.id} />
        </section>
      ) : null}
      <section className="sec-links" aria-labelledby="ws-more">
        <h2 id="ws-more" className="sec-links__title">
          More settings
        </h2>
        <ul className="sec-links__list">
          {links
            .filter(([, , , show]) => show)
            .map(([title, text, to]) => (
              <li key={to}>
                <Link to={to} className="sec-link">
                  <span className="sec-link__body">
                    <span className="sec-link__title">{title}</span>
                    <span className="sec-link__text">{text}</span>
                  </span>
                  <ArrowRightIcon aria-hidden />
                </Link>
              </li>
            ))}
        </ul>
      </section>
    </div>
  );
}
