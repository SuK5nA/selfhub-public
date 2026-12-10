import type { FastifyInstance } from 'fastify';
import { eventFeedQuerySchema, type eventFeedResponseSchema } from '@selfhub/shared';
import { requireAccess } from './auth.js';
import { Prisma, type PrismaClient } from './generated/prisma/client.js';
import { databaseUnavailable, rejectRequest, transactionTimedOut } from './review.js';

export function registerEventFeed(app: FastifyInstance, db: PrismaClient) {
  app.get('/api/events', { preHandler: requireAccess }, async (request, reply) => {
    const query = eventFeedQuerySchema.safeParse(request.query);
    if (!query.success) {
      return rejectRequest(reply, 400, 'validation_failed', '事件游标或分页参数无效', query.error.issues);
    }
    const { after, limit } = query.data;
    try {
      const rows = await db.$transaction(async (tx) => {
        // A lower seq may still be uncommitted when a higher seq becomes visible.
        // Wait for existing INSERTs to finish before taking the SELECT snapshot.
        await tx.$executeRaw`SET LOCAL lock_timeout = '1500ms'`;
        await tx.$executeRaw`LOCK TABLE "event" IN SHARE MODE`;
        return tx.event.findMany({
          where: { seq: { gt: BigInt(after) } },
          orderBy: { seq: 'asc' },
          take: limit + 1,
          select: { seq: true, actor: true, kind: true, subjectType: true, subjectId: true, at: true, undoesSeq: true },
        });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
      const events = rows.slice(0, limit).map((row) => ({
        seq: row.seq.toString(), actor: row.actor, kind: row.kind,
        subject_type: row.subjectType, subject_id: row.subjectId, at: row.at.toISOString(),
        undoes_seq: row.undoesSeq?.toString() ?? null,
      }));
      return {
        ok: true,
        data: { events, next_after: events.at(-1)?.seq ?? after, has_more: rows.length > limit },
      } satisfies ReturnType<typeof eventFeedResponseSchema.parse>;
    } catch (error) {
      const lockTimedOut = error instanceof Prisma.PrismaClientKnownRequestError
        && error.code === 'P2010' && error.meta?.code === '55P03';
      if (lockTimedOut || transactionTimedOut(error)) {
        return rejectRequest(reply, 503, 'event_feed_busy', '事件正在写入，请稍后同步');
      }
      if (databaseUnavailable(error)) {
        return rejectRequest(reply, 503, 'database_unavailable', '数据库暂不可用');
      }
      request.log.error({ errorName: error instanceof Error ? error.name : 'UnknownError' }, '事件拉取失败');
      return rejectRequest(reply, 500, 'internal_error', '事件拉取失败');
    }
  });
}
