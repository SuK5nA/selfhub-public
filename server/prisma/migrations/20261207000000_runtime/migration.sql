CREATE TABLE "runtime" (
    "id" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "capabilities" JSONB NOT NULL,
    "last_seen_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMP(3),

    CONSTRAINT "runtime_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "runtime_capabilities_string_array" CHECK (
        jsonb_typeof("capabilities") = 'array'
        AND NOT jsonb_path_exists("capabilities", '$[*] ? (@.type() != "string")')
    )
);

CREATE UNIQUE INDEX "runtime_token_hash_key" ON "runtime"("token_hash");
CREATE INDEX "runtime_device_id_idx" ON "runtime"("device_id");
CREATE INDEX "runtime_last_seen_at_idx" ON "runtime"("last_seen_at");

ALTER TABLE "runtime" ADD CONSTRAINT "runtime_device_id_fkey"
    FOREIGN KEY ("device_id") REFERENCES "device"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
