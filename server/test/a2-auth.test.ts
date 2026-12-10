import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { decodeJwt, SignJWT } from 'jose';
import { accessTokenResponseSchema, deviceListResponseSchema, revokeDeviceInputSchema } from '@selfhub/shared';
import { hashPassword, initializeAccount, verifyPassword, WeakPassword } from '../src/auth-password.js';
import { appendEvent } from '../src/db/events.js';
import { Prisma, PrismaClient } from '../src/generated/prisma/client.js';
import { defineAction, type collectRegistry } from '../src/registry.js';

const password = randomBytes(24).toString('hex');
const secret = randomBytes(32).toString('hex');
const schema = 'auth_test_' + randomBytes(8).toString('hex');
const invalidLogin = {
  ok: false,
  error: { code: 'UNAUTHORIZED', message: '用户名或密码错误' },
};
let buildApp: typeof import('../src/app.js').buildApp;
let prisma: typeof import('../src/db/client.js').prisma;

before(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), '认证测试需要本地 PostgreSQL');
  url.searchParams.set('schema', schema);
  process.env.DATABASE_URL = url.toString();
  process.env.AUTH_JWT_SECRET = secret;
  delete process.env.TRUST_PROXY;
  process.env.NODE_ENV = 'development';
  ({ prisma } = await import('../src/db/client.js'));
  ({ buildApp } = await import('../src/app.js'));
  execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], { encoding: 'utf8' });
});

after(async () => {
  if (!prisma) return;
  try {
    // schema 名由测试生成，只清理本次测试创建的表。
    await prisma.$executeRawUnsafe('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
  } finally {
    await prisma.$disconnect();
  }
});

type App = ReturnType<typeof buildApp>;

function login(app: App, ip: string, options: {
  username?: string; password?: string; userAgent?: string; cookie?: string; forwardedFor?: string; name?: string;
} = {}) {
  return app.inject({
    method: 'POST',
    url: '/api/auth/login',
    remoteAddress: ip,
    headers: {
      'user-agent': options.userAgent ?? 'Mozilla/5.0 (Windows NT 10.0)',
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.forwardedFor ? { 'x-forwarded-for': options.forwardedFor } : {}),
    },
    payload: { username: options.username ?? 'self', password: options.password ?? password, deviceName: options.name ?? '测试设备' },
  });
}

function cookieFrom(response: Awaited<ReturnType<typeof login>>) {
  const header = response.headers['set-cookie'];
  assert.equal(typeof header, 'string');
  return String(header);
}

test('初始密码过弱时拒绝，重复初始化不会覆盖密码或重复记事件', async (t) => {
  for (const weak of ['short', '123456789012345', 'password123456789!', 'abababababababab']) {
    await assert.rejects(initializeAccount(prisma, weak), WeakPassword);
  }
  assert.equal(await prisma.user.count(), 0);
  const startHash = performance.now();
  const hash = await hashPassword(password);
  const startVerify = performance.now();
  assert.equal(await verifyPassword(hash, password), true);
  t.diagnostic('Argon2id hash ' + (startVerify - startHash).toFixed(1) + ' ms, verify '
    + (performance.now() - startVerify).toFixed(1) + ' ms');

  assert.equal(await initializeAccount(prisma, password), true);
  const account = await prisma.user.findUniqueOrThrow({ where: { id: 'self' } });
  assert.match(account.passwordHash ?? '', /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  assert.equal(await initializeAccount(prisma, randomBytes(24).toString('hex')), false);
  const repeated = await prisma.user.findUniqueOrThrow({ where: { id: 'self' } });
  assert.ok(repeated.passwordHash === account.passwordHash);
  const events = await prisma.event.findMany({ where: { subjectType: 'user', subjectId: 'self' } });
  assert.deepEqual(events.map(({ actor, kind, subjectId }) => [actor, kind, subjectId]),
    [['user', 'user.initialized', 'self']]);
});

test('同一 IP 并发失败五次后锁 15 分钟，统一返回 401', async (t) => {
  const app = buildApp({ logger: false });
  t.after(() => app.close());
  const ip = '192.0.2.10';
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const failures = await Promise.all(Array.from({ length: 5 }, (_, index) => login(app, ip, {
    ...(index % 2 === 0 ? { username: 'missing' } : { password: 'wrong' }),
    forwardedFor: '198.51.100.' + (index + 1),
  })));
  for (const failure of failures) {
    assert.equal(failure.statusCode, 401);
    assert.deepEqual(failure.json(), invalidLogin);
  }
  clock += 15 * 60 * 1000 - 1;
  assert.equal((await login(app, ip, { forwardedFor: '198.51.100.100' })).statusCode, 401);
  assert.equal((await login(app, '192.0.2.11')).statusCode, 200);
  clock += 1;
  assert.equal((await login(app, ip)).statusCode, 200);

  for (let attempt = 0; attempt < 4; attempt += 1) {
    assert.equal((await login(app, ip, { password: 'wrong' })).statusCode, 401);
  }
  assert.equal((await login(app, ip)).statusCode, 200);
  assert.equal((await login(app, ip, { password: 'wrong' })).statusCode, 401);
  assert.equal((await login(app, ip)).statusCode, 200);
});

test('本地 Cookie、设备登记与重登、刷新、吊销和退出', async (t) => {
  const app = buildApp({ logger: false });
  t.after(() => app.close());
  const firstLogin = await login(app, '192.0.2.20', { userAgent: 'Mozilla/5.0 (Linux; Android 15)' });
  assert.equal(firstLogin.statusCode, 200);
  const firstCookie = cookieFrom(firstLogin);
  assert.match(firstCookie, /^selfhub_refresh=[^;]+; Path=\/api\/auth; HttpOnly; SameSite=Strict; Max-Age=2592000$/);
  const cookie = firstCookie.split(';', 1)[0];
  assert.ok(cookie);
  const refreshToken = cookie.slice('selfhub_refresh='.length);
  const { deviceId, accessToken } = firstLogin.json().data;
  assert.equal(decodeJwt(refreshToken).device_id, deviceId);
  assert.equal(typeof decodeJwt(refreshToken).jti, 'string');
  const access = decodeJwt(accessToken);
  assert.equal((access.exp ?? 0) - (access.iat ?? 0), 15 * 60);
  const firstDevice = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  assert.equal(firstDevice.platform, 'android');
  assert.ok(firstDevice.refreshHash === createHash('sha256').update(refreshToken).digest('hex'));
  assert.deepEqual(
    (await prisma.event.findMany({ where: { subjectId: deviceId } })).map(({ actor, kind, subjectId, subjectType }) =>
      [actor, kind, subjectId, subjectType]),
    [['user', 'device.registered', deviceId, 'device']],
  );

  const repeat = await login(app, '192.0.2.20', { cookie });
  assert.equal(repeat.statusCode, 200);
  assert.equal(repeat.json().data.deviceId, deviceId);
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  assert.equal(device.platform, 'web');
  assert.ok(device.lastSeenAt > firstDevice.lastSeenAt);
  const newCookie = cookieFrom(repeat).split(';', 1)[0];
  const refresh = (value: string | undefined) => app.inject({
    method: 'POST', url: '/api/auth/refresh', headers: value ? { cookie: value } : {},
  });
  assert.equal((await refresh(newCookie)).statusCode, 200);
  assert.equal((await refresh(cookie)).statusCode, 401);

  const revoke = (token: string) => app.inject({
    method: 'POST', url: '/api/actions/device.revoke',
    headers: { authorization: 'Bearer ' + token }, payload: { deviceId },
  });
  assert.equal((await revoke(refreshToken)).statusCode, 401);
  assert.equal((await revoke(accessToken)).statusCode, 200);
  assert.equal((await refresh(newCookie)).statusCode, 401);
  assert.equal((await prisma.device.findUniqueOrThrow({ where: { id: deviceId } })).refreshHash, null);
  assert.equal((await revoke(accessToken)).statusCode, 200);
  const expiredAccess = await new SignJWT({ device_id: deviceId })
    .setProtectedHeader({ alg: 'HS256', typ: 'access+jwt' })
    .setSubject('self').setExpirationTime(1).sign(Buffer.from(secret));
  assert.equal((await revoke(expiredAccess)).statusCode, 401);
  const events = await prisma.event.findMany({ where: { subjectId: deviceId }, orderBy: { seq: 'asc' } });
  assert.deepEqual(events.map(({ actor, kind }) => [actor, kind]), [
    ['user', 'device.registered'], ['user', 'device.logged_in'], ['user', 'device.revoked'],
  ]);

  const desktop = await login(app, '192.0.2.21', { userAgent: 'SelfhubDesktop/1.0' });
  assert.equal(desktop.statusCode, 200);
  const desktopId = desktop.json().data.deviceId;
  assert.equal((await prisma.device.findUniqueOrThrow({ where: { id: desktopId } })).platform, 'desktop');
  const logoutCookie = cookieFrom(desktop).split(';', 1)[0];
  assert.ok(logoutCookie);
  const logout = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: logoutCookie } });
  assert.equal(logout.statusCode, 200);
  assert.match(String(logout.headers['set-cookie']), /^selfhub_refresh=; .*Max-Age=0$/);
  assert.equal((await refresh(logoutCookie)).statusCode, 401);
  assert.equal((await prisma.device.findUniqueOrThrow({ where: { id: desktopId } })).refreshHash, null);
});

test('生产模式发送 Secure，仅配置的反代可以转发客户端 IP', async (t) => {
  process.env.NODE_ENV = 'production';
  process.env.TRUST_PROXY = '127.0.0.1';
  const app = buildApp({ logger: false });
  t.after(async () => {
    await app.close();
    delete process.env.TRUST_PROXY;
    process.env.NODE_ENV = 'development';
  });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.equal((await login(app, '127.0.0.1', { forwardedFor: '192.0.2.30', password: 'wrong' })).statusCode, 401);
  }
  assert.equal((await login(app, '127.0.0.1', { forwardedFor: '192.0.2.30' })).statusCode, 401);
  const response = await login(app, '127.0.0.1', { forwardedFor: '192.0.2.31' });
  assert.equal(response.statusCode, 200);
  assert.match(cookieFrom(response), /; Secure$/);
});

test('TRUST_PROXY=false 时能启动，转发头不会改变按连接地址计数', async (t) => {
  process.env.TRUST_PROXY = 'false';
  t.after(() => { delete process.env.TRUST_PROXY; });
  const app = buildApp({ logger: false });
  t.after(() => app.close());
  for (let index = 0; index < 5; index += 1) {
    const response = await login(app, '127.0.0.1', { password: 'wrong', forwardedFor: '192.0.2.' + (40 + index) });
    assert.equal(response.statusCode, 401);
  }
  assert.equal((await login(app, '127.0.0.1', { forwardedFor: '192.0.2.45' })).statusCode, 401);
});

test('两台设备能看到彼此并互相吊销，旧访问令牌按原到期时间失效', async (t) => {
  const app = buildApp({ logger: false });
  t.after(() => app.close());

  async function signIn(ip: string, name: string, userAgent: string) {
    const response = await login(app, ip, { name, userAgent });
    assert.equal(response.statusCode, 200);
    const { accessToken } = accessTokenResponseSchema.parse(response.json()).data;
    const { device_id: id, exp } = decodeJwt(accessToken);
    const cookie = cookieFrom(response).split(';', 1)[0];
    assert.ok(typeof id === 'string' && typeof exp === 'number' && cookie);
    return { id, accessToken, exp, cookie };
  }

  const phone = await signIn('192.0.2.50', '手机', 'Mozilla/5.0 (Linux; Android 15)');
  const computer = await signIn('192.0.2.51', '电脑', 'Mozilla/5.0 (Windows NT 10.0)');
  const list = (token?: string) => app.inject({
    method: 'GET', url: '/api/devices', headers: token ? { authorization: 'Bearer ' + token } : {},
  });
  const refresh = (cookie: string) => app.inject({ method: 'POST', url: '/api/auth/refresh', headers: { cookie } });
  const revoke = (token: string, deviceId: string) => app.inject({
    method: 'POST', url: '/api/actions/device.revoke',
    headers: { authorization: 'Bearer ' + token }, payload: { deviceId },
  });

  for (const name of ['device.unknown', 'Device.revoke', 'devicerevoke']) {
    const response = await app.inject({
      method: 'POST', url: '/api/actions/' + name,
      headers: { authorization: 'Bearer ' + phone.accessToken }, payload: {},
    });
    assert.equal(response.statusCode, 404);
    assert.equal(response.json().error.code, 'action_not_found');
  }
  const invalid = await app.inject({
    method: 'POST', url: '/api/actions/device.revoke',
    headers: { authorization: 'Bearer ' + phone.accessToken }, payload: {},
  });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json().error.code, 'validation_failed');
  assert.deepEqual(invalid.json().error.issues[0].path, ['deviceId']);

  assert.equal((await list()).statusCode, 401);
  assert.equal((await list(phone.cookie.slice('selfhub_refresh='.length))).statusCode, 401);
  for (const client of [phone, computer]) {
    const response = await list(client.accessToken);
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    const { currentDeviceId, devices } = deviceListResponseSchema.parse(response.json()).data;
    assert.equal(currentDeviceId, client.id);
    assert.deepEqual(devices.filter((device) => [phone.id, computer.id].includes(device.id))
      .map(({ name, platform, refreshRevoked }) => ({ name, platform, refreshRevoked })), [
      { name: '电脑', platform: 'web', refreshRevoked: false },
      { name: '手机', platform: 'android', refreshRevoked: false },
    ]);
    const mine = devices.find((device) => device.id === client.id);
    assert.equal(mine?.lastSeenAt, (await prisma.device.findUniqueOrThrow({ where: { id: client.id } })).lastSeenAt.toISOString());
    assert.doesNotMatch(response.body, /refresh_?hash/i);
  }

  assert.equal((await refresh(computer.cookie)).statusCode, 200);
  const revoked = await revoke(phone.accessToken, computer.id);
  assert.equal(revoked.statusCode, 200);
  assert.deepEqual(revoked.json(), { ok: true, data: { revoked: true } });
  const repeated = await revoke(phone.accessToken, computer.id);
  assert.equal(repeated.statusCode, 200);
  assert.deepEqual(repeated.json(), { ok: true, data: { revoked: false } });
  assert.equal((await refresh(computer.cookie)).statusCode, 401);
  assert.equal((await refresh(phone.cookie)).statusCode, 200);
  const afterRevoke = await list(computer.accessToken);
  assert.equal(afterRevoke.statusCode, 200);
  const { devices } = deviceListResponseSchema.parse(afterRevoke.json()).data;
  assert.equal(devices.find((device) => device.id === computer.id)?.refreshRevoked, true);

  // 被吊销的电脑重新登录后，用新的会话吊销手机。
  const computerAgain = await signIn('192.0.2.51', '电脑', 'Mozilla/5.0 (Windows NT 10.0)');
  assert.notEqual(computerAgain.id, computer.id);
  assert.equal((await revoke(computerAgain.accessToken, phone.id)).statusCode, 200);
  assert.equal((await refresh(phone.cookie)).statusCode, 401);
  assert.equal((await refresh(computerAgain.cookie)).statusCode, 200);
  assert.equal((await list(phone.accessToken)).statusCode, 200);

  const events = await prisma.event.findMany({
    where: { kind: 'device.revoked', subjectId: { in: [computer.id, phone.id] } },
    orderBy: { seq: 'asc' },
  });
  assert.deepEqual(events.map(({ actor, kind, subjectType, subjectId, payload }) => [actor, kind, subjectType, subjectId, payload]), [
    ['user', 'device.revoked', 'device', computer.id, { byDeviceId: phone.id }],
    ['user', 'device.revoked', 'device', phone.id, { byDeviceId: computerAgain.id }],
  ]);
  for (const event of events) {
    const undo = await app.inject({
      method: 'POST', url: '/api/events/' + event.seq.toString() + '/undo',
      headers: { authorization: 'Bearer ' + computerAgain.accessToken },
    });
    assert.equal(undo.statusCode, 409);
    assert.equal(undo.json().error.code, 'not_undoable');
  }
  t.mock.timers.enable({ apis: ['Date'], now: Math.max(computer.exp, phone.exp) * 1000 });
  assert.equal((await list(computer.accessToken)).statusCode, 401);
  assert.equal((await list(phone.accessToken)).statusCode, 401);
});

test('A3.3 临时 write 动作执行、撤销并只追加一条补偿事件', async (t) => {
  const action = defineAction({
    name: 'demo.rename', description: '测试设备改名', params: revokeDeviceInputSchema,
    mode: 'cloud', tier: 'write', effects: 'local',
    async run(input, { tx, actor }) {
      const device = await tx.device.findUniqueOrThrow({ where: { id: input.deviceId } });
      await tx.device.update({ where: { id: device.id }, data: { name: 'changed' } });
      const event = await appendEvent(tx, {
        actor, kind: 'demo.renamed', subjectType: 'device', subjectId: device.id,
        payload: { before: device.name, after: 'changed' },
      });
      return { seq: event.seq.toString() };
    },
    undo: {
      eventKind: 'demo.renamed',
      async run(event, { tx }) {
        const basis = event.payload;
        if (!basis || typeof basis !== 'object' || Array.isArray(basis)
          || typeof basis.before !== 'string' || typeof basis.after !== 'string') return false;
        const result = await tx.device.updateMany({
          where: { id: event.subjectId, name: basis.after },
          data: { name: basis.before },
        });
        return result.count === 1;
      },
    },
  });
  const app = buildApp({ logger: false, actions: [action] });
  t.after(() => app.close());
  const session = await login(app, '192.0.2.62', { name: 'before' });
  const { accessToken, deviceId } = session.json<{ data: { accessToken: string; deviceId: string } }>().data;
  const headers = { authorization: 'Bearer ' + accessToken };
  const registry = await app.inject({ method: 'GET', url: '/api/registry', headers });
  const actions = registry.json<{ data: ReturnType<typeof collectRegistry>['manifest'] }>().data.actions;
  assert.equal(actions.find(({ name }) => name === 'demo.rename')?.undoable, true);
  assert.equal(actions.some(({ name }) => name.startsWith('approval.') || name.endsWith('.undo')), false);
  const changed = await app.inject({ method: 'POST', url: '/api/actions/demo.rename', headers, payload: { deviceId } });
  assert.equal(changed.statusCode, 200);
  const { seq } = changed.json<{ data: { seq: string } }>().data;
  assert.equal((await prisma.device.findUniqueOrThrow({ where: { id: deviceId } })).name, 'changed');
  assert.equal((await app.inject({ method: 'POST', url: '/api/events/' + seq + '/undo' })).statusCode, 401);
  const undo = () => app.inject({ method: 'POST', url: '/api/events/' + seq + '/undo', headers });
  const responses = await Promise.all([undo(), undo()]);
  assert.deepEqual(responses.map((response) => response.statusCode).sort(), [200, 409]);
  assert.equal((await prisma.device.findUniqueOrThrow({ where: { id: deviceId } })).name, 'before');
  const events = await prisma.event.findMany({ where: { subjectId: deviceId, kind: 'demo.undone' } });
  assert.equal(events.length, 1);
  assert.equal(events[0]?.undoesSeq, BigInt(seq));
  assert.deepEqual(events[0]?.payload, { byDeviceId: deviceId, undoesSeq: seq });
});

test('A3.3 动作进入审批，批准只执行一次，过期、拒绝和执行失败有可查状态', async (t) => {
  const action = defineAction({
    name: 'demo.review', description: '测试需审批的设备改名', params: revokeDeviceInputSchema,
    mode: 'cloud', tier: 'destructive', effects: 'local',
    async run(input, { tx, actor, deviceId }) {
      await tx.device.update({ where: { id: input.deviceId }, data: { name: 'approved change' } });
      await appendEvent(tx, {
        actor, kind: 'demo.changed', subjectType: 'device', subjectId: input.deviceId,
        payload: { byDeviceId: deviceId },
      });
      if (input.deviceId === deviceId) throw new Error('test rollback to savepoint');
      return { changed: true };
    },
  });
  const external = defineAction({
    name: 'demo.external', description: '测试拒绝外部执行', params: revokeDeviceInputSchema,
    mode: 'cloud', tier: 'external', effects: 'external',
    async run() { throw new Error('被拒绝的动作不得执行'); },
  });
  const app = buildApp({ logger: false, actions: [action, external] });
  t.after(() => app.close());
  const caller = await login(app, '192.0.2.63', { name: 'caller' });
  const target = await login(app, '192.0.2.64', { name: 'target' });
  const { accessToken, deviceId: callerId } = caller.json<{ data: { accessToken: string; deviceId: string } }>().data;
  const { deviceId } = target.json<{ data: { deviceId: string } }>().data;
  const headers = { authorization: 'Bearer ' + accessToken };
  const decision = (id: string, verb: 'approve' | 'reject' = 'approve') =>
    app.inject({ method: 'POST', url: '/api/approvals/' + id + '/' + verb, headers });
  async function queue(targetId: string, name = 'demo.review') {
    const payload = { deviceId: targetId, clientField: 'saved as submitted' };
    const response = await app.inject({ method: 'POST', url: '/api/actions/' + name, headers, payload });
    assert.equal(response.statusCode, 202);
    const { status, approvalId } = response.json<{ data: { status: string; approvalId: string } }>().data;
    assert.equal(status, 'pending_approval');
    const row = await prisma.approval.findUniqueOrThrow({ where: { id: approvalId } });
    assert.deepEqual(row.params, payload);
    assert.equal(row.requestedDeviceId, callerId);
    assert.equal(row.status, 'pending');
    return approvalId;
  }

  const approved = await queue(deviceId);
  assert.equal((await app.inject({ method: 'POST', url: '/api/approvals/' + approved + '/approve' })).statusCode, 401);
  assert.equal((await prisma.device.findUniqueOrThrow({ where: { id: deviceId } })).name, 'target');
  const pendingEvents = await prisma.event.findMany({ where: { subjectType: 'approval', subjectId: approved } });
  assert.deepEqual(pendingEvents.map(({ kind }) => kind), ['approval.requested']);
  const concurrent = await Promise.all([decision(approved), decision(approved)]);
  assert.deepEqual(concurrent.map((response) => response.statusCode).sort(), [200, 409]);
  assert.equal((await prisma.device.findUniqueOrThrow({ where: { id: deviceId } })).name, 'approved change');
  assert.equal(await prisma.event.count({ where: { subjectId: deviceId, kind: 'demo.changed' } }), 1);
  const approvalEvents = await prisma.event.findMany({
    where: { subjectType: 'approval', subjectId: approved }, orderBy: { seq: 'asc' },
  });
  assert.deepEqual(approvalEvents.map(({ kind }) => kind), ['approval.requested', 'approval.executed']);
  const approvedRow = await prisma.approval.findUniqueOrThrow({ where: { id: approved } });
  assert.equal(approvedRow.status, 'approved');
  assert.deepEqual(approvedRow.result, { changed: true });

  const expired = await queue(deviceId);
  await prisma.approval.update({ where: { id: expired }, data: { expiresAt: new Date(0), params: {} } });
  const overdue = await decision(expired);
  assert.equal(overdue.statusCode, 409);
  assert.equal(overdue.json().error.code, 'approval_expired');
  assert.equal((await prisma.approval.findUniqueOrThrow({ where: { id: expired } })).status, 'expired');

  const rejected = await queue(deviceId, 'demo.external');
  assert.equal((await decision(rejected, 'reject')).statusCode, 200);
  assert.equal((await decision(rejected)).statusCode, 409);
  assert.equal((await prisma.approval.findUniqueOrThrow({ where: { id: rejected } })).status, 'rejected');

  const invalid = await queue(deviceId);
  await prisma.approval.update({ where: { id: invalid }, data: { params: {} } });
  assert.equal((await decision(invalid)).statusCode, 400);
  assert.equal((await prisma.approval.findUniqueOrThrow({ where: { id: invalid } })).status, 'failed');

  const failed = await queue(callerId);
  assert.equal((await decision(failed)).statusCode, 409);
  assert.equal((await prisma.approval.findUniqueOrThrow({ where: { id: failed } })).status, 'failed');
  assert.equal((await prisma.device.findUniqueOrThrow({ where: { id: callerId } })).name, 'caller');
  assert.equal(await prisma.event.count({ where: { subjectId: callerId, kind: 'demo.changed' } }), 0);

  const removed = await queue(deviceId);
  const withoutAction = buildApp({ logger: false });
  t.after(() => withoutAction.close());
  const missing = await withoutAction.inject({ method: 'POST', url: '/api/approvals/' + removed + '/approve', headers });
  assert.equal(missing.statusCode, 409);
  assert.equal(missing.json().error.code, 'action_unavailable');
  assert.equal((await prisma.approval.findUniqueOrThrow({ where: { id: removed } })).status, 'failed');

  class UnavailableClient extends PrismaClient {
    override async $transaction(): Promise<never> {
      throw new Prisma.PrismaClientInitializationError('test database unavailable', '6.19.3', 'P1001');
    }
  }
  const db = new UnavailableClient();
  const offline = buildApp({ logger: false, db });
  t.after(async () => {
    await offline.close();
    await db.$disconnect();
  });
  const unavailable = await offline.inject({ method: 'POST', url: '/api/approvals/' + approved + '/approve', headers });
  assert.equal(unavailable.statusCode, 503);
  assert.equal(unavailable.json().error.code, 'database_unavailable');
});

test('动作事务失败时 500 响应返回对应的请求编号', async (t) => {
  const loginApp = buildApp({ logger: false });
  t.after(() => loginApp.close());
  const session = await login(loginApp, '192.0.2.61');
  assert.equal(session.statusCode, 200);
  const { accessToken } = accessTokenResponseSchema.parse(session.json()).data;
  const { deviceId } = session.json<{ data: { deviceId: string } }>().data;

  class FailingTransactionClient extends PrismaClient {
    override async $transaction(): Promise<never> {
      throw new Error('forced transaction failure');
    }
  }
  const db = new FailingTransactionClient();
  const app = buildApp({ logger: false, db });
  t.after(async () => {
    await app.close();
    await db.$disconnect();
  });
  let requestId: string | undefined;
  app.addHook('onRequest', async (request) => { requestId = request.id; });
  const response = await app.inject({
    method: 'POST', url: '/api/actions/device.revoke',
    headers: { authorization: 'Bearer ' + accessToken }, payload: { deviceId },
  });
  assert.equal(response.statusCode, 500);
  assert.ok(requestId);
  assert.deepEqual(response.json(), {
    ok: false, error: { code: 'internal_error', message: '动作执行失败', requestId },
  });
  t.diagnostic('HTTP ' + response.statusCode + ' ' + response.body);
});

test('注册表要求登录，并导出 device.revoke 的公开声明与参数 schema', async (t) => {
  const app = buildApp({ logger: false });
  t.after(() => app.close());

  assert.equal((await app.inject({ method: 'GET', url: '/api/registry' })).statusCode, 401);
  const session = await login(app, '192.0.2.60');
  assert.equal(session.statusCode, 200);
  const { accessToken } = accessTokenResponseSchema.parse(session.json()).data;
  const response = await app.inject({
    method: 'GET', url: '/api/registry', headers: { authorization: 'Bearer ' + accessToken },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  const { ok, data } = response.json<{ ok: boolean; data: ReturnType<typeof collectRegistry>['manifest'] }>();
  assert.equal(ok, true);
  assert.deepEqual(data.actions.find((action) => action.name === 'device.revoke'), {
    name: 'device.revoke',
    description: '吊销指定设备的刷新凭证，使它无法续期登录。',
    params: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: { deviceId: { type: 'string', pattern: '^[0-7][0-9A-HJKMNP-TV-Z]{25}$' } },
      required: ['deviceId'],
      additionalProperties: true,
    },
    mode: 'cloud',
    tier: 'write',
    undoable: false,
  });
  assert.equal(data.modules.some(({ type }) => type === 'device'), false);
  assert.deepEqual(data.actions.filter((action) => action.name.startsWith('device.')).map((action) => action.name),
    ['device.revoke']);
});
