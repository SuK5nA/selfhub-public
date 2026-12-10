import { createHash, randomBytes } from 'node:crypto';
import type { WebSocket } from '@fastify/websocket';
import {
  registerRuntimeSchema, runtimeAuthFrameSchema, runtimeHeartbeatFrameSchema, workspaceOutputSchema, workspaceResultSchema,
  serviceResultSchema, supportsServiceProbe, supportsWorkspaceExec, type ServiceCommand, type WorkspaceCommand,
} from '@selfhub/shared';
import type { FastifyInstance } from 'fastify';
import type { RawData } from 'ws';
import { requireAccess } from './auth.js';
import { appendEvent } from './db/events.js';
import type { Prisma, PrismaClient } from './generated/prisma/client.js';
import { ulid } from './lib/ulid.js';
import { rejectRequest } from './review.js';
import { ActionError } from './registry.js';

const authDeadlineMs = 5_000;
const offlineAfterMs = 90_000;
const sweepIntervalMs = 1_000;
const online = 'runtime.online';
const offline = 'runtime.offline';
type CommandResult = ReturnType<typeof workspaceResultSchema.parse>['result'];
type RuntimePeer = {
  socket: WebSocket;
  workspaceReady?: boolean;
  workspaceWrite?: boolean;
  version?: string;
  pending: Map<string, (result?: CommandResult, failure?: ActionError) => void>;
  methods?: Map<string, string>;
};

export function createRuntimeCommands(timeoutMs = 20_000) {
  const peers = new Map<string, RuntimePeer>();
  const outputListeners = new Set<(runtimeId: string, method: string, chunk: string) => void>();
  const unavailable = () => new ActionError(503, 'runtime_offline', '桌面运行时离线');
  return {
    onOutput(listener: (runtimeId: string, method: string, chunk: string) => void) {
      outputListeners.add(listener);
      return () => { outputListeners.delete(listener); };
    },
    emitOutput(runtimeId: string, requestId: string, chunk: string) {
      const method = peers.get(runtimeId)?.methods?.get(requestId) ?? 'exec';
      for (const listener of outputListeners) listener(runtimeId, method, chunk);
    },
    online(id: string) {
      const peer = peers.get(id);
      return Boolean(peer && peer.socket.readyState === peer.socket.OPEN);
    },
    supportsWorkspaceWrite(id: string) {
      return peers.get(id)?.workspaceWrite === true;
    },
    requireExecReady(id: string) {
      const peer = peers.get(id);
      if (!peer || peer.socket.readyState !== peer.socket.OPEN || !peer.workspaceReady) throw unavailable();
      if (!supportsWorkspaceExec(peer.version)) {
        throw new ActionError(409, 'workspace_exec_unsupported', '请升级桌面客户端以运行工作区命令');
      }
      if (!peer.workspaceWrite) {
        throw new ActionError(409, 'workspace_write_unsupported', '请升级桌面客户端以使用工作区写入');
      }
    },
    attach(id: string, peer: RuntimePeer) {
      const previous = peers.get(id);
      if (previous && previous !== peer) {
        for (const finish of previous.pending.values()) finish(undefined, unavailable());
        previous.socket.close(1000, 'Runtime connection replaced');
      }
      peers.set(id, peer);
    },
    detach(id: string, peer: RuntimePeer) {
      if (peers.get(id) === peer) peers.delete(id);
      for (const finish of peer.pending.values()) finish(undefined, unavailable());
    },
    async call(id: string, command: WorkspaceCommand | ServiceCommand, signal: AbortSignal, requireWriter = false, callTimeoutMs = timeoutMs) {
      const peer = peers.get(id);
      if (!peer || peer.socket.readyState !== peer.socket.OPEN) throw unavailable();
      if (command.type === 'service.command' && !supportsServiceProbe(peer.version)) {
        throw new ActionError(503, 'service_requires_desktop_0_3_2', '服务探测需要桌面客户端 0.3.2 或更新版本');
      }
      if (command.type === 'workspace.command') {
        if (!peer.workspaceReady) throw unavailable();
        if (command.method === 'exec' || command.method === 'patch'
          || command.method === 'verify' || command.method === 'restore_batch') {
          if (!supportsWorkspaceExec(peer.version)) {
            throw new ActionError(409, 'workspace_exec_unsupported', '请升级桌面客户端以运行工作区命令');
          }
        }
        if ((requireWriter || command.method === 'write' || command.method === 'patch'
          || command.method === 'restore' || command.method === 'restore_batch' || command.method === 'verify')
          && !peer.workspaceWrite) {
          throw new ActionError(409, 'workspace_write_unsupported', '请升级桌面客户端以使用工作区写入');
        }
      }
      if (peer.pending.size >= 4) throw new ActionError(429, 'runtime_busy', '桌面运行时正在处理其他请求');
      const cancelled = () => new ActionError(503, 'runtime_cancelled', '运行时请求已取消');
      if (signal.aborted) throw cancelled();
      const requestId = command.requestId;
      return new Promise<CommandResult>((resolve, reject) => {
        const abort = () => finish(undefined, cancelled());
        function finish(result?: CommandResult, failure?: ActionError) {
          if (!peer!.pending.delete(requestId)) return;
          peer!.methods?.delete(requestId);
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          if (result) resolve(result);
          else reject(failure ?? unavailable());
        }
        const timer = setTimeout(
          () => finish(undefined, new ActionError(504, 'runtime_timeout', '桌面运行时响应超时')), callTimeoutMs,
        );
        peer.pending.set(requestId, finish);
        if (command.type === 'workspace.command') {
          peer.methods ??= new Map();
          peer.methods.set(requestId, command.method);
        }
        signal.addEventListener('abort', abort, { once: true });
        try {
          peer.socket.send(JSON.stringify(command), (error) => { if (error) finish(undefined, unavailable()); });
        } catch { finish(undefined, unavailable()); }
      });
    },
  };
}

type Presence = { id: string; deviceId: string; lastSeenAt: Date | null; revokedAt: Date | null; deviceActive: boolean };

function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function decodeFrame(value: RawData, binary: boolean): unknown {
  if (binary) return;
  try {
    return JSON.parse(value.toString());
  } catch {
    return undefined;
  }
}

async function latestPresence(tx: Prisma.TransactionClient, id: string) {
  return tx.event.findFirst({
    where: { subjectType: 'runtime', subjectId: id, kind: { in: [online, offline] } },
    orderBy: { seq: 'desc' },
    select: { kind: true },
  });
}

function recordPresence(tx: Prisma.TransactionClient, runtime: Presence, kind: typeof online | typeof offline) {
  return appendEvent(tx, {
    actor: 'runtime', kind, subjectType: 'runtime', subjectId: runtime.id,
    payload: { deviceId: runtime.deviceId },
  });
}

function expired(lastSeenAt: Date | null, now: number) {
  return lastSeenAt === null || lastSeenAt.getTime() <= now - offlineAfterMs;
}

async function touchRuntime(db: PrismaClient, id: string, version?: string) {
  return db.$transaction(async (tx) => {
    const [runtime] = await tx.$queryRaw<Presence[]>`
      SELECT r.id, r.device_id AS "deviceId", r.last_seen_at AS "lastSeenAt", r.revoked_at AS "revokedAt",
             d.refresh_hash IS NOT NULL AS "deviceActive"
      FROM runtime r JOIN device d ON d.id = r.device_id
      WHERE r.id = ${id} FOR UPDATE OF r FOR SHARE OF d
    `;
    if (!runtime) return false;
    const now = new Date();
    const previous = await latestPresence(tx, id);
    if (runtime.revokedAt || !runtime.deviceActive) {
      if (previous?.kind === online) await recordPresence(tx, runtime, offline);
      return false;
    }
    const elapsed = expired(runtime.lastSeenAt, now.getTime());
    // A reconnect can beat the next sweep. Record the expired interval before restoring presence.
    if (previous?.kind === online && elapsed) await recordPresence(tx, runtime, offline);
    await tx.runtime.update({ where: { id }, data: { lastSeenAt: now, version }, select: { id: true } });
    if (previous?.kind !== online || elapsed) await recordPresence(tx, runtime, online);
    return true;
  });
}

async function expireRuntimes(db: PrismaClient) {
  const now = Date.now();
  const cutoff = new Date(now - offlineAfterMs);
  return db.$transaction(async (tx) => {
    const due = await tx.$queryRaw<Presence[]>`
      SELECT r.id, r.device_id AS "deviceId", r.last_seen_at AS "lastSeenAt", r.revoked_at AS "revokedAt",
             d.refresh_hash IS NOT NULL AS "deviceActive"
      FROM runtime r JOIN device d ON d.id = r.device_id
      WHERE (r.last_seen_at <= ${cutoff} OR r.revoked_at IS NOT NULL OR d.refresh_hash IS NULL)
        AND (
          SELECT e.kind FROM event e
          WHERE e.subject_type = 'runtime' AND e.subject_id = r.id AND e.kind IN (${online}, ${offline})
          ORDER BY e.seq DESC LIMIT 1
        ) = ${online}
      ORDER BY r.last_seen_at, r.id
      LIMIT 64 FOR UPDATE OF r SKIP LOCKED
    `;
    const disabled: string[] = [];
    for (const runtime of due) {
      // The latest event can change between the sweep's snapshot and acquisition of the row lock.
      if ((runtime.revokedAt || !runtime.deviceActive || expired(runtime.lastSeenAt, now))
        && (await latestPresence(tx, runtime.id))?.kind === online) {
        await recordPresence(tx, runtime, offline);
        if (runtime.revokedAt || !runtime.deviceActive) disabled.push(runtime.id);
      }
    }
    return disabled;
  });
}

export async function registerRuntimeRoutes(app: FastifyInstance, { db, commands }: {
  db: PrismaClient; commands: ReturnType<typeof createRuntimeCommands>;
}) {
  const auth = { preHandler: requireAccess };
  const pending = new Set<Promise<void>>();
  const sockets = new Map<WebSocket, string | undefined>();
  let sweep: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopping = false;

  function sweepExpired() {
    if (sweep || stopping) return;
    sweep = expireRuntimes(db)
      .then((disabled) => {
        if (!disabled.length) return;
        const ids = new Set(disabled);
        for (const [socket, runtimeId] of sockets) {
          if (runtimeId && ids.has(runtimeId)) socket.close(4401, 'Unauthorized');
        }
      })
      .catch(() => app.log.warn('运行时离线检查失败'))
      .finally(() => { sweep = undefined; });
  }

  app.addHook('onReady', async () => {
    sweepExpired();
    timer = setInterval(sweepExpired, sweepIntervalMs);
    timer.unref();
  });
  app.addHook('preClose', async () => {
    stopping = true;
    clearInterval(timer);
    for (const socket of sockets.keys()) socket.terminate();
    await Promise.all([sweep, ...pending]);
  });

  app.post('/api/runtimes/register', auth, async (request, reply) => {
    const input = registerRuntimeSchema.safeParse(request.body);
    if (!input.success) return rejectRequest(reply, 400, 'validation_failed', '运行时能力列表无效');
    const runtimeId = ulid();
    const token = 'rt_' + randomBytes(32).toString('base64url');
    const created = await db.$transaction(async (tx) => {
      const [device] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM device
        WHERE id = ${request.deviceId} AND refresh_hash IS NOT NULL FOR UPDATE
      `;
      if (!device) return false;
      await tx.runtime.create({
        data: {
          id: runtimeId, deviceId: device.id, tokenHash: hashToken(token),
          capabilities: input.data.capabilities, version: input.data.version,
        },
        select: { id: true },
      });
      await appendEvent(tx, {
        actor: 'user', kind: 'runtime.registered', subjectType: 'runtime', subjectId: runtimeId,
        payload: { deviceId: device.id },
      });
      return true;
    });
    if (!created) return rejectRequest(reply, 401, 'unauthorized', '设备会话无效');
    return reply.code(201).send({ ok: true, data: { runtimeId, token } });
  });

  app.get('/api/runtimes', auth, async (request, reply) => {
    const device = await db.device.findFirst({
      where: { id: request.deviceId, refreshHash: { not: null } }, select: { id: true },
    });
    if (!device) return rejectRequest(reply, 401, 'unauthorized', '设备会话无效');
    // Device is account-wide in the current single-user schema.
    const runtimes = await db.runtime.findMany({
      select: {
        id: true, deviceId: true, capabilities: true, version: true, lastSeenAt: true, createdAt: true, revokedAt: true,
        device: { select: { refreshHash: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    const now = Date.now();
    const connected = new Set([...sockets].filter(([socket]) => socket.readyState === socket.OPEN).map(([, id]) => id));
    return { ok: true, data: { runtimes: runtimes.map(({ device, ...runtime }) => ({
      ...runtime,
      online: device.refreshHash !== null && !runtime.revokedAt && connected.has(runtime.id) && !expired(runtime.lastSeenAt, now),
    })) } };
  });

  app.get('/api/runtime/stream', {
    websocket: true,
    async preValidation(request, reply) {
      const origin = request.headers.origin;
      if (origin !== undefined && origin !== request.protocol + '://' + request.host) {
        return rejectRequest(reply, 403, 'invalid_origin', '连接来源无效');
      }
    },
  }, (socket, request) => {
    sockets.set(socket, undefined);
    let runtimeId: string | undefined;
    let processing = false;
    const peer: RuntimePeer = { socket, pending: new Map() };
    let deadline = setTimeout(() => socket.close(4401, 'Unauthorized'), authDeadlineMs);

    socket.once('close', () => {
      clearTimeout(deadline);
      sockets.delete(socket);
      if (runtimeId) commands.detach(runtimeId, peer);
    });
    socket.on('error', () => socket.terminate());

    async function receive(frame: unknown) {
      const authenticating = runtimeId === undefined;
      let id = runtimeId;
      let version: string | undefined;
      if (!id) {
        const credentials = runtimeAuthFrameSchema.safeParse(frame);
        const runtime = credentials.success && await db.runtime.findUnique({
          where: { tokenHash: hashToken(credentials.data.token) }, select: { id: true },
        });
        if (!runtime) return socket.close(4401, 'Unauthorized');
        id = runtime.id;
      } else {
        const heartbeat = runtimeHeartbeatFrameSchema.safeParse(frame);
        if (!heartbeat.success) return socket.close(4400, 'Invalid heartbeat');
        version = heartbeat.data.version;
      }
      if (stopping || socket.readyState !== socket.OPEN) return;
      if (!await touchRuntime(db, id, version)) return socket.close(4401, 'Unauthorized');
      if (stopping || socket.readyState !== socket.OPEN) return;
      runtimeId = id;
      sockets.set(socket, id);
      if (version !== undefined) {
        peer.version = version;
        if (supportsServiceProbe(version)) commands.attach(id, peer);
      }
      clearTimeout(deadline);
      deadline = setTimeout(() => socket.close(4408, 'Heartbeat timeout'), offlineAfterMs);
      socket.send(JSON.stringify(authenticating
        ? { type: 'ready', workspaceCommands: true, workspaceWrites: true, heartbeatVersion: true } : { type: 'heartbeat.ack' }));
    }

    socket.on('message', (raw, binary) => {
      if (stopping || socket.readyState !== socket.OPEN) return;
      const frame = decodeFrame(raw, binary);
      if (runtimeId && frame && typeof frame === 'object' && 'type' in frame) {
        if (frame.type === 'workspace.ready' && Object.keys(frame).length === 1) {
          peer.workspaceReady = true;
          commands.attach(runtimeId, peer);
          return;
        }
        if (frame.type === 'workspace.write_ready' && Object.keys(frame).length === 1) {
          peer.workspaceReady = true;
          peer.workspaceWrite = true;
          commands.attach(runtimeId, peer);
          return;
        }
        if (frame.type === 'service.result') {
          const result = serviceResultSchema.safeParse(frame);
          if (!result.success) return socket.close(4400, 'Invalid service result');
          peer.pending.get(result.data.requestId)?.({ ok: true, data: result.data.result });
          return;
        }
        if (frame.type === 'workspace.result') {
          const result = workspaceResultSchema.safeParse(frame);
          if (!result.success) return socket.close(4400, 'Invalid workspace result');
          peer.pending.get(result.data.requestId)?.(result.data.result);
          return;
        }
        if (frame.type === 'workspace.output') {
          const output = workspaceOutputSchema.safeParse(frame);
          if (!output.success || !runtimeId) return;
          commands.emitOutput(runtimeId, output.data.requestId, output.data.chunk);
          return;
        }
      }
      if (processing) return;
      processing = true;
      const task = receive(frame)
        .catch(() => {
          request.log.warn('运行时消息处理失败');
          socket.close(1011, 'Runtime unavailable');
        })
        .finally(() => {
          pending.delete(task);
          processing = false;
        });
      pending.add(task);
    });
  });
}
