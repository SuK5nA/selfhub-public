import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { cardListResponseSchema, cardTemplateListResponseSchema } from '@selfhub/shared';
import { buildApp } from '../src/app.js';
import { initializeAccount } from '../src/auth-password.js';
import { PrismaClient } from '../src/generated/prisma/client.js';

const schema = 'cards_test_' + randomBytes(8).toString('hex');
const appSecret = randomBytes(32).toString('hex');

const mockUpstream = createServer(async (request, response) => {
  let raw = '';
  for await (const chunk of request) raw += chunk;
  const body = JSON.parse(raw) as {
    messages: Array<{ role: string; content: string | null }>;
    tools?: Array<{ function: { name: string } }>;
  };
  const last = body.messages.at(-1);
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  if (last?.role === 'user') {
    assert.ok(body.tools?.some((t) => t.function.name === 'card__create'));
    response.write('data: ' + JSON.stringify({
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id: 'call_card_1',
            function: {
              name: 'card__create',
              arguments: JSON.stringify({
                title: 'AI 生成倒计时',
                tone: 'b',
                w2: false,
                pages: ['home', 'tasks'],
                tpl: 'AI 组合生成',
                blocks: [
                  { type: 'countdown', label: '距离发布日', target: '2026-12-31', start: '2026-12-01' },
                  { type: 'markdown', text: 'AI 制卡测试说明' },
                ],
              }),
            },
          }],
        },
        finish_reason: 'tool_calls',
      }],
    }) + '\n\n');
  } else {
    response.write('data: ' + JSON.stringify({
      choices: [{ delta: { content: '已为你生成卡片「AI 生成倒计时」。' }, finish_reason: 'stop' }],
    }) + '\n\n');
  }
  response.end('data: [DONE]\n\n');
});

let db: PrismaClient;
let app: ReturnType<typeof buildApp>;
let headers: { authorization: string };

before(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), '测试需要本地 PostgreSQL');
  url.searchParams.set('schema', schema);
  process.env.AUTH_JWT_SECRET = appSecret;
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
  process.env.MODEL_API_KEY = 'sk-cards-test-1234';
  process.env.MODEL_NAME = 'cards-fixture-model';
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

test('卡片与模板：注册表导出、CRUD、版本冲突、安全校验、撤销及 AI 调用 card.create', async () => {
  // 1. 注册表导出（含 card / card_template 模块与 JSON Schema）
  const regRes = await app.inject({ method: 'GET', url: '/api/registry', headers });
  assert.equal(regRes.statusCode, 200);
  const reg = regRes.json<{
    data: {
      modules: Array<{ type: string }>;
      actions: Array<{ name: string; undoable: boolean; params: Record<string, unknown> }>;
    };
  }>().data;
  assert.ok(reg.modules.some((m) => m.type === 'card'));
  assert.ok(reg.modules.some((m) => m.type === 'card_template'));
  const cardCreateDef = reg.actions.find((a) => a.name === 'card.create');
  assert.ok(cardCreateDef && cardCreateDef.undoable);
  assert.equal(cardCreateDef.params.$schema, 'http://json-schema.org/draft-07/schema#');

  // 2. 模板创建、读取、更新与撤销
  const tplRes = await app.inject({
    method: 'POST',
    url: '/api/actions/card_template.create',
    headers,
    payload: {
      name: '每日习惯模板',
      tone: 'g',
      w2: false,
      blocks: ['counter', 'checklist'],
      desc: '计数器与打卡清单',
    },
  });
  assert.equal(tplRes.statusCode, 200);
  const tplCreated = tplRes.json<{ data: { id: string; version: number; seq: string } }>().data;

  const tplListRes = await app.inject({ method: 'GET', url: '/api/card-templates', headers });
  assert.equal(tplListRes.statusCode, 200);
  const templates = cardTemplateListResponseSchema.parse(tplListRes.json()).data.templates;
  assert.equal(templates.length, 1);
  assert.equal(templates[0]!.name, '每日习惯模板');

  // 3. 拒绝不安全的 javascript: URL
  const badUrlRes = await app.inject({
    method: 'POST',
    url: '/api/actions/card.create',
    headers,
    payload: {
      title: '危险链接卡',
      blocks: [{
        type: 'button_group',
        buttons: [{ kind: 'nav', label: '点击', target: 'home', url: 'javascript:alert(1)' }],
      }],
    },
  });
  assert.equal(badUrlRes.statusCode, 400);

  // 4. 创建卡片、更新卡片、旧版本冲突 409、删除与撤销
  const createCardRes = await app.inject({
    method: 'POST',
    url: '/api/actions/card.create',
    headers,
    payload: {
      title: '本周冲刺',
      tone: 'y',
      w2: true,
      pages: ['home', 'tasks', 'home'],
      tpl: tplCreated.id,
      blocks: [
        { type: 'query_list', label: '高优任务', source: 'tasks_p1', limit: 3 },
        { type: 'progress', label: '完成度', current: 2, target: 5, unit: '项' },
      ],
    },
  });
  assert.equal(createCardRes.statusCode, 200);
  const cardData = createCardRes.json<{ data: { id: string; version: number; seq: string } }>().data;

  const updateRes = await app.inject({
    method: 'POST',
    url: '/api/actions/card.update',
    headers,
    payload: { id: cardData.id, base_version: 1, title: '本周 P1 冲刺', tone: 'g', size: '0.5x0.5', density: 'compact' },
  });
  assert.equal(updateRes.statusCode, 200);
  const updated = updateRes.json<{ data: { version: number; seq: string } }>().data;
  assert.equal(updated.version, 2);

  const afterSizeUpdate = cardListResponseSchema.parse((await app.inject({ method: 'GET', url: '/api/cards', headers })).json()).data.cards;
  assert.equal(afterSizeUpdate[0]!.size, '0.5x0.5');
  assert.equal(afterSizeUpdate[0]!.w2, false);
  assert.equal(afterSizeUpdate[0]!.density, 'compact');

  // 旧版本冲突 409
  const conflictRes = await app.inject({
    method: 'POST',
    url: '/api/actions/card.update',
    headers,
    payload: { id: cardData.id, base_version: 1, title: '过期写入' },
  });
  assert.equal(conflictRes.statusCode, 409);

  // 撤销 update -> 回到原标题和色调
  const undoUpdateRes = await app.inject({ method: 'POST', url: `/api/events/${updated.seq}/undo`, headers });
  assert.equal(undoUpdateRes.statusCode, 200);
  const afterUndo = cardListResponseSchema.parse((await app.inject({ method: 'GET', url: '/api/cards', headers })).json()).data.cards;
  assert.equal(afterUndo[0]!.title, '本周冲刺');
  assert.equal(afterUndo[0]!.tone, 'y');
  assert.equal(afterUndo[0]!.version, 3);

  // 删除与撤销删除
  const delRes = await app.inject({
    method: 'POST',
    url: '/api/actions/card.delete',
    headers,
    payload: { id: cardData.id, base_version: 3 },
  });
  assert.equal(delRes.statusCode, 202);
  const approvalId = delRes.json<{ data: { approvalId: string } }>().data.approvalId;
  const approveRes = await app.inject({ method: 'POST', url: `/api/approvals/${approvalId}/approve`, headers });
  assert.equal(approveRes.statusCode, 200);
  const delSeq = approveRes.json<{ data: { result: { seq: string } } }>().data.result.seq;
  assert.equal(cardListResponseSchema.parse((await app.inject({ method: 'GET', url: '/api/cards', headers })).json()).data.cards.length, 0);

  const undoDelRes = await app.inject({ method: 'POST', url: `/api/events/${delSeq}/undo`, headers });
  assert.equal(undoDelRes.statusCode, 200);
  assert.equal(cardListResponseSchema.parse((await app.inject({ method: 'GET', url: '/api/cards', headers })).json()).data.cards.length, 1);

  // 5. AI 对话调用 card__create
  const chatRes = await app.inject({
    method: 'POST',
    url: '/api/chat/stream',
    headers,
    payload: { message: '帮我建一张新年倒计时卡片', page: '/cards' },
  });
  assert.equal(chatRes.statusCode, 200);
  assert.ok(chatRes.body.includes('"name":"card.create"'));
  assert.ok(chatRes.body.includes('AI 生成倒计时'));

  const finalCards = cardListResponseSchema.parse((await app.inject({ method: 'GET', url: '/api/cards', headers })).json()).data.cards;
  assert.equal(finalCards.length, 2);
  const aiEvent = await db.event.findFirstOrThrow({ where: { kind: 'card.created', actor: 'ai' } });
  assert.equal(aiEvent.subjectType, 'item');
});
