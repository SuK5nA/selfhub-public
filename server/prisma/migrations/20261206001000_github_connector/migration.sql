CREATE TABLE "connector" (
    "kind" TEXT PRIMARY KEY CHECK ("kind" = 'github'),
    "name" TEXT NOT NULL,
    "owner" TEXT NOT NULL,
    "repo" TEXT NOT NULL,
    "cursor" TIMESTAMP(3),
    "last_sync_at" TIMESTAMP(3),
    "last_error" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE "connector_job" (
    "connector_kind" TEXT PRIMARY KEY,
    "due_at" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL CHECK ("status" IN ('pending', 'running', 'retry', 'disabled')),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "locked_at" TIMESTAMP(3),
    "lease" TEXT,
    "last_error" TEXT,
    CONSTRAINT "connector_job_connector_kind_fkey" FOREIGN KEY ("connector_kind") REFERENCES "connector"("kind") ON DELETE RESTRICT ON UPDATE CASCADE
);
