import { connectorEmptySchema, githubRepositorySchema, issueListQuerySchema, issuePayloadSchema } from '@selfhub/shared';
import type { FastifyInstance } from 'fastify';
import { requireAccess } from './auth.js';
import { connectorLeaseDuration, pullTimeout } from './connector-actions.js';
import { SELF_OWNER_ID } from './db/items.js';
import type { Prisma, PrismaClient } from './generated/prisma/client.js';
import { githubConnector, GithubPullError } from './github.js';
import { rejectRequest } from './review.js';

type Invoke = (name: string, body: Prisma.InputJsonValue, deviceId: string) =>
  Promise<{ status: number; body: Prisma.JsonObject }>;
type Job = { lease: string; owner: string; repo: string; cursor: string | null };
type Finish = { ok: true; cursor: string | null }
  | { ok: false; error: GithubPullError['code']; retry_at: string | null };

export function registerConnectorRoutes(app: FastifyInstance, db: PrismaClient, invoke: Invoke, fetchPage?: typeof fetch, poll = true) {
  const auth = { preHandler: requireAccess };
  const where = { kind: githubConnector.manifest.kind };
  const stop = new AbortController();
  let worker: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  async function processJob() {
    const due = await db.connectorJob.findFirst({
      where: {
        connectorKind: where.kind, connector: { enabled: true },
        OR: [
          { status: { in: ['pending', 'retry'] }, dueAt: { lte: new Date() } },
          { status: 'running', lockedAt: { lte: new Date(Date.now() - connectorLeaseDuration) } },
        ],
      }, select: { connectorKind: true },
    });
    if (!due || stop.signal.aborted) return;
    const claimed = await invoke('connector.claim', {}, '');
    if (claimed.status !== 200) throw new Error('claim_failed');
    const { job } = claimed.body.data as { job: Job | null };
    if (!job || stop.signal.aborted) return;
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(pullTimeout)]);
    let cursor = job.cursor ? new Date(job.cursor) : null;
    let result: Finish;
    try {
      for await (const issues of githubConnector.pull(job, cursor, signal, fetchPage)) {
        if (!issues.length) continue;
        signal.throwIfAborted();
        const applied = await invoke('connector.apply', { lease: job.lease, issues }, '');
        if (applied.status === 409 && (applied.body.error as Prisma.JsonObject)?.code === 'stale_connector_job') return;
        if (applied.status !== 200) throw new Error('apply_failed');
        for (const issue of issues) {
          const updated = new Date(issue.updated_at);
          if (!cursor || updated > cursor) cursor = updated;
        }
      }
      result = { ok: true, cursor: cursor?.toISOString() ?? null };
    } catch (failure) {
      result = { ok: false, error: failure instanceof GithubPullError ? failure.code : 'sync_failed',
        retry_at: failure instanceof GithubPullError ? failure.retryAt?.toISOString() ?? null : null };
    }
    if (stop.signal.aborted) return;
    const finished = await invoke('connector.finish', { lease: job.lease, result }, '');
    if (finished.status !== 200 && finished.status !== 409) throw new Error('finish_failed');
  }

  function kick() {
    if (worker || stop.signal.aborted) return;
    worker = processJob()
      .catch(() => app.log.warn('GitHub 同步队列暂不可用'))
      .finally(() => { worker = undefined; });
  }

  if (poll) {
    app.addHook('onReady', async () => { timer = setInterval(kick, 3000); timer.unref(); });
  }
  app.addHook('preClose', async () => {
    clearInterval(timer);
    stop.abort();
    await worker;
  });

  app.get('/api/connectors', auth, async () => {
    const config = await db.connector.findUnique({ where, include: { job: true } });
    return { ok: true, data: config && {
      repository: { owner: config.owner, repo: config.repo }, enabled: config.enabled,
      last_sync_at: config.lastSyncAt?.toISOString() ?? null, last_error: config.lastError,
      next_sync_at: config.enabled ? config.job?.dueAt.toISOString() ?? null : null,
      status: config.job?.status ?? 'disabled',
    } };
  });

  app.get('/api/connectors/issues', auth, async (request, reply) => {
    const query = issueListQuerySchema.safeParse(request.query);
    if (!query.success) return rejectRequest(reply, 400, 'validation_failed', 'Issue 列表游标无效');
    const config = await db.connector.findUnique({ where });
    if (!config) return { ok: true, data: { issues: [], next_before: null } };
    const prefix = (config.owner + '/' + config.repo).toLowerCase().replace(/[%_\\]/g, '\\$&') + '#';
    const items = await db.item.findMany({
      where: { ownerId: SELF_OWNER_ID, source: 'github', type: 'issue', deletedAt: null,
        externalId: { startsWith: prefix }, ...(query.data.before && { id: { lt: query.data.before } }) },
      orderBy: { id: 'desc' }, take: 51,
    });
    return { ok: true, data: {
      issues: items.slice(0, 50).map((item) => ({ title: item.title, version: item.version, ...issuePayloadSchema.parse(item.payload) })),
      next_before: items.length > 50 ? items[49]!.id : null,
    } };
  });

  app.post('/api/connectors/connect', auth, async (request, reply) => {
    const parsed = githubRepositorySchema.safeParse(request.body);
    if (!parsed.success) return rejectRequest(reply, 400, 'validation_failed', '仓库所有者或名称无效');
    const token = process.env.GITHUB_TOKEN?.trim();
    if (!token) return rejectRequest(reply, 409, 'token_missing', '服务端尚未配置 GitHub 只读凭证');
    if ([parsed.data.owner, parsed.data.repo].some((part) => part.includes(token))) {
      return rejectRequest(reply, 400, 'validation_failed', '仓库所有者或名称无效');
    }
    const result = await invoke('connector.connect', parsed.data, request.deviceId);
    if (result.status === 200) kick();
    return reply.code(result.status).send(result.body);
  });

  for (const [path, action] of [['sync', 'schedule'], ['disconnect', 'disconnect']]) {
    app.post('/api/connectors/' + path, auth, async (request, reply) => {
      const parsed = connectorEmptySchema.safeParse(request.body ?? {});
      if (!parsed.success) return rejectRequest(reply, 400, 'validation_failed', '同步请求参数无效');
      const result = await invoke('connector.' + action, parsed.data, request.deviceId);
      if (action === 'schedule' && result.status === 200) kick();
      return reply.code(result.status).send(result.body);
    });
  }
}
