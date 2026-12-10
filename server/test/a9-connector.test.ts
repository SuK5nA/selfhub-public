import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { connectorStatusResponseSchema, githubIssueListResponseSchema } from '@selfhub/shared';
import { buildApp } from '../src/app.js';
import { initializeAccount } from '../src/auth-password.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { syncInterval } from '../src/connector-actions.js';

async function setup(t: TestContext, githubFetch?: typeof fetch, connectorPoll = false) {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
  const schema = 'a9_test_' + randomBytes(8).toString('hex');
  url.searchParams.set('schema', schema);
  const env = { ...process.env, DATABASE_URL: url.href };
  delete (env as NodeJS.ProcessEnv).GITHUB_TOKEN;
  execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], { env });
  const db = new PrismaClient({ datasourceUrl: url.href });
  const app = buildApp({ db, logger: false, githubFetch, connectorPoll });
  t.after(async () => {
    await app.close();
    try { await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE'); }
    finally { await db.$disconnect(); }
  });
  const previousAuth = process.env.AUTH_JWT_SECRET;
  process.env.AUTH_JWT_SECRET = randomBytes(32).toString('hex');
  t.after(() => {
    if (previousAuth === undefined) delete process.env.AUTH_JWT_SECRET;
    else process.env.AUTH_JWT_SECRET = previousAuth;
  });
  const password = randomBytes(24).toString('hex');
  await initializeAccount(db, password);
  const loggedIn = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'self', password } });
  assert.equal(loggedIn.statusCode, 200);
  const { data } = loggedIn.json<{ data: { accessToken: string } }>();
  const headers = { authorization: 'Bearer ' + data.accessToken };
  return {
    app, db, headers,
    get: (path: string) => app.inject({ method: 'GET', url: '/api/' + path, headers }),
    post: (path: string, payload?: object) => app.inject({
      method: 'POST', url: '/api/' + path, headers, ...(payload && { payload }),
    }),
  };
}

async function until<T>(read: () => Promise<T>, accept: (value: T) => boolean, timeout = 7000) {
  const end = Date.now() + timeout;
  do {
    const result = await read();
    if (accept(result)) return result;
    await delay(40);
  } while (Date.now() < end);
  assert.fail('GitHub sync did not reach expected status');
}

test('A9 mock HTTP：分页、跳过 PR、增量更新、退避、断开与自动调度', async (t) => {
  const token = randomBytes(24).toString('hex');
  const prior = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = token;
  t.after(() => {
    if (prior === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prior;
  });
  const requests: URL[] = [];
  let authorized = true;
  let upstreamStatus = 200;
  let rateLimited = false;
  let secondPageFailure = false;
  let changed = false;
  const initial = '2026-12-01T00:00:01Z';
  const newer = '2026-12-01T00:00:10Z';
  const repo = { owner: 'example', repo: 'test_repo' };
  function issue(number: number, title: string, state = 'open', updated_at = initial) {
    return { number, title, state, updated_at, labels: [{ name: 'test' }] };
  }
  const mock = createServer((request, response) => {
    authorized &&= request.headers.authorization === 'Bearer ' + token;
    const url = new URL(request.url!, 'http://localhost');
    requests.push(url);
    const status = url.searchParams.get('page') === '2' && secondPageFailure ? 503 : upstreamStatus;
    response.writeHead(status, {
      'Content-Type': 'application/json', ...(rateLimited && { 'Retry-After': '120', 'X-RateLimit-Remaining': '0' }),
    });
    if (status !== 200) {
      response.end(JSON.stringify({ message: 'upstream error body', echo: token }));
      return;
    }
    const body = url.searchParams.get('since') ? [
      changed ? issue(1, 'new title', 'open', newer) : issue(1, 'original'),
      changed ? issue(2, 'keep', 'closed', newer) : issue(2, 'keep'),
    ] : url.searchParams.get('page') === '1' ? [
      issue(1, 'original'),
      ...Array.from({ length: 99 }, (_, index) => ({ ...issue(index + 3, 'PR'), pull_request: {} })),
    ] : [issue(2, 'keep')];
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((done) => mock.listen(0, '127.0.0.1', done));
  t.after(() => { mock.closeAllConnections(); mock.close(); });
  const address = mock.address();
  assert.ok(address && typeof address !== 'string');
  const fetchMock: typeof fetch = (input, options) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.github.com');
    return fetch('http://127.0.0.1:' + address.port + url.pathname + url.search, options);
  };
  const f = await setup(t, fetchMock, true);
  const status = async () => connectorStatusResponseSchema.parse((await f.get('connectors')).json()).data;
  const rows = async () => githubIssueListResponseSchema.parse((await f.get('connectors/issues')).json()).data.issues;
  assert.equal((await f.app.inject({ method: 'GET', url: '/api/connectors' })).statusCode, 401);
  assert.equal((await f.post('actions/connector.claim', {})).statusCode, 404);
  const registry = (await f.get('registry')).json().data;
  assert.equal(registry.actions.some(({ name }: { name: string }) => name.startsWith('connector.')), false);
  const internalNames = new Set<string>(registry.internal_actions.map(({ name }: { name: string }) => name));
  for (const name of [
    'connector.connect', 'connector.disconnect', 'connector.schedule',
    'connector.claim', 'connector.apply', 'connector.finish', 'service.auto_record',
  ]) {
    assert.ok(internalNames.has(name), 'Missing internal action: ' + name);
  }
  assert.ok(registry.internal_actions.every((action: { undoable: boolean; undo_reason?: string }) =>
    action.undoable === false && action.undo_reason));
  const otherWorker = buildApp({ db: f.db, logger: false, githubFetch: fetchMock });
  t.after(() => otherWorker.close());
  const firstRequests = await Promise.all([
    f.post('connectors/connect', repo),
    otherWorker.inject({ method: 'POST', url: '/api/connectors/connect', headers: f.headers, payload: repo }),
  ]);
  assert.ok(firstRequests.every((result) => result.statusCode === 200));
  const first = await until(status, (value) => Boolean(value?.last_sync_at));
  assert.ok(first?.last_sync_at);
  assert.equal((await rows()).length, 2);
  assert.ok(authorized);
  assert.deepEqual(requests.map((url) => url.searchParams.get('page')), ['1', '2']);
  assert.equal(await f.db.event.count({ where: { kind: 'connector.started' } }), 1);
  const initialized = await f.db.connector.findUniqueOrThrow({ where: { kind: 'github' }, include: { job: true } });
  assert.equal(initialized.cursor?.toISOString(), '2026-12-01T00:00:01.000Z');
  assert.ok(initialized.job!.dueAt.getTime() - Date.parse(first.last_sync_at) > syncInterval - 5000);
  assert.ok(initialized.job!.dueAt.getTime() - Date.parse(first.last_sync_at) <= syncInterval);

  const sync = async () => {
    const previous = (await status())?.last_sync_at;
    assert.equal((await f.post('connectors/sync')).statusCode, 200);
    await until(status, (value) => value?.status === 'pending' && value.last_sync_at !== previous);
  };
  await sync();
  assert.equal(requests.at(-1)?.searchParams.get('since'), '2026-12-01T00:00:00.000Z');
  assert.equal(await f.db.event.count({ where: { kind: 'issue.created', actor: 'connector' } }), 2);
  changed = true;
  await sync();
  assert.deepEqual((await rows()).sort((a, b) => a.number - b.number).map(({ number, title, state, version }) =>
    [number, title, state, version]), [[1, 'new title', 'open', 2], [2, 'keep', 'closed', 2]]);
  const changedRows = await f.db.item.findMany({ where: { source: 'github' } });
  assert.equal(changedRows.length, 2);
  assert.ok(changedRows.every((row) => row.deletedAt === null));
  assert.equal(await f.db.event.count({ where: { kind: 'issue.updated', actor: 'connector' } }), 2);
  assert.equal((await f.db.connector.findUniqueOrThrow({ where: { kind: 'github' } })).cursor?.toISOString(),
    '2026-12-01T00:00:10.000Z');

  upstreamStatus = 403;
  assert.equal((await f.post('connectors/sync')).statusCode, 200);
  const denied = await until(status, (entry) => entry?.last_error === 'github_forbidden');
  assert.equal(denied?.status, 'retry');
  const failedAt = Date.now();
  const callsBefore = requests.length;
  assert.equal((await f.post('connectors/sync')).statusCode, 409);
  await delay(120);
  assert.equal(requests.length, callsBefore);
  assert.ok(Date.parse(denied!.next_sync_at!) >= failedAt + 55_000);
  assert.equal((await f.get('connectors')).body.includes(token), false);

  // Move only a failed test job's due date to exercise automatic retry without waiting a real minute.
  rateLimited = true;
  await f.db.connectorJob.update({ where: { connectorKind: 'github' }, data: { dueAt: new Date(0) } });
  const limited = await until(status, (entry) => entry?.last_error === 'github_rate_limited');
  assert.ok(Date.parse(limited!.next_sync_at!) >= Date.now() + 115_000);
  assert.equal((await f.db.connector.findUniqueOrThrow({ where: { kind: 'github' } })).cursor?.toISOString(),
    '2026-12-01T00:00:10.000Z');

  upstreamStatus = 200;
  rateLimited = false;
  await f.db.connectorJob.update({ where: { connectorKind: 'github' }, data: { dueAt: new Date(0) } });
  await until(status, (entry) => entry?.status === 'pending' && entry.last_error === null);
  assert.equal((await f.post('connectors/disconnect')).statusCode, 200);
  assert.equal((await status())?.enabled, false);
  assert.equal((await rows()).length, 2);
  assert.equal((await f.post('connectors/sync')).statusCode, 409);

  // First page can commit, but the cursor must stay unchanged if any later page fails.
  secondPageFailure = true;
  assert.equal((await f.post('connectors/connect', { owner: 'example', repo: 'other_repo' })).statusCode, 200);
  await until(status, (entry) => entry?.last_error === 'github_unavailable');
  assert.equal((await f.db.connector.findUniqueOrThrow({ where: { kind: 'github' } })).cursor, null);
  assert.equal((await rows()).length, 1);
  secondPageFailure = false;
  await f.db.connectorJob.update({ where: { connectorKind: 'github' }, data: { dueAt: new Date(0) } });
  await until(status, (entry) => entry?.status === 'pending');
  assert.equal((await rows()).length, 2);
  assert.ok((await f.db.event.findMany({ where: { kind: { startsWith: 'connector.' } } }))
    .every(({ actor, subjectId }) => actor === 'connector' && subjectId === 'github'));
  t.diagnostic('两 worker 只领取一次；两页，99 个 PR 跳过；重复同步无新增，标题和关闭状态各升到 v2；403、限流、失败页游标和自动重试通过');
});

const live = process.env.SELFHUB_A9_LIVE === '1';
test('A9 真实仓库只读验收', { skip: !live, timeout: 15 * 60_000 }, async (t) => {
  assert.ok(process.env.GITHUB_TOKEN?.trim(), 'GitHub credential is missing');
  const f = await setup(t);
  const repository = { owner: 'SuK5nA', repo: 'selfhub-a9-test' };
  const status = async () => connectorStatusResponseSchema.parse((await f.get('connectors')).json()).data;
  const rows = async () => githubIssueListResponseSchema.parse((await f.get('connectors/issues')).json()).data.issues;
  assert.equal((await f.post('connectors/connect', repository)).statusCode, 200);
  const initial = await until(status, (entry) => Boolean(entry?.last_sync_at || entry?.last_error));
  assert.ok(initial?.last_sync_at, initial?.last_error ?? 'No data imported');
  const original = (await rows()).filter(({ number }) => number === 1 || number === 2).sort((a, b) => a.number - b.number);
  assert.deepEqual(original.map(({ number, version }) => [number, version]), [[1, 1], [2, 1]]);
  const events = await f.db.event.findMany({ where: { kind: 'issue.created', actor: 'connector' }, orderBy: { seq: 'asc' } });
  assert.equal(events.length, 2);
  for (const event of events) {
    const item = await f.db.item.findUniqueOrThrow({ where: { id: event.subjectId } });
    console.log('LIVE baseline', item.externalId, 'v' + item.version, 'seq=' + event.seq, event.actor, event.kind);
  }
  if (process.env.SELFHUB_A9_WAIT_TITLE !== '1') return;
  console.log('LIVE waiting for user to edit issue #1');
  const deadline = Date.now() + 12 * 60_000;
  let found = false;
  while (Date.now() < deadline) {
    await delay(5000);
    const previous = (await status())?.last_sync_at;
    assert.equal((await f.post('connectors/sync')).statusCode, 200);
    const next = await until(status, (entry) => Boolean(entry?.last_error)
      || (entry?.status === 'pending' && entry.last_sync_at !== previous));
    assert.equal(next?.last_error, null);
    const current = (await rows()).find(({ number }) => number === 1);
    if (current?.title !== original[0]?.title) { found = true; break; }
  }
  assert.ok(found, 'Manual title change did not arrive during the verification window');
  const items = await f.db.item.findMany({ where: { source: 'github', type: 'issue' }, orderBy: { externalId: 'asc' } });
  assert.deepEqual(items.map(({ externalId, version }) => [externalId, version]), [
    ['suk5na/selfhub-a9-test#1', 2], ['suk5na/selfhub-a9-test#2', 1],
  ]);
  const update = await f.db.event.findFirstOrThrow({ where: { kind: 'issue.updated', actor: 'connector', subjectId: items[0]!.id } });
  assert.equal(await f.db.event.count({ where: { kind: 'issue.created' } }), 2);
  console.log('LIVE changed', items[0]!.externalId, 'v' + items[0]!.version, 'seq=' + update.seq, update.actor, update.kind, 'items=2');
});
