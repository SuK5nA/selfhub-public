import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { modelProfileListResponseSchema } from '@selfhub/shared';
import { buildApp } from '../src/app.js';
import { initializeAccount } from '../src/auth-password.js';
import { PrismaClient } from '../src/generated/prisma/client.js';

const schema = 'model_profiles_test_' + randomBytes(8).toString('hex');
const appSecret = randomBytes(32).toString('hex');
const modelSecret = randomBytes(24).toString('hex');
const received: Array<{ auth?: string; body: Record<string, unknown> }> = [];

const mockUpstream = createServer(async (request, response) => {
  let raw = '';
  for await (const chunk of request) raw += chunk;
  received.push({
    auth: request.headers.authorization,
    body: JSON.parse(raw) as Record<string, unknown>,
  });
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  response.end(
    'data: ' + JSON.stringify({ choices: [{ delta: { content: '自定义模型源回复正常' }, finish_reason: 'stop' }] })
    + '\n\ndata: [DONE]\n\n',
  );
});

let db: PrismaClient;
let app: ReturnType<typeof buildApp>;
let headers: { authorization: string };

before(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), '测试需要本地 PostgreSQL');
  url.searchParams.set('schema', schema);
  process.env.AUTH_JWT_SECRET = appSecret;
  process.env.MODEL_SECRET_KEY = modelSecret;
  execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: url.toString() }, encoding: 'utf8',
  });
  db = new PrismaClient({ datasourceUrl: url.toString() });
  const password = randomBytes(24).toString('hex');
  assert.equal(await initializeAccount(db, password), true);
  await new Promise<void>((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
  const address = mockUpstream.address();
  assert.ok(address && typeof address !== 'string');
  process.env.MODEL_BASE_URL = 'http://127.0.0.1:' + address.port + '/v1';
  process.env.MODEL_API_KEY = 'sk-env-fallback-1234';
  process.env.MODEL_NAME = 'env-default-model';
  app = buildApp({ logger: false, db, connectorPoll: false, servicePoll: false });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'self', password } });
  assert.equal(login.statusCode, 200);
  headers = { authorization: 'Bearer ' + login.json<{ data: { accessToken: string } }>().data.accessToken };
});

after(async () => {
  await app?.close();
  if (mockUpstream.listening) await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
  if (!db) return;
  try {
    await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
  } finally {
    await db.$disconnect();
  }
});

test('模型来源：加密保存、脱敏读取、按思考档位对话及撤销删除', async () => {
  const addr = mockUpstream.address();
  assert.ok(addr && typeof addr !== 'string');
  const secretKey = 'sk-custom-secret-9988';
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/actions/model.profile_create',
    headers,
    payload: {
      title: '自定义测试源',
      base_url: `http://127.0.0.1:${addr.port}/v1`,
      api_key: secretKey,
      model_name: 'gpt-custom-pro',
      max_context_tokens: 64_000,
      max_output_tokens: 4096,
      thinking_level: 'high',
      is_default: true,
    },
  });
  assert.equal(createRes.statusCode, 200);
  const created = createRes.json<{ ok: true; data: { id: string; version: number; seq: string; key_hint: string } }>().data;
  assert.equal(created.version, 1);
  assert.equal(created.key_hint, 'sk-****9988');

  const listRes = await app.inject({ method: 'GET', url: '/api/model-profiles', headers });
  assert.equal(listRes.statusCode, 200);
  const rawListText = listRes.body;
  assert.equal(rawListText.includes(secretKey), false);
  assert.equal(rawListText.includes('encrypted_key'), false);
  const parsed = modelProfileListResponseSchema.parse(listRes.json()).data;
  assert.equal(parsed.secret_configured, true);
  assert.equal(parsed.profiles[0]!.id, created.id);
  assert.equal(parsed.profiles[0]!.thinking_level, 'high');

  const eventRows = await db.event.findMany({ where: { subjectId: created.id } });
  assert.equal(eventRows.length, 1);
  assert.equal(JSON.stringify(eventRows[0]!.payload).includes(secretKey), false);

  const streamRes = await app.inject({
    method: 'POST',
    url: '/api/chat/stream',
    headers,
    payload: {
      message: '你好',
      page: '/ai',
      model_profile_id: created.id,
    },
  });
  assert.equal(streamRes.statusCode, 200);
  assert.match(streamRes.body, /自定义模型源回复正常/);
  assert.equal(received.length, 1);
  assert.equal(received[0]!.auth, 'Bearer ' + secretKey);
  assert.equal(received[0]!.body.model, 'gpt-custom-pro');
  assert.equal(received[0]!.body.max_tokens, 4096);
  assert.equal(received[0]!.body.reasoning_effort, 'high');

  // 更新但不重新提交 api_key，保留原加密密钥
  const updateRes = await app.inject({
    method: 'POST',
    url: '/api/actions/model.profile_update',
    headers,
    payload: {
      id: created.id,
      base_version: 1,
      model_name: 'deepseek/deepseek-reasoner',
      thinking_level: 'medium',
    },
  });
  assert.equal(updateRes.statusCode, 200);

  // 软删除并撤销恢复
  const deleteRes = await app.inject({
    method: 'POST',
    url: '/api/actions/model.profile_delete',
    headers,
    payload: { id: created.id, base_version: 2 },
  });
  assert.equal(deleteRes.statusCode, 200);
  const delSeq = deleteRes.json<{ data: { seq: string } }>().data.seq;
  const afterDelete = modelProfileListResponseSchema.parse((await app.inject({ method: 'GET', url: '/api/model-profiles', headers })).json()).data;
  assert.equal(afterDelete.profiles.some((p) => p.id === created.id), false);

  const undoRes = await app.inject({ method: 'POST', url: `/api/events/${delSeq}/undo`, headers });
  assert.equal(undoRes.statusCode, 200);
  const afterUndo = modelProfileListResponseSchema.parse((await app.inject({ method: 'GET', url: '/api/model-profiles', headers })).json()).data;
  assert.equal(afterUndo.profiles.some((p) => p.id === created.id), true);
});

test('模型来源：拒绝非 HTTPS 公网地址及缺少加密主密钥的写入', async () => {
  const badUrlRes = await app.inject({
    method: 'POST',
    url: '/api/actions/model.profile_create',
    headers,
    payload: {
      title: '不安全地址',
      base_url: 'http://example.com/v1',
      api_key: 'sk-test-12345678',
      model_name: 'gpt-4o',
    },
  });
  assert.equal(badUrlRes.statusCode, 400);

  const prev = process.env.MODEL_SECRET_KEY;
  delete process.env.MODEL_SECRET_KEY;
  try {
    const addr = mockUpstream.address();
    assert.ok(addr && typeof addr !== 'string');
    const noSecretRes = await app.inject({
      method: 'POST',
      url: '/api/actions/model.profile_create',
      headers,
      payload: {
        title: '无主密钥',
        base_url: `http://127.0.0.1:${addr.port}/v1`,
        api_key: 'sk-test-12345678',
        model_name: 'gpt-4o',
      },
    });
    assert.equal(noSecretRes.statusCode, 503);
  } finally {
    process.env.MODEL_SECRET_KEY = prev;
  }
});
