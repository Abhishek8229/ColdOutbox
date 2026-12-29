-- The last-owner guard counts owners under row security, so it can only see the
-- workspace whose context the transaction carries at commit. If that context
-- was changed or cleared after an owner was demoted or removed, the count saw
-- nothing and the guard passed. It now refuses instead: a transaction that
-- changes an owner's membership must still carry that workspace's context when
-- it commits. Replaces the function from 0004; the trigger is unchanged.
CREATE OR REPLACE FUNCTION coldoutbox.memberships_keep_owner() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF OLD.role <> 'owner' THEN
    RETURN NULL;
  END IF;
  IF coldoutbox.ctx_workspace_id() IS DISTINCT FROM OLD.workspace_id THEN
    RAISE EXCEPTION 'An owner membership changed without its workspace context; the change is refused.'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'memberships_keep_owner';
  END IF;
  IF EXISTS (SELECT 1 FROM coldoutbox.memberships m WHERE m.workspace_id = OLD.workspace_id)
     AND NOT EXISTS (
       SELECT 1 FROM coldoutbox.memberships m WHERE m.workspace_id = OLD.workspace_id AND m.role = 'owner')
  THEN
    RAISE EXCEPTION 'A workspace must keep at least one owner.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'memberships_keep_owner';
  END IF;
  RETURN NULL;
END
$$;
