import { z } from 'zod';

export const webSearchInputSchema = z.object({
  query: z.string().trim().min(1).max(400),
  max_results: z.number().int().min(1).max(8).optional(),
}).strict();

export const webFetchInputSchema = z.object({
  url: z.string().trim().min(1).max(2048),
}).strict();

export const budgetStatusSchema = z.enum(['ok', 'warning', 'exceeded']);

export const budgetSummarySchema = z.object({
  month: z.string(),
  monthly_limit: z.number().nonnegative(),
  warning_ratio: z.number().positive().max(1),
  month_cost: z.number().nonnegative(),
  today_cost: z.number().nonnegative(),
  status: budgetStatusSchema,
  paused_reason: z.string().nullable(),
});

export type WebSearchInput = z.infer<typeof webSearchInputSchema>;
export type WebFetchInput = z.infer<typeof webFetchInputSchema>;
export type BudgetSummary = z.infer<typeof budgetSummarySchema>;
