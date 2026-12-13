import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  serviceAutoProbeSchema, serviceIdSchema, serviceListSchema, servicePayloadSchema, serviceProbeResultSchema,
  serviceAlertStatusSchema, serviceRecordSchema, serviceRegisterSchema, serviceRemoveSchema,
  serviceRenameSchema, serviceSetAutoProbeSchema,
} from '@selfhub/shared';
import type { FastifyInstance } from 'fastify';
import { appendEvent } from './db/events.js';
import { SELF_OWNER_ID } from './db/items.js';
import type { Prisma, PrismaClient } from './generated/prisma/client.js';
import { ulid } from './lib/ulid.js';
import { ActionError, defineAction, defineModule, type ActionContext } from './registry.js';
import type { createRuntimeCommands } from './runtimes.js';

const active = { type: 'service', ownerId: SELF_OWNER_ID, deletedAt: null };
const local = { mode: 'cloud', effects: 'local' } as const;
const humanWrite = { ...local, tier: 'write', humanOnly: true } as const;
const probe = { mode: 'runtime', tier: 'read', effects: 'runtime' } as const;
const configured = 'service.auto_probe_configured';
const statusChanged = 'service.status_changed';
const probeIntervalMs = 15 * 60_000;
const retryDelayMs = 30_000;

export const serviceModule = defineModule({
  type: 'service', schema: servicePayloadSchema, views: ['list'],
  triggers: ['service.registered', 'service.renamed', configured, 'service.probed', statusChanged, 'service.removed'],
});

const missing = () => new ActionError(404, 'service_not_found', '服务不存在');
const conflict = () => new ActionError(409, 'version_conflict', '服务已有更新，请刷新后再操作');

type RecordInput = ReturnType<typeof serviceRecordSchema.parse>;

export function serviceActions(
  db: PrismaClient, commands: ReturnType<typeof createRuntimeCommands>,
  unavailable: (id: string, version: number) => boolean,
) {
  async function probeService(service_id: string, signal: AbortSignal, baseVersion?: number) {
    const item = await db.item.findFirst({ where: { ...active, id: service_id }, select: { payload: true, version: true } });
    if (!item) throw missing();
    const { auto_probe, endpoint, via_runtime } = servicePayloadSchema.parse(item.payload);
    if (baseVersion !== undefined && (!auto_probe || item.version !== baseVersion)) throw conflict();
    const runtime = await db.runtime.findFirst({ where: {
      id: via_runtime, revokedAt: null, device: { refreshHash: { not: null } },
    }, select: { id: true } });
    if (!runtime) throw new ActionError(503, 'runtime_offline', '桌面运行时离线');
    const reply = await commands.call(runtime.id, { type: 'service.command', endpoint, requestId: randomUUID() }, signal);
    const result = reply.ok && serviceProbeResultSchema.safeParse(reply.data);
    if (!result || !result.success) throw new ActionError(502, 'service_probe_failed', '桌面探测结果无效');
    return result.data;
  }

  async function record({ service_id, base_version, checked_at, result }: RecordInput, { tx, actor }: ActionContext) {
    const where = { ...active, id: service_id };
    const item = await tx.item.findFirst({ where, select: { payload: true, version: true } });
    if (!item) throw missing();
    const payload = servicePayloadSchema.parse(item.payload);
    const checkedAt = new Date(checked_at);
    if (checkedAt.getTime() > Date.now() + 60_000) {
      throw new ActionError(400, 'invalid_checked_at', '探测时间不能晚于当前时间');
    }
    if (item.version !== base_version || (actor === 'scheduler' && !payload.auto_probe)
      || (payload.last_checked_at && checkedAt < new Date(payload.last_checked_at))) {
      throw conflict();
    }
    // A failed automatic round has already made both attempts.
    const failures = payload.consecutive_failures + (actor === 'scheduler' ? 2 : 0);
    const checked = checkedAt.toISOString();
    let transition: ReturnType<typeof serviceAlertStatusSchema.parse> | undefined;
    if (actor === 'scheduler') {
      if (!result.reachable) {
        if (!payload.alert_opened_at) {
          payload.alert_opened_at = checked;
          transition = 'down';
        }
        payload.alert_last_error = result.error_code;
      } else if (payload.alert_opened_at) {
        payload.alert_opened_at = null;
        payload.alert_last_error = null;
        payload.alert_last_recovered_at = checked;
        transition = 'recovered';
      }
    }
    const changed = await tx.item.updateMany({
      where: { ...where, version: base_version },
      data: { version: { increment: 1 }, payload: {
        ...payload, last_checked_at: checked,
        last_ok: result.reachable ? checked : payload.last_ok,
        last_status: result.http_status, last_latency_ms: result.latency_ms, last_error: result.error_code,
        consecutive_failures: result.reachable ? 0 : failures,
      } },
    });
    if (changed.count !== 1) throw conflict();
    const event = await appendEvent(tx, {
      actor, kind: 'service.probed', subjectId: service_id,
      payload: { service_id, reachable: result.reachable, http_status: result.http_status,
        latency_ms: result.latency_ms, error_code: result.error_code },
    });
    // The internal scheduler uses seq to identify a new status transition after commit.
    let seq = actor === 'scheduler' ? null : event.seq.toString();
    if (transition) {
      const alert = await appendEvent(tx, {
        actor, kind: statusChanged, subjectId: service_id,
        payload: { service_id, status: transition, checked_at: checked, error_code: result.error_code },
      });
      seq = alert.seq.toString();
    }
    return { id: service_id, version: base_version + 1, seq };
  }

  return [
    defineAction({
      ...humanWrite, name: 'service.register', description: '在当前设备登记一个 HTTP 服务', params: serviceRegisterSchema,
      async run({ title, endpoint, runtime_id, tags = [] }, { tx, actor, deviceId }) {
        const runtime = await tx.runtime.findFirst({ where: {
          id: runtime_id, deviceId, revokedAt: null, device: { refreshHash: { not: null } },
        }, select: { id: true } });
        if (!runtime) throw new ActionError(404, 'runtime_not_found', '当前设备没有这个运行时');
        const item = await tx.item.create({ data: {
          id: ulid(), ownerId: SELF_OWNER_ID, type: 'service', title, tags, version: 1,
          payload: {
            endpoint, via_runtime: runtime.id, health: 'http', last_ok: null, last_checked_at: null,
            last_status: null, last_latency_ms: null, last_error: null, auto_probe: false, consecutive_failures: 0,
          },
        } });
        const event = await appendEvent(tx, {
          actor, kind: 'service.registered', subjectId: item.id, payload: { service_id: item.id },
        });
        return { id: item.id, version: item.version, seq: event.seq.toString() };
      },
      undo: { eventKind: 'service.registered', async run(event, { tx }) {
        // Keep the registration separate from any later removal/restoration.
        return (await tx.item.updateMany({
          where: { ...active, id: event.subjectId, version: 1 },
          data: { deletedAt: new Date(), version: { increment: 1 } },
        })).count === 1;
      } },
    }),
    defineAction({
      ...local, name: 'service.list', tier: 'read', description: '列出已登记的服务和上次探测结果',
      params: serviceListSchema,
      async run(_input, { tx }) {
        const rows = await tx.item.findMany({ where: active, orderBy: { id: 'desc' } });
        return { services: rows.map(({ id, title, version, tags, payload }) => ({
          id, title, version, tags, ...servicePayloadSchema.parse(payload), probe_unavailable: unavailable(id, version),
        })) };
      },
    }),
    defineAction({
      ...probe, name: 'service.probe', humanOnly: true,
      description: '由绑定的桌面运行时手动探测服务', params: serviceIdSchema,
      run: ({ service_id }: ReturnType<typeof serviceIdSchema.parse>, { signal }: { signal: AbortSignal }) =>
        probeService(service_id, signal),
    }),
    defineAction({
      ...humanWrite, name: 'service.record', description: '保存一次已完成的手动探测结果', params: serviceRecordSchema,
      undoReason: '只记录已发生的探测结果，不回滚网络请求',
      run: record,
    }),
    defineAction({
      ...probe, internal: true, name: 'service.auto_probe',
      description: '由调度器通过绑定的桌面运行时探测服务', params: serviceAutoProbeSchema,
      run: ({ service_id, base_version }: ReturnType<typeof serviceAutoProbeSchema.parse>, { signal }: { signal: AbortSignal }) =>
        probeService(service_id, signal, base_version),
    }),
    defineAction({
      ...local, tier: 'write', internal: true, name: 'service.auto_record',
      description: '保存一轮自动探测的最终结果', params: serviceRecordSchema,
      undoReason: '探测结果已发生，记录及告警状态变化不可撤销',
      run: record,
    }),
    defineAction({
      ...humanWrite, name: 'service.set_auto_probe',
      description: '开启或关闭服务的自动探测', params: serviceSetAutoProbeSchema,
      async run({ service_id, base_version, auto_probe }, { tx, actor }) {
        const where = { ...active, id: service_id };
        const item = await tx.item.findFirst({ where, select: { payload: true, version: true } });
        if (!item) throw missing();
        if (item.version !== base_version) throw conflict();
        const payload = servicePayloadSchema.parse(item.payload);
        if (payload.auto_probe === auto_probe) return { id: service_id, version: item.version, seq: null };
        const changed = await tx.item.updateMany({
          where: { ...where, version: base_version },
          data: { version: { increment: 1 }, payload: { ...payload, auto_probe, consecutive_failures: 0 } },
        });
        if (changed.count !== 1) throw conflict();
        const version = base_version + 1;
        const event = await appendEvent(tx, {
          actor, kind: configured, subjectId: service_id,
          payload: { service_id, version, auto_probe, previous_failures: payload.consecutive_failures },
        });
        return { id: service_id, version, seq: event.seq.toString() };
      },
      undo: { eventKind: configured, async run(event, { tx }) {
        const state = event.payload;
        if (!state || typeof state !== 'object' || Array.isArray(state) || typeof state.version !== 'number'
          || typeof state.auto_probe !== 'boolean' || typeof state.previous_failures !== 'number') return false;
        const where = { ...active, id: event.subjectId, version: state.version };
        const item = await tx.item.findFirst({ where, select: { payload: true } });
        if (!item) return false;
        return (await tx.item.updateMany({ where, data: {
          version: { increment: 1 },
          payload: { ...servicePayloadSchema.parse(item.payload), auto_probe: !state.auto_probe,
            consecutive_failures: state.previous_failures },
        } })).count === 1;
      } },
    }),
    defineAction({
      ...humanWrite, name: 'service.remove', description: '移除服务登记', params: serviceRemoveSchema,
      async run({ service_id, base_version }, { tx, actor }) {
        const where = { ...active, id: service_id };
        const changed = await tx.item.updateMany({ where: { ...where, version: base_version },
          data: { deletedAt: new Date(), version: { increment: 1 } },
        });
        if (changed.count !== 1) {
          if (!await tx.item.findFirst({ where, select: { id: true } })) throw missing();
          throw conflict();
        }
        const version = base_version + 1;
        const event = await appendEvent(tx, {
          actor, kind: 'service.removed', subjectId: service_id, payload: { service_id, version },
        });
        return { id: service_id, version, seq: event.seq.toString() };
      },
      undo: { eventKind: 'service.removed', async run(event, { tx }: ActionContext) {
        const payload = event.payload;
        if (!payload || typeof payload !== 'object' || Array.isArray(payload) || typeof payload.version !== 'number') return false;
        return (await tx.item.updateMany({
          where: { ...active, id: event.subjectId, deletedAt: { not: null }, version: payload.version },
          data: { deletedAt: null, version: { increment: 1 } },
        })).count === 1;
      } },
    }),
    defineAction({
      ...humanWrite, name: 'service.rename', description: '重命名已登记的服务', params: serviceRenameSchema,
      async run({ service_id, base_version, title }, { tx, actor }) {
        const where = { ...active, id: service_id };
        const item = await tx.item.findFirst({ where, select: { title: true, version: true } });
        if (!item) throw missing();
        if (item.version !== base_version) throw conflict();
        if (item.title === title) return { id: service_id, version: item.version, seq: null };
        const changed = await tx.item.updateMany({
          where: { ...where, version: base_version },
          data: { title, version: { increment: 1 } },
        });
        if (changed.count !== 1) throw conflict();
        const version = base_version + 1;
        const event = await appendEvent(tx, {
          actor, kind: 'service.renamed', subjectId: service_id,
          payload: { service_id, version, before_title: item.title },
        });
        return { id: service_id, version, seq: event.seq.toString() };
      },
      undo: { eventKind: 'service.renamed', async run(event, { tx }) {
        const state = event.payload;
        if (!state || typeof state !== 'object' || Array.isArray(state)
          || typeof state.version !== 'number' || typeof state.before_title !== 'string') return false;
        return (await tx.item.updateMany({
          where: { ...active, id: event.subjectId, version: state.version },
          data: { title: state.before_title, version: { increment: 1 } },
        })).count === 1;
      } },
    }),
  ];
}

type InvokeScheduled = (
  name: 'service.auto_probe' | 'service.auto_record', body: Prisma.InputJsonObject, signal: AbortSignal,
) => Promise<{ status: number; body: Prisma.JsonObject }>;

function createServiceAlertPublisher(db: PrismaClient, log: FastifyInstance['log']) {
  const url = process.env.SELFHUB_NTFY_URL?.trim();
  const topic = process.env.SELFHUB_NTFY_TOPIC?.trim();
  const token = process.env.SELFHUB_NTFY_TOKEN?.trim();
  if (!url && !topic && !token) return;

  const target = url ? URL.parse(url) : null;
  if (!target || !['https:', 'http:'].includes(target.protocol) || target.username || target.password
    || target.pathname !== '/' || target.search || target.hash || !topic || !token) {
    log.warn('ntfy 配置不完整或无效');
    return;
  }

  return async (data: Prisma.JsonValue | undefined, serviceId: string, title: string) => {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    const { seq } = data;
    if (typeof seq !== 'string') return;

    try {
      const event = await db.event.findUnique({
        where: { seq: BigInt(seq), kind: statusChanged, actor: 'scheduler', subjectId: serviceId, subjectType: 'item' },
        select: { payload: true },
      });
      const payload = event?.payload;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
      const status = serviceAlertStatusSchema.safeParse(payload.status);
      if (!status.success) return;
      const response = await fetch(target, {
        method: 'POST', redirect: 'error',
        signal: AbortSignal.timeout(5_000),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ topic, title: status.data === 'down' ? '服务故障' : '服务恢复', message: title }),
      });
      if (!response.ok) log.warn({ event_seq: seq, http_status: response.status }, 'ntfy 拒绝推送');
      await response.body?.cancel().catch(() => {});
    } catch {
      log.warn({ event_seq: seq }, 'ntfy 推送请求失败');
    }
  };
}

export function createServiceScheduler(db: PrismaClient, commands: ReturnType<typeof createRuntimeCommands>) {
  const unavailableSince = new Map<string, { version: number; retryAt: number }>();

  function start(app: FastifyInstance, invoke: InvokeScheduled) {
    const stop = new AbortController();
    const { signal } = stop;
    const publishAlert = createServiceAlertPublisher(db, app.log);
    // Each service belongs to one fixed runtime. One worker per runtime also locks each of its services.
    const workers = new Map<string, Promise<void>>();
    let timer: ReturnType<typeof setInterval> | undefined;
    let scan: Promise<void> | undefined;

    async function runRound(id: string, version: number, runtime: string, title: string) {
      const input = { service_id: id, base_version: version };
      let response = await invoke('service.auto_probe', input, signal);
      let result = serviceProbeResultSchema.safeParse(response.body.data);
      if (response.status === 200 && result.success && !result.data.reachable) {
        await delay(retryDelayMs, undefined, { signal });
        response = await invoke('service.auto_probe', input, signal);
        result = serviceProbeResultSchema.safeParse(response.body.data);
      }
      if (signal.aborted || response.status === 404 || response.status === 409) return;
      if (response.status !== 200 || !result.success) {
        if (commands.online(runtime)) unavailableSince.set(id, { version, retryAt: Date.now() + probeIntervalMs });
        return;
      }
      const saved = await invoke('service.auto_record', { ...input, checked_at: new Date().toISOString(), result: result.data }, signal);
      if (saved.status === 200) {
        unavailableSince.delete(id);
        await publishAlert?.(saved.body.data, id, title);
      } else if (saved.status !== 404 && saved.status !== 409) {
        unavailableSince.set(id, { version, retryAt: Date.now() + probeIntervalMs });
        app.log.warn({ service_id: id }, '自动探测结果未保存');
      }
    }

    async function scanDue() {
      const rows = await db.item.findMany({
        where: { ...active, payload: { path: ['auto_probe'], equals: true } },
        select: { id: true, version: true, title: true, payload: true },
      });
      if (signal.aborted) return;
      const now = Date.now();
      const versions = new Map(rows.map(({ id, version }) => [id, version]));
      for (const [id, availability] of unavailableSince) {
        if (versions.get(id) !== availability.version) unavailableSince.delete(id);
      }
      const due = rows.flatMap(({ id, version, title, payload }) => {
        const parsed = servicePayloadSchema.safeParse(payload);
        if (!parsed.success) return [];
        const { via_runtime: runtime, last_checked_at: checked } = parsed.data;
        const dueAt = checked ? Date.parse(checked) + probeIntervalMs : 0;
        return dueAt <= now && (unavailableSince.get(id)?.retryAt ?? 0) <= now
          ? [{ id, version, runtime, title, dueAt }] : [];
      }).sort((a, b) => a.dueAt - b.dueAt);
      for (const { id, version, runtime, title } of due) {
        if (workers.has(runtime) || !commands.online(runtime)) continue;
        const worker = runRound(id, version, runtime, title)
          .catch(() => { if (!signal.aborted) app.log.warn({ service_id: id }, '自动探测执行失败'); })
          .finally(() => { workers.delete(runtime); });
        workers.set(runtime, worker);
      }
    }

    app.addHook('onReady', async () => {
      timer = setInterval(() => {
        if (scan || signal.aborted) return;
        scan = scanDue()
          .catch(() => app.log.warn('自动探测暂不可用'))
          .finally(() => { scan = undefined; });
      }, 3000);
      timer.unref();
    });
    app.addHook('preClose', async () => {
      clearInterval(timer);
      stop.abort();
      await scan;
      await Promise.all(workers.values());
    });
  }

  return {
    start,
    unavailable: (id: string, version: number) => unavailableSince.get(id)?.version === version,
  };
}
