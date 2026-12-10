import type { Prisma } from '../generated/prisma/client.js';
import { appendEvent, type Actor } from './events.js';

/** 单用户阶段的固定 owner_id；A2 认证接入前不引入多用户逻辑。 */
export const SELF_OWNER_ID = 'self';

export interface CreateItemInput {
  id: string;
  type: string;
  title: string;
  payload: Prisma.InputJsonValue;
  tags?: string[];
  actor?: Actor;
  byDeviceId?: string;
}

export interface UpdateItemInput {
  id: string;
  patch: {
    title?: string;
    payload?: Prisma.InputJsonValue;
    tags?: string[];
  };
  actor?: Actor;
  kind?: string;
}

/** 创建 item（version=1）并在同一事务里追加一条 created event。 */
export async function createItemAndEvent(tx: Prisma.TransactionClient, input: CreateItemInput) {
  const item = await tx.item.create({
    data: {
      id: input.id,
      ownerId: SELF_OWNER_ID,
      type: input.type,
      title: input.title,
      payload: input.payload,
      tags: input.tags ?? [],
      version: 1,
    },
  });

  const event = await appendEvent(tx, {
    actor: input.actor ?? 'user',
    kind: `${input.type}.created`,
    subjectId: item.id,
    payload: {
      item_id: item.id,
      version: item.version,
      ...(input.byDeviceId && { byDeviceId: input.byDeviceId }),
    },
  });

  return { item, event };
}

export async function createItemWithEvent(tx: Prisma.TransactionClient, input: CreateItemInput) {
  const { item } = await createItemAndEvent(tx, input);
  return item;
}

/** 修改 item：version + 1，并在同一事务里追加一条 updated event。 */
export async function updateItemWithEvent(tx: Prisma.TransactionClient, input: UpdateItemInput) {
  const item = await tx.item.update({
    where: { id: input.id },
    data: {
      ...input.patch,
      version: { increment: 1 },
    },
  });

  await appendEvent(tx, {
    actor: input.actor ?? 'user',
    kind: input.kind ?? `${item.type}.updated`,
    subjectId: item.id,
    payload: {
      item_id: item.id,
      version: item.version,
      changed_fields: Object.keys(input.patch),
    },
  });

  return item;
}

/** 软删除：不物理删除，version + 1，并追加 deleted event。 */
export async function softDeleteItemAndEvent(
  tx: Prisma.TransactionClient,
  where: Prisma.ItemWhereUniqueInput,
  actor: Actor = 'user',
  byDeviceId?: string,
) {
  const item = await tx.item.update({
    where,
    data: {
      deletedAt: new Date(),
      version: { increment: 1 },
    },
  });

  const event = await appendEvent(tx, {
    actor,
    kind: `${item.type}.deleted`,
    subjectId: item.id,
    payload: { item_id: item.id, version: item.version, ...(byDeviceId && { byDeviceId }) },
  });

  return { item, event };
}

export async function softDeleteItemWithEvent(
  tx: Prisma.TransactionClient,
  id: string,
  actor: Actor = 'user',
) {
  const { item } = await softDeleteItemAndEvent(tx, { id }, actor);
  return item;
}
