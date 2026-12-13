import { z } from 'zod';
import { runChangedFileSchema, runStatusSchema, runSummarySchema } from './runs.js';

const id = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
export const chatTurnSchema = z.object({
  thread_id: id.optional(),
  message: z.string().trim().min(1).max(4000),
  page: z.string().max(200),
  note_id: id.optional(),
  workspace: z.boolean().optional(),
  workspace_id: id.optional(),
  context: z.object({
    path: z.string().min(1).max(1024).optional(),
    excerpt: z.string().max(4000).optional(),
  }).strict().optional(),
  max_steps: z.number().int().min(1).max(20).optional(),
  max_cost: z.number().finite().positive().max(10).optional(),
  model_profile_id: z.union([id, z.literal('env-default')]).optional(),
}).strict();
export const chatThreadSchema = z.object({ id, title: z.string() });
export const modelUsageSchema = z.object({
  model: z.string().max(160),
  input_tokens: z.number().int().nonnegative().nullable(),
  output_tokens: z.number().int().nonnegative().nullable(),
  duration_ms: z.number().int().nonnegative(),
  cost: z.number().finite().nonnegative().nullable(),
  failure: z.string().max(80).nullable(),
  tools: z.array(z.string().max(100)).max(12),
});
export const chatMessageSchema = z.object({
  id, role: z.enum(['user', 'assistant']), text: z.string(),
});
export const chatBeginSchema = z.object({ thread_id: id.optional(), message: chatTurnSchema.shape.message });
export const chatFinishSchema = z.object({ thread_id: id, text: z.string().max(120_000) });
export const chatUsageInputSchema = modelUsageSchema.extend({ thread_id: id });
export const chatRecordSchema = z.object({
  thread_id: id.optional(),
  message: chatTurnSchema.shape.message,
  reply: z.string().trim().min(1).max(120_000),
  usage: modelUsageSchema.extend({ tools: modelUsageSchema.shape.tools.default([]) }).optional(),
}).strict();
export const runHistoryToolSchema = z.object({
  name: z.string(),
  status: z.enum(['completed', 'approval', 'failed']),
  detail: z.string().optional(),
  diff: z.object({
    path: z.string(),
    old_text: z.string(),
    new_text: z.string(),
  }).optional(),
});
export const runHistoryEntrySchema = z.object({
  run_id: id,
  title: z.string(),
  status: runStatusSchema,
  steps_used: z.number().int().nonnegative(),
  tool_calls_used: z.number().int().nonnegative(),
  cost_used: z.number().finite().nonnegative(),
  changed_files: z.array(runChangedFileSchema),
  tools: z.array(runHistoryToolSchema),
  created_at: z.string().datetime(),
});
export const chatHistorySchema = z.object({
  ok: z.literal(true),
  data: z.object({
    messages: z.array(chatMessageSchema),
    usage: z.array(modelUsageSchema),
    runs: z.array(runHistoryEntrySchema).default([]),
  }),
});
export const chatThreadsSchema = z.object({ ok: z.literal(true), data: z.array(chatThreadSchema) });
export const chatFrameSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('thread'), thread: chatThreadSchema }),
  z.object({ type: z.literal('run'), run: runSummarySchema }),
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({
    type: z.literal('tool'), name: z.string(), status: z.enum(['completed', 'approval', 'failed']),
    detail: z.string().max(1100).optional(),
    output: z.string().max(16_384).optional(),
  }),
  z.object({
    type: z.literal('tool_output'), name: z.string(), chunk: z.string().max(16_384),
  }),
  z.object({ type: z.literal('error'), message: z.string() }),
  z.object({ type: z.literal('done') }),
]);
export type ChatFrame = z.infer<typeof chatFrameSchema>;
export type ModelUsage = z.infer<typeof modelUsageSchema>;
export type LocalModelMessage = { role: 'user' | 'assistant' | 'system'; content: string };
export type LocalModelErrorCode = 'local_model_offline' | 'local_model_http' | 'local_model_timeout'
  | 'local_model_aborted' | 'local_model_empty' | 'local_model_invalid' | 'local_model_forbidden' | 'local_model_busy';
export type LocalModelResult = { ok: true; reply: string; usage?: ModelUsage } | { ok: false; error: LocalModelErrorCode };
export type LocalModelBridge = {
  status(): Promise<{ ready: boolean; model?: string; error?: LocalModelErrorCode }>;
  chat(requestId: string, messages: LocalModelMessage[], onDelta: (text: string) => void): Promise<LocalModelResult>;
  abort(requestId: string): Promise<void | { ok: false; error: LocalModelErrorCode }>;
};
