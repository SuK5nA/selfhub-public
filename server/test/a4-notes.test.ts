import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { noteDetailResponseSchema, noteListResponseSchema, noteUpdateConflictResponseSchema } from '@selfhub/shared';
import { buildApp } from '../src/app.js';
import { initializeAccount } from '../src/auth-password.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { ulid } from '../src/lib/ulid.js';
import type { collectRegistry } from '../src/registry.js';

const schema = 'notes_test_' + randomBytes(8).toString('hex');
const password = randomBytes(24).toString('hex');
let db: PrismaClient;
let app: ReturnType<typeof buildApp>;
let headers: { authorization: string };

before(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), '笔记测试需要本地 PostgreSQL');
  url.searchParams.set('schema', schema);
  process.env.AUTH_JWT_SECRET = randomBytes(32).toString('hex');
  execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: url.toString() }, encoding: 'utf8',
  });
  db = new PrismaClient({ datasourceUrl: url.toString() });
  assert.equal(await initializeAccount(db, password), true);
  app = buildApp({ logger: false, db });
  const login = await app.inject({
    method: 'POST', url: '/api/auth/login', payload: { username: 'self', password },
  });
  assert.equal(login.statusCode, 200);
  const { accessToken } = login.json<{ data: { accessToken: string } }>().data;
  headers = { authorization: 'Bearer ' + accessToken };
});

after(async () => {
  await app?.close();
  if (!db) return;
  try {
    await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
  } finally {
    await db.$disconnect();
  }
});

type NoteWrite = { id: string; version: number; seq: string };
const block = (text: string) => ({ block_id: ulid(), type: 'text', text });

function action(name: 'create' | 'update' | 'append' | 'remove' | 'archive' | 'unarchive' | 'delete', payload: object) {
  return app.inject({ method: 'POST', url: '/api/actions/note.' + name, headers, payload });
}

async function create(title: string, blocks = [block('第一段')]) {
  const response = await action('create', { title, blocks });
  assert.equal(response.statusCode, 200);
  const note = response.json<{ data: NoteWrite }>().data;
  assert.equal(note.version, 1);
  return note;
}

function undo(seq: string) {
  return app.inject({ method: 'POST', url: '/api/events/' + seq + '/undo', headers });
}

test('A4.1 注册表声明 note，创建笔记的内容和事件均落库', async () => {
  const registry = await app.inject({ method: 'GET', url: '/api/registry', headers });
  assert.equal(registry.statusCode, 200);
  const { actions, modules } = registry.json<{ data: ReturnType<typeof collectRegistry>['manifest'] }>().data;
  const noteModule = modules.find(({ type }) => type === 'note');
  assert.ok(noteModule);
  assert.deepEqual(noteModule.views, ['list', 'detail']);
  assert.deepEqual(noteModule.triggers, [
    'note.created', 'note.updated', 'note.appended', 'note.removed',
    'note.archived', 'note.unarchived', 'note.deleted', 'note.undone',
  ]);
  for (const name of ['note.create', 'note.update']) {
    const definition = actions.find((entry) => entry.name === name);
    assert.equal(definition?.tier, 'write');
    assert.equal(definition.undoable, true);
    assert.match(JSON.stringify(definition.params), /"block_id".*"type":"string"/);
  }

  const title = 'A4.1 创建';
  const blocks = [block('第一段'), block('第二段')];
  const note = await create(title, blocks);
  const saved = await db.item.findUniqueOrThrow({ where: { id: note.id } });
  assert.equal(saved.type, 'note');
  assert.equal(saved.ownerId, 'self');
  assert.equal(saved.title, title);
  assert.deepEqual(saved.payload, { title, blocks });
  assert.equal(saved.version, 1);
  assert.equal(saved.deletedAt, null);
  const event = await db.event.findUniqueOrThrow({ where: { seq: BigInt(note.seq) } });
  assert.deepEqual([event.actor, event.kind, event.subjectType, event.subjectId], ['user', 'note.created', 'item', note.id]);
  assert.equal((event.payload as { version: number }).version, 1);
});

test('A4.1 连续更新产生版本 2、3，旧版本写入与撤销均返回 409', async () => {
  const firstBlock = block('第一段');
  const note = await create('原始标题', [firstBlock]);
  const changeTitle = await action('update', { id: note.id, base_version: 1, title: '第二版标题' });
  assert.equal(changeTitle.statusCode, 200);
  const second = changeTitle.json<{ data: NoteWrite }>().data;
  assert.equal(second.version, 2);
  const blocks = [{ ...firstBlock, text: '修改过的第一段' }, block('新段落')];
  const changeBlocks = await action('update', { id: note.id, base_version: 2, blocks });
  assert.equal(changeBlocks.statusCode, 200);
  const third = changeBlocks.json<{ data: NoteWrite }>().data;
  assert.equal(third.version, 3);

  const stale = await action('update', { id: note.id, base_version: 1, title: '过期的标题' });
  assert.equal(stale.statusCode, 409);
  const copy = noteUpdateConflictResponseSchema.parse(stale.json()).error.conflict_copy;
  const copied = noteDetailResponseSchema.parse((await getNote(copy.id)).json()).data;
  assert.equal(copy.version, 1);
  assert.match(copied.title, /^过期的标题（冲突副本-/);
  assert.deepEqual(copied.blocks.map(({ text }) => text), blocks.map(({ text }) => text));
  const oldUndo = await undo(second.seq);
  assert.equal(oldUndo.statusCode, 409);
  assert.equal(oldUndo.json().error.code, 'undo_conflict');
  assert.equal((await undo(note.seq)).statusCode, 409);
  const stored = await db.item.findUniqueOrThrow({ where: { id: note.id } });
  assert.equal(stored.version, 3);
  assert.deepEqual(stored.payload, { title: '第二版标题', blocks });
  const events = await db.event.findMany({ where: { subjectId: note.id }, orderBy: { seq: 'asc' } });
  assert.deepEqual(events.map(({ kind }) => kind), ['note.created', 'note.updated', 'note.updated']);
  assert.deepEqual(events[1]?.payload, {
    item_id: note.id, version: 2, before: { title: '原始标题' }, byDeviceId: (events[0]?.payload as { byDeviceId: string }).byDeviceId,
  });
  assert.deepEqual((events[2]?.payload as { before: unknown }).before, { blocks: [firstBlock] });

  assert.equal((await undo(third.seq)).statusCode, 200);
  const restored = await db.item.findUniqueOrThrow({ where: { id: note.id } });
  assert.equal(restored.version, 4);
  assert.equal(restored.title, '第二版标题');
  assert.deepEqual(restored.payload, { title: '第二版标题', blocks: [firstBlock] });
  assert.equal(await db.event.count({ where: { subjectId: note.id, kind: 'note.undone', undoesSeq: BigInt(third.seq) } }), 1);
});

test('A4.1 撤销创建会软删除、递增版本并记录 note.undone', async () => {
  const note = await create('等待撤销');
  const response = await undo(note.seq);
  assert.equal(response.statusCode, 200);
  const stored = await db.item.findUniqueOrThrow({ where: { id: note.id } });
  assert.ok(stored.deletedAt);
  assert.equal(stored.version, 2);
  const { seq } = response.json<{ data: { seq: string } }>().data;
  const event = await db.event.findUniqueOrThrow({ where: { seq: BigInt(seq) } });
  assert.deepEqual([event.actor, event.kind, event.subjectId, event.undoesSeq], ['user', 'note.undone', note.id, BigInt(note.seq)]);
  assert.equal((await action('update', { id: note.id, base_version: 2, title: '已删除' })).statusCode, 404);
});

test('A4.1 重复 block_id 和空更新返回 400，数据与事件均保持原样', async () => {
  const note = await create('校验');
  const oneBlock = block('重复');
  const blocks = [oneBlock, oneBlock];
  const responses = await Promise.all([
    action('create', { title: '重复 ID', blocks }),
    action('update', { id: note.id, base_version: 1, blocks }),
  ]);
  for (const response of responses) {
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().error.code, 'validation_failed');
    assert.deepEqual(response.json().error.issues[0].path, ['blocks', 1, 'block_id']);
  }
  assert.equal((await action('update', { id: note.id, base_version: 1 })).statusCode, 400);
  assert.equal((await db.item.findUniqueOrThrow({ where: { id: note.id } })).version, 1);
  assert.equal(await db.item.count({ where: { title: '重复 ID' } }), 0);
  assert.equal(await db.event.count({ where: { subjectId: note.id } }), 1);
});

test('A4 同版本并发编辑保留原笔记和可撤销的冲突副本', async (t) => {
  const first = block('原始正文');
  const note = await create('并发', [first]);
  const drafts = ['来自设备一', '来自设备二'].map((title) => ({
    id: note.id, base_version: 1, title, blocks: [{ ...first, text: title + '的正文' }],
  }));
  const responses = await Promise.all(drafts.map((draft) => action('update', draft)));
  assert.deepEqual(responses.map(({ statusCode }) => statusCode).sort(), [200, 409]);
  const [firstResponse, secondResponse] = responses;
  assert.ok(firstResponse && secondResponse);
  const conflictIndex = firstResponse.statusCode === 409 ? 0 : 1;
  const conflictResponse = conflictIndex === 0 ? firstResponse : secondResponse;
  const copy = noteUpdateConflictResponseSchema.parse(conflictResponse.json()).error.conflict_copy;
  const winner = drafts[1 - conflictIndex];
  const conflict = drafts[conflictIndex];
  assert.ok(winner && conflict);
  const original = noteDetailResponseSchema.parse((await getNote(note.id)).json()).data;
  assert.equal(original.version, 2);
  assert.equal(original.title, winner.title);
  assert.deepEqual(original.blocks, winner.blocks);
  assert.equal(await db.event.count({ where: { subjectId: note.id, kind: 'note.updated' } }), 1);

  assert.notEqual(copy.id, note.id);
  const copied = noteDetailResponseSchema.parse((await getNote(copy.id)).json()).data;
  assert.equal(copied.version, 1);
  assert.ok(copied.title.startsWith(conflict.title + '（冲突副本-'));
  assert.equal(copied.blocks[0]?.text, conflict.blocks[0]?.text);
  assert.notEqual(copied.blocks[0]?.block_id, first.block_id);
  const event = await db.event.findUniqueOrThrow({ where: { seq: BigInt(copy.seq) } });
  assert.deepEqual([event.actor, event.kind, event.subjectType, event.subjectId], ['user', 'note.created', 'item', copy.id]);
  assert.equal(await db.event.count({ where: { subjectId: copy.id } }), 1);
  const future = await action('update', { id: note.id, base_version: 9, title: '错误版本' });
  assert.equal(future.statusCode, 409);
  assert.equal(noteUpdateConflictResponseSchema.safeParse(future.json()).success, false);
  assert.equal(await db.item.count({ where: { title: { startsWith: '错误版本' } } }), 0);

  assert.equal((await undo(copy.seq)).statusCode, 200);
  assert.equal((await getNote(copy.id)).statusCode, 404);
  assert.deepEqual(noteDetailResponseSchema.parse((await getNote(note.id)).json()).data, original);
  t.diagnostic('original version=2, conflict copy version=1, note.created actor=user, undo=200');
});

function getNote(id: string) {
  return app.inject({ method: 'GET', url: '/api/notes/' + id, headers });
}

async function checkWriteEvent(note: NoteWrite, kind: string, before: object) {
  const creation = await db.event.findFirstOrThrow({ where: { subjectId: note.id, kind: 'note.created' } });
  const event = await db.event.findUniqueOrThrow({ where: { seq: BigInt(note.seq) } });
  assert.deepEqual([event.actor, event.kind, event.subjectType, event.subjectId], ['user', kind, 'item', note.id]);
  assert.deepEqual(event.payload, {
    item_id: note.id, version: note.version, before, byDeviceId: (creation.payload as { byDeviceId: string }).byDeviceId,
  });
}

async function checkUndoEvent(note: NoteWrite) {
  const response = await undo(note.seq);
  assert.equal(response.statusCode, 200);
  const { seq } = response.json<{ data: { seq: string } }>().data;
  const event = await db.event.findUniqueOrThrow({ where: { seq: BigInt(seq) } });
  assert.deepEqual([event.actor, event.kind, event.subjectType, event.subjectId, event.undoesSeq],
    ['user', 'note.undone', 'item', note.id, BigInt(note.seq)]);
}

test('A4.2 四个写动作登记为可撤销，追加要求至少一个块', async () => {
  const response = await app.inject({ method: 'GET', url: '/api/registry', headers });
  assert.equal(response.statusCode, 200);
  const { actions } = response.json<{ data: ReturnType<typeof collectRegistry>['manifest'] }>().data;
  for (const name of ['append', 'remove', 'archive', 'unarchive']) {
    const action = actions.find((entry) => entry.name === 'note.' + name);
    assert.equal(action?.tier, 'write');
    assert.equal(action.undoable, true);
    assert.ok('required' in action.params && action.params.required);
    const required = ['id', 'base_version'];
    if (name === 'append') required.push('blocks');
    if (name === 'remove') required.push('block_id');
    assert.deepEqual([...action.params.required].sort(), required.sort());
  }
  assert.match(JSON.stringify(actions.find(({ name }) => name === 'note.append')?.params), /"minItems":1/);
});

test('A4.2 追加保留顺序和块 ID，撤销还原原块数组', async () => {
  const original = [block('原来的块')];
  const added = [block('追加一'), block('追加二')];
  const note = await create('追加块', original);
  const response = await action('append', { id: note.id, base_version: 1, blocks: added });
  assert.equal(response.statusCode, 200);
  const change = response.json<{ data: NoteWrite }>().data;
  assert.equal(change.version, 2);
  assert.deepEqual((await getNote(note.id)).json().data.blocks, [...original, ...added]);
  await checkWriteEvent(change, 'note.appended', { blocks: original });
  await checkUndoEvent(change);
  const detail = (await getNote(note.id)).json().data;
  assert.deepEqual([detail.version, detail.blocks], [3, original]);
});

test('A4.2 拒绝空追加、重复块 ID、缺失块和过期版本', async () => {
  const original = block('原来的块');
  const newBlock = block('新的块');
  const note = await create('参数校验', [original]);
  const target = { id: note.id, base_version: 1 };
  for (const blocks of [[], [newBlock, newBlock]]) {
    const invalid = await action('append', { ...target, blocks });
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().error.code, 'validation_failed');
  }
  const duplicate = await action('append', { ...target, blocks: [original] });
  assert.equal(duplicate.statusCode, 409);
  assert.equal(duplicate.json().error.code, 'block_id_conflict');
  const missing = await action('remove', { ...target, block_id: newBlock.block_id });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error.code, 'block_not_found');
  for (const response of [
    await action('append', { ...target, base_version: 2, blocks: [newBlock] }),
    await action('remove', { ...target, base_version: 2, block_id: original.block_id }),
    await action('archive', { ...target, base_version: 2 }),
    await action('unarchive', { ...target, base_version: 2 }),
  ]) {
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().error.code, 'version_conflict');
  }
  const stored = await db.item.findUniqueOrThrow({ where: { id: note.id } });
  assert.equal(stored.version, 1);
  assert.deepEqual(stored.payload, { title: '参数校验', blocks: [original] });
  assert.equal(await db.event.count({ where: { subjectId: note.id } }), 1);
});

test('A4.2 同版本并发追加与删除只有一笔写入，后续写入阻止旧事件撤销', async () => {
  const original = block('原来的块');
  const added = block('追加块');
  const note = await create('并发写入', [original]);
  const target = { id: note.id, base_version: 1 };
  const [append, remove] = await Promise.all([
    action('append', { ...target, blocks: [added] }),
    action('remove', { ...target, block_id: original.block_id }),
  ]);
  assert.deepEqual([append.statusCode, remove.statusCode].sort(), [200, 409]);
  const accepted = append.statusCode === 200 ? append : remove;
  const rejected = append.statusCode === 409 ? append : remove;
  assert.equal(rejected.json().error.code, 'version_conflict');
  const { seq, version } = accepted.json<{ data: NoteWrite }>().data;
  assert.equal(version, 2);
  assert.deepEqual((await getNote(note.id)).json().data.blocks, append.statusCode === 200 ? [original, added] : []);
  assert.equal(await db.event.count({ where: { subjectId: note.id } }), 2);

  assert.equal((await action('update', { id: note.id, base_version: version, title: '后续标题' })).statusCode, 200);
  const staleUndo = await undo(seq);
  assert.equal(staleUndo.statusCode, 409);
  assert.equal(staleUndo.json().error.code, 'undo_conflict');
  const detail = (await getNote(note.id)).json().data;
  assert.deepEqual([detail.title, detail.version], ['后续标题', 3]);
  assert.equal(await db.event.count({ where: { subjectId: note.id } }), 3);
});

test('A4.2 按 ID 删除中间的块，撤销恢复正文与原位置', async () => {
  const original = [block('相同文字'), block('相同文字'), block('最后一块')];
  const note = await create('删除中间块', original);
  const response = await action('remove', { id: note.id, base_version: 1, block_id: original[1]!.block_id });
  assert.equal(response.statusCode, 200);
  const change = response.json<{ data: NoteWrite }>().data;
  assert.equal(change.version, 2);
  assert.deepEqual((await getNote(note.id)).json().data.blocks, [original[0], original[2]]);
  await checkWriteEvent(change, 'note.removed', { blocks: original });
  await checkUndoEvent(change);
  const detail = (await getNote(note.id)).json().data;
  assert.deepEqual([detail.version, detail.blocks], [3, original]);
});

test('A4.2 归档和取消归档均可撤销，恢复原归档时间', async () => {
  const blocks = [block('保留正文')];
  const title = '归档笔记';
  const note = await create(title, blocks);
  const archive = await action('archive', { id: note.id, base_version: 1 });
  assert.equal(archive.statusCode, 200);
  const archived = archive.json<{ data: NoteWrite }>().data;
  assert.equal(archived.version, 2);
  const time = (await getNote(note.id)).json().data.archived_at;
  assert.equal(new Date(time).toISOString(), time);
  const saved = await db.item.findUniqueOrThrow({ where: { id: note.id } });
  assert.deepEqual(saved.payload, { title, blocks, archived_at: time });
  assert.equal(saved.deletedAt, null);
  await checkWriteEvent(archived, 'note.archived', { archived_at: null });
  const repeatedArchive = await action('archive', { id: note.id, base_version: 2 });
  assert.equal(repeatedArchive.statusCode, 409);
  assert.equal(repeatedArchive.json().error.code, 'note_already_archived');
  await checkUndoEvent(archived);
  assert.deepEqual((await db.item.findUniqueOrThrow({ where: { id: note.id } })).payload, { title, blocks });

  const rearchive = await action('archive', { id: note.id, base_version: 3 });
  assert.equal(rearchive.statusCode, 200);
  const previousTime = (await getNote(note.id)).json().data.archived_at;
  const unarchive = await action('unarchive', { id: note.id, base_version: 4 });
  assert.equal(unarchive.statusCode, 200);
  const unarchived = unarchive.json<{ data: NoteWrite }>().data;
  assert.equal(unarchived.version, 5);
  assert.equal((await getNote(note.id)).json().data.archived_at, null);
  const repeatedUnarchive = await action('unarchive', { id: note.id, base_version: 5 });
  assert.equal(repeatedUnarchive.statusCode, 409);
  assert.equal(repeatedUnarchive.json().error.code, 'note_not_archived');
  const staleUndo = await undo(rearchive.json().data.seq);
  assert.equal(staleUndo.statusCode, 409);
  assert.equal(staleUndo.json().error.code, 'undo_conflict');
  await checkWriteEvent(unarchived, 'note.unarchived', { archived_at: previousTime });
  await checkUndoEvent(unarchived);
  const detail = (await getNote(note.id)).json().data;
  assert.deepEqual([detail.version, detail.archived_at, detail.blocks], [6, previousTime, blocks]);
  assert.equal(await db.event.count({ where: { subjectId: note.id } }), 6);
});

test('A4.2 列表按更新时间分页且保留归档标记，详情返回块并排除已删除对象', async () => {
  const [older, firstTie, secondTie, deleted] = await Promise.all([
    create('较早更新'), create('同时间甲'), create('同时间乙'), create('软删除笔记'),
  ]);
  assert.equal((await action('archive', { id: firstTie.id, base_version: 1 })).statusCode, 200);
  assert.equal((await undo(deleted.seq)).statusCode, 200);
  const newestTime = new Date('2099-01-01T00:00:00.000Z');
  await db.item.updateMany({ where: { id: { in: [firstTie.id, secondTie.id, deleted.id] } }, data: { updatedAt: newestTime } });
  await db.item.update({ where: { id: older.id }, data: { updatedAt: new Date(newestTime.getTime() - 1) } });
  await db.item.create({ data: { id: ulid(), type: 'task', title: '其他类型', payload: {}, updatedAt: newestTime } });

  function list(query = '') {
    return app.inject({ method: 'GET', url: '/api/notes' + query, headers });
  }
  const compareIds = [firstTie.id, secondTie.id].sort().reverse();
  const head = await list('?limit=1');
  assert.equal(head.statusCode, 200);
  const first = head.json().data;
  assert.deepEqual(first.notes.map(({ id }: { id: string }) => id), [compareIds[0]]);
  const second = (await list('?limit=2&cursor=' + encodeURIComponent(first.next_cursor))).json().data;
  assert.deepEqual(second.notes.map(({ id }: { id: string }) => id), [compareIds[1], older.id]);
  const archived = [...first.notes, ...second.notes].find(({ id }) => id === firstTie.id);
  const detail = await getNote(firstTie.id);
  assert.equal(detail.statusCode, 200);
  assert.equal(archived.archived_at, detail.json().data.archived_at);
  assert.ok(archived.archived_at);
  assert.equal('blocks' in archived, false);
  assert.equal(detail.json().data.blocks.length, 1);

  const tail = await list('?limit=100&cursor=' + encodeURIComponent(second.next_cursor));
  assert.equal(tail.statusCode, 200);
  assert.equal(tail.json().data.next_cursor, null);
  assert.ok(tail.json().data.notes.every(({ id }: { id: string }) => ![firstTie.id, secondTie.id, older.id, deleted.id].includes(id)));
  assert.equal((await list()).statusCode, 200);
  assert.equal((await list('?limit=101')).statusCode, 400);
  assert.equal((await list('?cursor=invalid')).statusCode, 400);
  assert.equal((await getNote('invalid')).statusCode, 400);
  assert.equal((await getNote(deleted.id)).statusCode, 404);
  assert.equal((await getNote(ulid())).statusCode, 404);
  for (const url of ['/api/notes', '/api/notes/' + firstTie.id]) {
    assert.equal((await app.inject({ url })).statusCode, 401);
  }
});

test('A4.3 搜索中文标题和正文，返回片段并按原游标分页', async () => {
  const body = block('😀'.repeat(42) + '装修' + '后'.repeat(42));
  const [titleMatch, bodyMatch, deleted, irrelevant] = await Promise.all([
    create('装修预算'), create('本周计划', [block('先量尺寸'), body]),
    create('删除的装修记录'), create('原样符号', [block('材料费用为 100%_\\ABC')]),
  ]);
  assert.equal((await action('archive', { id: bodyMatch.id, base_version: 1 })).statusCode, 200);
  assert.equal((await undo(deleted.seq)).statusCode, 200);
  const tied = new Date('2099-02-01T00:00:00.000Z');
  await db.item.updateMany({ where: { id: { in: [titleMatch.id, bodyMatch.id, deleted.id] } }, data: { updatedAt: tied } });
  await db.item.create({ data: { id: ulid(), type: 'task', title: '装修任务', payload: {}, updatedAt: tied } });
  const countsBefore = await db.event.count();

  function list(params: Record<string, string> = {}) {
    return app.inject({ url: '/api/notes?' + new URLSearchParams(params), headers });
  }
  const first = await list({ q: ' 装修 ', limit: '1' });
  assert.equal(first.statusCode, 200);
  const firstPage = noteListResponseSchema.parse(first.json()).data;
  assert.ok(firstPage.next_cursor);
  const second = await list({ q: '装修', limit: '1', cursor: firstPage.next_cursor });
  assert.equal(second.statusCode, 200);
  const secondPage = noteListResponseSchema.parse(second.json()).data;
  assert.equal(secondPage.next_cursor, null);
  const matches = [...firstPage.notes, ...secondPage.notes];
  assert.deepEqual(matches.map(({ id }) => id), [titleMatch.id, bodyMatch.id].sort().reverse());
  assert.equal(matches.find(({ id }) => id === titleMatch.id)?.snippet, '装修预算');
  assert.equal(matches.find(({ id }) => id === bodyMatch.id)?.snippet, '…' + '😀'.repeat(40) + '装修' + '后'.repeat(40) + '…');
  const detail = noteDetailResponseSchema.parse((await getNote(bodyMatch.id)).json()).data;
  assert.deepEqual(detail.blocks[1], body);
  assert.ok(detail.archived_at);
  assert.equal(matches.find(({ id }) => id === bodyMatch.id)?.archived_at, detail.archived_at);

  const literal = noteListResponseSchema.parse((await list({ q: '%_\\abc' })).json()).data;
  assert.deepEqual(literal.notes.map(({ id, snippet }) => ({ id, snippet })), [
    { id: irrelevant.id, snippet: '材料费用为 100%_\\ABC' },
  ]);
  assert.deepEqual((await list({ q: ' ' })).json(), (await list()).json());
  assert.deepEqual(noteListResponseSchema.parse((await list({ q: '不存在的关键字' })).json()).data,
    { notes: [], next_cursor: null });
  assert.equal((await list({ q: '字'.repeat(201) })).statusCode, 400);
  assert.equal((await app.inject({ url: '/api/notes?' + new URLSearchParams({ q: '装修' }) })).statusCode, 401);
  assert.equal(await db.event.count(), countsBefore);
});

async function requestNoteDeletion(id: string, baseVersion: number) {
  const response = await action('delete', { id, base_version: baseVersion });
  assert.equal(response.statusCode, 202);
  const { approvalId, status } = response.json<{ data: { approvalId: string; status: string } }>().data;
  assert.equal(status, 'pending_approval');
  return approvalId;
}

function approveNoteDeletion(approvalId: string) {
  return app.inject({ method: 'POST', url: '/api/approvals/' + approvalId + '/approve', headers });
}

test('A4 整条笔记经审批后软删除，列表与详情隐藏，撤销恢复内容', async (t) => {
  const registry = await app.inject({ url: '/api/registry', headers });
  const { actions } = registry.json<{ data: ReturnType<typeof collectRegistry>['manifest'] }>().data;
  const definition = actions.find(({ name }) => name === 'note.delete');
  assert.equal(definition?.tier, 'destructive');
  assert.equal(definition.undoable, true);

  const title = '整条删除验收 ' + ulid();
  const blocks = [block('软删除后的原始正文')];
  const note = await create(title, blocks);
  const approvalId = await requestNoteDeletion(note.id, note.version);
  assert.equal((await getNote(note.id)).statusCode, 200);
  assert.equal(await db.event.count({ where: { subjectId: note.id, kind: 'note.deleted' } }), 0);

  const approved = await approveNoteDeletion(approvalId);
  assert.equal(approved.statusCode, 200);
  const { status, result } = approved.json<{ data: { status: string; result: NoteWrite } }>().data;
  assert.equal(status, 'approved');
  assert.equal(result.id, note.id);
  assert.equal(result.version, 2);
  const deleted = await db.item.findUniqueOrThrow({ where: { id: note.id } });
  assert.ok(deleted.deletedAt);
  assert.equal(deleted.version, 2);
  assert.deepEqual(deleted.payload, { title, blocks });
  const seq = BigInt(result.seq);
  const { actor, kind, subjectId, subjectType } = await db.event.findUniqueOrThrow({ where: { seq } });
  assert.deepEqual({ actor, kind, subjectId, subjectType }, {
    actor: 'user', kind: 'note.deleted', subjectId: note.id, subjectType: 'item',
  });

  async function checkList(query: string, visible: boolean) {
    const response = await app.inject({ url: '/api/notes?' + query, headers });
    assert.equal(response.statusCode, 200);
    const { notes } = noteListResponseSchema.parse(response.json()).data;
    assert.equal(notes.some(({ id }) => id === note.id), visible);
  }
  const search = new URLSearchParams({ q: title }).toString();
  await checkList('limit=100', false);
  await checkList(search, false);
  const hidden = await getNote(note.id);
  assert.equal(hidden.statusCode, 404);

  const undone = await undo(result.seq);
  assert.equal(undone.statusCode, 200);
  const restored = await db.item.findUniqueOrThrow({ where: { id: note.id } });
  assert.equal(restored.deletedAt, null);
  assert.equal(restored.version, 3);
  const undoSeq = BigInt(undone.json<{ data: { seq: string } }>().data.seq);
  const undoneEvent = await db.event.findUniqueOrThrow({ where: { seq: undoSeq } });
  assert.deepEqual([undoneEvent.actor, undoneEvent.kind, undoneEvent.subjectId, undoneEvent.undoesSeq],
    ['user', 'note.undone', note.id, seq]);
  assert.equal((await undo(result.seq)).statusCode, 409);
  await checkList('limit=100', true);
  await checkList(search, true);
  const detail = await getNote(note.id);
  assert.equal(detail.statusCode, 200);
  assert.deepEqual(noteDetailResponseSchema.parse(detail.json()).data.blocks, blocks);
  t.diagnostic(`POST /api/actions/note.delete ${202}; approve ${approved.statusCode}; detail ${hidden.statusCode}; undo ${undone.statusCode}; detail ${detail.statusCode}`);
  t.diagnostic(`actor=${actor} kind=${kind} subject_id=${subjectId} version=${deleted.version}->${restored.version}`);
});

test('A4 删除审批遇到旧版本或并发请求时只写一条删除事件', async () => {
  const note = await create('并发删除验收');
  const stale = await requestNoteDeletion(note.id, note.version);
  assert.equal((await action('update', { id: note.id, base_version: 1, title: '更新后的笔记' })).statusCode, 200);
  assert.equal((await approveNoteDeletion(stale)).statusCode, 409);
  assert.equal((await getNote(note.id)).statusCode, 200);
  assert.equal(await db.event.count({ where: { subjectId: note.id, kind: 'note.deleted' } }), 0);

  const approvals = await Promise.all([requestNoteDeletion(note.id, 2), requestNoteDeletion(note.id, 2)]);
  const responses = await Promise.all(approvals.map(approveNoteDeletion));
  assert.deepEqual(responses.map(({ statusCode }) => statusCode).sort(), [200, 409]);
  assert.equal(await db.event.count({ where: { subjectId: note.id, kind: 'note.deleted' } }), 1);
  assert.equal((await db.item.findUniqueOrThrow({ where: { id: note.id } })).version, 3);
});
