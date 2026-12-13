import type { FastifyInstance } from 'fastify';
import {
  resolveUiThemeColors,
  uiThemeGetInputSchema,
  uiThemePayloadSchema,
  uiThemeResetInputSchema,
  uiThemeResponseSchema,
  uiThemeStateSchema,
  uiThemeUpdateInputSchema,
  type UiThemeColors,
  type UiThemePayload,
  type UiThemeState,
} from '@selfhub/shared';
import { requireAccess } from './auth.js';
import { appendEvent } from './db/events.js';
import { createItemAndEvent, SELF_OWNER_ID } from './db/items.js';
import type { Event, Item, Prisma, PrismaClient } from './generated/prisma/client.js';
import { ulid } from './lib/ulid.js';
import { ActionError, defineAction, defineModule, type ActionContext } from './registry.js';
import { databaseUnavailable, rejectRequest } from './review.js';

const local = { mode: 'cloud', effects: 'local' } as const;
const defaultThemePayload: UiThemePayload = { base_preset: 'v6-dark', colors: {}, radius: null };

export const uiThemeModule = defineModule({
  type: 'ui_theme',
  schema: uiThemePayloadSchema,
  views: ['settings'],
  triggers: ['ui_theme.updated', 'ui_theme.reset', 'ui_theme.undone'],
});

function serializeUiTheme(item: Item | null): UiThemeState {
  if (!item) {
    return uiThemeStateSchema.parse({
      ...defaultThemePayload,
      version: 0,
      updated_at: null,
    });
  }
  return uiThemeStateSchema.parse({
    ...uiThemePayloadSchema.parse(item.payload),
    version: item.version,
    updated_at: item.updatedAt.toISOString(),
  });
}

async function findActiveTheme(tx: Pick<Prisma.TransactionClient, 'item'>) {
  return tx.item.findFirst({
    where: { type: 'ui_theme', ownerId: SELF_OWNER_ID, deletedAt: null },
    orderBy: { id: 'desc' },
  });
}

async function applyThemeMutation(
  nextPayload: UiThemePayload,
  eventKind: 'ui_theme.updated' | 'ui_theme.reset',
  baseVersion: number | undefined,
  { tx, actor, deviceId }: ActionContext,
) {
  const existing = await findActiveTheme(tx);
  if (baseVersion !== undefined && (!existing || existing.version !== baseVersion)) {
    throw new ActionError(409, 'version_conflict', '外观配置已被其他端更新，请刷新后重试');
  }
  const validated = uiThemePayloadSchema.parse(nextPayload);
  if (!existing) {
    const id = ulid();
    const { item } = await createItemAndEvent(tx, {
      id,
      type: 'ui_theme',
      title: '外观与主题设置',
      payload: validated as Prisma.InputJsonValue,
      actor,
      byDeviceId: deviceId,
    });
    // Record an explicit ui_theme.updated/reset event carrying undo metadata;
    // createItemAndEvent wrote ui_theme.created so keep undo pointing to our event kind.
    const event = await appendEvent(tx, {
      actor,
      kind: eventKind,
      subjectId: item.id,
      payload: {
        version: item.version,
        existed: false,
        before: null,
        byDeviceId: deviceId,
      },
    });
    const state = serializeUiTheme(item);
    return { ...state, effective_colors: resolveUiThemeColors(state), seq: event.seq.toString() };
  }

  const beforePayload = uiThemePayloadSchema.parse(existing.payload);
  const updated = await tx.item.updateMany({
    where: { id: existing.id, type: 'ui_theme', ownerId: SELF_OWNER_ID, deletedAt: null, version: existing.version },
    data: { payload: validated as Prisma.InputJsonValue, version: { increment: 1 } },
  });
  if (updated.count !== 1) {
    throw new ActionError(409, 'version_conflict', '外观配置已被其他端更新，请刷新后重试');
  }
  const nextVersion = existing.version + 1;
  const event = await appendEvent(tx, {
    actor,
    kind: eventKind,
    subjectId: existing.id,
    payload: {
      version: nextVersion,
      existed: true,
      before: beforePayload as Prisma.InputJsonValue,
      byDeviceId: deviceId,
    },
  });
  const nextRow = await tx.item.findUnique({ where: { id: existing.id } });
  const state = serializeUiTheme(nextRow);
  return { ...state, effective_colors: resolveUiThemeColors(state), seq: event.seq.toString() };
}

async function undoUiThemeChange(event: Readonly<Event>, { tx }: ActionContext) {
  if (event.subjectType !== 'item' || !event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) {
    return false;
  }
  const { version, existed, before } = event.payload as { version?: unknown; existed?: unknown; before?: unknown };
  if (typeof version !== 'number') return false;
  const targetPayload = existed && before ? uiThemePayloadSchema.safeParse(before) : { success: true as const, data: defaultThemePayload };
  if (!targetPayload.success) return false;
  const updated = await tx.item.updateMany({
    where: {
      id: event.subjectId,
      type: 'ui_theme',
      ownerId: SELF_OWNER_ID,
      deletedAt: null,
      version,
    },
    data: {
      payload: targetPayload.data as Prisma.InputJsonValue,
      version: { increment: 1 },
    },
  });
  return updated.count === 1;
}

export const uiThemeActions = [
  defineAction({
    ...local,
    name: 'ui_theme.get',
    tier: 'read',
    description: '读取当前全站外观配色（基底预设、自定义颜色覆盖、圆角与生效色值表）',
    params: uiThemeGetInputSchema,
    async run(_input, { tx }) {
      const state = serializeUiTheme(await findActiveTheme(tx));
      return { ...state, effective_colors: resolveUiThemeColors(state) };
    },
  }),
  defineAction({
    ...local,
    name: 'ui_theme.update',
    tier: 'write',
    description: '自定义修改界面外观颜色（bg/panel/panel2/text/muted/accent/ok/warn/bad Hex 色值）、基底预设或圆角（全端同步、可撤销）',
    params: uiThemeUpdateInputSchema,
    validate(input) {
      if (
        input.base_preset === undefined
        && input.colors === undefined
        && input.clear_colors === undefined
        && input.radius === undefined
      ) {
        return [{ code: 'custom', path: [], message: '请至少指定一项要调整的外观属性' }];
      }
      return [];
    },
    async run(input, ctx) {
      const existing = await findActiveTheme(ctx.tx);
      const current = existing ? uiThemePayloadSchema.parse(existing.payload) : defaultThemePayload;
      const mergedColors: UiThemeColors = { ...current.colors, ...input.colors };
      if (input.clear_colors) {
        for (const key of input.clear_colors) delete mergedColors[key];
      }
      const nextPayload: UiThemePayload = {
        base_preset: input.base_preset ?? current.base_preset,
        colors: mergedColors,
        radius: input.radius !== undefined ? input.radius : current.radius,
      };
      return applyThemeMutation(nextPayload, 'ui_theme.updated', input.base_version, ctx);
    },
    undo: {
      eventKind: 'ui_theme.updated',
      run: undoUiThemeChange,
    },
  }),
  defineAction({
    ...local,
    name: 'ui_theme.reset',
    tier: 'write',
    description: '重置外观颜色与圆角为指定预设默认值（可撤销）',
    params: uiThemeResetInputSchema,
    async run(input, ctx) {
      return applyThemeMutation({
        base_preset: input.base_preset,
        colors: {},
        radius: null,
      }, 'ui_theme.reset', undefined, ctx);
    },
    undo: {
      eventKind: 'ui_theme.reset',
      run: undoUiThemeChange,
    },
  }),
];

export function registerUiThemeRoutes(app: FastifyInstance, db: PrismaClient) {
  app.get('/api/ui-theme', { preHandler: requireAccess }, async (_request, reply) => {
    try {
      const state = serializeUiTheme(await findActiveTheme(db));
      return uiThemeResponseSchema.parse({ ok: true, data: state });
    } catch (error) {
      if (databaseUnavailable(error)) return rejectRequest(reply, 503, 'database_unavailable', '数据库暂不可用');
      throw error;
    }
  });
}
