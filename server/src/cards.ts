import type { FastifyInstance } from 'fastify';
import {
  cardCreateSchema,
  cardListInputSchema,
  cardListResponseSchema,
  cardPayloadSchema,
  cardSchema,
  cardTemplateCreateSchema,
  cardTemplateListInputSchema,
  cardTemplateListResponseSchema,
  cardTemplatePayloadSchema,
  cardTemplateSchema,
  cardTemplateUpdateSchema,
  cardTemplateVersionSchema,
  cardUpdateSchema,
  cardVersionSchema,
  type CardBlock,
  type CardItem,
  type CardTemplateItem,
} from '@selfhub/shared';
import { requireAccess } from './auth.js';
import { appendEvent } from './db/events.js';
import { createItemAndEvent, SELF_OWNER_ID, softDeleteItemAndEvent } from './db/items.js';
import { Prisma, type Event, type Item, type PrismaClient } from './generated/prisma/client.js';
import { ulid } from './lib/ulid.js';
import { ActionError, defineAction, defineModule, type ActionContext, type ActionIssue } from './registry.js';
import { databaseUnavailable, rejectRequest } from './review.js';

const local = { mode: 'cloud', effects: 'local' } as const;

export const cardModule = defineModule({
  type: 'card',
  schema: cardPayloadSchema,
  views: ['list', 'grid'],
  triggers: ['card.created', 'card.updated', 'card.deleted', 'card.undone'],
});

export const cardTemplateModule = defineModule({
  type: 'card_template',
  schema: cardTemplatePayloadSchema,
  views: ['list'],
  triggers: ['card_template.created', 'card_template.updated', 'card_template.deleted', 'card_template.undone'],
});

function validateCardBlocks(blocks: readonly CardBlock[] | undefined): ActionIssue[] {
  if (!blocks) return [];
  const issues: ActionIssue[] = [];
  blocks.forEach((block, bIdx) => {
    if (block.type !== 'button_group') return;
    block.buttons.forEach((btn, kIdx) => {
      if (btn.kind === 'nav' && btn.url) {
        try {
          const parsed = new URL(btn.url);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            issues.push({
              code: 'custom',
              path: ['blocks', bIdx, 'buttons', kIdx, 'url'],
              message: '外部链接仅支持 http:// 或 https://',
            });
          }
        } catch {
          issues.push({
            code: 'custom',
            path: ['blocks', bIdx, 'buttons', kIdx, 'url'],
            message: '外部链接 URL 格式无效',
          });
        }
      }
    });
  });
  return issues;
}

function serializeCard(item: Item): CardItem {
  return cardSchema.parse({
    id: item.id,
    title: item.title,
    ...cardPayloadSchema.parse(item.payload),
    version: item.version,
    created_at: item.createdAt.toISOString(),
    updated_at: item.updatedAt.toISOString(),
  });
}

function serializeTemplate(item: Item): CardTemplateItem {
  return cardTemplateSchema.parse({
    id: item.id,
    name: item.title,
    ...cardTemplatePayloadSchema.parse(item.payload),
    version: item.version,
    created_at: item.createdAt.toISOString(),
    updated_at: item.updatedAt.toISOString(),
  });
}

function eventState(event: Readonly<Event>) {
  if (event.subjectType !== 'item' || !event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) {
    return undefined;
  }
  const { version, before } = event.payload as { version?: unknown; before?: unknown };
  if (typeof version !== 'number') return undefined;
  return { version, before };
}

async function undoItemChange(
  type: 'card' | 'card_template',
  parsePayload: (raw: unknown) => Prisma.InputJsonValue,
  event: Readonly<Event>,
  { tx }: ActionContext,
) {
  const state = eventState(event);
  if (!state) return false;
  const active = { type, ownerId: SELF_OWNER_ID, id: event.subjectId, version: state.version };
  if (event.kind === `${type}.created`) {
    return (await tx.item.updateMany({
      where: { ...active, deletedAt: null },
      data: { deletedAt: new Date(), version: { increment: 1 } },
    })).count === 1;
  }
  if (event.kind === `${type}.deleted`) {
    return (await tx.item.updateMany({
      where: { ...active, deletedAt: { not: null } },
      data: { deletedAt: null, version: { increment: 1 } },
    })).count === 1;
  }
  if (event.kind === `${type}.updated`) {
    const before = state.before;
    if (!before || typeof before !== 'object' || Array.isArray(before)) return false;
    const { title, payload } = before as { title?: unknown; payload?: unknown };
    if (typeof title !== 'string') return false;
    let validPayload: Prisma.InputJsonValue;
    try {
      validPayload = parsePayload(payload);
    } catch {
      return false;
    }
    return (await tx.item.updateMany({
      where: { ...active, deletedAt: null },
      data: { title, payload: validPayload, version: { increment: 1 } },
    })).count === 1;
  }
  return false;
}

async function updateItemWithVersion<T extends Record<string, unknown>>(
  options: {
    type: 'card' | 'card_template';
    id: string;
    baseVersion: number;
    nextTitle?: string;
    patchFields: Partial<T>;
    parsePayload: (raw: unknown) => T;
    notFoundCode: string;
    notFoundMessage: string;
  },
  { tx, actor, deviceId }: ActionContext,
) {
  const where = { type: options.type, ownerId: SELF_OWNER_ID, deletedAt: null, id: options.id };
  const current = await tx.item.findFirst({ where });
  if (!current) throw new ActionError(404, options.notFoundCode, options.notFoundMessage);
  if (current.version !== options.baseVersion) {
    throw new ActionError(409, 'version_conflict', '版本已变化，请刷新后重试');
  }
  const beforePayload = options.parsePayload(current.payload);
  const nextPayload = options.parsePayload({ ...beforePayload, ...options.patchFields });
  const nextTitle = options.nextTitle ?? current.title;
  const updated = await tx.item.updateMany({
    where: { ...where, version: options.baseVersion },
    data: { title: nextTitle, payload: nextPayload as Prisma.InputJsonValue, version: { increment: 1 } },
  });
  if (updated.count !== 1) throw new ActionError(409, 'version_conflict', '版本已变化，请刷新后重试');
  const nextVersion = options.baseVersion + 1;
  const event = await appendEvent(tx, {
    actor,
    kind: `${options.type}.updated`,
    subjectId: options.id,
    payload: {
      version: nextVersion,
      before: { title: current.title, payload: beforePayload as Prisma.InputJsonValue },
      byDeviceId: deviceId,
    },
  });
  return { id: options.id, version: nextVersion, seq: event.seq.toString() };
}

async function deleteItemWithVersion(
  options: {
    type: 'card' | 'card_template';
    id: string;
    baseVersion: number;
    notFoundCode: string;
    notFoundMessage: string;
  },
  { tx, actor, deviceId }: ActionContext,
) {
  const where = { type: options.type, ownerId: SELF_OWNER_ID, deletedAt: null, id: options.id };
  try {
    const { item, event } = await softDeleteItemAndEvent(tx, { ...where, version: options.baseVersion }, actor, deviceId);
    return { id: options.id, version: item.version, seq: event.seq.toString() };
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2025') throw error;
    if (!await tx.item.findFirst({ where, select: { id: true } })) {
      throw new ActionError(404, options.notFoundCode, options.notFoundMessage);
    }
    throw new ActionError(409, 'version_conflict', '版本已变化，请刷新后重试');
  }
}

export const cardActions = [
  defineAction({
    ...local,
    name: 'card.list',
    tier: 'read',
    description: '列出所有自定义声明式卡片',
    params: cardListInputSchema,
    async run(_input, { tx }) {
      const rows = await tx.item.findMany({
        where: { type: 'card', ownerId: SELF_OWNER_ID, deletedAt: null },
        orderBy: { id: 'desc' },
        take: 100,
      });
      return { cards: rows.map(serializeCard) };
    },
  }),
  defineAction({
    ...local,
    name: 'card.create',
    tier: 'write',
    description: '创建一张声明式积木卡片（支持 10 种安全积木、自定义尺寸与跨页面投放）',
    params: cardCreateSchema,
    validate: (input) => validateCardBlocks(input.blocks),
    async run(input, { tx, actor, deviceId }) {
      const pages = [...new Set(input.pages)];
      const size = input.size ?? (input.w2 ? '2x1' : '1x1');
      const w2 = size.startsWith('2x') || size.startsWith('4x');
      const payload = cardPayloadSchema.parse({
        tone: input.tone,
        w2,
        size,
        density: input.density,
        pages,
        float: input.float,
        tpl: input.tpl,
        blocks: input.blocks,
      });
      const { item, event } = await createItemAndEvent(tx, {
        id: ulid(),
        type: 'card',
        title: input.title,
        payload,
        actor,
        byDeviceId: deviceId,
      });
      return { id: item.id, version: item.version, seq: event.seq.toString(), card: serializeCard(item) };
    },
    undo: {
      eventKind: 'card.created',
      run: (event, ctx) => undoItemChange('card', (raw) => cardPayloadSchema.parse(raw), event, ctx),
    },
  }),
  defineAction({
    ...local,
    name: 'card.update',
    tier: 'write',
    description: '更新声明式卡片的标题、色调、尺寸、紧凑度、投放页面或积木内容',
    params: cardUpdateSchema,
    validate({ id: _id, base_version: _bv, blocks, ...rest }) {
      if (blocks === undefined && Object.keys(rest).length === 0) {
        return [{ code: 'custom', path: [], message: '至少提供一个要修改的卡片字段' }];
      }
      return validateCardBlocks(blocks);
    },
    run({ id, base_version, title, pages, ...fields }, ctx) {
      const synced = fields.size !== undefined
        ? { ...fields, w2: fields.size.startsWith('2x') || fields.size.startsWith('4x') }
        : fields.w2 !== undefined
          ? { ...fields, size: (fields.w2 ? '2x1' : '1x1') as '2x1' | '1x1' }
          : fields;
      const patchFields = {
        ...synced,
        ...(pages !== undefined && { pages: [...new Set(pages)] }),
      };
      return updateItemWithVersion({
        type: 'card',
        id,
        baseVersion: base_version,
        nextTitle: title,
        patchFields,
        parsePayload: (raw) => cardPayloadSchema.parse(raw),
        notFoundCode: 'card_not_found',
        notFoundMessage: '卡片不存在',
      }, ctx);
    },
    undo: {
      eventKind: 'card.updated',
      run: (event, ctx) => undoItemChange('card', (raw) => cardPayloadSchema.parse(raw), event, ctx),
    },
  }),
  defineAction({
    ...local,
    name: 'card.delete',
    tier: 'destructive',
    description: '软删除声明式卡片（AI 调用需人工审批，可撤销）',
    params: cardVersionSchema,
    run: ({ id, base_version }, ctx) => deleteItemWithVersion({
      type: 'card',
      id,
      baseVersion: base_version,
      notFoundCode: 'card_not_found',
      notFoundMessage: '卡片不存在',
    }, ctx),
    undo: {
      eventKind: 'card.deleted',
      run: (event, ctx) => undoItemChange('card', (raw) => cardPayloadSchema.parse(raw), event, ctx),
    },
  }),
];

export const cardTemplateActions = [
  defineAction({
    ...local,
    name: 'card_template.list',
    tier: 'read',
    description: '列出所有卡片组合模板',
    params: cardTemplateListInputSchema,
    async run(_input, { tx }) {
      const rows = await tx.item.findMany({
        where: { type: 'card_template', ownerId: SELF_OWNER_ID, deletedAt: null },
        orderBy: { id: 'desc' },
        take: 100,
      });
      return { templates: rows.map(serializeTemplate) };
    },
  }),
  defineAction({
    ...local,
    name: 'card_template.create',
    tier: 'write',
    description: '创建一个可复用的积木卡片模板',
    params: cardTemplateCreateSchema,
    async run(input, { tx, actor, deviceId }) {
      const payload = cardTemplatePayloadSchema.parse({
        tone: input.tone,
        w2: input.w2,
        blocks: input.blocks,
        desc: input.desc,
      });
      const { item, event } = await createItemAndEvent(tx, {
        id: ulid(),
        type: 'card_template',
        title: input.name,
        payload,
        actor,
        byDeviceId: deviceId,
      });
      return { id: item.id, version: item.version, seq: event.seq.toString(), template: serializeTemplate(item) };
    },
    undo: {
      eventKind: 'card_template.created',
      run: (event, ctx) => undoItemChange('card_template', (raw) => cardTemplatePayloadSchema.parse(raw), event, ctx),
    },
  }),
  defineAction({
    ...local,
    name: 'card_template.update',
    tier: 'write',
    description: '更新卡片组合模板的名称、色调、宽度或积木列表',
    params: cardTemplateUpdateSchema,
    validate({ id: _id, base_version: _bv, ...patch }) {
      return Object.keys(patch).length ? [] : [{ code: 'custom', path: [], message: '至少提供一个要修改的模板字段' }];
    },
    run({ id, base_version, name, ...patchFields }, ctx) {
      return updateItemWithVersion({
        type: 'card_template',
        id,
        baseVersion: base_version,
        nextTitle: name,
        patchFields,
        parsePayload: (raw) => cardTemplatePayloadSchema.parse(raw),
        notFoundCode: 'card_template_not_found',
        notFoundMessage: '卡片模板不存在',
      }, ctx);
    },
    undo: {
      eventKind: 'card_template.updated',
      run: (event, ctx) => undoItemChange('card_template', (raw) => cardTemplatePayloadSchema.parse(raw), event, ctx),
    },
  }),
  defineAction({
    ...local,
    name: 'card_template.delete',
    tier: 'destructive',
    description: '软删除卡片组合模板（AI 调用需人工审批，可撤销）',
    params: cardTemplateVersionSchema,
    run: ({ id, base_version }, ctx) => deleteItemWithVersion({
      type: 'card_template',
      id,
      baseVersion: base_version,
      notFoundCode: 'card_template_not_found',
      notFoundMessage: '卡片模板不存在',
    }, ctx),
    undo: {
      eventKind: 'card_template.deleted',
      run: (event, ctx) => undoItemChange('card_template', (raw) => cardTemplatePayloadSchema.parse(raw), event, ctx),
    },
  }),
];

export function registerCardRoutes(app: FastifyInstance, db: PrismaClient) {
  app.get('/api/cards', { preHandler: requireAccess }, async (_request, reply) => {
    try {
      const rows = await db.item.findMany({
        where: { type: 'card', ownerId: SELF_OWNER_ID, deletedAt: null },
        orderBy: { id: 'desc' },
        take: 100,
      });
      return cardListResponseSchema.parse({ ok: true, data: { cards: rows.map(serializeCard) } });
    } catch (error) {
      if (databaseUnavailable(error)) return rejectRequest(reply, 503, 'database_unavailable', '数据库暂不可用');
      throw error;
    }
  });

  app.get('/api/card-templates', { preHandler: requireAccess }, async (_request, reply) => {
    try {
      const rows = await db.item.findMany({
        where: { type: 'card_template', ownerId: SELF_OWNER_ID, deletedAt: null },
        orderBy: { id: 'desc' },
        take: 100,
      });
      return cardTemplateListResponseSchema.parse({ ok: true, data: { templates: rows.map(serializeTemplate) } });
    } catch (error) {
      if (databaseUnavailable(error)) return rejectRequest(reply, 503, 'database_unavailable', '数据库暂不可用');
      throw error;
    }
  });
}
