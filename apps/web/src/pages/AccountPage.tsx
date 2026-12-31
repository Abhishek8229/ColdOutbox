import { Link } from 'react-router';
import { ROLE_LABELS } from '@coldoutbox/core';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { formatDateTime, initials, useDocumentTitle } from '../components/common.tsx';
import { OperatorContact, useOperatorContact } from '../components/operator-contact.tsx';
import { SignOutButton } from '../components/SignOutButton.tsx';
import { ThemeSwitchField } from '../components/shell/ThemeSwitchField.tsx';

/** The signed-in person: who Google says they are, their session and their workspaces. */
export function AccountPage() {
  const { session, workspace } = useWorkspaceOutlet();
  useDocumentTitle('Account settings');
  const operatorContact = useOperatorContact();
  return (
    <div className="stack sec-narrow">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Account settings</h1>
          <p className="tool-head__lead">Your sign-in, this session and the workspaces you belong to.</p>
        </div>
      </header>
      <div className="settings-rows sec-rows">
        <section className="settings-row" aria-labelledby="acct-who">
          <div className="settings-row__label">
            <h2 id="acct-who">Profile</h2>
            <p>From your Google account.</p>
          </div>
          <div className="settings-row__value">
            <div className="sec-profile">
              <span className="avatar avatar--large" aria-hidden="true">
                {initials(session.user.displayName)}
              </span>
              <div>
                <p className="person__name">{session.user.displayName}</p>
                <p className="person__email">{session.user.email}</p>
              </div>
            </div>
            <p className="faint">
              To change your name or address, change it in your Google account, then sign in again.
            </p>
          </div>
        </section>
        <section className="settings-row" aria-labelledby="acct-signin">
          <div className="settings-row__label">
            <h2 id="acct-signin">Sign-in</h2>
            <p>Google only. No password.</p>
          </div>
          <div className="settings-row__value">
            <p>
              Signing in lets ColdOutbox confirm who you are. It cannot read or send email from this account. Connecting
              a mailbox is a separate step under Mailboxes.
            </p>
            <dl className="facts">
              <div>
                <dt>Ends after inactivity</dt>
                <dd>{formatDateTime(session.idleExpiresAt)}</dd>
              </div>
              <div>
                <dt>Ends at the latest</dt>
                <dd>{formatDateTime(session.absoluteExpiresAt)}</dd>
              </div>
            </dl>
            <SignOutButton />
          </div>
        </section>
        <section className="settings-row" aria-labelledby="acct-ws">
          <div className="settings-row__label">
            <h2 id="acct-ws">Workspaces</h2>
            <p>Each one is private to its members.</p>
          </div>
          <div className="settings-row__value">
            <ul className="sec-ws">
              {session.workspaces.map((w) => (
                <li key={w.id}>
                  <span className="switcher__badge switcher__badge--small" aria-hidden="true">
                    {w.name.trim().charAt(0).toUpperCase() || 'W'}
                  </span>
                  <span className="sec-ws__name">
                    {w.id === workspace.id ? <strong>{w.name}</strong> : <Link to={`/w/${w.id}`}>{w.name}</Link>}
                  </span>
                  <span className="faint">{ROLE_LABELS[w.role]}</span>
                  {w.id === workspace.id ? (
                    <span className="badge" data-tone="info">
                      Current
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        </section>
        <section className="settings-row" aria-labelledby="acct-data">
          <div className="settings-row__label">
            <h2 id="acct-data">Your data</h2>
            <p>Privacy and deletion requests.</p>
          </div>
          <div className="settings-row__value">
            <p>
              There is no button yet to delete an account or a workspace.{' '}
              {operatorContact ? (
                <>
                  To have your account or data deleted, or to make a privacy request, contact{' '}
                  <OperatorContact contact={operatorContact} />.
                </>
              ) : (
                <>Ask the person or team that runs this ColdOutbox server.</>
              )}
            </p>
          </div>
        </section>
        <section className="settings-row" aria-labelledby="acct-look">
          <div className="settings-row__label">
            <h2 id="acct-look">Appearance</h2>
            <p>Saved in this browser only.</p>
          </div>
          <div className="settings-row__value">
            <ThemeSwitchField />
          </div>
        </section>
      </div>
    </div>
  );
}
