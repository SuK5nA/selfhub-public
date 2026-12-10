import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  noteAppendInputSchema, noteIdSchema, noteListQuerySchema, notePayloadSchema, noteRemoveInputSchema,
  noteStoredPayloadSchema, noteUpdateInputSchema, noteUpdateUndoSchema, noteVersionInputSchema,
  type NoteBlock, type NotePatch, type NoteVersionInput,
} from '@selfhub/shared';
import { requireAccess } from './auth.js';
import { appendEvent } from './db/events.js';
import { createItemAndEvent, SELF_OWNER_ID, softDeleteItemAndEvent } from './db/items.js';
import { Prisma, type Event, type PrismaClient } from './generated/prisma/client.js';
import { ulid } from './lib/ulid.js';
import { ActionError, CommittedActionConflict, defineAction, defineModule, type ActionContext, type ActionIssue } from './registry.js';
import { databaseUnavailable, rejectRequest } from './review.js';

export const noteModule = defineModule({
  type: 'note',
  schema: noteStoredPayloadSchema,
  views: ['list', 'detail'],
  triggers: [
    'note.created', 'note.updated', 'note.appended', 'note.removed',
    'note.archived', 'note.unarchived', 'note.deleted', 'note.undone',
  ],
});

const activeNote = { ownerId: SELF_OWNER_ID, type: noteModule.type, deletedAt: null };
const noteSummarySelect = { id: true, title: true, version: true, updatedAt: true, payload: true } as const;

function checkBlockIds(blocks: NoteBlock[] = []): ActionIssue[] {
  const seen = new Set<string>();
  const issues: ActionIssue[] = [];
  for (const [index, { block_id }] of blocks.entries()) {
    if (seen.has(block_id)) {
      issues.push({ code: 'custom', path: ['blocks', index, 'block_id'], message: '块 ID 重复' });
    }
    seen.add(block_id);
  }
  return issues;
}

function versionConflict() {
  return new ActionError(409, 'version_conflict', '笔记已被修改，请读取最新版本后重试');
}

function noteNotFound() {
  return new ActionError(404, 'note_not_found', '笔记不存在');
}

function invalidStoredNote() {
  return new ActionError(409, 'note_payload_conflict', '笔记内容格式异常');
}

function readPayload(payload: Prisma.JsonValue) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw invalidStoredNote();
  return payload;
}

function readBlocks(payload: Prisma.JsonObject) {
  const result = notePayloadSchema.shape.blocks.safeParse(payload.blocks);
  if (!result.success) throw invalidStoredNote();
  return result.data;
}

function readArchiveTime(payload: Prisma.JsonObject) {
  const result = noteStoredPayloadSchema.shape.archived_at.safeParse(payload.archived_at);
  if (!result.success) throw invalidStoredNote();
  return result.data ?? null;
}

function patchPayload(stored: Prisma.JsonObject, patch: NotePatch, title: string) {
  const payload = { ...stored, ...patch, title };
  if (patch.archived_at === null) delete payload.archived_at;
  return payload;
}

async function changeNote(
  input: NoteVersionInput,
  { tx, actor, deviceId }: ActionContext,
  kind: string,
  change: (current: { blocks: NoteBlock[]; archived_at: string | null }) => NotePatch,
) {
  const target = { ...activeNote, id: input.id };
  const current = await tx.item.findFirst({ where: target });
  if (!current) throw noteNotFound();
  if (current.version !== input.base_version) throw versionConflict();

  const stored = readPayload(current.payload);
  const blocks = readBlocks(stored);
  const archivedAt = readArchiveTime(stored);
  const patch = change({ blocks, archived_at: archivedAt });
  const before = {
    ...(patch.title !== undefined && { title: current.title }),
    ...(patch.blocks !== undefined && { blocks }),
    ...(patch.archived_at !== undefined && { archived_at: archivedAt }),
  };
  const title = patch.title ?? current.title;
  const result = await tx.item.updateMany({
    where: { ...target, version: input.base_version },
    data: { title, payload: patchPayload(stored, patch, title), version: { increment: 1 } },
  });
  if (!result.count) throw versionConflict();
  const version = input.base_version + 1;
  const event = await appendEvent(tx, {
    actor, kind, subjectId: input.id,
    payload: { item_id: input.id, version, before, byDeviceId: deviceId },
  });
  return { id: input.id, version, seq: event.seq.toString() };
}

async function undoNoteChange(event: Readonly<Event>, { tx }: ActionContext) {
  const history = noteUpdateUndoSchema.safeParse(event.payload);
  if (event.subjectType !== 'item' || !history.success) return false;
  const { version, before } = history.data;
  if (!Object.keys(before).length) return false;
  const where = { ...activeNote, id: event.subjectId, version };
  const current = await tx.item.findFirst({ where });
  if (!current) return false;
  const stored = current.payload;
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return false;
  const title = before.title ?? current.title;
  const result = await tx.item.updateMany({
    where,
    data: { title, payload: patchPayload(stored, before, title), version: { increment: 1 } },
  });
  return result.count === 1;
}

const noteCreateAction = defineAction({
  name: 'note.create',
  description: '创建一条纯文本块笔记',
  params: notePayloadSchema,
  mode: 'cloud',
  tier: 'write',
  effects: 'local',
  validate: (input) => checkBlockIds(input.blocks),
  async run(input, { tx, actor, deviceId }) {
    const { item, event } = await createItemAndEvent(tx, {
      id: ulid(), type: noteModule.type, title: input.title, payload: input, actor, byDeviceId: deviceId,
    });
    return { id: item.id, version: item.version, seq: event.seq.toString() };
  },
  undo: {
    eventKind: 'note.created',
    async run(event, { tx }) {
      if (event.subjectType !== 'item' || !event.payload || typeof event.payload !== 'object'
        || Array.isArray(event.payload)) return false;
      const version = noteVersionInputSchema.shape.base_version.safeParse(event.payload.version);
      if (!version.success) return false;
      const result = await tx.item.updateMany({
        where: { ...activeNote, id: event.subjectId, version: version.data },
        data: { deletedAt: new Date(), version: { increment: 1 } },
      });
      return result.count === 1;
    },
  },
});

const noteUpdateAction = defineAction({
  name: 'note.update',
  description: '按版本更新笔记标题或纯文本块',
  params: noteUpdateInputSchema,
  mode: 'cloud',
  tier: 'write',
  effects: 'local',
  validate(input) {
    if (input.title === undefined && input.blocks === undefined) {
      return [{ code: 'custom', path: [], message: '至少填写标题或块数组' }];
    }
    return checkBlockIds(input.blocks);
  },
  async run({ id, base_version, ...patch }, ctx) {
    try {
      return await changeNote({ id, base_version }, ctx, 'note.updated', () => patch);
    } catch (error) {
      if (!(error instanceof ActionError) || error.code !== 'version_conflict') throw error;
      const current = await ctx.tx.item.findFirst({ where: { ...activeNote, id } });
      if (!current) throw noteNotFound();
      if (current.version <= base_version) throw error;

      const title = (patch.title ?? current.title) + '（冲突副本-' + new Date().toISOString() + '）';
      const blocks = (patch.blocks ?? readBlocks(readPayload(current.payload)))
        .map((block) => ({ ...block, block_id: ulid() }));
      const { item, event } = await createItemAndEvent(ctx.tx, {
        id: ulid(), type: noteModule.type, title, payload: { title, blocks }, tags: current.tags,
        actor: ctx.actor, byDeviceId: ctx.deviceId,
      });
      return new CommittedActionConflict('version_conflict', '笔记已有较新版本，本次编辑已保存为冲突副本', {
        conflict_copy: { id: item.id, version: item.version, seq: event.seq.toString() },
      });
    }
  },
  undo: { eventKind: 'note.updated', run: undoNoteChange },
});

const noteAppendAction = defineAction({
  name: 'note.append',
  description: '按版本在笔记末尾追加至少一个纯文本块',
  params: noteAppendInputSchema,
  mode: 'cloud',
  tier: 'write',
  effects: 'local',
  validate: (input) => checkBlockIds(input.blocks),
  run(input, ctx) {
    return changeNote(input, ctx, 'note.appended', ({ blocks }) => {
      const existingIds = new Set(blocks.map(({ block_id }) => block_id));
      if (input.blocks.some(({ block_id }) => existingIds.has(block_id))) {
        throw new ActionError(409, 'block_id_conflict', '笔记已存在相同 ID 的块');
      }
      return { blocks: [...blocks, ...input.blocks] };
    });
  },
  undo: { eventKind: 'note.appended', run: undoNoteChange },
});

const noteRemoveAction = defineAction({
  name: 'note.remove',
  description: '按版本和块 ID 移除笔记中的一个块',
  params: noteRemoveInputSchema,
  mode: 'cloud',
  tier: 'write',
  effects: 'local',
  run(input, ctx) {
    return changeNote(input, ctx, 'note.removed', ({ blocks }) => {
      const remaining = blocks.filter(({ block_id }) => block_id !== input.block_id);
      if (remaining.length === blocks.length) throw new ActionError(404, 'block_not_found', '笔记块不存在');
      return { blocks: remaining };
    });
  },
  undo: { eventKind: 'note.removed', run: undoNoteChange },
});

const noteArchiveAction = defineAction({
  name: 'note.archive',
  description: '按版本归档笔记',
  params: noteVersionInputSchema,
  mode: 'cloud',
  tier: 'write',
  effects: 'local',
  run(input, ctx) {
    return changeNote(input, ctx, 'note.archived', ({ archived_at }) => {
      if (archived_at !== null) throw new ActionError(409, 'note_already_archived', '笔记已经归档');
      return { archived_at: new Date().toISOString() };
    });
  },
  undo: { eventKind: 'note.archived', run: undoNoteChange },
});

const noteUnarchiveAction = defineAction({
  name: 'note.unarchive',
  description: '按版本取消笔记归档',
  params: noteVersionInputSchema,
  mode: 'cloud',
  tier: 'write',
  effects: 'local',
  run(input, ctx) {
    return changeNote(input, ctx, 'note.unarchived', ({ archived_at }) => {
      if (archived_at === null) throw new ActionError(409, 'note_not_archived', '笔记尚未归档');
      return { archived_at: null };
    });
  },
  undo: { eventKind: 'note.unarchived', run: undoNoteChange },
});

const noteDeleteAction = defineAction({
  name: 'note.delete',
  description: '按版本软删除整条笔记，需人工审批，可撤销',
  params: noteVersionInputSchema,
  mode: 'cloud',
  tier: 'destructive',
  effects: 'local',
  async run({ id, base_version }, { tx, actor, deviceId }) {
    const { item, event } = await softDeleteItemAndEvent(tx, { ...activeNote, id, version: base_version }, actor, deviceId);
    return { id: item.id, version: item.version, seq: event.seq.toString() };
  },
  undo: {
    eventKind: 'note.deleted',
    async run(event, { tx }) {
      if (event.subjectType !== 'item' || !event.payload || typeof event.payload !== 'object'
        || Array.isArray(event.payload)) return false;
      const version = noteVersionInputSchema.shape.base_version.safeParse(event.payload.version);
      if (!version.success) return false;
      const result = await tx.item.updateMany({
        where: { ...activeNote, id: event.subjectId, version: version.data, deletedAt: { not: null } },
        data: { deletedAt: null, version: { increment: 1 } },
      });
      return result.count === 1;
    },
  },
});

export const noteActions = [
  noteCreateAction, noteUpdateAction, noteAppendAction, noteRemoveAction, noteArchiveAction, noteUnarchiveAction, noteDeleteAction,
  defineAction({
    name: 'note.read', description: '读取指定笔记的标题、版本与正文。', params: noteIdSchema,
    mode: 'cloud', tier: 'read', effects: 'local',
    async run({ id }, { tx }) {
      const note = await tx.item.findFirst({ where: { ...activeNote, id }, select: noteSummarySelect });
      if (!note) throw noteNotFound();
      return { ...noteSummary(note), blocks: readBlocks(readPayload(note.payload)).slice(0, 30)
        .map((block) => ({ ...block, text: block.text.slice(0, 500) })) };
    },
  }),
];

type NoteRow = Prisma.ItemGetPayload<{ select: typeof noteSummarySelect }>;

function noteSummary(note: NoteRow) {
  return {
    id: note.id,
    title: note.title,
    version: note.version,
    updated_at: note.updatedAt.toISOString(),
    archived_at: readArchiveTime(readPayload(note.payload)),
  };
}

function nextNoteCursor(rows: NoteRow[], limit: number) {
  const last = rows[limit - 1];
  return rows.length > limit && last ? `${last.updatedAt.toISOString()},${last.id}` : null;
}

type SearchRow = NoteRow & { matchedText: string; matchPosition: number; matchLength: number };

export function searchNotes(db: PrismaClient, q: string, limit: number, cursor?: [string, string]) {
  // Treat LIKE wildcards and the escape character as ordinary search text.
  const pattern = '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
  const beforeCursor = cursor
    ? Prisma.sql`AND (i.updated_at, i.id) < (${cursor[0]}::timestamp, ${cursor[1]})`
    : Prisma.empty;
  return db.$queryRaw<SearchRow[]>`
    SELECT i.id, i.title, i.version, i.updated_at AS "updatedAt", i.payload,
           matched.text AS "matchedText",
           strpos(lower(matched.text), lower(${q})) AS "matchPosition",
           char_length(${q}::text) AS "matchLength"
    FROM item AS i
    CROSS JOIN LATERAL (
      SELECT CASE WHEN i.title ILIKE ${pattern} THEN i.title ELSE (
        SELECT block.value->>'text'
        FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(i.payload->'blocks') = 'array'
            THEN i.payload->'blocks' ELSE '[]'::jsonb END
        ) WITH ORDINALITY AS block(value, position)
        WHERE block.value->>'type' = 'text'
          AND jsonb_typeof(block.value->'text') = 'string'
          AND block.value->>'text' ILIKE ${pattern}
        ORDER BY block.position
        LIMIT 1
      ) END AS text
    ) AS matched
    WHERE i.owner_id = ${activeNote.ownerId} AND i.type = ${activeNote.type} AND i.deleted_at IS NULL
      ${beforeCursor}
      AND matched.text IS NOT NULL
    ORDER BY i.updated_at DESC, i.id DESC
    LIMIT ${limit}
  `;
}

function noteSnippet({ matchedText, matchPosition, matchLength }: SearchRow) {
  const contextLength = 40;
  const characters = Array.from(matchedText);
  const matchStart = Math.max(0, matchPosition - 1);
  const start = Math.max(0, matchStart - contextLength);
  const end = Math.min(characters.length, matchStart + matchLength + contextLength);
  return (start > 0 ? '…' : '') + characters.slice(start, end).join('') + (end < characters.length ? '…' : '');
}

function noteQueryFailure(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  if (error instanceof ActionError) return rejectRequest(reply, error.status, error.code, error.message);
  if (databaseUnavailable(error)) return rejectRequest(reply, 503, 'database_unavailable', '数据库暂不可用');
  request.log.error({ errorName: error instanceof Error ? error.name : 'UnknownError' }, '笔记查询失败');
  return rejectRequest(reply, 500, 'internal_error', '笔记查询失败');
}

export function registerNoteRoutes(app: FastifyInstance, db: PrismaClient) {
  const routeOptions = { preHandler: requireAccess, errorHandler: noteQueryFailure };
  app.get('/api/notes', routeOptions, async (request, reply) => {
    const query = noteListQuerySchema.safeParse(request.query);
    if (!query.success) return rejectRequest(reply, 400, 'validation_failed', '查询参数校验失败', query.error.issues);
    const { cursor, limit, q } = query.data;
    if (q) {
      const rows = await searchNotes(db, q, limit + 1, cursor);
      const notes = rows.slice(0, limit).map((row) => ({ ...noteSummary(row), snippet: noteSnippet(row) }));
      return { ok: true, data: { notes, next_cursor: nextNoteCursor(rows, limit) } };
    }
    const where: Prisma.ItemWhereInput = { ...activeNote };
    if (cursor) {
      const [updatedAt, id] = cursor;
      const time = new Date(updatedAt);
      where.OR = [{ updatedAt: { lt: time } }, { updatedAt: time, id: { lt: id } }];
    }
    const rows = await db.item.findMany({
      where, select: noteSummarySelect, take: limit + 1,
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
    });
    return { ok: true, data: { notes: rows.slice(0, limit).map(noteSummary), next_cursor: nextNoteCursor(rows, limit) } };
  });

  app.get('/api/notes/:id', routeOptions, async (request, reply) => {
    const params = noteIdSchema.safeParse(request.params);
    if (!params.success) return rejectRequest(reply, 400, 'validation_failed', '笔记 ID 校验失败', params.error.issues);
    const note = await db.item.findFirst({
      where: { ...activeNote, id: params.data.id }, select: { ...noteSummarySelect, createdAt: true },
    });
    if (!note) throw noteNotFound();
    return {
      ok: true,
      data: { ...noteSummary(note), created_at: note.createdAt.toISOString(), blocks: readBlocks(readPayload(note.payload)) },
    };
  });
}
