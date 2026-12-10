import { randomUUID } from 'node:crypto';
import {
  connectorApplySchema, connectorEmptySchema, connectorFinishSchema, githubRepositorySchema, issuePayloadSchema,
  type GithubIssue, type GithubRepository,
} from '@selfhub/shared';
import { appendEvent, type AppendEventInput } from './db/events.js';
import { SELF_OWNER_ID } from './db/items.js';
import type { Prisma } from './generated/prisma/client.js';
import { ulid } from './lib/ulid.js';
import { ActionError, defineAction, defineModule, type ActionContext } from './registry.js';

export const syncInterval = 15 * 60_000;
export const pullTimeout = 60_000;
export const connectorLeaseDuration = 90_000;
const kind = 'github';
const local = { internal: true, mode: 'cloud', tier: 'write', effects: 'local' } as const;
const identity = { kind };
const jobIdentity = { connectorKind: kind };

export const issueModule = defineModule({
  type: 'issue', schema: issuePayloadSchema, views: ['list'],
  triggers: ['issue.created', 'issue.updated'],
});

async function lockConfig(tx: Prisma.TransactionClient) {
  await tx.$queryRaw`SELECT kind FROM connector WHERE kind = ${kind} FOR UPDATE`;
  return tx.connector.findUnique({ where: identity, include: { job: true } });
}

function activeLease(tx: Prisma.TransactionClient, lease: string) {
  return lockConfig(tx).then((config) => {
    if (!config?.enabled || !config.job?.lockedAt || config.job.status !== 'running'
      || config.job.lease !== lease || config.job.lockedAt.getTime() <= Date.now() - connectorLeaseDuration) {
      throw new ActionError(409, 'stale_connector_job', '本次同步任务已失效');
    }
    return { config, job: config.job };
  });
}

function connectorEvent({ tx, actor, deviceId }: ActionContext, action: string, payload: Prisma.InputJsonObject = {}) {
  return appendEvent(tx, {
    actor, kind: 'connector.' + action, subjectType: 'connector', subjectId: kind,
    payload: { ...payload, ...(deviceId && { byDeviceId: deviceId }) },
  });
}

async function importIssue(ctx: ActionContext, repository: GithubRepository, issue: GithubIssue) {
  const { title, updated_at: remoteUpdatedAt, ...payload } = issue;
  const identity = { source: kind, externalId: repository.owner.toLowerCase() + '/' + repository.repo.toLowerCase() + '#' + issue.number };
  const current = await ctx.tx.item.findUnique({ where: { source_externalId: identity } });
  const event = { actor: ctx.actor, payload: { external_id: identity.externalId, upstream_updated_at: remoteUpdatedAt } };
  if (!current) {
    const item = await ctx.tx.item.create({
      data: { ...identity, id: ulid(), ownerId: SELF_OWNER_ID, type: 'issue', title, payload },
    });
    await appendEvent(ctx.tx, {
      ...event, kind: 'issue.created', subjectId: item.id, payload: { ...event.payload, version: item.version },
    });
    return;
  }
  if (current.ownerId !== SELF_OWNER_ID || current.type !== 'issue' || current.deletedAt) return;
  const old = issuePayloadSchema.parse(current.payload);
  const titleChanged = title !== current.title;
  const payloadChanged = payload.state !== old.state || payload.url !== old.url
    || payload.labels.length !== old.labels.length || payload.labels.some((label, i) => label !== old.labels[i]);
  if (!titleChanged && !payloadChanged) return;
  const changed = await ctx.tx.item.updateMany({
    where: { id: current.id, version: current.version },
    data: { ...(titleChanged && { title }), ...(payloadChanged && { payload }), version: { increment: 1 } },
  });
  if (!changed.count) throw new ActionError(409, 'issue_version_conflict', 'Issue 版本已变化，将重试同步');
  await appendEvent(ctx.tx, {
    ...event, kind: 'issue.updated', subjectId: current.id, payload: { ...event.payload, version: current.version + 1 },
  });
}

export const connectorActions = [
  defineAction({
    ...local, name: 'connector.connect', description: '连接单一 GitHub 仓库并安排首次同步',
    undoReason: '连接配置通过断开或重新连接显式修改',
    params: githubRepositorySchema,
    async run(input: GithubRepository, ctx: ActionContext) {
      const { tx } = ctx;
      // Serialize first-time configuration when no row exists to lock.
      await tx.$queryRaw`SELECT 1::int AS "locked" FROM pg_advisory_xact_lock(911493942)`;
      const current = await lockConfig(tx);
      const same = current?.owner.toLowerCase() === input.owner.toLowerCase() && current.repo.toLowerCase() === input.repo.toLowerCase();
      if (current?.enabled) {
        if (same) return { enabled: true };
        throw new ActionError(409, 'connector_already_enabled', '请先断开当前仓库');
      }
      await tx.connector.upsert({
        where: identity,
        create: { ...identity, ...input, name: 'GitHub' },
        update: { ...(same ? {} : { ...input, cursor: null, lastSyncAt: null }), enabled: true, lastError: null },
      });
      const data = { dueAt: new Date(), status: 'pending', attempts: 0, lockedAt: null, lease: null, lastError: null };
      await tx.connectorJob.upsert({ where: jobIdentity, create: { ...jobIdentity, ...data }, update: data });
      await connectorEvent(ctx, 'connected', input);
      return { enabled: true };
    },
  }),
  defineAction({
    ...local, name: 'connector.disconnect', description: '停止 GitHub 同步并保留已导入的 issue',
    undoReason: '可用连接动作恢复调度',
    params: connectorEmptySchema,
    async run(_input: unknown, ctx: ActionContext) {
      if (!(await lockConfig(ctx.tx))?.enabled) return { enabled: false };
      await ctx.tx.connector.update({ where: identity, data: { enabled: false } });
      await ctx.tx.connectorJob.update({
        where: jobIdentity, data: { status: 'disabled', lockedAt: null, lease: null },
      });
      await connectorEvent(ctx, 'disconnected');
      return { enabled: false };
    },
  }),
  defineAction({
    ...local, name: 'connector.schedule', description: '将当前仓库的同步任务提前至现在',
    undoReason: '队列任务可能已被执行',
    params: connectorEmptySchema,
    async run(_input: unknown, ctx: ActionContext) {
      const current = await lockConfig(ctx.tx);
      if (!current?.enabled || !current.job) throw new ActionError(409, 'connector_disabled', '请先连接 GitHub 仓库');
      if (current.job.status === 'retry' && current.job.dueAt > new Date()) {
        throw new ActionError(409, 'connector_retry_pending', '同步处于退避期，请等待下次重试');
      }
      if (current.job.status === 'running' || current.job.dueAt <= new Date()) {
        return { scheduled: true };
      }
      await ctx.tx.connectorJob.update({ where: jobIdentity, data: { dueAt: new Date() } });
      await connectorEvent(ctx, 'scheduled');
      return { scheduled: true };
    },
  }),
  defineAction({
    ...local, name: 'connector.claim', description: '领取到期的 GitHub 同步任务',
    undoReason: '任务领取由超时租约回收',
    params: connectorEmptySchema,
    async run(_input: unknown, ctx: ActionContext) {
      const { tx } = ctx;
      const now = new Date();
      const expired = new Date(now.getTime() - connectorLeaseDuration);
      const rows = await tx.$queryRaw<{ kind: string }[]>`
        SELECT c.kind FROM connector c JOIN connector_job j ON j.connector_kind = c.kind
        WHERE c.kind = ${kind} AND c.enabled AND (
          (j.status IN ('pending', 'retry') AND j.due_at <= ${now}) OR
          (j.status = 'running' AND j.locked_at <= ${expired})
        ) FOR UPDATE OF c SKIP LOCKED
      `;
      if (!rows.length) return { job: null };
      const config = await tx.connector.findUniqueOrThrow({ where: identity, include: { job: true } });
      const current = config.job;
      if (!config.enabled || !current) return { job: null };
      const due = (current.status === 'pending' || current.status === 'retry') && current.dueAt <= now;
      const abandoned = current.status === 'running' && current.lockedAt !== null && current.lockedAt <= expired;
      // Refresh the job state after acquiring the connector row lock.
      if (!due && !abandoned) return { job: null };
      const lease = randomUUID();
      const job = await tx.connectorJob.update({
        where: jobIdentity, data: { status: 'running', lockedAt: now, lease, attempts: { increment: 1 } },
      });
      await connectorEvent(ctx, 'started', { attempts: job.attempts });
      return { job: { lease, owner: config.owner, repo: config.repo, cursor: config.cursor?.toISOString() ?? null } };
    },
  }),
  defineAction({
    ...local, name: 'connector.apply', description: '应用 GitHub issue 页面和变更事件',
    undoReason: '导入镜像由 GitHub 源数据维护，单独撤销会与增量游标不一致',
    params: connectorApplySchema,
    async run({ lease, issues }: ReturnType<typeof connectorApplySchema.parse>, ctx: ActionContext) {
      const { config } = await activeLease(ctx.tx, lease);
      for (const issue of issues) await importIssue(ctx, config, issue);
      return { applied: issues.length };
    },
  }),
  defineAction({
    ...local, name: 'connector.finish', description: '记录同步结果、游标与下次任务时间',
    undoReason: '游标和退避是队列运行状态，由下一次同步推进',
    params: connectorFinishSchema,
    async run({ lease, result }: ReturnType<typeof connectorFinishSchema.parse>, ctx: ActionContext) {
      const { tx } = ctx;
      const { config, job } = await activeLease(tx, lease);
      const now = new Date();
      const lastError = result.ok ? null : result.error;
      const dueAt = result.ok ? new Date(job.lockedAt!.getTime() + syncInterval)
        : new Date(Math.max(
          now.getTime() + Math.min(syncInterval, 60_000 * 2 ** Math.min(job.attempts - 1, 4)),
          result.retry_at ? Date.parse(result.retry_at) : 0,
        ));
      const cursor = result.ok && result.cursor ? new Date(result.cursor) : config.cursor;
      await tx.connector.update({
        where: identity,
        data: { lastError, ...(result.ok && { cursor, lastSyncAt: now }) },
      });
      await tx.connectorJob.update({
        where: jobIdentity,
        data: { status: result.ok ? 'pending' : 'retry', dueAt, lastError, lockedAt: null, lease: null,
          ...(result.ok && { attempts: 0 }) },
      });
      await connectorEvent(ctx, result.ok ? 'synced' : 'failed', { error: lastError, cursor: cursor?.toISOString() ?? null });
      return { synced: result.ok };
    },
  }),
];
