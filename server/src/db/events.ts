import type { Prisma } from '../generated/prisma/client.js';

export type Actor = 'user' | 'ai' | 'connector' | 'scheduler' | 'runtime';
export type SubjectType = 'item' | 'device' | 'user' | 'approval' | 'model_usage' | 'chat_thread' | 'connector' | 'runtime' | 'workspace' | 'system';

export interface AppendEventInput {
  actor: Actor;
  kind: string;
  subjectType?: SubjectType;
  subjectId: string;
  payload: Prisma.InputJsonValue;
  undoesSeq?: bigint;
}

/**
 * 事件只能从这里追加。调用方必须已经处于同一个事务里，
 * 这样 item 修改与 event 要么一起成功，要么一起回滚。
 */
export async function appendEvent(tx: Prisma.TransactionClient, input: AppendEventInput) {
  return tx.event.create({
    data: {
      actor: input.actor,
      kind: input.kind,
      subjectType: input.subjectType ?? 'item',
      subjectId: input.subjectId,
      payload: input.payload,
      undoesSeq: input.undoesSeq,
    },
  });
}
