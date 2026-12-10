import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { auditResponseSchema, revokeDeviceInputSchema } from '@selfhub/shared';
import { buildApp } from '../src/app.js';
import { initializeAccount } from '../src/auth-password.js';
import { Prisma, PrismaClient } from '../src/generated/prisma/client.js';
import { defineAction } from '../src/registry.js';
import { appendEvent } from '../src/db/events.js';

const schema = 'review_test_' + randomBytes(8).toString('hex');
const password = randomBytes(24).toString('hex');
let db: PrismaClient;

before(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), '审批测试需要本地 PostgreSQL');
  url.searchParams.set('schema', schema);
  const databaseUrl = url.toString();
  process.env.AUTH_JWT_SECRET = randomBytes(32).toString('hex');
  process.env.NODE_ENV = 'development';
  execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: databaseUrl }, encoding: 'utf8',
  });
  db = new PrismaClient({ datasourceUrl: databaseUrl });
  assert.equal(await initializeAccount(db, password), true);
});

after(async () => {
  if (!db) return;
  try {
    await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
  } finally {
    await db.$disconnect();
  }
});

async function login(app: ReturnType<typeof buildApp>) {
  const response = await app.inject({
    method: 'POST', url: '/api/auth/login', payload: { username: 'self', password },
  });
  assert.equal(response.statusCode, 200);
  return response.json<{ data: { accessToken: string; deviceId: string } }>().data;
}

test('活动日志中已撤销事件不可再撤销', async (t) => {
  const app = buildApp({ logger: false, db });
  t.after(() => app.close());
  const { accessToken } = await login(app);
  const headers = { authorization: 'Bearer ' + accessToken };
  const created = await app.inject({
    method: 'POST', url: '/api/actions/task.create', headers, payload: { title: '活动日志撤销测试' },
  });
  assert.equal(created.statusCode, 200);
  const { seq } = created.json<{ data: { seq: string } }>().data;

  async function readEvent() {
    const response = await app.inject({ method: 'GET', url: '/api/activity', headers });
    assert.equal(response.statusCode, 200);
    const event = auditResponseSchema.parse(response.json()).data.events.find((row) => row.seq === seq);
    assert.ok(event);
    return event;
  }

  assert.equal((await readEvent()).undoable, true);
  const undo = () => app.inject({ method: 'POST', url: '/api/events/' + seq + '/undo', headers });
  assert.equal((await undo()).statusCode, 200);
  const event = await readEvent();
  assert.equal(event.undone, true);
  assert.equal(event.undoable, false);
  const repeated = await undo();
  assert.equal(repeated.statusCode, 409);
  assert.equal(repeated.json<{ error: { code: string } }>().error.code, 'already_undone');
});

test('任务编辑、完成及重开递增版本，冲突以可撤销副本保留', async (t) => {
  const app = buildApp({ logger: false, db });
  t.after(() => app.close());
  const { accessToken } = await login(app);
  const headers = { authorization: 'Bearer ' + accessToken };
  const post = (url: string, payload?: Record<string, unknown>) => app.inject({ method: 'POST', url, headers, payload });
  const created = await post('/api/actions/task.create', { title: '版本测试', due: '2026-12-10', priority: 1 });
  assert.equal(created.statusCode, 200);
  const { id } = created.json<{ data: { id: string } }>().data;
  assert.equal((await post('/api/actions/task.update', { id, base_version: 1, title: '更新后的任务' })).statusCode, 200);
  assert.equal((await post('/api/actions/task.complete', { id, base_version: 2 })).statusCode, 200);
  assert.equal((await post('/api/actions/task.reopen', { id, base_version: 3 })).statusCode, 200);
  const conflict = await post('/api/actions/task.update', { id, base_version: 1, priority: 3 });
  assert.equal(conflict.statusCode, 409);
  const { conflict_copy: copy } = conflict.json<{ error: { conflict_copy: { id: string; seq: string } } }>().error;
  const original = await db.item.findUniqueOrThrow({ where: { id } });
  const duplicate = await db.item.findUniqueOrThrow({ where: { id: copy.id } });
  assert.equal(original.version, 4);
  assert.equal(duplicate.version, 1);
  assert.deepEqual(original.payload, { status: 'todo', due: '2026-12-10', priority: 1, project_id: null });
  assert.equal((await post('/api/events/' + copy.seq + '/undo')).statusCode, 200);
  const history = await db.event.findMany({ where: { subjectId: id }, orderBy: { seq: 'asc' } });
  assert.deepEqual(history.map(({ kind }) => kind), ['task.created', 'task.updated', 'task.completed', 'task.reopened']);
  assert.ok(history.every(({ actor }) => actor === 'user'));
  assert.equal((await post('/api/events/' + history[3]!.seq + '/undo')).statusCode, 200);
  const restored = await db.item.findUniqueOrThrow({ where: { id } });
  assert.equal(restored.version, 5);
  assert.deepEqual(restored.payload, { ...original.payload as Prisma.JsonObject, status: 'done' });
  t.diagnostic('创建 1 → 编辑 2 → 完成 3 → 重开 4 → 撤销重开 5；冲突副本可单独撤销');
});

test('AI 无撤销写入和删除需人工批准，动作与审批保留各自的操作者', async (t) => {
  const irreversible = defineAction({
    name: 'demo.irreversible', description: '测试不可撤销写入', params: revokeDeviceInputSchema,
    mode: 'cloud', tier: 'write', effects: 'local',
    async run({ deviceId }, { tx, actor }) {
      await appendEvent(tx, { actor, kind: 'demo.recorded', subjectType: 'device', subjectId: deviceId, payload: {} });
      return { recorded: true };
    },
  });
  const app = buildApp({ logger: false, db, actions: [irreversible] });
  t.after(() => app.close());
  const actor = await login(app);
  const headers = { authorization: 'Bearer ' + actor.accessToken };
  const task = await app.inject({ method: 'POST', url: '/api/actions/task.create', headers, payload: { title: '审批目标' } });
  assert.equal(task.statusCode, 200);
  const { id, version } = task.json<{ data: { id: string; version: number } }>().data;
  let rounds = 0;
  const models: string[] = [];
  const upstream = createServer(async (request, response) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of request) chunks.push(chunk as Uint8Array);
    const { model } = JSON.parse(Buffer.concat(chunks).toString()) as { model: string };
    models.push(model);
    if (model === 'test-primary') {
      response.writeHead(503).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const content = rounds++ === 0 ? {
      delta: { tool_calls: [
        { index: 0, id: 'approve_write', function: { name: 'demo__irreversible', arguments: JSON.stringify({ deviceId: actor.deviceId }) } },
        { index: 1, id: 'approve_delete', function: { name: 'task__delete', arguments: JSON.stringify({ id, base_version: version }) } },
        { index: 2, id: 'deny_bypass', function: { name: 'chat__usage', arguments: '{}' } },
      ] }, finish_reason: 'tool_calls',
    } : { delta: { content: '请到活动日志审批' }, finish_reason: 'stop' };
    response.end('data: ' + JSON.stringify({ choices: [content] }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const address = upstream.address();
  assert.ok(address && typeof address !== 'string');
  const priorBase = process.env.MODEL_BASE_URL;
  const priorKey = process.env.MODEL_API_KEY;
  const priorModel = process.env.MODEL_NAME;
  const priorFallback = process.env.MODEL_FALLBACK_NAME;
  process.env.MODEL_BASE_URL = 'http://127.0.0.1:' + address.port + '/v1';
  process.env.MODEL_API_KEY = randomBytes(32).toString('hex');
  process.env.MODEL_NAME = 'test-primary';
  process.env.MODEL_FALLBACK_NAME = 'test-fallback';
  t.after(() => {
    if (priorBase === undefined) delete process.env.MODEL_BASE_URL; else process.env.MODEL_BASE_URL = priorBase;
    if (priorKey === undefined) delete process.env.MODEL_API_KEY; else process.env.MODEL_API_KEY = priorKey;
    if (priorModel === undefined) delete process.env.MODEL_NAME; else process.env.MODEL_NAME = priorModel;
    if (priorFallback === undefined) delete process.env.MODEL_FALLBACK_NAME; else process.env.MODEL_FALLBACK_NAME = priorFallback;
  });
  const stream = await app.inject({
    method: 'POST', url: '/api/chat/stream', headers, payload: { message: '请测试审批', page: '/tasks' },
  });
  assert.equal(stream.statusCode, 200);
  assert.equal([...stream.payload.matchAll(/"status":"approval"/g)].length, 2);
  assert.ok(stream.payload.includes('"status":"failed"'));
  assert.ok(stream.payload.includes('"type":"done"'));
  assert.deepEqual(models, ['test-primary', 'test-primary', 'test-fallback', 'test-primary', 'test-primary', 'test-fallback']);
  const pending = await app.inject({ method: 'GET', url: '/api/approvals', headers });
  const actions = pending.json<{ data: { id: string; action: string; actor: string }[] }>().data;
  const requested = actions.filter(({ actor }) => actor === 'ai');
  assert.deepEqual(requested.map(({ action }) => action).sort(), ['demo.irreversible', 'task.delete']);
  assert.equal(await db.event.count({ where: { subjectId: id, kind: 'task.deleted' } }), 0);
  assert.equal(await db.event.count({ where: { kind: 'demo.recorded' } }), 0);
  for (const approval of requested) {
    const url = '/api/approvals/' + approval.id + '/approve';
    assert.equal((await app.inject({ method: 'POST', url })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url, headers })).statusCode, 200);
    assert.equal((await db.event.findFirstOrThrow({
      where: { subjectId: approval.id, kind: 'approval.executed' },
    })).actor, 'user');
  }
  const deletion = await db.event.findFirstOrThrow({ where: { kind: 'task.deleted', subjectId: id } });
  assert.equal(deletion.actor, 'ai');
  assert.equal((await db.event.findFirstOrThrow({ where: { kind: 'demo.recorded' } })).actor, 'ai');
  const undo = await app.inject({ method: 'POST', url: '/api/events/' + deletion.seq + '/undo', headers });
  assert.equal(undo.statusCode, 200);
  const restored = await db.item.findUniqueOrThrow({ where: { id } });
  assert.equal(restored.deletedAt, null);
  assert.equal(restored.version, 3);
  const forged = await app.inject({
    method: 'POST', url: '/api/actions/task.create', payload: { title: '伪造' },
    headers: { ...headers, 'x-selfhub-invocation': 'forged' },
  });
  assert.equal(forged.statusCode, 403);
  t.diagnostic('主模型两次 503 后降级；AI 写入与删除先 202；人工审批后 actor=ai；撤销恢复任务到 version=3；伪造内部身份 403');
});

test('外部动作在 executing 状态提交后才调用，最终结果另行提交', async (t) => {
  let signalEntered!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { signalEntered = resolve; });
  const proceed = new Promise<void>((resolve) => { release = resolve; });
  const approvals: string[] = [];
  const action = defineAction({
    name: 'demo.external', description: '测试外部审批', params: revokeDeviceInputSchema,
    mode: 'cloud', tier: 'external', effects: 'external',
    async run(input, ctx) {
      approvals.push(ctx.approvalId);
      const row = await db.approval.findUniqueOrThrow({ where: { id: ctx.approvalId } });
      const executionEvents = await db.event.findMany({
        where: { subjectType: 'approval', subjectId: row.id }, orderBy: { seq: 'asc' },
      });
      assert.equal(row.status, 'executing');
      assert.ok(row.executingAt);
      assert.deepEqual(executionEvents.map(({ kind }) => kind), ['approval.requested', 'approval.executing']);
      assert.equal('tx' in ctx, false);
      if (input.deviceId !== ctx.deviceId) throw new DOMException('Bearer synthetic-secret\nraw body', 'TimeoutError');
      signalEntered();
      await proceed;
      return { sent: true };
    },
  });
  const app = buildApp({ logger: false, db, actions: [action] });
  t.after(() => app.close());
  const { accessToken, deviceId } = await login(app);
  const headers = { authorization: 'Bearer ' + accessToken };
  async function queue(targetDeviceId: string) {
    const now = Date.now();
    const response = await app.inject({
      method: 'POST', url: '/api/actions/demo.external', headers, payload: { deviceId: targetDeviceId },
    });
    assert.equal(response.statusCode, 202);
    const { approvalId } = response.json<{ data: { approvalId: string } }>().data;
    const approval = await db.approval.findUniqueOrThrow({ where: { id: approvalId } });
    assert.ok(approval.expiresAt.getTime() >= now + 60 * 60_000);
    assert.ok(approval.expiresAt.getTime() <= Date.now() + 60 * 60_000);
    return approvalId;
  }
  const decide = (id: string, decision = 'approve') =>
    app.inject({ method: 'POST', url: '/api/approvals/' + id + '/' + decision, headers });

  const id = await queue(deviceId);
  const first = Promise.resolve(decide(id));
  try {
    await Promise.race([
      entered,
      first.then((response) => assert.fail('外部执行器尚未进入，批准请求已返回 ' + response.statusCode)),
    ]);
    assert.equal((await decide(id)).statusCode, 409);
    assert.equal((await decide(id, 'reject')).statusCode, 409);
  } finally {
    release();
    await first;
  }
  assert.equal((await first).statusCode, 200);
  const approved = await db.approval.findUniqueOrThrow({ where: { id } });
  assert.equal(approved.status, 'approved');
  assert.deepEqual(approved.result, { sent: true });
  assert.deepEqual(approvals, [id]);

  const failedId = await queue('00000000000000000000000000');
  assert.equal((await decide(failedId)).statusCode, 409);
  const failed = await db.approval.findUniqueOrThrow({ where: { id: failedId } });
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.result, {
    code: 'action_failed', errorName: 'TimeoutError', message: '外部服务响应超时。',
  });
  const events = await db.event.findMany({
    where: { subjectType: 'approval', subjectId: { in: [id, failedId] } }, orderBy: { seq: 'asc' },
  });
  assert.deepEqual(events.map(({ subjectId, kind }) => [subjectId, kind]), [
    [id, 'approval.requested'], [id, 'approval.executing'], [id, 'approval.executed'],
    [failedId, 'approval.requested'], [failedId, 'approval.executing'], [failedId, 'approval.failed'],
  ]);
});

test('人工标记卡住的执行后可重新批准，迟到的旧执行无法写回', async (t) => {
  let notifyFirst!: () => void;
  let notifySecond!: () => void;
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const firstEntered = new Promise<void>((resolve) => { notifyFirst = resolve; });
  const secondEntered = new Promise<void>((resolve) => { notifySecond = resolve; });
  const firstRelease = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const secondRelease = new Promise<void>((resolve) => { releaseSecond = resolve; });
  const approvals: string[] = [];
  const action = defineAction({
    name: 'demo.retry', description: '测试外部审批恢复', params: revokeDeviceInputSchema,
    mode: 'cloud', tier: 'external', effects: 'external',
    async run(_input, { approvalId }) {
      approvals.push(approvalId);
      if (approvals.length === 1) {
        notifyFirst();
        await firstRelease;
        return { attempt: 1 };
      }
      notifySecond();
      await secondRelease;
      return { attempt: 2 };
    },
  });
  const app = buildApp({ logger: false, db, actions: [action] });
  t.after(() => app.close());
  const { accessToken, deviceId } = await login(app);
  const headers = { authorization: 'Bearer ' + accessToken };
  const queued = await app.inject({
    method: 'POST', url: '/api/actions/demo.retry', headers, payload: { deviceId },
  });
  assert.equal(queued.statusCode, 202);
  const { approvalId } = queued.json<{ data: { approvalId: string } }>().data;
  const decide = (decision: 'approve' | 'mark-failed') =>
    app.inject({ method: 'POST', url: '/api/approvals/' + approvalId + '/' + decision, headers });
  const first = Promise.resolve(decide('approve'));
  let second: typeof first | undefined;
  try {
    await Promise.race([firstEntered, first.then(() => assert.fail('首轮执行未启动'))]);
    assert.equal((await decide('mark-failed')).statusCode, 409);
    const row = await db.approval.findUniqueOrThrow({ where: { id: approvalId } });
    assert.ok(row.executingAt);
    const clock = t.mock.method(Date, 'now', () => row.executingAt!.getTime() + 5 * 60_000 + 1);
    try {
      assert.equal((await decide('mark-failed')).statusCode, 200);
    } finally {
      clock.mock.restore();
    }
    const failed = await db.approval.findUniqueOrThrow({ where: { id: approvalId } });
    assert.equal(failed.status, 'failed');
    assert.deepEqual(failed.result, { code: 'execution_stalled' });
    second = Promise.resolve(decide('approve'));
    await Promise.race([secondEntered, second.then(() => assert.fail('第二轮执行未启动'))]);
    releaseFirst();
    const late = await first;
    assert.equal(late.statusCode, 409);
    assert.equal(late.json().error.code, 'approval_attempt_superseded');
    assert.equal((await db.approval.findUniqueOrThrow({ where: { id: approvalId } })).status, 'executing');
  } finally {
    releaseFirst();
    releaseSecond();
    await Promise.all([first, second]);
  }
  assert.equal((await second)?.statusCode, 200);
  const approved = await db.approval.findUniqueOrThrow({ where: { id: approvalId } });
  assert.equal(approved.status, 'approved');
  assert.deepEqual(approved.result, { attempt: 2 });
  assert.deepEqual(approvals, [approvalId, approvalId]);
  const events = await db.event.findMany({ where: { subjectId: approvalId }, orderBy: { seq: 'asc' } });
  assert.deepEqual(events.map(({ kind }) => kind), [
    'approval.requested', 'approval.executing', 'approval.failed', 'approval.executing', 'approval.executed',
  ]);
});

test('语义校验在 Zod 通过后及事务前运行，问题列表不进入注册表', async (t) => {
  const app = buildApp({ logger: false, db });
  t.after(() => app.close());
  const { accessToken, deviceId } = await login(app);
  const headers = { authorization: 'Bearer ' + accessToken };
  const issue = { code: 'custom', path: ['deviceId'], message: '测试语义校验失败' } as const;
  const action = defineAction({
    name: 'demo.validate', description: '测试动作语义校验', params: revokeDeviceInputSchema,
    mode: 'cloud', tier: 'write', effects: 'local',
    validate(input) {
      assert.equal(input.deviceId, deviceId);
      return [{ ...issue, path: [...issue.path] }];
    },
    async run() { throw new Error('参数无效的动作不得执行'); },
  });
  class UnexpectedTransaction extends PrismaClient {
    override async $transaction(): Promise<never> {
      throw new Error('参数无效时不得开启事务');
    }
  }
  const unusedDb = new UnexpectedTransaction();
  const validated = buildApp({ logger: false, db: unusedDb, actions: [action] });
  t.after(async () => {
    await validated.close();
    await unusedDb.$disconnect();
  });
  const request = (payload: object) =>
    validated.inject({ method: 'POST', url: '/api/actions/demo.validate', headers, payload });
  assert.equal((await request({})).json().error.issues[0].code, 'invalid_type');
  const semanticError = await request({ deviceId });
  assert.equal(semanticError.statusCode, 400);
  assert.equal(semanticError.json().error.code, 'validation_failed');
  assert.deepEqual(semanticError.json().error.issues, [issue]);
  const manifest = await validated.inject({ method: 'GET', url: '/api/registry', headers });
  const publicAction = manifest.json<{ data: { actions: { name: string; params: object }[] } }>()
    .data.actions.find(({ name }) => name === 'demo.validate');
  assert.ok(publicAction);
  assert.doesNotMatch(JSON.stringify(publicAction), /语义校验失败|"validate":/);
});

test('动作与审批入口将 Prisma P2028 转为 409 action_timeout', async (t) => {
  const app = buildApp({ logger: false, db });
  t.after(() => app.close());
  const { accessToken, deviceId } = await login(app);
  const headers = { authorization: 'Bearer ' + accessToken };

  class TimedOutClient extends PrismaClient {
    override async $transaction(): Promise<never> {
      throw new Prisma.PrismaClientKnownRequestError('transaction expired', { code: 'P2028', clientVersion: '6.19.3' });
    }
  }
  const unavailableDb = new TimedOutClient();
  const timedOut = buildApp({ logger: false, db: unavailableDb });
  t.after(async () => {
    await timedOut.close();
    await unavailableDb.$disconnect();
  });
  for (const url of ['/api/actions/device.revoke', '/api/approvals/' + deviceId + '/approve', '/api/events/1/undo']) {
    const response = await timedOut.inject({ method: 'POST', url, headers, payload: { deviceId } });
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().error.code, 'action_timeout');
  }
});
