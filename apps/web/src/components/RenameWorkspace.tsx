import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { WORKSPACE_NAME_MAX, WORKSPACE_NAME_MESSAGES, checkWorkspaceName } from '@coldoutbox/core';
import { renameWorkspace } from '../api.ts';
import { SESSION_KEY } from '../session.tsx';
import { workspaceKey } from './AppShell.tsx';
import { ErrorNotice } from './common.tsx';

/**
 * Rename the workspace in place: the heading becomes a field with Save and
 * Cancel. Shown to owners only; the server checks the permission again.
 */
export function RenameWorkspace({ workspaceId, name }: { workspaceId: string; name: string }) {
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  const [announcement, setAnnouncement] = useState('');
  const [touched, setTouched] = useState(false);
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();
  const input = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLButtonElement>(null);

  const rename = useMutation({
    mutationFn: (next: string) => renameWorkspace(workspaceId, next),
    onSuccess: async (detail) => {
      client.setQueryData(workspaceKey(workspaceId), detail);
      setEditing(false);
      setAnnouncement(`Workspace renamed to ${detail.name}.`);
      // The switcher, team page and history all show the name.
      await Promise.all([
        client.invalidateQueries({ queryKey: SESSION_KEY }),
        client.invalidateQueries({ queryKey: workspaceKey(workspaceId) }),
      ]);
    },
  });

  useEffect(() => {
    if (editing) input.current?.focus();
    else if (rename.isSuccess) opener.current?.focus();
  }, [editing, rename.isSuccess]);

  const checked = checkWorkspaceName(draft);
  const problem = touched && !checked.ok ? WORKSPACE_NAME_MESSAGES[checked.problem] : null;

  if (!editing) {
    return (
      <>
        <button
          ref={opener}
          type="button"
          className="btn btn--secondary btn--small"
          onClick={() => {
            setDraft(name);
            setTouched(false);
            rename.reset();
            setEditing(true);
          }}
        >
          Rename workspace
        </button>
        <p className="visually-hidden" role="status" aria-live="polite">
          {announcement}
        </p>
      </>
    );
  }

  return (
    <form
      className="rename"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        setTouched(true);
        if (!checked.ok) return;
        if (checked.name === name) {
          setEditing(false);
          return;
        }
        rename.mutate(checked.name);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !rename.isPending) {
          event.preventDefault();
          setEditing(false);
        }
      }}
    >
      <div className="field rename__field">
        <label htmlFor={inputId}>Workspace name</label>
        <input
          ref={input}
          id={inputId}
          className="input"
          value={draft}
          maxLength={WORKSPACE_NAME_MAX + 20}
          autoComplete="off"
          aria-invalid={problem ? true : undefined}
          aria-describedby={problem ? `${hintId} ${errorId}` : hintId}
          onChange={(event) => {
            setDraft(event.target.value);
          }}
          onBlur={() => {
            setTouched(true);
          }}
        />
        <p id={hintId} className="field__hint">
          Everyone in the workspace sees this name. Up to {WORKSPACE_NAME_MAX} characters.
        </p>
        {problem ? (
          <p id={errorId} className="field__error" role="alert">
            {problem}
          </p>
        ) : null}
      </div>
      <div className="actions">
        <button type="submit" className="btn btn--primary btn--small" disabled={rename.isPending}>
          {rename.isPending ? 'Saving…' : 'Save name'}
        </button>
        <button
          type="button"
          className="btn btn--secondary btn--small"
          disabled={rename.isPending}
          onClick={() => {
            setEditing(false);
          }}
        >
          Cancel
        </button>
      </div>
      {rename.isError ? (
        <ErrorNotice
          error={rename.error}
          onRetry={() => {
            rename.mutate(draft.trim());
          }}
        />
      ) : null}
    </form>
  );
}
