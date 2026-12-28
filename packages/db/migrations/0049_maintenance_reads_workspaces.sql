-- Key rotation must miss no workspace, including one without a mailbox. The scheduler context (operator
-- maintenance and the worker's own scheduling) may read the list of workspaces. Backward compatible: one more
-- SELECT policy. Recovery: drop the policy.
CREATE POLICY workspaces_scheduler ON coldoutbox.workspaces FOR SELECT
  USING ((SELECT coldoutbox.ctx_scheduler()));
