/**
 * 组装 Fastify 实例。
 * 单独拆一个文件，是为了让测试能用 app.inject() 直接打请求，
 * 不用真起端口、不用等网络 —— 这样 node:test 能稳定跑。
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyRequest } from 'fastify';
import { healthResponseSchema, revokeDeviceInputSchema } from '@selfhub/shared';
import { clearRefresh, registerAuth, requireAccess } from './auth.js';
import { prisma } from './db/client.js';
import { appendEvent } from './db/events.js';
import { registerEventFeed } from './event-feed.js';
import { registerEventStream } from './event-stream.js';
import { createServiceScheduler, serviceActions, serviceModule } from './services.js';
import { createRuntimeCommands, registerRuntimeRoutes } from './runtimes.js';
import { registerWorkspaceRoutes, workspaceActions, workspaceReadActions, workspaceWriteActions, workspaceExecActions } from './workspaces.js';
import type { Prisma, PrismaClient } from './generated/prisma/client.js';
import { noteActions, noteModule, registerNoteRoutes } from './notes.js';
import { ActionError, collectRegistry, CommittedActionConflict, defineAction, type ActionContext } from './registry.js';
import { registerTaskRoutes, taskActions, taskModule } from './tasks.js';
import { chatActions, registerChatRoutes } from './chat.js';
import { registerRunRoutes, runActions, runModule } from './runs.js';
import { registerAuditRoutes } from './audit.js';
import { registerBudgetRoutes } from './budget.js';
import { modelProfileActions, modelProfileModule, registerModelProfileRoutes } from './model-profiles.js';
import { cardActions, cardModule, cardTemplateActions, cardTemplateModule, registerCardRoutes } from './cards.js';
import { registerUiThemeRoutes, uiThemeActions, uiThemeModule } from './theme.js';
import { webActions } from './web-tools.js';
import { connectorActions, issueModule } from './connector-actions.js';
import { registerConnectorRoutes } from './connectors.js';
import {
  actionTransactionOptions, approvalRequired, commitRuntimeWrite, databaseUnavailable, registerReviewRoutes,
  rejectRequest, requestApproval, transactionTimedOut,
} from './review.js';

const actionNamePattern = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*\.[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

const deviceRevokeAction = defineAction({
  name: 'device.revoke',
  description: '吊销指定设备的刷新凭证，使它无法续期登录。',
  params: revokeDeviceInputSchema,
  mode: 'cloud',
  tier: 'write',
  effects: 'local',
  async run(input, { tx, deviceId, actor }) {
    const revoked = await clearRefresh(tx, input.deviceId);
    if (revoked) {
      await appendEvent(tx, {
        actor, kind: 'device.revoked', subjectType: 'device', subjectId: input.deviceId,
        payload: { byDeviceId: deviceId },
      });
    }
    return { revoked };
  },
});

export function buildApp(options: {
  logger?: boolean;
  db?: PrismaClient;
  actions?: readonly ReturnType<typeof defineAction>[];
  githubFetch?: typeof fetch;
  webFetch?: typeof fetch;
  connectorPoll?: boolean;
  servicePoll?: boolean;
} = {}) {
  const db = options.db ?? prisma;
  const runtimeCommands = createRuntimeCommands();
  const serviceScheduler = createServiceScheduler(db, runtimeCommands);
  const registry = collectRegistry(
    [deviceRevokeAction, ...noteActions, ...taskActions, ...chatActions, ...runActions, ...connectorActions, ...workspaceActions,
      ...modelProfileActions, ...cardActions, ...cardTemplateActions, ...uiThemeActions,
      ...webActions(options.webFetch),
      ...serviceActions(db, runtimeCommands, serviceScheduler.unavailable),
      ...workspaceReadActions(db, runtimeCommands), ...workspaceWriteActions(db, runtimeCommands),
      ...workspaceExecActions(db, runtimeCommands), ...(options.actions ?? [])],
    [noteModule, taskModule, runModule, serviceModule, issueModule, modelProfileModule, cardModule, cardTemplateModule, uiThemeModule],
  );
  const trustedProxy = process.env.TRUST_PROXY?.trim();
  const app = Fastify({
    logger: options.logger ?? true,
    logController: new Fastify.LogController({ requestIdLogLabel: 'request_id' }),
    trustProxy: trustedProxy && trustedProxy !== 'false' ? trustedProxy : false,
  });

  app.decorateRequest('deviceId', '');
  const notifyNotesChanged = registerEventStream(app);
  type Invocation = {
    name: string; deviceId: string; actor: ActionContext['actor']; internal: boolean;
    signal?: AbortSignal; forceApproval?: boolean;
  };
  const calls = new Map<string, Invocation>();
  const callers = new WeakMap<FastifyRequest, Invocation>();

  async function invoke(name: string, body: Prisma.InputJsonValue, deviceId: string, internal = false,
    actor: Invocation['actor'] = 'ai', signal?: AbortSignal, forceApproval = false) {
    const id = randomUUID();
    calls.set(id, { name, deviceId, actor, internal, signal, forceApproval });
    try {
      const result = await app.inject({
        method: 'POST', url: '/api/actions/' + encodeURIComponent(name), payload: JSON.stringify(body),
        headers: { 'content-type': 'application/json', 'x-selfhub-invocation': id },
      });
      return { status: result.statusCode, body: result.json<Prisma.JsonObject>() };
    } finally {
      calls.delete(id);
    }
  }

  app.get('/api/health', async () => {
    // 走一遍 shared 的 schema，保证前后端对返回形状只有一份认知。
    return healthResponseSchema.parse({ ok: true, data: {} });
  });

  app.get('/api/registry', { preHandler: requireAccess }, async () => {
    return { ok: true, data: registry.manifest };
  });

  app.post<{
    Params: { name: string };
    Body: Prisma.InputJsonValue | null | undefined;
  }>('/api/actions/:name', {
    async preHandler(request, reply) {
      const id = request.headers['x-selfhub-invocation'];
      if (id === undefined) return requireAccess(request, reply);
      const call = typeof id === 'string' ? calls.get(id) : undefined;
      if (!call || call.name !== request.params.name) return rejectRequest(reply, 403, 'forbidden', '没有动作调用权限');
      calls.delete(id as string);
      request.deviceId = call.deviceId;
      callers.set(request, call);
    },
  }, async (request, reply) => {
    const { name } = request.params;
    const action = actionNamePattern.test(name) ? registry.byName.get(name) : undefined;
    const caller = callers.get(request);
    const actor = caller?.actor ?? 'user';
    const serviceSchedulerAction = name === 'service.auto_probe' || name === 'service.auto_record';
    if (!action || (action.humanOnly && actor !== 'user') || Boolean(action.internal) !== (caller?.internal ?? false)
      || name.startsWith('connector.') !== (actor === 'connector') || serviceSchedulerAction !== (actor === 'scheduler')) {
      return reply.code(404).send({ ok: false, error: { code: 'action_not_found', message: '动作不存在' } });
    }
    const needsApproval = !action.internal
      && (Boolean(caller?.forceApproval) || approvalRequired(action.tier, actor, Boolean(action.undo)));
    const originalParams = request.body ?? null;
    try {
      const prepared = action.prepare(needsApproval ? originalParams : request.body);
      if (!prepared.ok) {
        return rejectRequest(reply, 400, 'validation_failed', '动作参数校验失败', prepared.issues);
      }
      if (prepared.effects === 'runtime-write') {
        await prepared.check({ deviceId: request.deviceId, actor, signal: caller?.signal });
      }
      if (needsApproval || prepared.effects === 'external') {
        if (actor === 'connector') return rejectRequest(reply, 403, 'forbidden', '没有动作调用权限');
        const data = await requestApproval(db, action.name, originalParams, request.deviceId, actor);
        return reply.code(202).send({ ok: true, data });
      }
      if (prepared.effects === 'runtime') {
        const cancelled = new AbortController();
        const onClose = () => cancelled.abort();
        reply.raw.once('close', onClose);
        try {
          const data = await prepared.run({ deviceId: request.deviceId, actor, signal: caller?.signal ?? cancelled.signal });
          return reply.header('Cache-Control', 'no-store').send({ ok: true, data });
        } finally {
          reply.raw.removeListener('close', onClose);
        }
      }
      if (prepared.effects === 'runtime-write') {
        const result = await prepared.run({ deviceId: request.deviceId, actor });
        await commitRuntimeWrite(db, result, request);
        return reply.header('Cache-Control', 'no-store').send({ ok: true, data: result.data });
      }
      const header = request.headers['x-selfhub-runtime-token'];
      const runtimeToken = action.humanOnly && typeof header === 'string' ? header : undefined;
      const data = await db.$transaction(
        (tx) => prepared.run({ tx, deviceId: request.deviceId, actor, runtimeToken }),
        actionTransactionOptions,
      );
      if (action.tier !== 'read' && action.name.startsWith('note.')) notifyNotesChanged();
      if (data instanceof CommittedActionConflict) {
        return reply.code(data.status).send({
          ok: false, error: { ...data.details, code: data.code, message: data.message },
        });
      }
      return { ok: true, data };
    } catch (error) {
      if (error instanceof ActionError) return rejectRequest(reply, error.status, error.code, error.message);
      if (databaseUnavailable(error)) return rejectRequest(reply, 503, 'database_unavailable', '数据库暂不可用');
      if (transactionTimedOut(error)) return rejectRequest(reply, 409, 'action_timeout', '动作事务超时');
      request.log.error({ action: name, errorName: error instanceof Error ? error.name : 'UnknownError' }, '动作执行失败');
      return reply.code(500).send({
        ok: false,
        error: { code: 'internal_error', message: '动作执行失败', requestId: request.id },
      });
    }
  });

  registerNoteRoutes(app, db);
  registerTaskRoutes(app, db);
  registerEventFeed(app, db);
  app.register(registerRuntimeRoutes, { db, commands: runtimeCommands });
  registerWorkspaceRoutes(app, db);
  registerReviewRoutes(app, db, registry, notifyNotesChanged);
  registerAuditRoutes(app, db, registry);
  registerBudgetRoutes(app, db);
  registerModelProfileRoutes(app, db);
  registerCardRoutes(app, db);
  registerUiThemeRoutes(app, db);
  registerChatRoutes(app, db, registry, invoke, runtimeCommands);
  registerRunRoutes(app, db);
  registerConnectorRoutes(app, db, (name, body, deviceId) => invoke(name, body, deviceId, true, 'connector'),
    options.githubFetch, options.connectorPoll ?? !options.db);
  if (options.servicePoll ?? !options.db) {
    serviceScheduler.start(app, (name, body, signal) => invoke(name, body, '', true, 'scheduler', signal));
  }
  app.register(registerAuth, { db });

  return app;
}

export type App = ReturnType<typeof buildApp>;
