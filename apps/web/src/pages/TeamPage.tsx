import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type SyntheticEvent } from 'react';
import { useNavigate } from 'react-router';
import type { CreatedInvitation, Invitation, Member } from '@coldoutbox/contracts';
import { INVITABLE_ROLES, ROLES, ROLE_DESCRIPTIONS, ROLE_LABELS, type Role } from '@coldoutbox/core';
import {
  changeMemberRole,
  createInvitation,
  getInvitations,
  getMembers,
  removeMember,
  revokeInvitation,
  transferOwnership,
} from '../api.ts';
import { useWorkspaceOutlet, workspaceKey } from '../components/AppShell.tsx';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import {
  ErrorNotice,
  SkeletonRows,
  errorText,
  formatDate,
  formatDateTime,
  initials,
  useDocumentTitle,
} from '../components/common.tsx';
import { CheckIcon, CircleCheckIcon, CopyIcon, LinkIcon, UserPlusIcon } from '../components/icons.ts';
import { Badge, type Tone } from '../components/leads.tsx';
import { EmptyArt } from '../components/protection.tsx';
import { SESSION_KEY } from '../session.tsx';

export const membersKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'members'] as const;
const invitationsKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'invitations'] as const;

const STATE_LABELS: Record<Invitation['state'], string> = {
  pending: 'Waiting',
  accepted: 'Accepted',
  declined: 'Declined',
  revoked: 'Withdrawn',
  expired: 'Expired',
};

const STATE_TONE: Record<Invitation['state'], Tone> = {
  pending: 'warn',
  accepted: 'ok',
  declined: 'muted',
  revoked: 'muted',
  expired: 'muted',
};

/** Owners stand out; every other role reads the same, since no role is better or worse. */
const roleTone = (role: Role): Tone => (role === 'owner' ? 'info' : 'muted');

type Pending =
  | { kind: 'remove'; member: Member }
  | { kind: 'leave'; member: Member }
  | { kind: 'transfer'; member: Member; newRole: Exclude<Role, 'owner'> }
  | null;

export function TeamPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Team · ${workspace.name}`);
  const client = useQueryClient();
  const navigate = useNavigate();
  const canManage = workspace.permissions.includes('members.manage');
  const canTransfer = workspace.permissions.includes('ownership.transfer');
  const [announcement, setAnnouncement] = useState('');
  const [pending, setPending] = useState<Pending>(null);
  const [inviting, setInviting] = useState(false);

  const members = useQuery({
    queryKey: membersKey(workspace.id),
    queryFn: () => getMembers(workspace.id),
    refetchInterval: 30_000,
  });

  const refreshAll = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: workspaceKey(workspace.id) }),
      client.invalidateQueries({ queryKey: SESSION_KEY }),
    ]);
  };

  const roleChange = useMutation({
    mutationFn: ({ member, role }: { member: Member; role: Role }) =>
      changeMemberRole(workspace.id, member.userId, role),
    onSuccess: async (_data, { member, role }) => {
      setAnnouncement(`${member.displayName} is now ${ROLE_LABELS[role]}.`);
      await refreshAll();
    },
  });

  const confirm = useMutation({
    mutationFn: async (action: NonNullable<Pending>) => {
      if (action.kind === 'transfer') await transferOwnership(workspace.id, action.member.userId, action.newRole);
      else await removeMember(workspace.id, action.member.userId);
      return action;
    },
    onSuccess: async (action) => {
      setPending(null);
      if (action.kind === 'leave') {
        await client.invalidateQueries({ queryKey: SESSION_KEY });
        client.removeQueries({ queryKey: workspaceKey(workspace.id) });
        await navigate('/', { replace: true });
        return;
      }
      setAnnouncement(
        action.kind === 'remove'
          ? `${action.member.displayName} was removed and can no longer open this workspace.`
          : `${action.member.displayName} is now an owner.`,
      );
      await refreshAll();
    },
  });

  const others = members.data?.members.filter((m) => !m.isYou) ?? [];

  return (
    <div className="stack team-page">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Team</h1>
          <p className="tool-head__lead">
            People who can open this workspace and what each may do.{' '}
            {canManage ? 'You can invite people, change roles and remove members.' : 'Only owners can change the team.'}
          </p>
        </div>
        {canManage ? (
          <div className="actions">
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => {
                setInviting(true);
              }}
            >
              <UserPlusIcon size={16} aria-hidden="true" />
              Invite member
            </button>
          </div>
        ) : null}
      </header>

      <p className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </p>

      <section className="card team-members" aria-labelledby="members-title">
        <div className="card__head">
          <h2 id="members-title" className="card__title">
            Members
          </h2>
          {members.data ? <p className="readout">{members.data.members.length} in total</p> : null}
        </div>
        {roleChange.isError ? <ErrorNotice error={roleChange.error} onRetry={() => void members.refetch()} /> : null}
        {members.isPending ? (
          <SkeletonRows label="Loading members" />
        ) : members.isError ? (
          <ErrorNotice error={members.error} onRetry={() => void members.refetch()} />
        ) : (
          <div className="team-table">
            <div className="team-row team-row--head" aria-hidden="true">
              <span />
              <span>Name</span>
              <span>Role</span>
              <span>Joined</span>
              <span />
            </div>
            <ul className="people team-list" aria-label="Members">
              {members.data.members.map((m) => (
                <MemberRow
                  key={m.userId}
                  member={m}
                  canManage={canManage}
                  busy={roleChange.isPending}
                  onRole={(role) => {
                    roleChange.mutate({ member: m, role });
                  }}
                  onRemove={() => {
                    confirm.reset();
                    setPending({ kind: m.isYou ? 'leave' : 'remove', member: m });
                  }}
                />
              ))}
            </ul>
          </div>
        )}
      </section>

      <div className="team-split">
        {canManage ? (
          <Invitations
            workspaceId={workspace.id}
            onChanged={refreshAll}
            onInvite={() => {
              setInviting(true);
            }}
          />
        ) : null}
        {canTransfer && others.length > 0 ? (
          <TransferSection
            members={others}
            onTransfer={(member, newRole) => {
              confirm.reset();
              setPending({ kind: 'transfer', member, newRole });
            }}
          />
        ) : null}
      </div>

      {canManage ? (
        <InviteDialog
          open={inviting}
          workspaceId={workspace.id}
          onClose={() => {
            setInviting(false);
          }}
        />
      ) : null}

      <ConfirmDialog
        open={pending !== null}
        title={
          pending?.kind === 'leave'
            ? `Leave ${workspace.name}?`
            : pending?.kind === 'remove'
              ? `Remove ${pending.member.displayName}?`
              : pending?.kind === 'transfer'
                ? `Make ${pending.member.displayName} the owner?`
                : ''
        }
        confirmLabel={
          pending?.kind === 'leave'
            ? 'Leave workspace'
            : pending?.kind === 'remove'
              ? 'Remove member'
              : 'Transfer ownership'
        }
        tone={pending?.kind === 'transfer' ? 'primary' : 'danger'}
        busy={confirm.isPending}
        error={confirm.isError ? errorText(confirm.error) : null}
        onClose={() => {
          if (!confirm.isPending) setPending(null);
        }}
        onConfirm={() => {
          if (pending) confirm.mutate(pending);
        }}
      >
        {pending?.kind === 'leave' ? (
          <p>You will lose access to this workspace straight away. An owner can invite you again later.</p>
        ) : pending?.kind === 'remove' ? (
          <p>
            {pending.member.displayName} ({pending.member.email}) loses access straight away, including in any browser
            where they are signed in now.
          </p>
        ) : pending?.kind === 'transfer' ? (
          <p>
            {pending.member.displayName} becomes an owner. You become {ROLE_LABELS[pending.newRole]} and can no longer
            manage the team unless an owner gives the role back.
          </p>
        ) : null}
      </ConfirmDialog>
    </div>
  );
}

function MemberRow({
  member,
  canManage,
  busy,
  onRole,
  onRemove,
}: {
  member: Member;
  canManage: boolean;
  busy: boolean;
  onRole: (role: Role) => void;
  onRemove: () => void;
}) {
  const selectId = useId();
  // The choice is applied only with Save, so moving through the options with the keyboard changes nothing.
  const [draft, setDraft] = useState<Role>(member.role);
  const changed = draft !== member.role;
  return (
    <li className="person team-row" data-you={member.isYou}>
      <span className="avatar team-avatar" aria-hidden="true">
        {initials(member.displayName)}
      </span>
      <div className="person__who">
        <p className="person__name">
          {member.displayName}
          {member.isYou ? <span className="pill">You</span> : null}
        </p>
        <p className="person__email">{member.email}</p>
      </div>
      {canManage ? (
        <div className="person__role">
          <label htmlFor={selectId} className="visually-hidden">
            Role for {member.displayName}
          </label>
          <select
            id={selectId}
            className="select select--compact"
            value={draft}
            disabled={busy}
            onChange={(event) => {
              setDraft(event.target.value as Role);
            }}
          >
            {ROLES.map((role) => (
              <option key={role} value={role}>
                {ROLE_LABELS[role]}
              </option>
            ))}
          </select>
          {changed ? (
            <span className="person__save">
              <button
                type="button"
                className="btn btn--primary btn--small"
                disabled={busy}
                aria-label={`Save role for ${member.displayName}`}
                onClick={() => {
                  onRole(draft);
                }}
              >
                Save
              </button>
              <button
                type="button"
                className="btn btn--secondary btn--small"
                disabled={busy}
                aria-label={`Keep ${ROLE_LABELS[member.role]} for ${member.displayName}`}
                onClick={() => {
                  setDraft(member.role);
                }}
              >
                Cancel
              </button>
            </span>
          ) : null}
        </div>
      ) : (
        <p className="person__role">
          <span className="visually-hidden">Role: </span>
          <Badge tone={roleTone(member.role)}>{ROLE_LABELS[member.role]}</Badge>
        </p>
      )}
      <p className="person__meta team-joined">
        <span className="team-joined__label">Joined </span>
        <time dateTime={member.joinedAt}>{formatDate(member.joinedAt)}</time>
      </p>
      <div className="person__actions">
        {member.isYou ? (
          <button type="button" className="btn btn--secondary btn--small" onClick={onRemove}>
            Leave
          </button>
        ) : canManage ? (
          <button
            type="button"
            className="btn btn--ghost btn--small team-remove"
            onClick={onRemove}
            aria-label={`Remove ${member.displayName}`}
          >
            Remove
          </button>
        ) : null}
      </div>
    </li>
  );
}

/**
 * Invite one person: email and role, then a private link shown once with a copy key. Nothing is emailed by
 * ColdOutbox. Focus moves into the dialog, Escape closes it, and focus returns to the button that opened it.
 */
function InviteDialog({ open, workspaceId, onClose }: { open: boolean; workspaceId: string; onClose: () => void }) {
  const client = useQueryClient();
  const ref = useRef<HTMLDialogElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const linkRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const emailId = useId();
  const roleId = useId();
  const hintId = useId();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<(typeof INVITABLE_ROLES)[number]>('operator');
  const [created, setCreated] = useState<CreatedInvitation | null>(null);
  const [copied, setCopied] = useState(false);

  const create = useMutation({
    mutationFn: () => createInvitation(workspaceId, { email, role }),
    onSuccess: async (result) => {
      setCreated(result);
      setCopied(false);
      setEmail('');
      await client.invalidateQueries({ queryKey: invitationsKey(workspaceId) });
    },
  });
  const { reset } = create;

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      // Every opening starts fresh: a link is shown once and never again.
      setCreated(null);
      setCopied(false);
      reset();
      dialog.showModal();
      requestAnimationFrame(() => emailRef.current?.focus());
    }
    if (!open && dialog.open) dialog.close();
  }, [open, reset]);

  useEffect(() => {
    if (created) linkRef.current?.focus();
  }, [created]);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => {
      setCopied(false);
    }, 2400);
    return () => {
      clearTimeout(t);
    };
  }, [copied]);

  const link = created ? `${window.location.origin}/invite#${created.secret}` : '';
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    if (!create.isPending && email.trim() !== '') create.mutate();
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {
      setCopied(false);
      linkRef.current?.focus();
      linkRef.current?.select();
    }
  };

  return (
    <dialog
      ref={ref}
      className="dialog team-invite"
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={(event) => {
        if (create.isPending) event.preventDefault();
      }}
    >
      <h2 id={titleId} className="dialog__title">
        Invite member
      </h2>
      {created ? (
        <div className="dialog__body team-invite__done" key={created.invitation.id}>
          <p className="team-invite__success" role="status">
            <span className="team-invite__tick" aria-hidden="true">
              <CircleCheckIcon size={20} />
            </span>
            <span>
              Link for <strong>{created.invitation.email}</strong> as {ROLE_LABELS[created.invitation.role]}. Copy it
              now: it is shown only once.
            </span>
          </p>
          <label htmlFor="invite-link" className="visually-hidden">
            Invitation link
          </label>
          <div className="team-invite__link">
            <span className="team-invite__link-icon" aria-hidden="true">
              <LinkIcon size={16} />
            </span>
            <input
              ref={linkRef}
              id="invite-link"
              className="input input--mono"
              readOnly
              value={link}
              onFocus={(event) => {
                event.target.select();
              }}
            />
            <button
              type="button"
              className="btn btn--secondary team-invite__copy"
              data-copied={copied}
              onClick={() => void copy()}
            >
              <span className="team-invite__copy-icons" aria-hidden="true">
                <CopyIcon size={16} className="team-invite__copy-idle" />
                <CheckIcon size={16} className="team-invite__copy-done" />
              </span>
              {copied ? 'Copied' : 'Copy link'}
            </button>
          </div>
          <p className="visually-hidden" aria-live="polite">
            {copied ? 'Link copied to the clipboard.' : ''}
          </p>
          <p className="faint">
            Send it yourself. It works once, only for the Google account with this address, and expires after 7 days.
          </p>
          <div className="dialog__actions">
            <button
              type="button"
              className="btn btn--secondary"
              onClick={() => {
                setCreated(null);
                setCopied(false);
                reset();
                requestAnimationFrame(() => emailRef.current?.focus());
              }}
            >
              Invite another
            </button>
            <button type="button" className="btn btn--primary" onClick={onClose}>
              Done
            </button>
          </div>
        </div>
      ) : null}
      <form className="dialog__body team-invite__form" onSubmit={submit} noValidate hidden={created !== null}>
        <p className="faint">
          ColdOutbox creates a private link and does not email it. It works once, only for the Google account with this
          address, and expires after 7 days.
        </p>
        <div className="field">
          <label htmlFor={emailId}>Google account email</label>
          <input
            ref={emailRef}
            id={emailId}
            className="input"
            type="email"
            autoComplete="off"
            required
            value={email}
            onChange={(event) => {
              setEmail(event.target.value);
            }}
          />
        </div>
        <div className="field">
          <label htmlFor={roleId}>Role</label>
          <select
            id={roleId}
            className="select"
            value={role}
            aria-describedby={hintId}
            onChange={(event) => {
              setRole(event.target.value as typeof role);
            }}
          >
            {INVITABLE_ROLES.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABELS[r]}
              </option>
            ))}
          </select>
          <p id={hintId} className="field__hint">
            {ROLE_DESCRIPTIONS[role]}
          </p>
        </div>
        {create.isError ? <ErrorNotice error={create.error} /> : null}
        <div className="dialog__actions">
          <button type="button" className="btn btn--secondary" disabled={create.isPending} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn--primary" disabled={create.isPending || email.trim() === ''}>
            {create.isPending ? 'Creating link…' : 'Create invitation link'}
          </button>
        </div>
      </form>
    </dialog>
  );
}

function Invitations({
  workspaceId,
  onChanged,
  onInvite,
}: {
  workspaceId: string;
  onChanged: () => Promise<void>;
  onInvite: () => void;
}) {
  const client = useQueryClient();
  const invitations = useQuery({
    queryKey: invitationsKey(workspaceId),
    queryFn: () => getInvitations(workspaceId),
    refetchInterval: 30_000,
  });
  const revoke = useMutation({
    mutationFn: (invitationId: string) => revokeInvitation(workspaceId, invitationId),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: invitationsKey(workspaceId) });
      await onChanged();
    },
  });
  const waiting = invitations.data?.invitations.filter((i) => i.state === 'pending').length ?? 0;

  return (
    <section className="card team-invitations" aria-labelledby="invite-title">
      <div className="card__head">
        <h2 id="invite-title" className="card__title">
          Invitations
        </h2>
        {invitations.data ? <p className="readout">{waiting} waiting</p> : null}
      </div>
      {revoke.isError ? <ErrorNotice error={revoke.error} /> : null}
      {invitations.isPending ? (
        <SkeletonRows rows={2} label="Loading invitations" />
      ) : invitations.isError ? (
        <ErrorNotice error={invitations.error} onRetry={() => void invitations.refetch()} />
      ) : invitations.data.invitations.length === 0 ? (
        <div className="empty-state empty-state--art empty-state--inline team-empty">
          <EmptyArt kind="team" />
          <p>No invitations yet.</p>
          <button type="button" className="btn btn--secondary btn--small" onClick={onInvite}>
            Invite someone
          </button>
        </div>
      ) : (
        <ul className="people" aria-label="Invitations">
          {invitations.data.invitations.map((inv) => (
            <li key={inv.id} className="person person--invite team-invite-row" data-state={inv.state}>
              <div className="person__who">
                <p className="person__name">{inv.email}</p>
                <p className="person__meta">
                  {ROLE_LABELS[inv.role]}, invited by {inv.invitedBy} on {formatDateTime(inv.createdAt)}
                </p>
              </div>
              <p className="person__role" data-state={inv.state}>
                <Badge tone={STATE_TONE[inv.state]}>{STATE_LABELS[inv.state]}</Badge>
                {inv.state === 'pending' ? (
                  <span className="person__meta"> until {formatDateTime(inv.expiresAt)}</span>
                ) : null}
              </p>
              <div className="person__actions">
                {inv.state === 'pending' ? (
                  <button
                    type="button"
                    className="btn btn--ghost btn--small team-remove"
                    disabled={revoke.isPending}
                    aria-label={`Withdraw invitation for ${inv.email}`}
                    onClick={() => {
                      revoke.mutate(inv.id);
                    }}
                  >
                    Withdraw
                  </button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function TransferSection({
  members,
  onTransfer,
}: {
  members: Member[];
  onTransfer: (member: Member, newRole: Exclude<Role, 'owner'>) => void;
}) {
  const memberId = useId();
  const roleId = useId();
  const candidates = members.filter((m) => m.role !== 'owner');
  const [target, setTarget] = useState(candidates[0]?.userId ?? '');
  const [newRole, setNewRole] = useState<Exclude<Role, 'owner'>>('operator');
  const chosen = candidates.find((m) => m.userId === target) ?? candidates[0];
  if (!chosen) return null;
  return (
    <section className="card team-transfer" aria-labelledby="transfer-title">
      <h2 id="transfer-title" className="card__title">
        Transfer ownership
      </h2>
      <p className="faint">
        Hand the workspace to another member. They become an owner and you take the role you choose. To share ownership
        instead, change their role to Owner above.
      </p>
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          onTransfer(chosen, newRole);
        }}
      >
        <div className="field">
          <label htmlFor={memberId}>New owner</label>
          <select
            id={memberId}
            className="select"
            value={chosen.userId}
            onChange={(event) => {
              setTarget(event.target.value);
            }}
          >
            {candidates.map((m) => (
              <option key={m.userId} value={m.userId}>
                {m.displayName}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={roleId}>Your role afterwards</label>
          <select
            id={roleId}
            className="select"
            value={newRole}
            onChange={(event) => {
              setNewRole(event.target.value as typeof newRole);
            }}
          >
            {INVITABLE_ROLES.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABELS[r]}
              </option>
            ))}
          </select>
        </div>
        <button type="submit" className="btn btn--secondary">
          Transfer ownership
        </button>
      </form>
    </section>
  );
}
