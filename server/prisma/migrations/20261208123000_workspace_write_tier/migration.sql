ALTER TABLE "workspace"
  DROP CONSTRAINT "workspace_tier_read",
  ADD CONSTRAINT "workspace_tier_values" CHECK ("tier" IN ('read', 'write'));
