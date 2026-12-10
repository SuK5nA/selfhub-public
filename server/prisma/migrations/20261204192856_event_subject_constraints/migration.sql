-- 事件主体改为多态：事件流不只记录 item，也能记录 device/user/approval/model_usage。
ALTER TABLE "event" DROP CONSTRAINT "event_subject_id_fkey";

ALTER TABLE "event"
ADD COLUMN "subject_type" TEXT NOT NULL DEFAULT 'item';

CREATE INDEX "event_subject_type_subject_id_idx"
ON "event"("subject_type", "subject_id");

-- 连接器去重：同一来源的外部 ID 只能导入一次。PostgreSQL 唯一索引不把 NULL 视为重复。
CREATE UNIQUE INDEX "item_source_external_id_key"
ON "item"("source", "external_id");

-- 关系去重：同一个 from/to/kind 组合只能存在一条。
CREATE UNIQUE INDEX "relation_from_to_kind_key"
ON "relation"("from_id", "to_id", "kind");

-- 查询永远带 deleted_at IS NULL，全量索引多余，只保留部分索引。
DROP INDEX "item_type_updated_at_idx";
