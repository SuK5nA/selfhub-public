import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { errors, jwtVerify, SignJWT } from 'jose';
import { deviceListResponseSchema, loginInputSchema } from '@selfhub/shared';
import { hashPassword, selfUsername, verifyPassword } from './auth-password.js';
import { appendEvent } from './db/events.js';
import type { Prisma, PrismaClient } from './generated/prisma/client.js';
import { ulid } from './lib/ulid.js';

declare module 'fastify' {
  interface FastifyRequest {
    deviceId: string;
  }
}

const loginPath = '/api/auth/login';
const refreshCookie = 'selfhub_refresh';
const refreshSeconds = 30 * 24 * 60 * 60;
const failureLimit = 5;
const lockMs = 15 * 60 * 1000;
const maxTrackedIps = 10_000;

type TokenKind = 'access' | 'refresh';
type Attempts = { failures: number; pending: number; lockedUntil: number };

function unauthorized(reply: FastifyReply, message = '登录凭证无效') {
  return reply.code(401).send({ ok: false, error: { code: 'UNAUTHORIZED', message } });
}

function badLogin(reply: FastifyReply) {
  return unauthorized(reply, '用户名或密码错误');
}

function platformFromUserAgent(userAgent = '') {
  if (/\bAndroid\b/i.test(userAgent)) return 'android';
  if (/\b(?:Electron\/|SelfhubDesktop\/)/i.test(userAgent)) return 'desktop';
  return 'web';
}

function digest(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function readJwtSecret() {
  return Buffer.from(process.env.AUTH_JWT_SECRET || '');
}

function authUnavailable(reply: FastifyReply) {
  return reply.code(503).send({ ok: false, error: { code: 'AUTH_UNAVAILABLE', message: '认证服务未配置' } });
}

async function verifyToken(kind: TokenKind, token: string | undefined, secret: Uint8Array) {
  if (!token) return;
  try {
    const { payload } = await jwtVerify(token, secret, {
      algorithms: ['HS256'],
      typ: kind + '+jwt',
      subject: selfUsername,
      requiredClaims: kind === 'refresh' ? ['exp', 'device_id', 'jti'] : ['exp', 'device_id'],
    });
    if (typeof payload.device_id === 'string' && typeof payload.exp === 'number') {
      return { deviceId: payload.device_id, expiresAt: payload.exp * 1000 };
    }
  } catch (error) {
    if (!(error instanceof errors.JOSEError)) throw error;
  }
}

async function readAccess(request: FastifyRequest, secret: Uint8Array) {
  const bearer = request.headers.authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
  return (await verifyToken('access', bearer, secret))?.deviceId;
}

export async function verifyAccessToken(token: string) {
  const secret = readJwtSecret();
  if (secret.length < 32) return;
  const access = await verifyToken('access', token, secret);
  if (access?.deviceId) return access;
}

export async function requireAccess(request: FastifyRequest, reply: FastifyReply) {
  reply.header('Cache-Control', 'no-store');
  const secret = readJwtSecret();
  if (secret.length < 32) return authUnavailable(reply);
  const deviceId = await readAccess(request, secret);
  if (!deviceId) return unauthorized(reply);
  request.deviceId = deviceId;
}

export async function clearRefresh(tx: Prisma.TransactionClient, deviceId: string, refreshHash?: string) {
  const result = await tx.device.updateMany({
    where: { id: deviceId, refreshHash: refreshHash ?? { not: null } },
    data: { refreshHash: null },
  });
  return result.count > 0;
}

export async function registerAuth(app: FastifyInstance, { db }: { db: PrismaClient }) {
  const secret = readJwtSecret();
  const secure = process.env.NODE_ENV === 'production';
  const ipAttempts = new Map<string, Attempts>();
  let dummyHash: Promise<string> | undefined;

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [ip, state] of ipAttempts) {
      if (state.pending === 0 && state.lockedUntil > 0 && state.lockedUntil <= now) ipAttempts.delete(ip);
    }
  }, 60_000);
  cleanup.unref();
  app.addHook('onClose', async () => clearInterval(cleanup));

  function beginAttempt(ip: string) {
    const now = Date.now();
    let state = ipAttempts.get(ip);
    if (state && state.lockedUntil > 0 && state.lockedUntil <= now) {
      ipAttempts.delete(ip);
      state = undefined;
    }
    if (!state) {
      if (ipAttempts.size >= maxTrackedIps) {
        // 优先保留锁定中或正在验密的记录。
        for (const [recordedIp, record] of ipAttempts) {
          if (record.pending === 0 && record.lockedUntil <= now) {
            ipAttempts.delete(recordedIp);
            break;
          }
        }
        if (ipAttempts.size >= maxTrackedIps) return;
      }
      state = { failures: 0, pending: 0, lockedUntil: 0 };
      ipAttempts.set(ip, state);
    }
    // 给在途校验预留名额，同一 IP 并发也只能用完剩余尝试次数。
    if (state.lockedUntil > now || state.failures + state.pending >= failureLimit) return;
    state.pending += 1;
    return state;
  }

  function completeAttempt(ip: string, state: Attempts, outcome?: boolean) {
    if (outcome === true) state.failures = 0;
    if (outcome === false && ++state.failures === failureLimit) state.lockedUntil = Date.now() + lockMs;
    state.pending -= 1;
    if (state.failures === 0 && state.pending === 0) ipAttempts.delete(ip);
  }

  function setRefreshCookie(reply: FastifyReply, token: string, maxAge: number) {
    const value = refreshCookie + '=' + token + '; Path=/api/auth; HttpOnly; SameSite=Strict; Max-Age=' + maxAge;
    reply.header('Set-Cookie', value + (secure ? '; Secure' : ''));
  }

  async function signToken(kind: TokenKind, deviceId: string) {
    const jwt = new SignJWT({ device_id: deviceId })
      .setProtectedHeader({ alg: 'HS256', typ: kind + '+jwt' })
      .setSubject(selfUsername)
      .setIssuedAt()
      .setExpirationTime(kind === 'access' ? '15m' : '30d');
    if (kind === 'refresh') jwt.setJti(randomUUID());
    return jwt.sign(secret);
  }

  async function readRefresh(request: FastifyRequest) {
    const prefix = refreshCookie + '=';
    const token = request.headers.cookie?.split(';').map((cookie) => cookie.trim())
      .find((cookie) => cookie.startsWith(prefix))?.slice(prefix.length);
    if (!token) return;
    const refresh = await verifyToken('refresh', token, secret);
    if (refresh?.deviceId) return { deviceId: refresh.deviceId, refreshHash: digest(token) };
  }

  app.addHook('onRequest', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (secret.length < 32) return authUnavailable(reply);
  });

  app.setErrorHandler((error, request, reply) => {
    const statusCode = error instanceof Error && 'statusCode' in error ? error.statusCode : undefined;
    if (request.routeOptions.url === loginPath && typeof statusCode === 'number' && statusCode < 500) {
      const state = beginAttempt(request.ip);
      if (state) completeAttempt(request.ip, state, false);
      return badLogin(reply);
    }
    if (typeof statusCode === 'number' && statusCode < 500) {
      return reply.code(statusCode).send({ ok: false, error: { code: 'INVALID_REQUEST', message: '请求无效' } });
    }
    request.log.error({ errorName: error instanceof Error ? error.name : 'UnknownError' }, '认证请求处理失败');
    return reply.code(500).send({ ok: false, error: { code: 'INTERNAL_ERROR', message: '认证请求处理失败' } });
  });

  app.post(loginPath, { bodyLimit: 4096 }, async (request, reply) => {
    const state = beginAttempt(request.ip);
    if (!state) return badLogin(reply);

    const input = loginInputSchema.safeParse(request.body);
    let valid: boolean | undefined;
    try {
      if (input.success) {
        const account = await db.user.findUnique({
          where: { id: selfUsername },
          select: { passwordHash: true },
        });
        const passwordHash = account?.passwordHash ?? await (dummyHash ??= hashPassword(randomBytes(32).toString('hex')));
        const matches = await verifyPassword(passwordHash, input.data.password);
        valid = matches && input.data.username === selfUsername && Boolean(account?.passwordHash);
      } else {
        valid = false;
      }
    } finally {
      completeAttempt(request.ip, state, valid);
    }
    if (!valid || !input.success) return badLogin(reply);

    const name = input.data.deviceName;
    const platform = platformFromUserAgent(request.headers['user-agent']);
    const previous = await readRefresh(request);
    const session = await db.$transaction(async (tx) => {
      const lastSeenAt = new Date();
      if (previous) {
        const token = await signToken('refresh', previous.deviceId);
        const updated = await tx.device.updateMany({
          where: { id: previous.deviceId, refreshHash: previous.refreshHash },
          data: { name, platform, lastSeenAt, refreshHash: digest(token) },
        });
        if (updated.count === 1) {
          await appendEvent(tx, {
            actor: 'user', kind: 'device.logged_in', subjectType: 'device', subjectId: previous.deviceId,
            payload: { platform },
          });
          return { deviceId: previous.deviceId, token, accessToken: await signToken('access', previous.deviceId) };
        }
      }
      const deviceId = ulid();
      const token = await signToken('refresh', deviceId);
      await tx.device.create({
        data: { id: deviceId, name: name ?? platform, platform, lastSeenAt, refreshHash: digest(token) },
      });
      await appendEvent(tx, {
        actor: 'user', kind: 'device.registered', subjectType: 'device', subjectId: deviceId,
        payload: { platform },
      });
      return { deviceId, token, accessToken: await signToken('access', deviceId) };
    });
    setRefreshCookie(reply, session.token, refreshSeconds);
    return { ok: true, data: { accessToken: session.accessToken, deviceId: session.deviceId } };
  });

  app.post('/api/auth/refresh', async (request, reply) => {
    const refresh = await readRefresh(request);
    if (!refresh) return unauthorized(reply);
    const device = await db.device.findFirst({
      where: { id: refresh.deviceId, refreshHash: refresh.refreshHash },
      select: { id: true },
    });
    if (!device) return unauthorized(reply);
    return { ok: true, data: { accessToken: await signToken('access', device.id) } };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    const refresh = await readRefresh(request);
    if (refresh) {
      await db.$transaction(async (tx) => {
        if (!await clearRefresh(tx, refresh.deviceId, refresh.refreshHash)) return;
        await appendEvent(tx, {
          actor: 'user', kind: 'device.logged_out', subjectType: 'device', subjectId: refresh.deviceId,
          payload: {},
        });
      });
    }
    setRefreshCookie(reply, '', 0);
    return { ok: true, data: {} };
  });

  app.get('/api/devices', async (request, reply) => {
    const currentDeviceId = await readAccess(request, secret);
    if (!currentDeviceId) return unauthorized(reply);
    const devices = await db.device.findMany({
      orderBy: [{ lastSeenAt: 'desc' }, { id: 'desc' }],
      select: { id: true, name: true, platform: true, lastSeenAt: true, refreshHash: true },
    });
    return deviceListResponseSchema.parse({
      ok: true,
      data: {
        currentDeviceId,
        devices: devices.map(({ id, name, platform, lastSeenAt, refreshHash }) => ({
          id, name, platform, lastSeenAt: lastSeenAt.toISOString(), refreshRevoked: refreshHash === null,
        })),
      },
    });
  });
}
