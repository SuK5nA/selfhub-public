import { z } from 'zod';
import { serviceAlertStatusSchema } from './services.js';

export const auditActorSchema = z.enum(['user', 'ai', 'connector', 'scheduler', 'runtime']);
export const auditQuerySchema = z.object({
  actor: auditActorSchema.optional(),
  kind: z.string().max(100).regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/).optional(),
  subject_id: z.string().trim().min(1).max(128).optional(),
  before: z.string().max(60).regex(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z,[1-9]\d{0,18}$/).optional(),
}).strict();
export const auditResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    events: z.array(z.object({
      seq: z.string(), actor: z.string(), kind: z.string(), at: z.string(),
      subject_type: z.string(), subject_id: z.string(), title: z.string().nullable(),
      undoable: z.boolean(), undone: z.boolean(), undoes_seq: z.string().nullable(),
      service_status: serviceAlertStatusSchema.optional(),
    })),
    next_before: z.string().nullable(),
  }),
});
export const approvalListSchema = z.object({
  ok: z.literal(true),
  data: z.array(z.object({
    id: z.string(), action: z.string(), actor: z.string(), params: z.unknown(), expires_at: z.string(),
  })),
});
