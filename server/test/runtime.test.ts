import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { buildApp } from '../src/app.js';
import { initializeAccount } from '../src/auth-password.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { auditResponseSchema, serviceListDataSchema, type ServiceCommand, type ServiceProbeResult, type Workspace } from '@selfhub/shared';

const schema = 'runtime_test_' + randomBytes(8).toString('hex');
const fullSmoke = process.env.SELFHUB_RUNTIME_SMOKE === '1';
const curl = promisify(execFile);
let app: ReturnType<typeof buildApp>;
let db: PrismaClient;
let origin: string;
let deviceId: string;
let password: string;
let headers: { authorization: string };
const openSockets = new Set<WebSocket>();

type Registration = { ok: true; data: { runtimeId: string; token: string } };
type RuntimeList = {
  ok: true;
  data: { runtimes: { id: string; deviceId: string; version: string | null; online: boolean; lastSeenAt: string | null }[] };
};

before(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
  url.searchParams.set('schema', schema);
  process.env.AUTH_JWT_SECRET = randomBytes(32).toString('hex');
  const migration = execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: url.toString() }, encoding: 'utf8',
  });
  assert.match(migration, /20261207000000_runtime/);
  if (fullSmoke) console.log(migration.trim().split(/\r?\n/).slice(-1)[0]);
  db = new PrismaClient({ datasourceUrl: url.toString() });
  password = randomBytes(24).toString('base64url');
  await initializeAccount(db, password);
  app = buildApp({ logger: false, db });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'self', password } });
  assert.equal(login.statusCode, 200);
  const loginData = login.json<{ data: { accessToken: string; deviceId: string } }>().data;
  deviceId = loginData.deviceId;
  headers = { authorization: 'Bearer ' + loginData.accessToken };
  origin = await app.listen({ port: 0, host: '127.0.0.1' });
});

after(async () => {
  for (const socket of openSockets) socket.close();
  await app?.close();
  if (!db) return;
  try {
    await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
  } finally {
    await db.$disconnect();
  }
});

function callRegister(payload: object, authHeaders: Record<string, string> = headers) {
  return app.inject({ method: 'POST', url: '/api/runtimes/register', headers: authHeaders, payload });
}

async function runCurl<T>(path: string, payload?: object) {
  // Header is passed through stdin rather than putting the bearer token in the command line.
  const argv = ['--silent', '--show-error', '--max-time', '10', '--header', '@-', '--write-out', '\n%{http_code}'];
  if (payload) argv.push('--json', JSON.stringify(payload));
  const command = curl(process.platform === 'win32' ? 'curl.exe' : 'curl', [...argv, origin + path]);
  command.child.stdin?.end('Authorization: ' + headers.authorization + '\n');
  const { stdout } = await command.catch(() => { throw new Error('curl 请求失败'); });
  const index = stdout.lastIndexOf('\n');
  return { status: Number(stdout.slice(index + 1)), body: JSON.parse(stdout.slice(0, index)) as T };
}

async function register(version?: string) {
  const payload = { capabilities: ['workspace.read'], ...(version && { version }) };
  if (fullSmoke) {
    const response = await runCurl<Registration>('/api/runtimes/register', payload);
    assert.equal(response.status, 201);
    return response.body.data;
  }
  const response = await callRegister(payload);
  assert.equal(response.statusCode, 201);
  assert.equal(response.headers['cache-control'], 'no-store');
  return response.json<Registration>().data;
}

async function list() {
  if (fullSmoke) {
    const response = await runCurl<RuntimeList>('/api/runtimes');
    assert.equal(response.status, 200);
    return response.body;
  }
  const response = await app.inject({ url: '/api/runtimes', headers });
  assert.equal(response.statusCode, 200);
  return response.json<RuntimeList>();
}

async function connect(runtimeOrigin = origin) {
  const socket = new WebSocket(new URL('/api/runtime/stream', runtimeOrigin));
  openSockets.add(socket);
  socket.addEventListener('close', () => openSockets.delete(socket), { once: true });
  await once(socket, 'open');
  return socket;
}

async function authenticate(token: string, runtimeOrigin = origin) {
  const socket = await connect(runtimeOrigin);
  const result = once(socket, 'message', { signal: AbortSignal.timeout(7_000) });
  socket.send(JSON.stringify({ type: 'auth', token }));
  const [message] = await result;
  assert.deepEqual(JSON.parse(message.data), { type: 'ready', workspaceCommands: true, workspaceWrites: true, heartbeatVersion: true });
  return socket;
}

async function rejected(token?: string) {
  const socket = await connect();
  const started = performance.now();
  const result = once(socket, 'close', { signal: AbortSignal.timeout(7_000) });
  if (token) socket.send(JSON.stringify({ type: 'auth', token }));
  const [closed] = await result;
  return { code: (closed as { code: number }).code, elapsedMs: Math.round(performance.now() - started) };
}

async function waitFor<T>(read: () => Promise<T>, match: (value: T) => boolean, timeoutMs = 5_000) {
  const started = performance.now();
  do {
    const value = await read();
    if (match(value)) return value;
    await delay(100);
  } while (performance.now() - started < timeoutMs);
  throw new Error('等待运行时状态超时');
}

function presence(runtimeId: string) {
  return db.event.findMany({
    where: { subjectType: 'runtime', subjectId: runtimeId, kind: { in: ['runtime.online', 'runtime.offline'] } },
    orderBy: { seq: 'asc' },
    select: { seq: true, actor: true, kind: true, subjectId: true, subjectType: true, payload: true },
  });
}

test('P1-C1a 注册返回一次性明文响应，列表安全，数据库只存哈希', async (t) => {
  const { runtimeId, token } = await register();
  const found = await db.runtime.findUniqueOrThrow({ where: { id: runtimeId } });
  assert.match(runtimeId, /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
  assert.ok(/^rt_[A-Za-z0-9_-]{43}$/.test(token));
  assert.ok(found.tokenHash === createHash('sha256').update(token).digest('hex'));
  assert.equal(found.deviceId, deviceId);
  assert.deepEqual(found.capabilities, ['workspace.read']);
  assert.equal(found.lastSeenAt, null);
  assert.equal(found.revokedAt, null);
  const registered = await db.event.findFirstOrThrow({ where: { subjectId: runtimeId, kind: 'runtime.registered' } });
  assert.deepEqual([registered.actor, registered.subjectType, registered.payload], ['user', 'runtime', { deviceId }]);
  const listed = (await list()).data.runtimes.find((runtime) => runtime.id === runtimeId);
  assert.ok(listed);
  assert.equal(listed.online, false);
  assert.equal(listed.lastSeenAt, null);
  assert.equal(listed.version, null);
  assert.equal(Object.hasOwn(listed, 'token'), false);
  assert.equal(Object.hasOwn(listed, 'tokenHash'), false);
  assert.ok(!JSON.stringify([found, registered, listed], (_key, value) => typeof value === 'bigint' ? value.toString() : value).includes(token));
  t.diagnostic(JSON.stringify({ registerStatus: 201, runtimeId, listStatus: 200, listed,
    tokenReturned: true, database: { hashMatches: true, plaintextMatches: 0 } }));
});

test('P1-C1a 拒绝无令牌、运行时令牌和无效能力，吊销的设备不能登记', async () => {
  assert.equal((await callRegister({ capabilities: [] }, {})).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/runtimes' })).statusCode, 401);
  assert.equal((await callRegister({ capabilities: [42] })).statusCode, 400);
  assert.equal((await callRegister({ capabilities: [''] })).statusCode, 400);
  assert.equal((await callRegister({ capabilities: [], version: 'invalid version' })).statusCode, 400);
  assert.equal((await callRegister({ capabilities: [], deviceId: 'someone-else' })).statusCode, 400);
  const { token } = await register();
  assert.equal((await callRegister({ capabilities: [] }, { authorization: 'Bearer ' + token })).statusCode, 401);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'self', password } });
  assert.equal(login.statusCode, 200);
  const second = login.json<{ data: { deviceId: string; accessToken: string } }>().data;
  assert.notEqual(second.deviceId, deviceId);
  const revoke = await app.inject({
    method: 'POST', url: '/api/actions/device.revoke', headers, payload: { deviceId: second.deviceId },
  });
  assert.equal(revoke.statusCode, 200);
  assert.equal((await callRegister({ capabilities: [] }, { authorization: 'Bearer ' + second.accessToken })).statusCode, 401);
});

test('P1-C1a WebSocket 缺失、错误或已吊销令牌均以 4401 关闭', async (t) => {
  const { runtimeId, token } = await register();
  await db.runtime.update({ where: { id: runtimeId }, data: { revokedAt: new Date() } });
  const [missing, wrong, device, revoked] = await Promise.all([
    rejected(), rejected('rt_' + randomBytes(32).toString('base64url')),
    rejected(headers.authorization.slice(7)), rejected(token),
  ]);
  assert.ok(missing.elapsedMs >= 4_900);
  for (const result of [missing, wrong, device, revoked]) assert.equal(result.code, 4401);
  assert.deepEqual(await presence(runtimeId), []);
  await assert.rejects(app.injectWS('/api/runtime/stream', { headers: { origin: 'https://example.invalid' } }), /403/);
  t.diagnostic(JSON.stringify({ missing, wrong, device, revoked, crossOriginStatus: 403 }));
});

test('P1-C1a 心跳更新、超时离线和重连的事件字段与去重', { timeout: 105_000 }, async (t) => {
  const { runtimeId, token } = await register('0.2.0');
  const socket = await authenticate(token);
  const initial = await db.runtime.findUniqueOrThrow({ where: { id: runtimeId } });
  assert.ok(initial.lastSeenAt);
  const active = (await list()).data.runtimes.find((runtime) => runtime.id === runtimeId);
  assert.equal(active?.online, true);
  assert.equal(active.version, '0.2.0');
  await delay(40);
  const ack = once(socket, 'message', { signal: AbortSignal.timeout(5_000) });
  socket.send(JSON.stringify({ type: 'heartbeat' }));
  const [message] = await ack;
  assert.deepEqual(JSON.parse(message.data), { type: 'heartbeat.ack' });
  const readRuntime = () => db.runtime.findUniqueOrThrow({ where: { id: runtimeId } });
  const updated = await waitFor(readRuntime, (runtime) => runtime.lastSeenAt! > initial.lastSeenAt!);
  assert.deepEqual((await presence(runtimeId)).map((event) => event.kind), ['runtime.online']);
  const started = performance.now();
  let closed: Promise<{ code: number; elapsedMs: number }> | undefined;
  if (fullSmoke) {
    closed = once(socket, 'close', { signal: AbortSignal.timeout(98_000) }).then(([event]) => ({
      code: (event as { code: number }).code, elapsedMs: Math.round(performance.now() - started),
    }));
  } else {
    await db.runtime.update({ where: { id: runtimeId }, data: { lastSeenAt: new Date(Date.now() - 89_500) } });
  }
  const events = await waitFor(() => presence(runtimeId), (rows) => rows.length === 2, fullSmoke ? 98_000 : 5_000);
  const offlineElapsedMs = Math.round(performance.now() - started);
  const inactive = (await list()).data.runtimes.find((runtime) => runtime.id === runtimeId);
  assert.equal(inactive?.online, false);
  const idleClose = await closed;
  if (fullSmoke) {
    assert.equal(idleClose?.code, 4408);
    assert.ok(offlineElapsedMs >= 89_800);
  } else {
    socket.close();
  }
  const reconnected = await authenticate(token);
  const restored = (await list()).data.runtimes.find((runtime) => runtime.id === runtimeId);
  assert.equal(restored?.online, true);
  const all = await presence(runtimeId);
  assert.deepEqual(all.map((event) => event.kind), ['runtime.online', 'runtime.offline', 'runtime.online']);
  for (const event of all) {
    assert.deepEqual([event.actor, event.subjectType, event.subjectId, event.payload],
      ['runtime', 'runtime', runtimeId, { deviceId }]);
  }
  reconnected.close();
  t.diagnostic(JSON.stringify({ runtimeId, heartbeatAdvanced: updated.lastSeenAt! > initial.lastSeenAt,
    offlineElapsedMs, ...(idleClose && { idleClose }), onlineAfterTimeout: inactive?.online,
    onlineAfterReconnect: restored?.online, offlineEvent: { ...events[1], seq: events[1]?.seq.toString() } }));
});

test('P1-C2 登记限同设备运行时，注销软删除且可撤销', async (t) => {
  const { runtimeId, token } = await register();
  const payload = { name: 'fixture', path: 'C:\\SelfhubTest\\fixture', runtimeId, tier: 'read', excludes: ['private'] };
  const invoke = (name: string, body: object, auth = headers, proof?: string) => app.inject({
    method: 'POST', url: '/api/actions/workspace.' + name, payload: body,
    headers: { ...auth, ...(proof && { 'x-selfhub-runtime-token': proof }) },
  });
  const listWorkspaces = async (auth = headers) => {
    const response = await app.inject({ url: '/api/workspaces', headers: auth });
    assert.equal(response.statusCode, 200);
    return response.json<{ data: { workspaces: Workspace[] } }>().data.workspaces;
  };
  const second = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'self', password } }))
    .json<{ data: { accessToken: string } }>().data;
  const other = { authorization: 'Bearer ' + second.accessToken };
  assert.equal((await invoke('register', payload)).statusCode, 403);
  assert.equal((await invoke('register', payload, other, token)).statusCode, 403);
  assert.equal((await invoke('register', { ...payload, tier: 'write' }, headers, token)).statusCode, 400);
  assert.equal((await invoke('register', { ...payload, path: 'C:\\fixture\\..\\other' }, headers, token)).statusCode, 409);
  const registered = await invoke('register', payload, headers, token);
  assert.equal(registered.statusCode, 200);
  const { id } = registered.json<{ data: { workspace: Workspace } }>().data.workspace;
  assert.equal((await invoke('register', payload, headers, token)).statusCode, 409);
  assert.equal((await listWorkspaces())[0]?.id, id);
  assert.deepEqual(await listWorkspaces(other), []);
  assert.equal((await invoke('unregister', { id }, other)).statusCode, 404);
  assert.equal((await invoke('unregister', { id })).statusCode, 200);
  assert.ok((await db.workspace.findUniqueOrThrow({ where: { id } })).deletedAt);
  assert.deepEqual(await listWorkspaces(), []);
  const event = (kind: string) => db.event.findFirstOrThrow({ where: { subjectId: id, kind } });
  const restore = await app.inject({ method: 'POST', url: '/api/events/' + (await event('workspace.unregistered')).seq + '/undo', headers });
  assert.equal(restore.statusCode, 200);
  assert.equal((await listWorkspaces())[0]?.id, id);
  const undoRegistration = await app.inject({ method: 'POST', url: '/api/events/' + (await event('workspace.registered')).seq + '/undo', headers });
  assert.equal(undoRegistration.statusCode, 200);
  assert.deepEqual(await listWorkspaces(), []);
  const events = await db.event.findMany({ where: { subjectId: id }, orderBy: { seq: 'asc' } });
  assert.deepEqual(events.map(({ kind, actor, subjectType, subjectId }) => [kind, actor, subjectType, subjectId]),
    ['workspace.registered', 'workspace.unregistered', 'workspace.undone', 'workspace.undone']
      .map((kind) => [kind, 'user', 'workspace', id]));
  assert.ok(!JSON.stringify(events.map(({ payload }) => payload)).includes(token));
  t.diagnostic(JSON.stringify({ workspaceId: id, register: registered.statusCode, restore: restore.statusCode,
    undoRegistration: undoRegistration.statusCode,
    events: events.map(({ seq, actor, kind, subjectId }) => ({ seq: seq.toString(), actor, kind, subject_id: subjectId })) }));
});

test('P1-C2 吊销设备使已在线运行时以 4401 关闭，心跳不再更新时间', async (t) => {
  const second = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'self', password } }))
    .json<{ data: { accessToken: string; deviceId: string } }>().data;
  const registered = await callRegister({ capabilities: ['workspace.read'] }, { authorization: 'Bearer ' + second.accessToken });
  assert.equal(registered.statusCode, 201);
  const { runtimeId, token } = registered.json<Registration>().data;
  const socket = await authenticate(token);
  const beforeRevoke = await db.runtime.findUniqueOrThrow({ where: { id: runtimeId } });
  const closed = once(socket, 'close', { signal: AbortSignal.timeout(5_000) });
  const revoke = await app.inject({ method: 'POST', url: '/api/actions/device.revoke', headers, payload: { deviceId: second.deviceId } });
  assert.equal(revoke.statusCode, 200);
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'heartbeat' }));
  const [close] = await closed;
  assert.equal(close.code, 4401);
  assert.equal((await rejected(token)).code, 4401);
  assert.equal((await list()).data.runtimes.find(({ id }) => id === runtimeId)?.online, false);
  assert.deepEqual((await db.runtime.findUniqueOrThrow({ where: { id: runtimeId } })).lastSeenAt, beforeRevoke.lastSeenAt);
  const events = await presence(runtimeId);
  assert.deepEqual(events.map(({ kind, actor, subjectId, subjectType }) => [kind, actor, subjectId, subjectType]),
    ['runtime.online', 'runtime.offline'].map((kind) => [kind, 'runtime', runtimeId, 'runtime']));
  const offline = events[1]!;
  t.diagnostic(JSON.stringify({ revoke: revoke.statusCode, heartbeatClose: close.code, reconnectClose: 4401,
    online: false, event: { seq: offline.seq.toString(), actor: offline.actor, kind: offline.kind, subject_id: runtimeId } }));
});

test('P1-C3 运行时命令校验设备和会话，超时及断线清理请求', { timeout: 30_000 }, async (t) => {
  const { runtimeId, token } = await register();
  const registration = await app.inject({
    method: 'POST', url: '/api/actions/workspace.register', headers: { ...headers, 'x-selfhub-runtime-token': token },
    payload: { name: 'runtime fixture', path: 'C:\\SelfhubTest\\runtime', runtimeId, tier: 'read', excludes: [] },
  });
  assert.equal(registration.statusCode, 200);
  const { id } = registration.json<{ data: { workspace: Workspace } }>().data.workspace;
  const read = (auth = headers) => app.inject({
    method: 'POST', url: '/api/actions/workspace.read', headers: auth, payload: { workspace_id: id, path: 'example.txt' },
  });
  const code = (response: Awaited<ReturnType<typeof read>>) => response.json<{ error: { code: string } }>().error.code;
  const offline = await read();
  assert.deepEqual([offline.statusCode, code(offline)], [503, 'runtime_offline']);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'self', password } });
  const second = login.json<{ data: { accessToken: string } }>().data;
  const forbidden = await read({ authorization: 'Bearer ' + second.accessToken });
  assert.deepEqual([forbidden.statusCode, code(forbidden)], [404, 'workspace_not_found']);
  assert.equal((await read({ authorization: 'Bearer ' + token })).statusCode, 401);
  const { token: otherToken } = await register();
  const unrelated = await authenticate(otherToken);
  unrelated.send(JSON.stringify({ type: 'workspace.ready' }));
  assert.equal(code(await read()), 'runtime_offline');

  const registry = await app.inject({ url: '/api/registry', headers });
  const actions = registry.json<{ data: { actions: { name: string; mode: string; tier: string; undoable: boolean }[] } }>().data.actions;
  const visible = actions.filter(({ name, tier }) => name.startsWith('workspace.') && tier === 'read');
  assert.deepEqual(visible.map(({ name, mode, undoable }) => [name, mode, undoable]), [
    ['workspace.catalog', 'cloud', false], ['workspace.list', 'runtime', false],
    ['workspace.search', 'runtime', false], ['workspace.outline', 'runtime', false], ['workspace.read', 'runtime', false], ['workspace.exec', 'runtime', false],
  ]);
  const socket = await authenticate(token);
  socket.send(JSON.stringify({ type: 'workspace.ready' }));
  await waitFor(async () => {
    const response = await app.inject({ method: 'POST', url: '/api/actions/workspace.catalog', headers, payload: {} });
    return response.json<{ data: { workspaces: { workspace_id: string; online: boolean }[] } }>().data.workspaces;
  }, (rows) => rows.some((row) => row.workspace_id === id && row.online));
  const before = await db.event.count();
  const start = performance.now();
  const queued = once(socket, 'message', { signal: AbortSignal.timeout(5_000) });
  const timed = read();
  const [frame] = await queued;
  const command = JSON.parse(frame.data);
  assert.equal(command.params.workspace_id, id);
  unrelated.send(JSON.stringify({
    type: 'workspace.result', requestId: command.requestId,
    result: { ok: true, data: { path: 'example.txt', text: '', bytes: 0, fileBytes: 0, truncated: false } },
  }));
  const timedOut = await timed;
  const duration = Math.round(performance.now() - start);
  assert.deepEqual([timedOut.statusCode, code(timedOut)], [504, 'runtime_timeout']);
  assert.ok(duration >= 19_900);
  const reading = once(socket, 'message', { signal: AbortSignal.timeout(5_000) });
  const interrupted = read();
  await reading;
  socket.close();
  const disconnected = await interrupted;
  assert.deepEqual([disconnected.statusCode, code(disconnected)], [503, 'runtime_offline']);
  assert.equal(await db.event.count(), before);
  unrelated.close();
  t.diagnostic(JSON.stringify({ offline: offline.statusCode, otherDevice: forbidden.statusCode,
    timeout: timedOut.statusCode, timeoutMs: duration, disconnect: disconnected.statusCode, readEvents: 0 }));
});

test('P2-2a 档位、运行时写入及 AI 审批', async (t) => {
  const { runtimeId, token } = await register();
  const registerWorkspace = await app.inject({ method: 'POST', url: '/api/actions/workspace.register',
    headers: { ...headers, 'x-selfhub-runtime-token': token },
    payload: { name: 'write fixture', path: 'C:\\SelfhubTest\\write', runtimeId, tier: 'read', excludes: [] } });
  assert.equal(registerWorkspace.statusCode, 200);
  const { id } = registerWorkspace.json<{ data: { workspace: Workspace } }>().data.workspace;
  const post = (url: string, payload: object = {}) => app.inject({ method: 'POST', url, headers, payload });
  const action = (name: string, input: object) => post('/api/actions/workspace.' + name, { workspace_id: id, ...input });
  const written = { path: 'example.txt', text: 'workspace data' };
  const sha256 = createHash('sha256').update(written.text).digest('hex');
  const largePath = 'large.txt';
  const largeText = 'x'.repeat(100 * 1024);
  const largeSha = createHash('sha256').update(largeText).digest('hex');
  const snapshotId = '01M99VC0PJMR98GAYRV890NGC2';
  const cause = (reply: { json(): { error: { code: string } } }) => reply.json().error.code;
  const socket = await authenticate(token);
  const commands: { method: string }[] = [];
  let exists = false;
  let omitLargeSha = false;
  let failure: string | undefined;
  let onDispatch: (() => Promise<void>) | undefined;
  socket.addEventListener('message', async ({ data }) => {
    const command = JSON.parse(data);
    if (command.method === 'read') {
      const path = command.params.path;
      const large = path === largePath;
      const text = large ? largeText.slice(0, 40 * 1024) : written.text;
      const result = large || exists ? { ok: true, data: {
        path, text, bytes: Buffer.byteLength(text), fileBytes: large ? largeText.length : Buffer.byteLength(text),
        truncated: large, ...(!large || !omitLargeSha ? { sha256: large ? largeSha : sha256 } : {}),
      } } : { ok: false, error: { code: 'workspace_path_unavailable', message: 'missing' } };
      socket.send(JSON.stringify({ type: 'workspace.result', requestId: command.requestId, result }));
      return;
    }
    commands.push(command);
    await onDispatch?.();
    const output = command.method === 'write' ? { path: written.path, bytes: Buffer.byteLength(written.text),
      sha256, snapshot_id: snapshotId, diff: { rows: [], added: 1, removed: 0, truncated: false } }
      : { path: written.path, sha256, restored_from: snapshotId, backup_snapshot_id: '01M99VC0PJMR98GAYRV890NGC3' };
    socket.send(JSON.stringify({ type: 'workspace.result', requestId: command.requestId,
      result: failure ? { ok: false, error: { code: failure, message: 'fixture' } } : { ok: true, data: output } }));
  });
  socket.send(JSON.stringify({ type: 'workspace.ready' }));
  await waitFor(async () => (await post('/api/actions/workspace.catalog')).json<{ data: {
    workspaces: { workspace_id: string; online: boolean }[];
  } }>().data.workspaces, (rows) => rows.some((row) => row.workspace_id === id && row.online));
  const readonly = await action('write', written);
  assert.deepEqual([readonly.statusCode, cause(readonly), commands.length], [403, 'workspace_readonly', 0]);
  assert.equal((await action('tier', { tier: 'write' })).statusCode, 200);
  const oldVersion = await action('write', written);
  assert.deepEqual([oldVersion.statusCode, cause(oldVersion), commands.length], [409, 'workspace_write_unsupported', 0]);
  omitLargeSha = true;
  const legacyRead = await action('read', { path: largePath });
  assert.equal(legacyRead.statusCode, 200);
  assert.equal(legacyRead.json().data.truncated, true);
  socket.send(JSON.stringify({ type: 'workspace.write_ready' }));
  const invalidRead = await action('read', { path: largePath });
  assert.deepEqual([invalidRead.statusCode, cause(invalidRead)], [502, 'runtime_invalid_result']);
  omitLargeSha = false;
  assert.equal((await action('write', written)).statusCode, 200);
  exists = true;
  const restored = { snapshot_id: snapshotId, base_sha256: sha256 };
  failure = 'workspace_conflict';
  assert.equal((await action('write', { ...written, base_sha256: sha256 })).statusCode, 409);
  failure = 'workspace_snapshot_not_found';
  assert.equal((await action('restore', restored)).statusCode, 404);
  failure = undefined;
  assert.equal((await action('restore', restored)).statusCode, 200);

  const largeResults: Record<string, unknown>[] = [];
  const model = createServer(async (req, reply) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { messages, tools } = JSON.parse(body);
    const toolResults = messages.filter(({ role }: { role: string }) => role === 'tool');
    const large = messages.some(({ content }: { content?: string }) => content === '强制覆盖大文件');
    if (large && toolResults.length) largeResults.push(JSON.parse(toolResults.at(-1).content));
    if (toolResults.length >= (large ? 2 : 1)) {
      reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const content = large ? '文件较大，请在本地编辑' : '已提交审批';
      reply.end('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
      return;
    }
    const names = tools.map(({ function: tool }: { function: { name: string } }) => tool.name);
    if (!names.includes('workspace__write') || names.includes('workspace__tier') || names.includes('workspace__restore')) {
      reply.writeHead(400).end();
      return;
    }
    const preview = large && toolResults.length === 1 ? JSON.parse(toolResults[0].content).data : undefined;
    const reading = large && !preview;
    const params = large
      ? { path: largePath, ...(preview && { text: preview.text.slice(0, 4096), base_sha256: preview.sha256 }) }
      : { ...written, base_sha256: sha256 };
    reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
    reply.end('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: reading ? 'read' : 'write',
      function: { name: reading ? 'workspace__read' : 'workspace__write', arguments: JSON.stringify({ workspace_id: id, ...params }) } }] },
      finish_reason: 'tool_calls' }] })
      + '\n\ndata: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => { model.close(); model.closeAllConnections(); });
  const address = model.address();
  assert.ok(address && typeof address !== 'string');
  const env = { MODEL_BASE_URL: 'http://127.0.0.1:' + address.port, MODEL_API_KEY: 'local-fixture', MODEL_NAME: 'local-fixture' };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const ai = () => post('/api/chat/stream', { page: '/ai', workspace: true, message: '写入测试文件' });
  const commandCount = commands.length;
  assert.match((await ai()).body, /"status":"approval"/);
  const [pending] = await db.approval.findMany({ where: { actionName: 'workspace.write', status: 'pending' } });
  assert.ok(pending);
  assert.equal(commands.length, commandCount);
  onDispatch = async () => {
    assert.equal((await db.approval.findUniqueOrThrow({ where: { id: pending.id } })).status, 'executing');
  };
  const [first, second] = await Promise.all([post('/api/approvals/' + pending.id + '/approve'), post('/api/approvals/' + pending.id + '/approve')]);
  assert.deepEqual([first.statusCode, second.statusCode].sort(), [200, 409]);
  assert.equal(commands.length, commandCount + 1);
  const approvalsBefore = await db.approval.count({ where: { actionName: 'workspace.write' } });
  const largeAi = await post('/api/chat/stream', { page: '/ai', workspace: true, message: '强制覆盖大文件' });
  assert.match(largeAi.body, /"name":"workspace.write","status":"failed","detail":"workspace_file_too_large_to_edit"/);
  assert.equal(largeAi.body.includes('"status":"approval"'), false);
  assert.equal((largeResults[0]?.data as { truncated: boolean }).truncated, true);
  assert.equal((largeResults[1]?.error as { code: string }).code, 'workspace_file_too_large_to_edit');
  assert.equal(await db.approval.count({ where: { actionName: 'workspace.write' } }), approvalsBefore);
  assert.equal(commands.length, commandCount + 1);
  onDispatch = undefined;

  assert.match((await ai()).body, /"status":"approval"/);
  const [reject] = await db.approval.findMany({ where: { actionName: 'workspace.write', status: 'pending' } });
  assert.ok(reject);
  assert.equal((await post('/api/approvals/' + reject.id + '/reject')).statusCode, 200);
  assert.equal(commands.length, commandCount + 1);
  const registry = (await app.inject({ url: '/api/registry', headers })).json<{ data: {
    actions: { name: string; mode: string; undoable: boolean; undo_reason?: string }[];
  } }>().data.actions;
  assert.deepEqual(registry.filter(({ name }) => ['workspace.write', 'workspace.restore', 'workspace.tier'].includes(name))
    .map(({ name, mode, undoable, undo_reason }) => [name, mode, undoable, Boolean(undo_reason)]), [
    ['workspace.tier', 'cloud', true, false], ['workspace.write', 'runtime', false, true], ['workspace.restore', 'runtime', false, true],
  ]);
  const events = await db.event.findMany({ where: { subjectType: 'workspace', subjectId: id }, orderBy: { seq: 'asc' } });
  assert.deepEqual(events.map(({ kind, actor }) => [kind, actor]), [['workspace.registered', 'user'], ['workspace.tier_changed', 'user'],
    ['workspace.written', 'user'], ['workspace.restored', 'user'], ['workspace.written', 'ai']]);
  const filtered = await app.inject({ url: '/api/activity?actor=ai&kind=workspace.written&subject_id=' + id, headers });
  assert.equal(filtered.statusCode, 200);
  assert.deepEqual(filtered.json().data.events.map(({ seq }: { seq: string }) => seq), [events.at(-1)?.seq.toString()]);
  const change = events.find(({ kind }) => kind === 'workspace.tier_changed');
  assert.equal((await post('/api/events/' + change?.seq + '/undo')).statusCode, 200);
  assert.equal((await db.workspace.findUniqueOrThrow({ where: { id } })).tier, 'read');
  assert.equal((await action('tier', { tier: 'write' })).statusCode, 200);
  await db.$executeRawUnsafe("ALTER TABLE event ADD CONSTRAINT test_fail_workspace_audit CHECK (kind <> 'workspace.written') NOT VALID");
  try {
    const pendingCommands = commands.length;
    const failed = await action('write', { ...written, base_sha256: sha256 });
    assert.deepEqual([failed.statusCode, cause(failed), commands.length - pendingCommands], [500, 'workspace_audit_failed', 1]);
    assert.match(failed.json().error.message, /快照恢复/);
    assert.ok(failed.json().error.requestId);
    assert.equal(await db.event.count({ where: { subjectId: id, kind: 'workspace.written' } }), 2);
  } finally {
    await db.$executeRawUnsafe('ALTER TABLE event DROP CONSTRAINT test_fail_workspace_audit');
  }
  socket.close();
  t.diagnostic('read-only 403; old runtime 409; write 200; conflict 409; restore 200/404; AI 202 → approval 200 / duplicate 409; reject no command; tier undo 200; audit failure 500 with request ID and recovery message');
  t.diagnostic('legacy read 200; new runtime read without SHA-256 502; AI truncated read → workspace_file_too_large_to_edit; new approvals=0; write commands=0');
});


test('service actions bind registration to the device and probe separately from auditing', async () => {
  const call = (name: string, payload: object, authHeaders = headers) => app.inject({
    method: 'POST', url: '/api/actions/service.' + name, headers: authHeaders, payload,
  });
  const { runtimeId, token } = await register('0.3.1');
  const socket = await authenticate(token);
  socket.send(JSON.stringify({ type: 'workspace.ready' }));
  const authenticated = once(socket, 'message', { signal: AbortSignal.timeout(5000) });
  socket.send(JSON.stringify({ type: 'heartbeat' }));
  await authenticated;
  const other = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'self', password } });
  const otherHeaders = { authorization: 'Bearer ' + other.json().data.accessToken };
  const registerArgs = { title: '本机服务', endpoint: 'http://127.0.0.1:18080/', runtime_id: runtimeId };
  assert.equal((await call('register', registerArgs, otherHeaders)).statusCode, 404);
  assert.equal((await call('register', { ...registerArgs, endpoint: 'http://user@127.0.0.1/' })).statusCode, 400);
  const registry = await app.inject({ url: '/api/registry', headers });
  assert.equal(registry.statusCode, 200);
  const actions = registry.json().data.actions;
  const endpoint = actions.find(({ name }: { name: string }) => name === 'service.register').params.properties.endpoint;
  const resultSchema = actions.find(({ name }: { name: string }) => name === 'service.record').params.properties.result;
  assert.deepEqual([endpoint.format, endpoint.maxLength], ['uri', 2048]);
  const pattern = new RegExp(endpoint.pattern);
  assert.equal(pattern.test('HTTP://localhost:18080/'), true);
  for (const address of ['ftp://localhost/', 'http://user@localhost/', 'http:///localhost']) {
    assert.equal(pattern.test(address), false);
    assert.equal((await call('register', { ...registerArgs, endpoint: address })).statusCode, 400);
  }
  assert.deepEqual(resultSchema.anyOf.map(({ properties }: { properties: Record<string, unknown> }) =>
    [properties.reachable, properties.http_status, properties.error_code]), [
    [{ type: 'boolean', const: true }, { type: 'integer', minimum: 200, maximum: 299 }, { type: 'null' }],
    [{ type: 'boolean', const: false }, { anyOf: [
      { type: 'integer', minimum: 100, maximum: 199 }, { type: 'integer', minimum: 300, maximum: 599 },
    ] }, { type: 'string', const: 'http_error' }],
    [{ type: 'boolean', const: false }, { type: 'null' },
      { type: 'string', enum: ['timeout', 'refused', 'dns', 'invalid', 'tls'] }],
  ]);
  console.log('GET /api/registry HTTP 200 ' + JSON.stringify({ endpoint, result: resultSchema }));
  const registerReply = await call('register', registerArgs);
  assert.equal(registerReply.statusCode, 200);
  const { id, version, seq: registered } = registerReply.json().data;
  assert.equal(version, 1);
  const started = performance.now();
  const unsupported = await call('probe', { service_id: id });
  assert.equal(unsupported.statusCode, 503);
  assert.equal(unsupported.json().error.code, 'service_requires_desktop_0_3_2');
  assert.ok(performance.now() - started < 1500);
  const ack = once(socket, 'message', { signal: AbortSignal.timeout(5000) });
  socket.send(JSON.stringify({ type: 'heartbeat', version: '0.3.2' }));
  await ack;

  const action = call('probe', { service_id: id });
  const [frame] = await once(socket, 'message', { signal: AbortSignal.timeout(5000) });
  const command = JSON.parse(frame.data);
  assert.equal(command.type, 'service.command');
  assert.equal(command.endpoint, registerArgs.endpoint);
  const result = { reachable: true, http_status: 200, latency_ms: 4, error_code: null };
  socket.send(JSON.stringify({ type: 'service.result', requestId: command.requestId, result }));
  assert.deepEqual((await action).json().data, result);
  assert.equal(await db.event.count({ where: { subjectId: id } }), 1);
  const checked_at = new Date().toISOString();
  const record = { service_id: id, base_version: 1, checked_at, result };
  const invalid = { ...record, result: { ...result, reachable: false } };
  assert.equal((await call('record', invalid)).statusCode, 400);
  assert.equal((await call('record', record)).statusCode, 200);
  assert.equal((await call('record', record)).statusCode, 409);
  const row = (await call('list', {})).json().data.services.find((item: { id: string }) => item.id === id);
  assert.deepEqual([row.id, row.version, row.last_ok, row.last_checked_at, row.last_status], [id, 2, checked_at, checked_at, 200]);
  const event = await db.event.findFirstOrThrow({ where: { subjectId: id, kind: 'service.probed' } });
  assert.equal(event.actor, 'user');
  assert.deepEqual(event.payload, { service_id: id, ...result });

  const undo = (seq: string) => app.inject({ method: 'POST', url: '/api/events/' + seq + '/undo', headers });
  const renamed = await call('rename', { service_id: id, base_version: 2, title: '改名后服务' });
  assert.equal(renamed.statusCode, 200);
  assert.equal(renamed.json().data.version, 3);
  assert.equal((await call('rename', { service_id: id, base_version: 2, title: '过期改名' })).statusCode, 409);
  assert.equal((await undo(renamed.json().data.seq)).statusCode, 200);
  assert.equal((await db.item.findUniqueOrThrow({ where: { id } })).title, '本机服务');

  const remove = await call('remove', { service_id: id, base_version: 4 });
  assert.equal(remove.statusCode, 200);
  assert.equal((await undo(remove.json().data.seq)).statusCode, 200);
  assert.equal((await db.item.findUniqueOrThrow({ where: { id } })).version, 6);
  assert.equal((await undo(registered)).statusCode, 409);
  const fresh = await call('register', registerArgs);
  assert.equal((await undo(fresh.json().data.seq)).statusCode, 200);
  const closed = once(socket, 'close', { signal: AbortSignal.timeout(5000) });
  socket.close();
  await closed;
  const listed = (await list()).data.runtimes.find((entry) => entry.id === runtimeId);
  assert.deepEqual([listed?.online, listed?.version], [false, '0.3.2']);
});

test('P2-3b automatic service probes record and push fault and recovery once', { timeout: 135_000 }, async (t) => {
  const testToken = randomBytes(24).toString('base64url');
  const pushes: { method?: string; url?: string; authorized: boolean; contentType?: string;
    body: unknown; committedStatuses: unknown[] }[] = [];
  const receiver = createServer(async (request, reply) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const rows = await db.event.findMany({ where: { kind: 'service.status_changed' }, orderBy: { seq: 'asc' } });
      pushes.push({ method: request.method, url: request.url, authorized: request.headers.authorization === 'Bearer ' + testToken,
        contentType: request.headers['content-type'], body: JSON.parse(Buffer.concat(chunks).toString()),
        committedStatuses: rows.map(({ payload }) => payload && typeof payload === 'object' && !Array.isArray(payload) && payload.status),
      });
      reply.writeHead(200).end('{}');
    } catch {
      reply.writeHead(500).end();
    }
  });
  t.after(() => new Promise<void>((resolve, reject) => receiver.close((error) => error ? reject(error) : resolve())));
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const address = receiver.address();
  assert.ok(address && typeof address !== 'string');
  const config = {
    SELFHUB_NTFY_URL: `http://127.0.0.1:${address.port}`,
    SELFHUB_NTFY_TOPIC: 'service-alerts-test',
    SELFHUB_NTFY_TOKEN: testToken,
  };
  const previous = Object.keys(config).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, config);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const { runtimeId, token } = await register('0.3.2');
  let scheduled = buildApp({ logger: false, db, servicePoll: true });
  let runtimeOrigin = await scheduled.listen({ port: 0, host: '127.0.0.1' });
  const post = (url: string, payload: object = {}) => scheduled.inject({ method: 'POST', url, headers, payload });
  const action = (name: string, payload: object = {}) => post('/api/actions/service.' + name, payload);
  const rows = async () => serviceListDataSchema.parse((await action('list')).json().data).services;
  const read = async (id: string) => {
    const row = (await rows()).find((service) => service.id === id);
    assert.ok(row);
    return row;
  };
  const events = (id: string) => db.event.findMany({
    where: { subjectId: id, kind: 'service.probed' }, orderBy: { seq: 'asc' },
  });
  async function alertEvents(id: string) {
    const response = await scheduled.inject({
      url: '/api/activity?kind=service.status_changed&subject_id=' + id, headers,
    });
    assert.equal(response.statusCode, 200);
    return auditResponseSchema.parse(response.json()).data.events.reverse();
  }
  async function add(path: string) {
    const res = await action('register', {
      title: path, endpoint: 'http://127.0.0.1:18080/' + path, runtime_id: runtimeId,
    });
    assert.equal(res.statusCode, 200);
    return res.json<{ data: { id: string } }>().data.id;
  }
  const setAuto = (id: string, base_version: number, auto_probe: boolean) =>
    action('set_auto_probe', { service_id: id, base_version, auto_probe });
  const healthy = { reachable: true, http_status: 200, latency_ms: 4, error_code: null } as const;
  const refused = { reachable: false, http_status: null, latency_ms: 2, error_code: 'refused' } as const;

  async function connectRuntime() {
    const socket = await authenticate(token, runtimeOrigin);
    const frames: (ServiceCommand & { receivedAt: number })[] = [];
    socket.addEventListener('message', ({ data }) => {
      const frame = JSON.parse(data);
      if (frame.type === 'service.command') frames.push({ ...frame, receivedAt: performance.now() });
    });
    const ack = once(socket, 'message', { signal: AbortSignal.timeout(5_000) });
    socket.send(JSON.stringify({ type: 'heartbeat', version: '0.3.2' }));
    const [message] = await ack;
    assert.equal(JSON.parse(message.data).type, 'heartbeat.ack');
    return {
      frames,
      next: (index: number, path: string, timeout = 7_000) => waitFor(async () => frames[index], Boolean, timeout)
        .then((frame) => {
          assert.ok(frame);
          assert.equal(new URL(frame.endpoint).pathname, '/' + path);
          return frame;
        }),
      send: (command: ServiceCommand, result: ServiceProbeResult) =>
        socket.send(JSON.stringify({ type: 'service.result', requestId: command.requestId, result })),
    };
  }

  try {
    const first = await add('first');
    const second = await add('second');
    const disabled = await add('disabled');
    const versioned = { service_id: first, base_version: 1 };
    assert.equal((await action('auto_probe', versioned)).statusCode, 404);
    assert.equal((await action('auto_record', versioned)).statusCode, 404);
    const manifest = (await scheduled.inject({ url: '/api/registry', headers })).json().data;
    assert.equal(manifest.actions.some(({ name }: { name: string }) => name.startsWith('service.auto_')), false);
    assert.equal(manifest.internal_actions.find(({ name }: { name: string }) => name === 'service.auto_record').undoable, false);
    const oldPayload = (await db.item.findUniqueOrThrow({ where: { id: disabled } })).payload;
    assert.ok(oldPayload && typeof oldPayload === 'object' && !Array.isArray(oldPayload));
    delete oldPayload.auto_probe;
    delete oldPayload.consecutive_failures;
    delete oldPayload.alert_opened_at;
    delete oldPayload.alert_last_error;
    delete oldPayload.alert_last_recovered_at;
    await db.item.update({ where: { id: disabled }, data: { payload: oldPayload } });
    const legacy = await read(disabled);
    assert.deepEqual([legacy.auto_probe, legacy.consecutive_failures], [false, 0]);
    assert.deepEqual([legacy.alert_opened_at, legacy.alert_last_error, legacy.alert_last_recovered_at], [null, null, null]);
    const toggle = await setAuto(disabled, 1, true);
    assert.equal(toggle.statusCode, 200);
    assert.equal((await post('/api/events/' + toggle.json().data.seq + '/undo')).statusCode, 200);
    assert.equal((await read(disabled)).auto_probe, false);

    assert.equal((await action('record', { service_id: second, base_version: 1,
      checked_at: new Date(Date.now() - 16 * 60_000).toISOString(), result: healthy })).statusCode, 200);
    assert.equal((await setAuto(first, 1, true)).statusCode, 200);
    assert.equal((await setAuto(second, 2, true)).statusCode, 200);
    await delay(3_200);
    assert.equal((await events(first)).length, 0);
    assert.equal((await read(first)).last_checked_at, null);

    const initial = await connectRuntime();
    const attempt = await initial.next(0, 'first');
    initial.send(attempt, refused);
    await delay(3_200);
    assert.equal(initial.frames.length, 1);
    assert.equal((await read(first)).consecutive_failures, 0);
    assert.equal((await events(first)).length, 0);
    assert.equal((await alertEvents(first)).length, 0);
    const retry = await initial.next(1, 'first', 35_000);
    assert.ok(retry.receivedAt - attempt.receivedAt >= 29_900);
    initial.send(retry, refused);
    initial.send(await initial.next(2, 'second'), healthy);
    const failure = await waitFor(() => read(first), (row) => row.consecutive_failures === 2);
    await waitFor(() => events(second), (records) => records.some((record) => record.actor === 'scheduler'));
    assert.deepEqual([failure.last_error, failure.version], ['refused', 3]);
    assert.deepEqual([failure.alert_opened_at, failure.alert_last_error], [failure.last_checked_at, 'refused']);
    const [failureEvent] = await events(first);
    assert.deepEqual([failureEvent?.actor, failureEvent?.subjectType, failureEvent?.subjectId], ['scheduler', 'item', first]);
    assert.equal((await events(first)).length, 1);
    assert.equal((await events(disabled)).length, 0);
    console.log('P2-3b-1: legacy=false, internal=404, undo=200, offline=0, serial=first→first→second, retry>=30s, failure=2');

    await scheduled.close();
    scheduled = buildApp({ logger: false, db, servicePoll: true });
    runtimeOrigin = await scheduled.listen({ port: 0, host: '127.0.0.1' });
    const restarted = await connectRuntime();
    await delay(3_200);
    assert.equal(restarted.frames.length, 0);
    const makeDue = async () => {
      const payload = (await db.item.findUniqueOrThrow({ where: { id: first } })).payload;
      assert.ok(payload && typeof payload === 'object' && !Array.isArray(payload));
      await db.item.update({ where: { id: first }, data: {
        payload: { ...payload, last_checked_at: new Date(Date.now() - 16 * 60_000).toISOString() },
      } });
    };
    await makeDue();
    restarted.send(await restarted.next(0, 'first'), refused);
    const httpFailure = { reachable: false, http_status: 503, latency_ms: 2, error_code: 'http_error' } as const;
    restarted.send(await restarted.next(1, 'first', 35_000), httpFailure);
    const repeated = await waitFor(() => read(first), (row) => row.version === 4);
    assert.deepEqual([repeated.alert_opened_at, repeated.alert_last_error], [failure.alert_opened_at, 'http_error']);
    assert.deepEqual((await alertEvents(first)).map(({ service_status }) => service_status), ['down']);

    await makeDue();
    restarted.send(await restarted.next(2, 'first'), healthy);
    const recovered = await waitFor(() => read(first), (row) => row.version === 5);
    assert.deepEqual([recovered.consecutive_failures, recovered.last_status], [0, 200]);
    assert.deepEqual([recovered.alert_opened_at, recovered.alert_last_error, recovered.alert_last_recovered_at],
      [null, null, recovered.last_checked_at]);
    const transitions = await alertEvents(first);
    assert.deepEqual(transitions.map(({ service_status, actor, kind, subject_type, subject_id, undoable }) =>
      [service_status, actor, kind, subject_type, subject_id, undoable]), [
      ['down', 'scheduler', 'service.status_changed', 'item', first, false],
      ['recovered', 'scheduler', 'service.status_changed', 'item', first, false],
    ]);
    assert.deepEqual((await events(first)).map((event) => event.actor), ['scheduler', 'scheduler', 'scheduler']);
    console.log('P2-3b-2: failed round=down, persistent failure=no duplicate, recovery=recovered, probe events=3');

    await makeDue();
    const pending = await restarted.next(3, 'first');
    const manual = { service_id: first, base_version: 5, checked_at: new Date().toISOString(), result: refused };
    const manualSaved = await action('record', manual);
    assert.equal(manualSaved.statusCode, 200);
    const manualRow = await read(first);
    assert.deepEqual([manualRow.auto_probe, manualRow.consecutive_failures, manualRow.last_error, manualRow.last_ok],
      [true, 0, 'refused', recovered.last_ok]);
    assert.equal((await action('record', manual)).statusCode, 409);
    restarted.send(pending, healthy);
    await delay(3_200);
    assert.equal((await read(first)).version, 6);
    const recorded = await events(first);
    assert.deepEqual(recorded.map((event) => event.actor), ['scheduler', 'scheduler', 'scheduler', 'user']);
    assert.deepEqual(recorded.at(-1)?.payload, { service_id: first, ...refused });
    console.log('P2-3b-1: manual record=200, auto_probe=true, last_error=refused, consecutive_failures=0, actor=user');
    console.log('P2-3b-1: restart=due-only, recovery=0, manual stale=409, one user probe');

    await makeDue();
    await restarted.next(4, 'first'); // Leave the desktop command unanswered.
    await waitFor(() => read(first), (row) => row.probe_unavailable, 22_000);
    assert.equal((await read(first)).version, 6);
    assert.equal((await events(first)).length, 4);
    assert.deepEqual(await alertEvents(first), transitions);
    assert.deepEqual(pushes, [
      { method: 'POST', url: '/', authorized: true, contentType: 'application/json',
        body: { topic: config.SELFHUB_NTFY_TOPIC, title: '服务故障', message: 'first' }, committedStatuses: ['down'] },
      { method: 'POST', url: '/', authorized: true, contentType: 'application/json',
        body: { topic: config.SELFHUB_NTFY_TOPIC, title: '服务恢复', message: 'first' }, committedStatuses: ['down', 'recovered'] },
    ]);
    console.log('P2-3b-3: ntfy received down → recovered once each, both after commit');
    console.log('P2-3b-1: runtime timeout=unknown, version=6, extra events=0');
  } finally {
    await scheduled.close();
  }
});

test('P3-1a 版本门控：0.3.2 调用 workspace.exec 返回 409，0.3.3 放行并记事件', async () => {
  const { runtimeId, token } = await register();
  const reg = await app.inject({
    method: 'POST', url: '/api/actions/workspace.register',
    headers: { ...headers, 'x-selfhub-runtime-token': token },
    payload: { name: 'exec-gate', path: 'C:\\SelfhubTest\\exec-gate', runtimeId, tier: 'read', excludes: [] },
  });
  assert.equal(reg.statusCode, 200);
  const { id } = reg.json<{ data: { workspace: Workspace } }>().data.workspace;

  const socket = await authenticate(token);
  const commands: string[] = [];
  const waitAck = () => new Promise<void>((resolveAck) => {
    const onMsg = ({ data }: { data: unknown }) => {
      if (typeof data === 'string' && JSON.parse(data).type === 'heartbeat.ack') {
        socket.removeEventListener('message', onMsg);
        resolveAck();
      }
    };
    socket.addEventListener('message', onMsg);
  });
  socket.addEventListener('message', ({ data }) => {
    const frame = JSON.parse(data);
    if (frame.type === 'workspace.command' && frame.method === 'exec') {
      commands.push(frame.params.command);
      socket.send(JSON.stringify({
        type: 'workspace.result', requestId: frame.requestId,
        result: { ok: true, data: { command: 'git status', argc: 0, exit_code: 0, duration_ms: 5, truncated: false, timed_out: false, output: '## main\n' } },
      }));
    }
  });
  const ack1 = waitAck();
  socket.send(JSON.stringify({ type: 'heartbeat', version: '0.3.2' }));
  await ack1;
  socket.send(JSON.stringify({ type: 'workspace.ready' }));
  await waitFor(async () => (await app.inject({ method: 'POST', url: '/api/actions/workspace.catalog', headers, payload: {} }))
    .json<{ data: { workspaces: { workspace_id: string; online: boolean }[] } }>().data.workspaces,
  (rows) => rows.some((row) => row.workspace_id === id && row.online));

  const legacy = await app.inject({
    method: 'POST', url: '/api/actions/workspace.exec', headers,
    payload: { workspace_id: id, command: 'git status', argv: [] },
  });
  assert.equal(legacy.statusCode, 409);
  assert.equal(legacy.json<{ error: { code: string } }>().error.code, 'workspace_exec_unsupported');
  assert.equal(commands.length, 0);

  const ack2 = waitAck();
  socket.send(JSON.stringify({ type: 'heartbeat', version: '0.3.3' }));
  await ack2;

  const upgraded = await app.inject({
    method: 'POST', url: '/api/actions/workspace.exec', headers,
    payload: { workspace_id: id, command: 'git status', argv: [] },
  });
  assert.equal(upgraded.statusCode, 200);
  assert.deepEqual(commands, ['git status']);
  const events = await db.event.findMany({ where: { subjectType: 'workspace', subjectId: id, kind: 'workspace.executed' } });
  assert.equal(events.length, 1);
  assert.equal(events[0]?.actor, 'user');
  socket.close();
});

test('P3-2 大文件局部替换：支持 100 KiB 截断文件、AI 审批与版本门控', async () => {
  const { runtimeId, token } = await register();
  const reg = await app.inject({
    method: 'POST', url: '/api/actions/workspace.register',
    headers: { ...headers, 'x-selfhub-runtime-token': token },
    payload: { name: 'patch-fixture', path: 'C:\\SelfhubTest\\patch-fixture', runtimeId, tier: 'read', excludes: [] },
  });
  assert.equal(reg.statusCode, 200);
  const { id } = reg.json<{ data: { workspace: Workspace } }>().data.workspace;

  const largeText = 'x'.repeat(100 * 1024);
  const largeSha = createHash('sha256').update(largeText).digest('hex');
  const nextSha = createHash('sha256').update(largeText + '!').digest('hex');
  const snapshotId = '01M99VC0PJMR98GAYRV890NGC9';
  const socket = await authenticate(token);
  const dispatched: string[] = [];
  const waitAck = () => new Promise<void>((resolveAck) => {
    const onMsg = ({ data }: { data: unknown }) => {
      if (typeof data === 'string' && JSON.parse(data).type === 'heartbeat.ack') {
        socket.removeEventListener('message', onMsg);
        resolveAck();
      }
    };
    socket.addEventListener('message', onMsg);
  });
  socket.addEventListener('message', ({ data }) => {
    const command = JSON.parse(data);
    if (command.type !== 'workspace.command') return;
    if (command.method === 'read') {
      socket.send(JSON.stringify({
        type: 'workspace.result', requestId: command.requestId,
        result: { ok: true, data: {
          path: 'big.txt', text: largeText.slice(0, 40 * 1024), bytes: 40 * 1024,
          fileBytes: largeText.length, truncated: true, sha256: largeSha,
        } },
      }));
      return;
    }
    if (command.method === 'patch') {
      dispatched.push(command.params.path);
      socket.send(JSON.stringify({
        type: 'workspace.result', requestId: command.requestId,
        result: { ok: true, data: {
          path: 'big.txt', bytes: largeText.length + 1, sha256: nextSha, snapshot_id: snapshotId,
          diff: { rows: [], added: 1, removed: 1, truncated: false },
        } },
      }));
    }
  });
  const ackOld = waitAck();
  socket.send(JSON.stringify({ type: 'heartbeat', version: '0.3.2' }));
  await ackOld;
  socket.send(JSON.stringify({ type: 'workspace.write_ready' }));
  await waitFor(async () => (await app.inject({ method: 'POST', url: '/api/actions/workspace.catalog', headers, payload: {} }))
    .json<{ data: { workspaces: { workspace_id: string; online: boolean }[] } }>().data.workspaces,
  (rows) => rows.some((row) => row.workspace_id === id && row.online));

  assert.equal((await app.inject({
    method: 'POST', url: '/api/actions/workspace.tier', headers, payload: { workspace_id: id, tier: 'write' },
  })).statusCode, 200);
  const oldPatch = await app.inject({
    method: 'POST', url: '/api/actions/workspace.patch', headers,
    payload: { workspace_id: id, path: 'big.txt', base_sha256: largeSha, edits: [{ old_text: 'xx', new_text: 'yy' }] },
  });
  assert.equal(oldPatch.statusCode, 409);
  assert.equal(oldPatch.json<{ error: { code: string } }>().error.code, 'workspace_exec_unsupported');

  const ackNew = waitAck();
  socket.send(JSON.stringify({ type: 'heartbeat', version: '0.3.3' }));
  await ackNew;

  const userPatch = await app.inject({
    method: 'POST', url: '/api/actions/workspace.patch', headers,
    payload: { workspace_id: id, path: 'big.txt', base_sha256: largeSha, edits: [{ old_text: 'xx', new_text: 'yy' }] },
  });
  assert.equal(userPatch.statusCode, 200);
  assert.deepEqual(dispatched, ['big.txt']);

  // 验证 AI 审批流程（含 100 KiB 截断文件放行和过期哈希拦截）。
  const model = createServer(async (req, reply) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { messages } = JSON.parse(body);
    const toolResults = messages.filter(({ role }: { role: string }) => role === 'tool');
    if (toolResults.length) {
      reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
      reply.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
      return;
    }
    const stale = messages.some(({ content }: { content?: string }) => content === '用旧哈希改大文件');
    reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
    reply.end('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'p1',
      function: { name: 'workspace__patch', arguments: JSON.stringify({
        workspace_id: id, path: 'big.txt', base_sha256: stale ? '0'.repeat(64) : largeSha,
        edits: [{ old_text: 'xx', new_text: 'zz' }],
      }) } }] }, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  try {
    const address = model.address();
    assert.ok(address && typeof address !== 'string');
    const prevEnv = { MODEL_BASE_URL: process.env.MODEL_BASE_URL, MODEL_API_KEY: process.env.MODEL_API_KEY, MODEL_NAME: process.env.MODEL_NAME };
    process.env.MODEL_BASE_URL = 'http://127.0.0.1:' + address.port;
    process.env.MODEL_API_KEY = 'fixture';
    process.env.MODEL_NAME = 'fixture';
    try {
      const staleRes = await app.inject({ method: 'POST', url: '/api/chat/stream', headers,
        payload: { page: '/ai', workspace: true, message: '用旧哈希改大文件' } });
      assert.match(staleRes.body, /"name":"workspace\.patch","status":"failed","detail":"workspace_conflict"/);

      const okRes = await app.inject({ method: 'POST', url: '/api/chat/stream', headers,
        payload: { page: '/ai', workspace: true, message: '改大文件' } });
      assert.match(okRes.body, /"name":"workspace\.patch","status":"approval"/);
      assert.equal(dispatched.length, 1);

      const [pending] = await db.approval.findMany({ where: { actionName: 'workspace.patch', status: 'pending' }, orderBy: { id: 'desc' } });
      assert.ok(pending);
      const approved = await app.inject({ method: 'POST', url: `/api/approvals/${pending.id}/approve`, headers });
      assert.equal(approved.statusCode, 200);
      assert.equal(dispatched.length, 2);

      const events = await db.event.findMany({
        where: { subjectType: 'workspace', subjectId: id, kind: 'workspace.written' }, orderBy: { seq: 'asc' },
      });
      assert.deepEqual(events.map(({ actor }) => actor), ['user', 'ai']);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  } finally {
    model.close();
    model.closeAllConnections();
    socket.close();
  }
});

test('P3-2b 服务端 verify 与 restore_batch：审计脱敏、AI 审批、版本门控与批量恢复事件', async () => {
  const { runtimeId, token } = await register();
  const reg = await app.inject({
    method: 'POST', url: '/api/actions/workspace.register',
    headers: { ...headers, 'x-selfhub-runtime-token': token },
    payload: { name: 'verify-batch', path: 'C:\\SelfhubTest\\verify-batch', runtimeId, tier: 'read', excludes: [] },
  });
  assert.equal(reg.statusCode, 200);
  const { id } = reg.json<{ data: { workspace: Workspace } }>().data.workspace;

  const socket = await authenticate(token);
  const sha = createHash('sha256').update('v1').digest('hex');
  const snap1 = '01M99VC0PJMR98GAYRV890NGD1';
  const snap2 = '01M99VC0PJMR98GAYRV890NGD2';
  const waitAck = () => new Promise<void>((resolveAck) => {
    const onMsg = ({ data }: { data: unknown }) => {
      if (typeof data === 'string' && JSON.parse(data).type === 'heartbeat.ack') {
        socket.removeEventListener('message', onMsg);
        resolveAck();
      }
    };
    socket.addEventListener('message', onMsg);
  });
  socket.addEventListener('message', ({ data }) => {
    const cmd = JSON.parse(data);
    if (cmd.type !== 'workspace.command') return;
    if (cmd.method === 'verify') {
      socket.send(JSON.stringify({
        type: 'workspace.result', requestId: cmd.requestId,
        result: { ok: true, data: {
          command: 'node --test', argc: 1, exit_code: 0, duration_ms: 42,
          truncated: false, timed_out: false, output: 'SECRET_STDOUT_MUST_NOT_LEAK\n',
        } },
      }));
    } else if (cmd.method === 'restore_batch') {
      socket.send(JSON.stringify({
        type: 'workspace.result', requestId: cmd.requestId,
        result: { ok: true, data: {
          restored: [
            { path: 'a.txt', sha256: sha, restored_from: snap1, backup_snapshot_id: '01M99VC0PJMR98GAYRV890NGD3' },
            { path: 'b.txt', sha256: null, restored_from: snap2, backup_snapshot_id: '01M99VC0PJMR98GAYRV890NGD4' },
          ],
        } },
      }));
    }
  });
  const ack1 = waitAck();
  socket.send(JSON.stringify({ type: 'heartbeat', version: '0.3.2' }));
  await ack1;
  socket.send(JSON.stringify({ type: 'workspace.write_ready' }));
  await waitFor(async () => (await app.inject({ method: 'POST', url: '/api/actions/workspace.catalog', headers, payload: {} }))
    .json<{ data: { workspaces: { workspace_id: string; online: boolean }[] } }>().data.workspaces,
  (rows) => rows.some((row) => row.workspace_id === id && row.online));

  assert.equal((await app.inject({
    method: 'POST', url: '/api/actions/workspace.tier', headers, payload: { workspace_id: id, tier: 'write' },
  })).statusCode, 200);
  const oldVerify = await app.inject({
    method: 'POST', url: '/api/actions/workspace.verify', headers,
    payload: { workspace_id: id, command: 'node --test', argv: ['test/a.test.mjs'] },
  });
  assert.equal(oldVerify.statusCode, 409);
  assert.equal(oldVerify.json<{ error: { code: string } }>().error.code, 'workspace_exec_unsupported');

  const ack2 = waitAck();
  socket.send(JSON.stringify({ type: 'heartbeat', version: '0.3.3' }));
  await ack2;

  const userVerify = await app.inject({
    method: 'POST', url: '/api/actions/workspace.verify', headers,
    payload: { workspace_id: id, command: 'node --test', argv: ['test/a.test.mjs'] },
  });
  assert.equal(userVerify.statusCode, 200);
  assert.match(userVerify.body, /SECRET_STDOUT_MUST_NOT_LEAK/);

  const batch = await app.inject({
    method: 'POST', url: '/api/actions/workspace.restore_batch', headers,
    payload: { workspace_id: id, items: [{ snapshot_id: snap1, base_sha256: sha }, { snapshot_id: snap2, base_sha256: sha }] },
  });
  assert.equal(batch.statusCode, 200);

  // AI 调 verify 需走人工审批，批准后执行，事件和审批结果均不包含 output 正文。
  const model = createServer(async (req, reply) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { messages } = JSON.parse(body);
    if (messages.some(({ role }: { role: string }) => role === 'tool')) {
      reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
      reply.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'pending' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
      return;
    }
    reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
    reply.end('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'v1',
      function: { name: 'workspace__verify', arguments: JSON.stringify({
        workspace_id: id, command: 'node --test', argv: ['test/a.test.mjs'],
      }) } }] }, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  try {
    const address = model.address();
    assert.ok(address && typeof address !== 'string');
    const prevEnv = { MODEL_BASE_URL: process.env.MODEL_BASE_URL, MODEL_API_KEY: process.env.MODEL_API_KEY, MODEL_NAME: process.env.MODEL_NAME };
    process.env.MODEL_BASE_URL = 'http://127.0.0.1:' + address.port;
    process.env.MODEL_API_KEY = 'fixture';
    process.env.MODEL_NAME = 'fixture';
    try {
      const chat = await app.inject({ method: 'POST', url: '/api/chat/stream', headers,
        payload: { page: '/ai', workspace: true, message: '跑测试' } });
      assert.match(chat.body, /"name":"workspace\.verify","status":"approval"/);
      const [approval] = await db.approval.findMany({ where: { actionName: 'workspace.verify', status: 'pending' }, orderBy: { id: 'desc' } });
      assert.ok(approval);
      const approved = await app.inject({ method: 'POST', url: `/api/approvals/${approval.id}/approve`, headers });
      assert.equal(approved.statusCode, 200);
      const savedApproval = await db.approval.findUniqueOrThrow({ where: { id: approval.id } });
      assert.equal(JSON.stringify(savedApproval.result).includes('SECRET_STDOUT_MUST_NOT_LEAK'), false);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  } finally {
    model.close();
    model.closeAllConnections();
    socket.close();
  }

  const verifiedEvents = await db.event.findMany({
    where: { subjectType: 'workspace', subjectId: id, kind: 'workspace.verified' }, orderBy: { seq: 'asc' },
  });
  assert.deepEqual(verifiedEvents.map(({ actor }) => actor), ['user', 'ai']);
  assert.equal(JSON.stringify(verifiedEvents.map((e) => e.payload)).includes('SECRET_STDOUT_MUST_NOT_LEAK'), false);
  const batchEvents = await db.event.findMany({
    where: { subjectType: 'workspace', subjectId: id, kind: 'workspace.batch_restored' },
  });
  assert.equal(batchEvents.length, 1);
  assert.equal(batchEvents[0]?.actor, 'user');
});
