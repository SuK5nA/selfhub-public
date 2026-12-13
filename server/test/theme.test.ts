import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { cardListResponseSchema, uiThemeResponseSchema } from '@selfhub/shared';
import { buildApp } from '../src/app.js';
import { initializeAccount } from '../src/auth-password.js';
import { PrismaClient } from '../src/generated/prisma/client.js';

const schema = 'theme_test_' + randomBytes(8).toString('hex');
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
    assert.ok(body.tools?.some((t) => t.function.name === 'ui_theme__update'));
    response.write('data: ' + JSON.stringify({
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id: 'call_theme_1',
            function: {
              name: 'ui_theme__update',
              arguments: JSON.stringify({
                base_preset: 'v6-dark',
                colors: { accent: '#10b981', bg: '#071412' },
                radius: 10,
              }),
            },
          }],
        },
        finish_reason: 'tool_calls',
      }],
    }) + '\n\n');
  } else {
    response.write('data: ' + JSON.stringify({
      choices: [{ delta: { content: '已将界面调整为护眼暗绿配色并设圆角 10px。' }, finish_reason: 'stop' }],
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
  process.env.MODEL_API_KEY = 'sk-theme-test-1234';
  process.env.MODEL_NAME = 'theme-fixture-model';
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

test('外观颜色自定义、AI 调色与撤销及卡片尺寸规格', async () => {
  const regRes = await app.inject({ method: 'GET', url: '/api/registry', headers });
  assert.equal(regRes.statusCode, 200);
  const reg = regRes.json<{
    data: {
      modules: Array<{ type: string }>;
      actions: Array<{ name: string; undoable: boolean }>;
    };
  }>().data;
  assert.ok(reg.modules.some((m) => m.type === 'ui_theme'));
  assert.equal(reg.actions.find((a) => a.name === 'ui_theme.update')?.undoable, true);

  const initRes = await app.inject({ method: 'GET', url: '/api/ui-theme', headers });
  assert.equal(initRes.statusCode, 200);
  const init = uiThemeResponseSchema.parse(initRes.json()).data;
  assert.equal(init.version, 0);
  assert.equal(init.base_preset, 'v6-dark');

  // AI chat invokes ui_theme.update
  const chatRes = await app.inject({
    method: 'POST',
    url: '/api/chat/stream',
    headers,
    payload: { message: '把界面改成护眼暗绿，圆角大一点', page: '/settings' },
  });
  assert.equal(chatRes.statusCode, 200);
  assert.ok(chatRes.body.includes('"name":"ui_theme.update"'));
  assert.ok(chatRes.body.includes('"status":"completed"'));

  const afterAi = uiThemeResponseSchema.parse((await app.inject({ method: 'GET', url: '/api/ui-theme', headers })).json()).data;
  assert.equal(afterAi.version, 1);
  assert.equal(afterAi.colors.accent, '#10b981');
  assert.equal(afterAi.colors.bg, '#071412');
  assert.equal(afterAi.radius, 10);

  // Verify audit event + undo restores default colors
  const eventsRes = await app.inject({ method: 'GET', url: '/api/activity?kind=ui_theme.updated', headers });
  assert.equal(eventsRes.statusCode, 200);
  const ev = eventsRes.json<{ data: { events: Array<{ seq: string; actor: string; undoable: boolean }> } }>().data.events[0];
  assert.ok(ev);
  assert.equal(ev.actor, 'ai');
  assert.equal(ev.undoable, true);

  const undoRes = await app.inject({ method: 'POST', url: `/api/events/${ev.seq}/undo`, headers });
  assert.equal(undoRes.statusCode, 200);
  const afterUndo = uiThemeResponseSchema.parse((await app.inject({ method: 'GET', url: '/api/ui-theme', headers })).json()).data;
  assert.equal(afterUndo.version, 2);
  assert.deepEqual(afterUndo.colors, {});
  assert.equal(afterUndo.radius, null);

  // Card size & density
  const createCard = await app.inject({
    method: 'POST',
    url: '/api/actions/card.create',
    headers,
    payload: {
      title: '尺寸测试卡',
      size: '2x2',
      density: 'compact',
      pages: ['home'],
      blocks: [{ type: 'metric', label: '测试', val: '42' }],
    },
  });
  assert.equal(createCard.statusCode, 200);
  const listCards = cardListResponseSchema.parse((await app.inject({ method: 'GET', url: '/api/cards', headers })).json()).data.cards;
  const created = listCards.find((c) => c.title === '尺寸测试卡');
  assert.ok(created);
  assert.equal(created.size, '2x2');
  assert.equal(created.w2, true);
  assert.equal(created.density, 'compact');
});

test('外观颜色校验拒绝非法色值、空提交与过期版本', async () => {
  const badHex = await app.inject({
    method: 'POST',
    url: '/api/actions/ui_theme.update',
    headers,
    payload: { colors: { accent: 'red' } },
  });
  assert.equal(badHex.statusCode, 400);

  const emptyPatch = await app.inject({
    method: 'POST',
    url: '/api/actions/ui_theme.update',
    headers,
    payload: {},
  });
  assert.equal(emptyPatch.statusCode, 400);

  const stale = await app.inject({
    method: 'POST',
    url: '/api/actions/ui_theme.update',
    headers,
    payload: { base_version: 99, colors: { accent: '#3b82f6' } },
  });
  assert.equal(stale.statusCode, 409);
});
