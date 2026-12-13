import { z } from 'zod';

const id = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);

export const runStatusSchema = z.enum([
  'running',
  'waiting_approval',
  'completed',
  'failed',
  'aborted',
  'limit_reached',
]);
export type RunStatus = z.infer<typeof runStatusSchema>;

export const runLimitsSchema = z.object({
  max_steps: z.number().int().min(1).max(20),
  max_tool_calls: z.number().int().min(1).max(40),
  max_cost: z.number().finite().positive().max(10),
}).strict();
export type RunLimits = z.infer<typeof runLimitsSchema>;

export const defaultRunLimits: RunLimits = {
  max_steps: 12,
  max_tool_calls: 24,
  max_cost: 0.5,
};
export const maxRunTokenBudget = 200_000;

export const runPendingApprovalSchema = z.object({
  approval_id: id,
  action: z.string().min(1).max(100),
  tool_call_id: z.string().min(1).max(200),
  params: z.record(z.unknown()),
}).strict();
export type RunPendingApproval = z.infer<typeof runPendingApprovalSchema>;

export const runChangedFileSchema = z.object({
  path: z.string().min(1).max(1024),
  snapshot_id: id,
  action: z.enum(['write', 'patch']),
}).strict();
export type RunChangedFile = z.infer<typeof runChangedFileSchema>;

export const runMessageSchema = z.discriminatedUnion('role', [
  z.object({ role: z.literal('system'), content: z.string() }),
  z.object({ role: z.literal('user'), content: z.string() }),
  z.object({
    role: z.literal('assistant'),
    content: z.string().nullable(),
    tool_calls: z.array(z.object({
      id: z.string(),
      type: z.literal('function'),
      function: z.object({ name: z.string(), arguments: z.string() }),
    })).optional(),
  }),
  z.object({ role: z.literal('tool'), content: z.string(), tool_call_id: z.string() }),
]);
export type RunMessage = z.infer<typeof runMessageSchema>;

export const runPayloadSchema = z.object({
  thread_id: id,
  workspace_id: id.nullable(),
  model_profile_id: z.union([id, z.literal('env-default')]).optional(),
  status: runStatusSchema,
  steps_used: z.number().int().nonnegative(),
  tool_calls_used: z.number().int().nonnegative(),
  cost_used: z.number().finite().nonnegative(),
  input_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
  limits: runLimitsSchema,
  pending_approvals: z.array(runPendingApprovalSchema),
  changed_files: z.array(runChangedFileSchema),
  last_error: z.string().max(400).nullable(),
  checkpoint_messages: z.array(runMessageSchema),
});
export type RunPayload = z.infer<typeof runPayloadSchema>;

export const runSummarySchema = runPayloadSchema.omit({ checkpoint_messages: true }).extend({
  id,
  title: z.string(),
  version: z.number().int().positive(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});
export type RunSummary = z.infer<typeof runSummarySchema>;

export const runAbortSchema = z.object({ run_id: id }).strict();
export const runResumeSchema = z.object({ run_id: id }).strict();
export const runDetailResponseSchema = z.object({ ok: z.literal(true), data: runSummarySchema });
export const runListResponseSchema = z.object({ ok: z.literal(true), data: z.object({ runs: z.array(runSummarySchema) }) });
