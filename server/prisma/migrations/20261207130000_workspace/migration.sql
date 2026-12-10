CREATE TABLE "workspace" (
  "id" TEXT NOT NULL,
  "runtime_id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "tier" TEXT NOT NULL DEFAULT 'read',
  "excludes" JSONB NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "deleted_at" TIMESTAMP(3),
  CONSTRAINT "workspace_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "workspace_tier_read" CHECK ("tier" = 'read'),
  CONSTRAINT "workspace_excludes_string_array" CHECK (
    jsonb_typeof("excludes") = 'array'
    AND NOT jsonb_path_exists("excludes", '$[*] ? (@.type() != "string")')
  ),
  CONSTRAINT "workspace_runtime_id_fkey" FOREIGN KEY ("runtime_id")
    REFERENCES "runtime"("id") ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX "workspace_runtime_id_deleted_at_idx" ON "workspace" ("runtime_id", "deleted_at");
CREATE UNIQUE INDEX "workspace_active_runtime_path_key" ON "workspace" ("runtime_id", "path") WHERE "deleted_at" IS NULL;
