/**
 * A1 真库测试：直接连本地 Postgres，验证数据事实与事务回滚。
 * 测试数据通过主动回滚清理，不在库里留垃圾。
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../src/db/client.js';
import { appendEvent } from '../src/db/events.js';
import {
  createItemWithEvent,
  softDeleteItemWithEvent,
  SELF_OWNER_ID,
  updateItemWithEvent,
} from '../src/db/items.js';
import { ulid } from '../src/lib/ulid.js';

class RollbackForCleanup extends Error {}

after(async () => {
  await prisma.$disconnect();
});

test('ULID 是 26 位 Crockford Base32', () => {
  assert.match(ulid(), /^[0-9A-HJKMNP-TV-Z]{26}$/);
});

test('创建→修改→软删除：version、event、actor/kind/subject_id 都正确', async () => {
  const id = ulid();

  await assert.rejects(
    prisma.$transaction(async (tx) => {
      const created = await createItemWithEvent(tx, {
        id,
        type: 'note',
        title: 'A1 真库测试',
        payload: { blocks: [] },
        actor: 'user',
      });

      assert.equal(created.id, id);
      assert.equal(created.ownerId, SELF_OWNER_ID);
      assert.equal(created.version, 1);

      const createdEvents = await tx.event.findMany({ where: { subjectId: id } });
      assert.equal(createdEvents.length, 1);
      assert.equal(createdEvents[0]?.actor, 'user');
      assert.equal(createdEvents[0]?.kind, 'note.created');
      assert.equal(createdEvents[0]?.subjectType, 'item');
      assert.equal(createdEvents[0]?.subjectId, id);
      assert.ok(createdEvents[0]?.volume);

      const updated = await updateItemWithEvent(tx, {
        id,
        patch: { title: 'A1 真库测试（已改）' },
        actor: 'user',
      });
      assert.equal(updated.version, 2);

      const deleted = await softDeleteItemWithEvent(tx, id, 'user');
      assert.equal(deleted.version, 3);
      assert.ok(deleted.deletedAt);

      const events = await tx.event.findMany({
        where: { subjectId: id },
        orderBy: { seq: 'asc' },
      });
      assert.deepEqual(
        events.map((event) => event.kind),
        ['note.created', 'note.updated', 'note.deleted'],
      );
      assert.ok(events.every((event) => event.actor === 'user' && event.subjectId === id));

      // 断言全部通过后主动回滚，清理测试数据。
      throw new RollbackForCleanup();
    }),
    RollbackForCleanup,
  );
});

test('事件可以挂在非 item 主体上（例如 device）', async () => {
  const subjectId = ulid();

  await assert.rejects(
    prisma.$transaction(async (tx) => {
      const event = await appendEvent(tx, {
        actor: 'user',
        kind: 'device.registered',
        subjectType: 'device',
        subjectId,
        payload: { platform: 'web' },
      });

      assert.equal(event.subjectType, 'device');
      assert.equal(event.subjectId, subjectId);
      throw new RollbackForCleanup();
    }),
    RollbackForCleanup,
  );
});

test('事务故意失败后，item 与 event 都无残留', async () => {
  const id = ulid();

  await assert.rejects(
    prisma.$transaction(async (tx) => {
      await createItemWithEvent(tx, {
        id,
        type: 'note',
        title: '这条不应该留下',
        payload: { blocks: [] },
        actor: 'user',
      });
      throw new Error('force rollback');
    }),
    /force rollback/,
  );

  const item = await prisma.item.findUnique({ where: { id } });
  const events = await prisma.event.findMany({ where: { subjectId: id } });

  assert.equal(item, null);
  assert.equal(events.length, 0);
});
