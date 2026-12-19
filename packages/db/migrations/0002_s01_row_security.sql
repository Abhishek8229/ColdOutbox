-- S01 row security for accounts, sessions and workspaces.
--
-- Every table here has row security enabled and forced (the owner role is
-- bound by it too), with no policy that matches when no context is set, so
-- access is denied by default. The application sets context with
-- set_config(name, value, true): transaction-local, gone at commit or rollback,
-- so a pooled connection never carries one request's context into another.
--
-- Context settings:
--   coldoutbox.user_id               the signed-in user
--   coldoutbox.workspace_id          the one workspace this transaction may touch
--   coldoutbox.session_token_hash    SHA-256 of the session cookie being checked
--   coldoutbox.login_binding_hash    SHA-256 of the sign-in attempt cookie
--   coldoutbox.login_issuer, coldoutbox.login_subject
--                                    the identity in a verified Google ID token
CREATE FUNCTION coldoutbox.ctx_text(setting text) RETURNS text
  LANGUAGE sql STABLE SET search_path = pg_catalog
  AS $$ SELECT nullif(current_setting(setting, true), '') $$;
--> statement-breakpoint
CREATE FUNCTION coldoutbox.ctx_user_id() RETURNS uuid
  LANGUAGE sql STABLE SET search_path = pg_catalog
  AS $$ SELECT nullif(current_setting('coldoutbox.user_id', true), '')::uuid $$;
--> statement-breakpoint
CREATE FUNCTION coldoutbox.ctx_workspace_id() RETURNS uuid
  LANGUAGE sql STABLE SET search_path = pg_catalog
  AS $$ SELECT nullif(current_setting('coldoutbox.workspace_id', true), '')::uuid $$;
--> statement-breakpoint
ALTER TABLE coldoutbox.users ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.users FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- A user sees themself, the identity being signed in, and members of the context workspace.
CREATE POLICY users_select ON coldoutbox.users FOR SELECT USING (
  id = (SELECT coldoutbox.ctx_user_id())
  OR (issuer = (SELECT coldoutbox.ctx_text('coldoutbox.login_issuer'))
      AND subject = (SELECT coldoutbox.ctx_text('coldoutbox.login_subject')))
  OR EXISTS (
    SELECT 1 FROM coldoutbox.memberships m
     WHERE m.user_id = users.id AND m.workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
);
--> statement-breakpoint
CREATE POLICY users_insert ON coldoutbox.users FOR INSERT WITH CHECK (
  issuer = (SELECT coldoutbox.ctx_text('coldoutbox.login_issuer'))
  AND subject = (SELECT coldoutbox.ctx_text('coldoutbox.login_subject'))
);
--> statement-breakpoint
CREATE POLICY users_update ON coldoutbox.users FOR UPDATE
  USING (
    id = (SELECT coldoutbox.ctx_user_id())
    OR (issuer = (SELECT coldoutbox.ctx_text('coldoutbox.login_issuer'))
        AND subject = (SELECT coldoutbox.ctx_text('coldoutbox.login_subject'))))
  WITH CHECK (
    id = (SELECT coldoutbox.ctx_user_id())
    OR (issuer = (SELECT coldoutbox.ctx_text('coldoutbox.login_issuer'))
        AND subject = (SELECT coldoutbox.ctx_text('coldoutbox.login_subject'))));
--> statement-breakpoint
ALTER TABLE coldoutbox.sessions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.sessions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- A session is found only by its token hash, or by its own user.
CREATE POLICY sessions_select ON coldoutbox.sessions FOR SELECT USING (
  token_hash = (SELECT coldoutbox.ctx_text('coldoutbox.session_token_hash'))
  OR user_id = (SELECT coldoutbox.ctx_user_id())
);
--> statement-breakpoint
CREATE POLICY sessions_insert ON coldoutbox.sessions FOR INSERT WITH CHECK (
  user_id = (SELECT coldoutbox.ctx_user_id())
);
--> statement-breakpoint
CREATE POLICY sessions_update ON coldoutbox.sessions FOR UPDATE
  USING (
    token_hash = (SELECT coldoutbox.ctx_text('coldoutbox.session_token_hash'))
    OR user_id = (SELECT coldoutbox.ctx_user_id()))
  WITH CHECK (
    token_hash = (SELECT coldoutbox.ctx_text('coldoutbox.session_token_hash'))
    OR user_id = (SELECT coldoutbox.ctx_user_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.login_attempts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.login_attempts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- An attempt is found only through the browser cookie that created it. Attempts
-- expired for over an hour hold nothing usable and may be pruned by anyone.
CREATE POLICY login_attempts_own ON coldoutbox.login_attempts FOR ALL
  USING (binding_hash = (SELECT coldoutbox.ctx_text('coldoutbox.login_binding_hash')))
  WITH CHECK (binding_hash = (SELECT coldoutbox.ctx_text('coldoutbox.login_binding_hash')));
--> statement-breakpoint
CREATE POLICY login_attempts_prune_select ON coldoutbox.login_attempts FOR SELECT
  USING (expires_at < now() - interval '1 hour');
--> statement-breakpoint
CREATE POLICY login_attempts_prune_delete ON coldoutbox.login_attempts FOR DELETE
  USING (expires_at < now() - interval '1 hour');
--> statement-breakpoint
ALTER TABLE coldoutbox.workspaces ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.workspaces FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- The context workspace, plus the names of workspaces the user belongs to (for switching).
CREATE POLICY workspaces_select ON coldoutbox.workspaces FOR SELECT USING (
  id = (SELECT coldoutbox.ctx_workspace_id())
  OR EXISTS (
    SELECT 1 FROM coldoutbox.memberships m
     WHERE m.workspace_id = workspaces.id AND m.user_id = (SELECT coldoutbox.ctx_user_id()))
);
--> statement-breakpoint
CREATE POLICY workspaces_insert ON coldoutbox.workspaces FOR INSERT WITH CHECK (
  id = (SELECT coldoutbox.ctx_workspace_id()) AND created_by = (SELECT coldoutbox.ctx_user_id())
);
--> statement-breakpoint
CREATE POLICY workspaces_update ON coldoutbox.workspaces FOR UPDATE
  USING (id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.memberships ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.memberships FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Members of the context workspace, plus the user's own memberships elsewhere.
CREATE POLICY memberships_select ON coldoutbox.memberships FOR SELECT USING (
  workspace_id = (SELECT coldoutbox.ctx_workspace_id())
  OR user_id = (SELECT coldoutbox.ctx_user_id())
);
--> statement-breakpoint
CREATE POLICY memberships_insert ON coldoutbox.memberships FOR INSERT WITH CHECK (
  workspace_id = (SELECT coldoutbox.ctx_workspace_id())
);
--> statement-breakpoint
CREATE POLICY memberships_update ON coldoutbox.memberships FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY memberships_delete ON coldoutbox.memberships FOR DELETE USING (
  workspace_id = (SELECT coldoutbox.ctx_workspace_id())
);
