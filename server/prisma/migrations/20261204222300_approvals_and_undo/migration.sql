CREATE TYPE "approval_status" AS ENUM ('pending', 'approved', 'rejected', 'expired', 'failed');

CREATE TABLE "approval" (
    "id" TEXT NOT NULL,
    "action_name" TEXT NOT NULL,
    "params" JSONB NOT NULL,
    "status" "approval_status" NOT NULL DEFAULT 'pending',
    "requested_by" TEXT NOT NULL,
    "requested_device_id" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "decided_at" TIMESTAMP(3),
    "result" JSONB,
    CONSTRAINT "approval_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "event" ADD COLUMN "undoes_seq" BIGINT;
CREATE UNIQUE INDEX "event_undoes_seq_key" ON "event"("undoes_seq");
ALTER TABLE "event" ADD CONSTRAINT "event_undoes_seq_fkey"
    FOREIGN KEY ("undoes_seq") REFERENCES "event"("seq") ON DELETE RESTRICT ON UPDATE RESTRICT;
