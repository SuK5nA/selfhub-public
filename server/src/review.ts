import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { requireAccess } from './auth.js';
import { appendEvent, type SubjectType } from './db/events.js';
import { Prisma, type Approval, type PrismaClient } from './generated/prisma/client.js';
import { ulid } from './lib/ulid.js';
import { ActionError, CommittedActionConflict, type ActionContext, type ActionIssue, type RuntimeWriteResult, type collectRegistry } from './registry.js';
import { cacheVerifyOutput } from './runs.js';

type Registry = ReturnType<typeof collectRegistry>;
const approvalLifetimeMs = 60 * 60 * 1000;
const stalledExecutionMs = 5 * 60 * 1000;
export const actionTransactionOptions = { timeout: 10_000 };
const approvalStateTransactionOptions = { timeout: 3_000 };
const maxSeq = 9223372036854775807n;
const approvalIdPattern = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
class UndoConflict extends Error {}

export function approvalRequired(tier: string, actor: ActionContext['actor'] = 'user', undoable = false) {
  return tier === 'destructive' || tier === 'external' || (actor === 'ai' && tier === 'write' && !undoable);
}

export function rejectRequest(
  reply: FastifyReply, status: number, code: string, message: string, issues?: readonly ActionIssue[],
) {
  return reply.code(status).send({
    ok: false,
    error: { code, message, issues, ...(code === 'workspace_audit_failed' && { requestId: reply.request.id }) },
  });
}

export function databaseUnavailable(error: unknown) {
  if (error instanceof Prisma.PrismaClientInitializationError || error instanceof Prisma.PrismaClientKnownRequestError) {
    const code = error instanceof Prisma.PrismaClientInitializationError ? error.errorCode : error.code;
    return code !== undefined && ['P1000', 'P1001', 'P1002', 'P1003', 'P1008', 'P1010',
      'P1011', 'P1017', 'P2024'].includes(code);
  }
  return false;
}

export function transactionTimedOut(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2028';
}

export async function requestApproval(
  db: PrismaClient,
  actionName: string,
  params: Prisma.InputJsonValue | null,
  deviceId: string,
  actor: ActionContext['actor'] = 'user',
) {
  const approvalId = ulid();
  const expiresAt = new Date(Date.now() + approvalLifetimeMs);
  await db.$transaction(async (tx) => {
    await tx.approval.create({
      data: {
        id: approvalId, actionName, params: params ?? Prisma.JsonNull,
        requestedBy: actor, requestedDeviceId: deviceId, expiresAt,
      },
    });
    await appendEvent(tx, {
      actor, kind: 'approval.requested', subjectType: 'approval', subjectId: approvalId,
      payload: { actionName, byDeviceId: deviceId },
    });
  }, approvalStateTransactionOptions);
  return { status: 'pending_approval', approvalId } as const;
}

async function finalizeApproval(
  tx: Prisma.TransactionClient,
  approval: Approval,
  deviceId: string,
  status: 'approved' | 'rejected' | 'failed' | 'expired',
  result?: Prisma.InputJsonValue,
  expectedExecution?: Date,
) {
  const updated = await tx.approval.updateMany({
    where: {
      id: approval.id,
      ...(expectedExecution && { status: 'executing', executingAt: expectedExecution }),
    },
    data: { status, result, decidedAt: new Date() },
  });
  if (!updated.count) return false;
  await appendEvent(tx, {
    actor: 'user', kind: status === 'approved' ? 'approval.executed' : 'approval.' + status,
    subjectType: 'approval', subjectId: approval.id,
    payload: { actionName: approval.actionName, byDeviceId: deviceId },
  });
  return true;
}

function canRetryStalledApproval(approval: Approval) {
  const { result } = approval;
  return approval.status === 'failed' && result !== null && typeof result === 'object'
    && !Array.isArray(result) && result.code === 'execution_stalled';
}

async function decideApproval(
  tx: Prisma.TransactionClient,
  registry: Registry,
  id: string,
  deviceId: string,
  decision: 'approve' | 'reject' | 'mark-failed',
) {
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "approval" WHERE id = ${id} FOR UPDATE
  `;
  if (!locked.length) return { status: 404, code: 'approval_not_found', message: '审批不存在' } as const;
  const approval = await tx.approval.findUniqueOrThrow({ where: { id } });
  if (decision === 'mark-failed') {
    if (approval.status !== 'executing' || !approval.executingAt
      || Date.now() - approval.executingAt.getTime() <= stalledExecutionMs) {
      return { status: 409, code: 'approval_not_stalled', message: '仅可标记执行超过 5 分钟的审批' } as const;
    }
    await finalizeApproval(tx, approval, deviceId, 'failed', { code: 'execution_stalled' });
    return { status: 200, data: { status: 'failed' } } as const;
  }
  const retrying = decision === 'approve' && canRetryStalledApproval(approval);
  if (approval.status !== 'pending' && !retrying) {
    return { status: 409, code: 'approval_already_decided', message: '审批已经处理' } as const;
  }

  if (approval.expiresAt <= new Date()) {
    await finalizeApproval(tx, approval, deviceId, 'expired', { code: 'approval_expired' });
    return { status: 409, code: 'approval_expired', message: '审批已过期' } as const;
  }
  if (decision === 'reject') {
    await finalizeApproval(tx, approval, deviceId, 'rejected');
    return { status: 200, data: { status: 'rejected' } } as const;
  }
  const action = registry.byName.get(approval.actionName);
  const actor = approval.requestedBy === 'ai' ? 'ai' : 'user';
  const prepared = action?.prepare(approval.params);
  if (prepared?.ok === false) {
    await finalizeApproval(tx, approval, deviceId, 'failed', { code: 'validation_failed' });
    return { status: 400, code: 'validation_failed', message: '原动作参数已失效', issues: prepared.issues } as const;
  }
  if (!action || action.internal || action.humanOnly || !prepared?.ok || prepared.effects === 'runtime' || !approvalRequired(action.tier, actor, Boolean(action.undo))
    || (retrying && prepared.effects !== 'external')) {
    await finalizeApproval(tx, approval, deviceId, 'failed', { code: 'action_unavailable' });
    return { status: 409, code: 'action_unavailable', message: '原动作当前不可执行' } as const;
  }

  if (prepared.effects === 'external' || prepared.effects === 'runtime-write') {
    const executingAt = new Date();
    await tx.approval.update({
      where: { id: approval.id },
      data: { status: 'executing', executingAt, decidedAt: executingAt, result: Prisma.DbNull },
    });
    await appendEvent(tx, {
      actor: 'user', kind: 'approval.executing', subjectType: 'approval', subjectId: approval.id,
      payload: { actionName: approval.actionName, byDeviceId: deviceId },
    });
    if (prepared.effects === 'runtime-write') {
      return { status: 'runtime-executing', approval, executingAt, run: prepared.run } as const;
    }
    return { status: 'executing', approval, executingAt, run: prepared.run } as const;
  }

  // 保留审批行锁。动作失败时撤回动作写入，再在当前事务记录审批失败。
  await tx.$executeRaw`SAVEPOINT approval_action`;
  let result: Prisma.InputJsonValue;
  try {
    const actionResult = await prepared.run({ tx, actor, deviceId: approval.requestedDeviceId });
    if (actionResult instanceof CommittedActionConflict) throw actionResult;
    result = actionResult;
  } catch (error) {
    if (databaseUnavailable(error) || transactionTimedOut(error)) throw error;
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT approval_action`;
    await finalizeApproval(tx, approval, deviceId, 'failed', { code: 'action_failed' });
    return { status: 409, code: 'action_failed', message: '原动作执行失败' } as const;
  }
  await tx.$executeRaw`RELEASE SAVEPOINT approval_action`;
  await finalizeApproval(tx, approval, deviceId, 'approved', result);
  return { status: 200, data: { status: 'approved', result }, noteChanged: action.name.startsWith('note.') } as const;
}

function describeExternalFailure(error: unknown) {
  // 上游消息可能包含凭证或请求正文，只将已知错误类别转成固定的一句话。
  const name = error instanceof Error ? error.name : 'UnknownError';
  switch (name) {
    case 'TimeoutError': return { errorName: name, message: '外部服务响应超时。' };
    case 'AbortError': return { errorName: name, message: '外部调用已中止。' };
    case 'TypeError': return { errorName: name, message: '外部请求发生类型或连接错误。' };
    case 'Error': return { errorName: name, message: '外部服务调用失败。' };
    default: return { errorName: 'UnknownError', message: '外部服务调用失败。' };
  }
}

async function executeExternal(
  db: PrismaClient,
  decision: Extract<Awaited<ReturnType<typeof decideApproval>>, { status: 'executing' }>,
  request: FastifyRequest,
) {
  const { approval, executingAt, run } = decision;
  const deviceId = request.deviceId;
  const superseded = { status: 409, code: 'approval_attempt_superseded', message: '本次执行已被人工终止或替换' } as const;
  let result: Prisma.InputJsonValue;
  try {
    result = await run({
      approvalId: approval.id, deviceId: approval.requestedDeviceId, actor: approval.requestedBy === 'ai' ? 'ai' : 'user',
    });
  } catch (error) {
    const failure = describeExternalFailure(error);
    request.log.error({ approvalId: approval.id, action: approval.actionName, ...failure }, '外部审批动作执行失败');
    const updated = await db.$transaction(
      (tx) => finalizeApproval(tx, approval, deviceId, 'failed', { code: 'action_failed', ...failure }, executingAt),
      approvalStateTransactionOptions,
    );
    if (!updated) return superseded;
    return { status: 409, code: 'action_failed', message: '外部动作执行失败' } as const;
  }
  const updated = await db.$transaction(
    (tx) => finalizeApproval(tx, approval, deviceId, 'approved', result, executingAt),
    approvalStateTransactionOptions,
  );
  if (!updated) return superseded;
  return { status: 200, data: { status: 'approved', result } } as const;
}

function reviewFailure(request: FastifyRequest, reply: FastifyReply, error: unknown) {
  if (error instanceof ActionError) return rejectRequest(reply, error.status, error.code, error.message);
  if (databaseUnavailable(error)) return rejectRequest(reply, 503, 'database_unavailable', '数据库暂不可用');
  if (transactionTimedOut(error)) return rejectRequest(reply, 409, 'action_timeout', '动作事务超时');
  request.log.error({ errorName: error instanceof Error ? error.name : 'UnknownError' }, '审批或撤销事务失败');
  return reply.code(500).send({
    ok: false, error: { code: 'internal_error', message: '审批或撤销事务失败', requestId: request.id },
  });
}

export async function commitRuntimeWrite(
  db: PrismaClient, result: RuntimeWriteResult, request: FastifyRequest,
  finalize?: (tx: Prisma.TransactionClient) => Promise<void>,
) {
  try {
    await db.$transaction(async (tx) => {
      await finalize?.(tx);
      await appendEvent(tx, result.event);
    }, approvalStateTransactionOptions);
  } catch (error) {
    request.log.error({ errorName: error instanceof Error ? error.name : 'UnknownError' }, '桌面文件已变更，审计提交失败');
    throw new ActionError(500, 'workspace_audit_failed', '桌面已写入，但审计提交失败。请核对文件并使用快照恢复。请求编号 ' + request.id);
  }
}

async function executeRuntimeWrite(
  db: PrismaClient,
  claim: Extract<Awaited<ReturnType<typeof decideApproval>>, { status: 'runtime-executing' }>,
  request: FastifyRequest,
) {
  const { approval, executingAt, run } = claim;
  let result: RuntimeWriteResult;
  try {
    result = await run({ deviceId: approval.requestedDeviceId, actor: approval.requestedBy === 'ai' ? 'ai' : 'user' });
  } catch (error) {
    const failure = error instanceof ActionError ? error
      : new ActionError(502, 'workspace_write_failed', '桌面文件操作失败');
    await db.$transaction((tx) => finalizeApproval(tx, approval, request.deviceId, 'failed',
      { code: failure.code }, executingAt), approvalStateTransactionOptions);
    throw failure;
  }
  await commitRuntimeWrite(db, result, request, async (tx) => {
    const { diff: _diff, output: _output, ...summary } = result.data;
    if (!await finalizeApproval(tx, approval, request.deviceId, 'approved', summary, executingAt)) {
      throw new Error('Approval execution replaced');
    }
  });
  // 验证命令输出正文不落数据库，仅暂存短期内存缓存供 P3-3 运行续跑使用。
  if (typeof result.data.output === 'string' && result.data.output) {
    cacheVerifyOutput(approval.id, result.data.output);
  }
  return { status: 200, data: { status: 'approved', result: result.data } } as const;
}

export function registerReviewRoutes(
  app: FastifyInstance, db: PrismaClient, registry: Registry, notifyNotesChanged: () => void,
) {
  for (const decision of ['approve', 'reject', 'mark-failed'] as const) {
    app.post<{ Params: { id: string } }>('/api/approvals/:id/' + decision, { preHandler: requireAccess }, async (request, reply) => {
      const { id } = request.params;
      if (!approvalIdPattern.test(id)) return rejectRequest(reply, 400, 'invalid_approval_id', '审批编号无效');
      try {
        // 外部动作的执行标记在此事务提交后才生效。
        const claim = await db.$transaction(
          (tx) => decideApproval(tx, registry, id, request.deviceId, decision),
          actionTransactionOptions,
        );
        const result = claim.status === 'executing' ? await executeExternal(db, claim, request)
          : claim.status === 'runtime-executing' ? await executeRuntimeWrite(db, claim, request) : claim;
        if (result.status === 200) {
          if ('noteChanged' in result && result.noteChanged) notifyNotesChanged();
          return { ok: true, data: result.data };
        }
        return rejectRequest(reply, result.status, result.code, result.message, 'issues' in result ? result.issues : undefined);
      } catch (error) {
        return reviewFailure(request, reply, error);
      }
    });
  }

  app.post<{ Params: { seq: string } }>('/api/events/:seq/undo', { preHandler: requireAccess }, async (request, reply) => {
    const rawSeq = request.params.seq;
    if (!/^[1-9][0-9]{0,18}$/.test(rawSeq) || BigInt(rawSeq) > maxSeq) {
      return rejectRequest(reply, 400, 'invalid_event_seq', '事件编号无效');
    }
    const seq = BigInt(rawSeq);
    try {
      const result = await db.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<{ seq: bigint }[]>`
          SELECT seq FROM "event" WHERE seq = ${seq} FOR UPDATE
        `;
        if (!locked.length) return { status: 404, code: 'event_not_found', message: '事件不存在' } as const;
        const event = await tx.event.findUniqueOrThrow({ where: { seq }, include: { undoneBy: { select: { seq: true } } } });
        const undo = registry.undoByKind.get(event.kind);
        if (!undo || event.undoesSeq !== null) {
          return { status: 409, code: 'not_undoable', message: '该事件不支持撤销' } as const;
        }
        if (event.undoneBy) return { status: 409, code: 'already_undone', message: '该事件已经撤销' } as const;
        const ctx: ActionContext = { tx, actor: 'user', deviceId: request.deviceId };
        if (!await undo.run(event, ctx)) throw new UndoConflict();
        const undone = await appendEvent(tx, {
          actor: ctx.actor, kind: event.kind.split('.')[0] + '.undone',
          // 新事件复用原事件的主体，保留旧数据库里的同一类型值。
          subjectType: event.subjectType as SubjectType, subjectId: event.subjectId, undoesSeq: seq,
          payload: { byDeviceId: ctx.deviceId, undoesSeq: rawSeq },
        });
        const noteChanged = event.subjectType === 'item' && event.kind.startsWith('note.');
        return { status: 200, data: { seq: undone.seq.toString() }, noteChanged } as const;
      }, actionTransactionOptions);
      if (result.status === 200) {
        if (result.noteChanged) notifyNotesChanged();
        return { ok: true, data: result.data };
      }
      return rejectRequest(reply, result.status, result.code, result.message);
    } catch (error) {
      if (error instanceof UndoConflict) return rejectRequest(reply, 409, 'undo_conflict', '对象已发生变化，无法撤销');
      return reviewFailure(request, reply, error);
    }
  });
}
