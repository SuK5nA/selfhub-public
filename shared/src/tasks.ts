import { z } from 'zod';

const id = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
const title = z.string().trim().min(1).max(200);
const fields = z.object({
  due: z.string().date().nullable(),
  priority: z.number().int().min(1).max(3),
  project_id: id.nullable(),
});
export const taskPayloadSchema = fields.extend({ status: z.enum(['todo', 'done']) });
export const taskCreateSchema = fields.partial().extend({ title }).strict();
export const taskVersionSchema = z.object({ id, base_version: z.number().int().positive() }).strict();
export const taskUpdateSchema = taskVersionSchema.extend({ ...fields.partial().shape, title: title.optional() });
export const taskListParamsSchema = z.object({ before: id.optional() }).strict();

export const taskSchema = taskPayloadSchema.extend({
  id, title: z.string(), version: z.number().int().positive(),
});
export const taskListResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({ tasks: z.array(taskSchema), next_before: id.nullable() }),
});
export type Task = z.infer<typeof taskSchema>;
