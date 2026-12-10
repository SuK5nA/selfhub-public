import type { FastifyInstance } from 'fastify';
import {
  taskCreateSchema, taskListParamsSchema, taskPayloadSchema, taskUpdateSchema, taskVersionSchema,
  type Task,
} from '@selfhub/shared';
import { requireAccess } from './auth.js';
import { appendEvent } from './db/events.js';
import { createItemAndEvent, SELF_OWNER_ID, softDeleteItemAndEvent } from './db/items.js';
import { Prisma, type Event, type Item, type PrismaClient } from './generated/prisma/client.js';
import { ulid } from './lib/ulid.js';
import { ActionError, CommittedActionConflict, defineAction, defineModule, type ActionContext } from './registry.js';
import { databaseUnavailable, rejectRequest } from './review.js';

const active = { type: 'task', ownerId: SELF_OWNER_ID, deletedAt: null };
const local = { mode: 'cloud', effects: 'local' } as const;
const changes = ['task.updated', 'task.completed', 'task.reopened'] as const;
export const taskModule = defineModule({
  type: 'task', schema: taskPayloadSchema, views: ['list'],
  triggers: ['task.created', ...changes, 'task.deleted', 'task.undone'],
});

function serialize(task: Item): Task {
  return { ...taskPayloadSchema.parse(task.payload), id: task.id, title: task.title, version: task.version };
}

async function listTasks(db: Pick<Prisma.TransactionClient, 'item'>, before?: string) {
  const items = await db.item.findMany({
    where: { ...active, ...(before && { id: { lt: before } }) },
    orderBy: { id: 'desc' }, take: 51,
  });
  const tasks = items.slice(0, 50).map(serialize);
  return { tasks, next_before: items.length > 50 ? tasks[49]!.id : null };
}

const versionConflict = () => new ActionError(409, 'version_conflict', '任务版本已变化，请刷新');
const missingTask = () => new ActionError(404, 'task_not_found', '任务不存在');

function versionFrom(event: Readonly<Event>) {
  if (event.subjectType !== 'item' || !event.payload || typeof event.payload !== 'object'
    || Array.isArray(event.payload) || typeof event.payload.version !== 'number') return;
  return event.payload.version;
}

async function undoTask(event: Readonly<Event>, { tx }: ActionContext) {
  const version = versionFrom(event);
  if (version === undefined) return false;
  const where = { ...active, id: event.subjectId, version };
  let data: Prisma.ItemUpdateManyMutationInput;
  if (event.kind === 'task.created') data = { deletedAt: new Date() };
  else if (event.kind === 'task.deleted') {
    data = { deletedAt: null };
    return (await tx.item.updateMany({
      where: { ...where, deletedAt: { not: null } }, data: { ...data, version: { increment: 1 } },
    })).count === 1;
  } else {
    const before = event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)
      ? event.payload.before : undefined;
    if (!before || typeof before !== 'object' || Array.isArray(before) || typeof before.title !== 'string') return false;
    const payload = taskPayloadSchema.safeParse(before.payload);
    if (!payload.success) return false;
    data = { title: before.title, payload: payload.data };
  }
  return (await tx.item.updateMany({ where, data: { ...data, version: { increment: 1 } } })).count === 1;
}

type TaskChange = Partial<Omit<Task, 'id' | 'version'>>;
async function changeTask(
  id: string, version: number, patch: TaskChange, kind: typeof changes[number],
  { tx, actor, deviceId }: ActionContext,
) {
  const where = { ...active, id };
  let current = await tx.item.findFirst({ where });
  if (!current) throw missingTask();
  const applyPatch = (item: Item) => {
    const { title = item.title, ...fields } = patch;
    const before = taskPayloadSchema.parse(item.payload);
    return { title, payload: { ...before, ...fields }, before: { title: item.title, payload: before } };
  };
  if (current.version === version) {
    const value = applyPatch(current);
    const result = await tx.item.updateMany({
      where: { ...where, version },
      data: { title: value.title, payload: value.payload, version: { increment: 1 } },
    });
    if (result.count) {
      const event = await appendEvent(tx, {
        actor, kind, subjectId: id, payload: { before: value.before, version: version + 1, byDeviceId: deviceId },
      });
      return { id, version: version + 1, seq: event.seq.toString() };
    }
    current = await tx.item.findFirst({ where });
    if (!current) throw missingTask();
  }
  if (current.version <= version) throw versionConflict();
  const value = applyPatch(current);
  const { item, event } = await createItemAndEvent(tx, {
    type: 'task', id: ulid(), title: value.title + '（冲突副本）', payload: value.payload, actor, byDeviceId: deviceId,
  });
  return new CommittedActionConflict('version_conflict', '任务已有较新版本，本次修改已保存为冲突副本', {
    conflict_copy: { id: item.id, version: item.version, seq: event.seq.toString() },
  });
}

export const taskActions = [
  defineAction({
    ...local, name: 'task.create', tier: 'write', description: '创建一条待办任务',
    params: taskCreateSchema,
    async run({ title, due = null, priority = 2, project_id = null }, { tx, actor, deviceId }) {
      const { item, event } = await createItemAndEvent(tx, {
        id: ulid(), type: 'task', title, payload: { status: 'todo', due, priority, project_id }, actor, byDeviceId: deviceId,
      });
      return { id: item.id, version: item.version, seq: event.seq.toString() };
    },
    undo: { eventKind: 'task.created', run: undoTask },
  }),
  defineAction({
    ...local, name: 'task.update', tier: 'write', description: '用任务 ID 和当前版本修改任务字段',
    params: taskUpdateSchema,
    validate({ id, base_version, ...patch }) {
      return Object.keys(patch).length ? [] : [{ code: 'custom', path: [], message: '至少填写一个要修改的字段' }];
    },
    run: ({ id, base_version, ...patch }, ctx) => changeTask(id, base_version, patch, 'task.updated', ctx),
    undo: { eventKind: 'task.updated', run: undoTask },
  }),
  defineAction({
    ...local, name: 'task.complete', tier: 'write', description: '按任务当前版本标记完成',
    params: taskVersionSchema,
    run: ({ id, base_version }, ctx) => changeTask(id, base_version, { status: 'done' }, 'task.completed', ctx),
    undo: { eventKind: 'task.completed', run: undoTask },
  }),
  defineAction({
    ...local, name: 'task.reopen', tier: 'write', description: '按任务当前版本重新打开已完成任务',
    params: taskVersionSchema,
    run: ({ id, base_version }, ctx) => changeTask(id, base_version, { status: 'todo' }, 'task.reopened', ctx),
    undo: { eventKind: 'task.reopened', run: undoTask },
  }),
  defineAction({
    ...local, name: 'task.delete', tier: 'destructive', description: '申请软删除指定版本的任务，需要人工审批',
    params: taskVersionSchema,
    async run(input: ReturnType<typeof taskVersionSchema.parse>, { tx, actor, deviceId }: ActionContext) {
      const { id, base_version } = input;
      try {
        const { item, event } = await softDeleteItemAndEvent(
          tx, { ...active, id, version: base_version }, actor, deviceId,
        );
        return { id, version: item.version, seq: event.seq.toString() };
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2025') throw error;
        if (!await tx.item.findFirst({ where: { ...active, id }, select: { id: true } })) throw missingTask();
        throw versionConflict();
      }
    },
    undo: { eventKind: 'task.deleted', run: undoTask },
  }),
  defineAction({
    ...local, name: 'task.list', tier: 'read', description: '列出任务及其版本，必要时用 next_before 翻页',
    params: taskListParamsSchema,
    run: ({ before }: ReturnType<typeof taskListParamsSchema.parse>, { tx }: ActionContext) => listTasks(tx, before),
  }),
];

export function registerTaskRoutes(app: FastifyInstance, db: PrismaClient) {
  app.get('/api/tasks', { preHandler: requireAccess }, async (request, reply) => {
    const query = taskListParamsSchema.safeParse(request.query);
    if (!query.success) return rejectRequest(reply, 400, 'validation_failed', '任务游标无效', query.error.issues);
    try {
      return { ok: true, data: await listTasks(db, query.data.before) };
    } catch (error) {
      if (databaseUnavailable(error)) return rejectRequest(reply, 503, 'database_unavailable', '数据库暂不可用');
      throw error;
    }
  });
}
