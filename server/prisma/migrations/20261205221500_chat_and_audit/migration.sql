CREATE TABLE "chat_thread" (
    "id" TEXT PRIMARY KEY,
    "title" TEXT NOT NULL
);

CREATE TABLE "chat_message" (
    "id" TEXT PRIMARY KEY,
    "thread_id" TEXT NOT NULL,
    "role" TEXT NOT NULL CHECK ("role" IN ('user', 'assistant')),
    "text" TEXT NOT NULL,
    CONSTRAINT "chat_message_thread_id_fkey" FOREIGN KEY ("thread_id") REFERENCES "chat_thread"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "model_usage" (
    "id" TEXT PRIMARY KEY,
    "thread_id" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "input_tokens" INTEGER,
    "output_tokens" INTEGER,
    "duration_ms" INTEGER NOT NULL,
    "cost" DOUBLE PRECISION,
    "failure" TEXT,
    "tools" TEXT[] NOT NULL,
    CONSTRAINT "model_usage_thread_id_fkey" FOREIGN KEY ("thread_id") REFERENCES "chat_thread"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "chat_message_thread_id_id_idx" ON "chat_message"("thread_id", "id");
CREATE INDEX "model_usage_thread_id_id_idx" ON "model_usage"("thread_id", "id");
CREATE INDEX "event_actor_at_seq_idx" ON "event"("actor", "at", "seq");
CREATE INDEX "event_at_seq_idx" ON "event"("at", "seq");
CREATE INDEX "approval_status_expires_at_idx" ON "approval"("status", "expires_at");
