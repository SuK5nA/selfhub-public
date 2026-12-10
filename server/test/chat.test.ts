import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { chatHistorySchema, chatThreadSchema } from '@selfhub/shared';
import { buildApp } from '../src/app.js';
import { initializeAccount } from '../src/auth-password.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { ulid } from '../src/lib/ulid.js';

const schema = 'chat_record_test_' + randomBytes(8).toString('hex');
const action = '/api/actions/chat.record';
const input = { message: '本地模型测试', reply: '这是本地回答' };
const usage = {
  model: 'qwen4-35b-a3b-nvfp4', input_tokens: 12, output_tokens: 8, duration_ms: 900, cost: 0, failure: null,
};
const first = { ...input, usage };
const curl = promisify(execFile);
const appSecret = randomBytes(32).toString('hex');
const modelRequests: { tools?: { function: { name: string } }[]; messages: { role: string; content: string }[] }[] = [];
const model = createServer(async (request, response) => {
  try {
    let body = '';
    for await (const chunk of request) body += chunk;
    modelRequests.push(JSON.parse(body));
    const choice = modelRequests.length === 1 ? {
      delta: { tool_calls: [{ index: 0, id: 'local-record', function: {
        name: 'chat__record', arguments: JSON.stringify({ message: '未授权消息', reply: '未授权回答' }),
      } }] }, finish_reason: 'tool_calls',
    } : { delta: { content: '模型替身测试结束' }, finish_reason: 'stop' };
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end('data: ' + JSON.stringify({ choices: [choice] }) + '\n\ndata: [DONE]\n\n');
  } catch {
    response.writeHead(400).end();
  }
});
let db: PrismaClient;
let app: ReturnType<typeof buildApp>;
let origin: string;
let headers: { authorization: string };
let deviceId: string;

before(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), '对话测试需要本地 PostgreSQL');
  url.searchParams.set('schema', schema);
  process.env.AUTH_JWT_SECRET = appSecret;
  execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: url.toString() }, encoding: 'utf8',
  });
  db = new PrismaClient({ datasourceUrl: url.toString() });
  const password = randomBytes(24).toString('hex');
  assert.equal(await initializeAccount(db, password), true);
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
  const address = model.address();
  assert.ok(address && typeof address !== 'string');
  process.env.MODEL_BASE_URL = 'http://127.0.0.1:' + address.port;
  process.env.MODEL_API_KEY = randomBytes(32).toString('hex');
  process.env.MODEL_NAME = 'local-chat-test';
  delete process.env.MODEL_FALLBACK_NAME;
  app = buildApp({ logger: false, db, connectorPoll: false });
  origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const login = await app.inject({
    method: 'POST', url: '/api/auth/login', payload: { username: 'self', password },
  });
  assert.equal(login.statusCode, 200);
  const loginData = login.json<{ data: { accessToken: string; deviceId: string } }>().data;
  headers = { authorization: 'Bearer ' + loginData.accessToken };
  deviceId = loginData.deviceId;
});

after(async () => {
  await app?.close();
  if (model.listening) await new Promise<void>((resolve) => model.close(() => resolve()));
  if (!db) return;
  try {
    // Only drop the schema generated for this run.
    await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
  } finally {
    await db.$disconnect();
  }
});

function record(payload: object) {
  return app.inject({ method: 'POST', url: action, headers, payload });
}

async function counts() {
  const [threads, messages, events, usageRows] = await Promise.all([
    db.chatThread.count(), db.chatMessage.count(), db.event.count(), db.modelUsage.count(),
  ]);
  return { threads, messages, events, usageRows };
}

async function curlJson(path: string, body?: object) {
  const args = ['--silent', '--show-error', '--max-time', '10', '--header', '@-', '--write-out', '\n%{http_code}'];
  if (body) args.push('--json', JSON.stringify(body));
  const command = curl(process.platform === 'win32' ? 'curl.exe' : 'curl', [...args, origin + path]);
  command.child.stdin?.end('Authorization: ' + headers.authorization + '\n');
  const { stdout } = await command;
  const split = stdout.lastIndexOf('\n');
  return { status: Number(stdout.slice(split + 1)), body: JSON.parse(stdout.slice(0, split)) as unknown };
}

test('chat.record 通过 curl 新建和追加，按顺序保存消息、用量及审计事件', async (t) => {
  const created = await curlJson(action, { ...first, message: '  ' + input.message + '  ', reply: '  ' + input.reply + '  ' });
  assert.equal(created.status, 200);
  assert.ok(created.body && typeof created.body === 'object' && 'data' in created.body);
  const thread = chatThreadSchema.parse(created.body.data);
  assert.equal(thread.title, input.message);

  const result = await curlJson('/api/chat/threads/' + thread.id);
  assert.equal(result.status, 200);
  const history = chatHistorySchema.parse(result.body).data;
  assert.deepEqual(history.messages.map(({ role, text }) => [role, text]), [['user', input.message], ['assistant', input.reply]]);
  assert.deepEqual(history.usage, [{ ...usage, tools: [] }]);
  const user = history.messages[0]!;
  const assistant = history.messages[1]!;
  const measured = await db.modelUsage.findFirstOrThrow({ where: { threadId: thread.id } });
  const events = await db.event.findMany({ where: { subjectId: { in: [thread.id, measured.id] } }, orderBy: { seq: 'asc' } });
  assert.deepEqual(events.map(({ actor, kind, subjectType, subjectId, payload }) => ({ actor, kind, subjectType, subjectId, payload })), [
    { actor: 'user', kind: 'chat.sent', subjectType: 'chat_thread', subjectId: thread.id, payload: { message_id: user.id, byDeviceId: deviceId } },
    { actor: 'ai', kind: 'chat.replied', subjectType: 'chat_thread', subjectId: thread.id, payload: { message_id: assistant.id, byDeviceId: deviceId } },
    { actor: 'ai', kind: 'model.measured', subjectType: 'model_usage', subjectId: measured.id,
      payload: { model: usage.model, thread_id: thread.id, byDeviceId: deviceId } },
  ]);

  const beforeAppend = await counts();
  const followups = ['追加甲', '追加乙'];
  await Promise.all(followups.map(async (message) => {
    const appended = await record({ thread_id: thread.id, message, reply: message + '的回答' });
    assert.equal(appended.statusCode, 200);
    assert.deepEqual(appended.json(), { ok: true, data: thread });
  }));
  assert.deepEqual(await counts(), { ...beforeAppend, messages: beforeAppend.messages + 4, events: beforeAppend.events + 4 });
  const appended = chatHistorySchema.parse((await curlJson('/api/chat/threads/' + thread.id)).body).data;
  assert.deepEqual(appended.messages.slice(0, 2), history.messages);
  const [next, nextReply, last, lastReply] = appended.messages.slice(2);
  assert.deepEqual([next?.text, last?.text].sort(), followups.sort());
  assert.deepEqual([next?.role, nextReply?.role, last?.role, lastReply?.role], ['user', 'assistant', 'user', 'assistant']);
  assert.equal(nextReply?.text, next?.text + '的回答');
  assert.equal(lastReply?.text, last?.text + '的回答');
  assert.equal(modelRequests.length, 0);
  t.diagnostic(JSON.stringify({
    curlPost: created.status, thread, curlGet: result.status, roles: history.messages.map(({ role }) => role),
    events: events.map(({ seq, actor, kind, subjectType, subjectId }) =>
      ({ seq: seq.toString(), actor, kind, subject_type: subjectType, subject_id: subjectId })),
    concurrentAppends: 2, cost: measured.cost, tools: measured.tools, modelRequests: modelRequests.length,
  }));
});

test('chat.record 无效会话与中途写入失败均不留下部分记录', async (t) => {
  const before = await counts();
  const missing = await record({ ...first, thread_id: ulid() });
  assert.equal(missing.statusCode, 404);
  assert.deepEqual(missing.json(), { ok: false, error: { code: 'thread_not_found', message: '会话不存在' } });
  assert.equal((await record({ ...input, thread_id: 'bad-id' })).statusCode, 400);
  assert.equal((await record({ ...input, reply: '  ' })).statusCode, 400);
  assert.deepEqual(await counts(), before);

  // Force a failure after both message and audit writes, inside the temporary schema.
  await db.$executeRawUnsafe("ALTER TABLE model_usage ADD CONSTRAINT chat_record_test_failure CHECK (model <> 'reject-record')");
  try {
    const failed = await record({ ...input, usage: { ...usage, model: 'reject-record' } });
    assert.equal(failed.statusCode, 500);
    assert.deepEqual(await counts(), before);
  } finally {
    await db.$executeRawUnsafe('ALTER TABLE model_usage DROP CONSTRAINT chat_record_test_failure');
  }
  assert.equal(modelRequests.length, 0);
  t.diagnostic('unknown thread 404, invalid input 400, forced usage failure 500, new rows 0');
});

test('chat.record 对登录用户公开，AI 工具列表排除且拒绝强制调用', async (t) => {
  assert.equal((await app.inject({ method: 'POST', url: action, payload: input })).statusCode, 401);
  const response = await curlJson('/api/registry');
  assert.equal(response.status, 200);
  const { data } = response.body as { data: { actions: { name: string; tier: string; mode: string; undoable: boolean; undo_reason?: string }[] } };
  const declared = data.actions.find(({ name }) => name === 'chat.record');
  assert.ok(declared);
  const { name, tier, mode, undoable, undo_reason } = declared;
  assert.deepEqual({ name, tier, mode, undoable, undo_reason }, {
    name: 'chat.record', tier: 'write', mode: 'cloud', undoable: false, undo_reason: '对话为追加记录，不支持撤销',
  });
  assert.ok(!data.actions.some(({ name }) => ['chat.begin', 'chat.finish', 'chat.usage'].includes(name)));
  const approvalCount = await db.approval.count();
  const before = await counts();
  const stream = await app.inject({
    method: 'POST', url: '/api/chat/stream', headers, payload: { message: '验证 AI 工具权限', page: '/ai' },
  });
  assert.equal(stream.statusCode, 200);
  assert.equal(modelRequests.length, 2);
  const advertised = modelRequests[0]?.tools;
  assert.ok(advertised);
  assert.ok(advertised.some(({ function: tool }) => tool.name === 'task__list'));
  assert.ok(advertised.every(({ function: tool }) => tool.name !== 'chat__record'));
  const feedback = modelRequests[1]?.messages.find(({ role }) => role === 'tool');
  assert.ok(feedback);
  assert.deepEqual(JSON.parse(feedback.content), { ok: false, error: { code: 'invalid_tool_call' } });
  assert.match(stream.body, /"type":"done"/);
  assert.equal(await db.approval.count(), approvalCount);
  assert.equal(await db.chatThread.count(), before.threads + 1);
  assert.equal(await db.chatMessage.count(), before.messages + 2);
  t.diagnostic(JSON.stringify({ registry: { name, tier, mode, undoable, undo_reason }, advertisedToAi: false, aiResult: 'invalid_tool_call' }));
});
