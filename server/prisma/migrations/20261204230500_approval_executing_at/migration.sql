ALTER TABLE "approval" ADD COLUMN "executing_at" TIMESTAMP(3);

UPDATE "approval"
SET "executing_at" = COALESCE("decided_at", CURRENT_TIMESTAMP)
WHERE "status" = 'executing';
