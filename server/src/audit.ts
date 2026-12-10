import { auditQuerySchema, serviceAlertStatusSchema } from '@selfhub/shared';
import type { FastifyInstance } from 'fastify';
import { requireAccess } from './auth.js';
import { SELF_OWNER_ID } from './db/items.js';
import type { Prisma, PrismaClient } from './generated/prisma/client.js';
import type { collectRegistry } from './registry.js';
import { rejectRequest } from './review.js';

export function registerAuditRoutes(app: FastifyInstance, db: PrismaClient, registry: ReturnType<typeof collectRegistry>) {
  app.get('/api/activity', { preHandler: requireAccess }, async (request, reply) => {
    const query = auditQuerySchema.safeParse(request.query);
    if (!query.success) return rejectRequest(reply, 400, 'validation_failed', '筛选条件无效', query.error.issues);
    const { actor, before, kind, subject_id } = query.data;
    const where: Prisma.EventWhereInput = { actor, kind, subjectId: subject_id };
    if (before) {
      const [at, seq] = before.split(',') as [string, string];
      const time = new Date(at);
      const cursor = BigInt(seq);
      if (!Number.isFinite(time.getTime()) || cursor > 9223372036854775807n) {
        return rejectRequest(reply, 400, 'validation_failed', '翻页游标无效');
      }
      where.OR = [{ at: { lt: time } }, { at: time, seq: { lt: cursor } }];
    }
    const rows = await db.event.findMany({
      where, orderBy: [{ at: 'desc' }, { seq: 'desc' }], take: 51,
      select: {
        seq: true, actor: true, kind: true, subjectId: true, subjectType: true, at: true,
        undoesSeq: true, undoneBy: { select: { seq: true } },
      },
    });
    const page = rows.slice(0, 50);
    const ids = page.filter((row) => row.subjectType === 'item').map((row) => row.subjectId);
    const statusSeqs = page.filter((row) => row.kind === 'service.status_changed').map((row) => row.seq);
    const [items, changes] = await Promise.all([
      ids.length ? db.item.findMany({
        where: { ownerId: SELF_OWNER_ID, id: { in: ids } }, select: { id: true, title: true },
      }) : [],
      statusSeqs.length ? db.event.findMany({
        where: { seq: { in: statusSeqs } }, select: { seq: true, payload: true },
      }) : [],
    ]);
    const titles = new Map(items.map(({ id, title }) => [id, title]));
    const statuses = new Map(changes.map(({ seq, payload }) => {
      const status = serviceAlertStatusSchema.safeParse(
        payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.status : undefined,
      );
      return [seq, status.success ? status.data : undefined];
    }));
    const last = page.at(-1);
    return { ok: true, data: {
      events: page.map((row) => {
        const status = statuses.get(row.seq);
        return {
          seq: row.seq.toString(), actor: row.actor, kind: row.kind, at: row.at.toISOString(),
          subject_type: row.subjectType, subject_id: row.subjectId,
          title: row.subjectType === 'item' ? titles.get(row.subjectId) ?? null : null,
          undoable: row.undoneBy === null && row.undoesSeq === null && registry.undoByKind.has(row.kind),
          undone: row.undoneBy !== null, undoes_seq: row.undoesSeq?.toString() ?? null,
          ...(status && { service_status: status }),
        };
      }),
      next_before: rows.length > 50 && last ? last.at.toISOString() + ',' + last.seq : null,
    } };
  });

  app.get('/api/approvals', { preHandler: requireAccess }, async () => {
    const approvals = await db.approval.findMany({
      where: { status: 'pending', expiresAt: { gt: new Date() } },
      orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }], take: 100,
      select: { id: true, actionName: true, requestedBy: true, params: true, expiresAt: true },
    });
    return { ok: true, data: approvals.map((approval) => ({
      id: approval.id, action: approval.actionName, actor: approval.requestedBy,
      params: approval.params, expires_at: approval.expiresAt.toISOString(),
    })) };
  });
}
