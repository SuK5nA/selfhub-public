import {
  defaultRunLimits, runAbortSchema, runLimitsSchema, runPayloadSchema, runSummarySchema,
  type RunLimits, type RunMessage, type RunPayload, type RunStatus, type RunSummary,
} from '@selfhub/shared';
import type { FastifyInstance } from 'fastify';
import { requireAccess } from './auth.js';
import { appendEvent, type Actor } from './db/events.js';
import { createItemAndEvent, SELF_OWNER_ID } from './db/items.js';
import { Prisma, type Item, type PrismaClient } from './generated/prisma/client.js';
import { ulid } from './lib/ulid.js';
import { ActionError, defineAction, defineModule, type ActionContext } from './registry.js';
import { rejectRequest } from './review.js';

export const runModule = defineModule({
  type: 'run',
  schema: runPayloadSchema,
  views: ['list', 'detail'],
  triggers: ['run.created', 'run.checkpointed', 'run.completed', 'run.aborted', 'run.failed', 'run.limit_reached'],
});

const runIdPattern = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const terminalStatuses = new Set<RunStatus>(['completed', 'failed', 'aborted', 'limit_reached']);
const verifyCacheTtlMs = 30 * 60 * 1000;
const verifyCacheLimit = 50;

export const activeRuns = new Map<string, AbortController>();
const verifyOutputCache = new Map<string, { output: string; expiresAt: number }>();

export function cacheVerifyOutput(approvalId: string, output: string) {
  const now = Date.now();
  for (const [key, entry] of verifyOutputCache) {
    if (entry.expiresAt <= now) verifyOutputCache.delete(key);
  }
  while (verifyOutputCache.size >= verifyCacheLimit) {
    const oldest = verifyOutputCache.keys().next().value;
    if (!oldest) break;
    verifyOutputCache.delete(oldest);
  }
  verifyOutputCache.set(approvalId, { output: output.slice(0, 16_000), expiresAt: now + verifyCacheTtlMs });
}

export function takeVerifyOutput(approvalId: string) {
  const entry = verifyOutputCache.get(approvalId);
  if (!entry) return undefined;
  verifyOutputCache.delete(approvalId);
  return entry.expiresAt > Date.now() ? entry.output : undefined;
}

export function resolveRunLimits(override?: { max_steps?: number; max_cost?: number }): RunLimits {
  const envCostRaw = process.env.MODEL_MAX_RUN_COST?.trim();
  const envCost = envCostRaw ? Number(envCostRaw) : NaN;
  const baseCost = Number.isFinite(envCost) && envCost > 0 && envCost <= 10 ? envCost : defaultRunLimits.max_cost;
  return runLimitsSchema.parse({
    max_steps: override?.max_steps ?? defaultRunLimits.max_steps,
    max_tool_calls: defaultRunLimits.max_tool_calls,
    max_cost: override?.max_cost ?? baseCost,
  });
}

export function isTerminalRunStatus(status: RunStatus) {
  return terminalStatuses.has(status);
}

export function trimRunMessages(messages: readonly RunMessage[]): RunMessage[] {
  return messages.map((msg) => {
    if (msg.role === 'tool' && msg.content.length > 70_000) {
      return { ...msg, content: JSON.stringify({ preview: msg.content.slice(0, 65_000), truncated: true }) };
    }
    if ((msg.role === 'system' || msg.role === 'user') && msg.content.length > 24_000) {
      return { ...msg, content: msg.content.slice(0, 24_000) };
    }
    return msg;
  });
}

export function parseRunPayload(item: Pick<Item, 'payload'>): RunPayload {
  const parsed = runPayloadSchema.safeParse(item.payload);
  if (!parsed.success) throw new ActionError(409, 'run_payload_invalid', '运行记录数据异常');
  return parsed.data;
}

export function summarizeRun(item: Item): RunSummary {
  const { checkpoint_messages: _messages, ...rest } = parseRunPayload(item);
  return runSummarySchema.parse({
    ...rest,
    id: item.id,
    title: item.title,
    version: item.version,
    created_at: item.createdAt.toISOString(),
    updated_at: item.updatedAt.toISOString(),
  });
}

export async function createRunRecord(
  db: PrismaClient,
  input: {
    threadId: string; workspaceId?: string | null; modelProfileId?: string;
    title: string; limits: RunLimits; actor: Actor; deviceId: string; initialMessages?: RunMessage[];
  },
) {
  const id = ulid();
  const payload: RunPayload = {
    thread_id: input.threadId,
    workspace_id: input.workspaceId ?? null,
    ...(input.modelProfileId && { model_profile_id: input.modelProfileId as RunPayload['model_profile_id'] }),
    status: 'running',
    steps_used: 0,
    tool_calls_used: 0,
    cost_used: 0,
    input_tokens: 0,
    output_tokens: 0,
    limits: input.limits,
    pending_approvals: [],
    changed_files: [],
    last_error: null,
    checkpoint_messages: trimRunMessages(input.initialMessages ?? []),
  };
  const item = await db.$transaction(async (tx) => {
    const { item: created } = await createItemAndEvent(tx, {
      id, type: runModule.type, title: [...input.title].slice(0, 60).join('') || '工作区编码任务',
      payload: payload as unknown as Prisma.InputJsonValue, actor: input.actor, byDeviceId: input.deviceId,
    });
    return created;
  });
  return { item, payload, summary: summarizeRun(item) };
}

export async function updateRunCheckpoint(
  db: PrismaClient,
  runId: string,
  mutator: (current: RunPayload) => RunPayload | undefined,
  audit: { actor: Actor; kind: string; deviceId: string; extraPayload?: Prisma.JsonObject },
) {
  return db.$transaction(async (tx) => {
    const [locked] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM item WHERE id = ${runId} AND owner_id = ${SELF_OWNER_ID}
        AND type = ${runModule.type} AND deleted_at IS NULL FOR UPDATE
    `;
    if (!locked) throw new ActionError(404, 'run_not_found', '运行记录不存在');
    const row = await tx.item.findUniqueOrThrow({ where: { id: runId } });
    const current = parseRunPayload(row);
    // 已经处于终态时（例如用户同时刚触发了 run.abort），不再被普通检查点覆盖。
    if (isTerminalRunStatus(current.status)) {
      return { item: row, payload: current, summary: summarizeRun(row), skipped: true };
    }
    const next = mutator(current);
    if (!next) {
      return { item: row, payload: current, summary: summarizeRun(row), skipped: true };
    }
    const sanitized = runPayloadSchema.parse({
      ...next,
      checkpoint_messages: trimRunMessages(next.checkpoint_messages),
    });
    const updated = await tx.item.update({
      where: { id: runId },
      data: { payload: sanitized as unknown as Prisma.InputJsonValue, version: { increment: 1 } },
    });
    await appendEvent(tx, {
      actor: audit.actor,
      kind: audit.kind,
      subjectType: 'item',
      subjectId: runId,
      payload: {
        item_id: runId,
        version: updated.version,
        status: sanitized.status,
        steps_used: sanitized.steps_used,
        tool_calls_used: sanitized.tool_calls_used,
        byDeviceId: audit.deviceId,
        ...(audit.extraPayload ?? {}),
      },
    });
    return { item: updated, payload: sanitized, summary: summarizeRun(updated), skipped: false };
  });
}

export const runActions = [
  defineAction({
    name: 'run.abort',
    description: '立即中断正在执行或等待审批的工作区编码运行。',
    params: runAbortSchema,
    mode: 'cloud',
    tier: 'write',
    effects: 'local',
    humanOnly: true,
    undoReason: '运行已中断，如需撤销已写盘的文件请使用工作区快照批量回滚。',
    async run({ run_id }, { tx, actor, deviceId }: ActionContext) {
      const [locked] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM item WHERE id = ${run_id} AND owner_id = ${SELF_OWNER_ID}
          AND type = ${runModule.type} AND deleted_at IS NULL FOR UPDATE
      `;
      if (!locked) throw new ActionError(404, 'run_not_found', '运行记录不存在');
      const row = await tx.item.findUniqueOrThrow({ where: { id: run_id } });
      const payload = parseRunPayload(row);
      if (isTerminalRunStatus(payload.status)) {
        throw new ActionError(409, 'run_already_finished', '该运行已结束，无法再次中断');
      }
      activeRuns.get(run_id)?.abort();
      const next: RunPayload = {
        ...payload,
        status: 'aborted',
        pending_approvals: [],
        last_error: '已由用户手动中断',
      };
      const updated = await tx.item.update({
        where: { id: run_id },
        data: { payload: next as unknown as Prisma.InputJsonValue, version: { increment: 1 } },
      });
      await appendEvent(tx, {
        actor,
        kind: 'run.aborted',
        subjectType: 'item',
        subjectId: run_id,
        payload: {
          item_id: run_id,
          version: updated.version,
          steps_used: next.steps_used,
          tool_calls_used: next.tool_calls_used,
          byDeviceId: deviceId,
        },
      });
      return { id: updated.id, status: next.status, version: updated.version };
    },
  }),
];

export function registerRunRoutes(app: FastifyInstance, db: PrismaClient) {
  const auth = { preHandler: requireAccess };
  app.get('/api/runs', auth, async () => {
    const items = await db.item.findMany({
      where: { ownerId: SELF_OWNER_ID, type: runModule.type, deletedAt: null },
      orderBy: [{ id: 'desc' }],
      take: 30,
    });
    return { ok: true, data: { runs: items.map(summarizeRun) } };
  });

  app.get<{ Params: { id: string } }>('/api/runs/:id', auth, async (request, reply) => {
    if (!runIdPattern.test(request.params.id)) {
      return rejectRequest(reply, 400, 'invalid_run_id', '运行编号无效');
    }
    const item = await db.item.findFirst({
      where: { id: request.params.id, ownerId: SELF_OWNER_ID, type: runModule.type, deletedAt: null },
    });
    if (!item) return rejectRequest(reply, 404, 'run_not_found', '运行记录不存在');
    return { ok: true, data: summarizeRun(item) };
  });
}
