import { z } from 'zod';

const id = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
const version = z.number().int().min(1).max(2_147_483_647);

export const thinkingLevelSchema = z.enum(['off', 'low', 'medium', 'high']);
export type ThinkingLevel = z.infer<typeof thinkingLevelSchema>;

export const modelProfileFieldsSchema = z.object({
  title: z.string().trim().min(1).max(100),
  base_url: z.string().trim().min(1).max(500),
  model_name: z.string().trim().min(1).max(160),
  fallback_model: z.string().trim().max(160).nullable().default(null),
  max_context_tokens: z.number().int().min(4096).max(2_000_000).default(128_000),
  max_output_tokens: z.number().int().min(256).max(200_000).default(8192),
  thinking_level: thinkingLevelSchema.default('off'),
  input_cost_per_million: z.number().finite().nonnegative().max(10_000).nullable().default(null),
  output_cost_per_million: z.number().finite().nonnegative().max(10_000).nullable().default(null),
  is_default: z.boolean().default(false),
});

export const modelProfileCreateSchema = z.object({
  title: z.string().trim().min(1).max(100),
  base_url: z.string().trim().min(1).max(500),
  api_key: z.string().trim().min(1).max(500),
  model_name: z.string().trim().min(1).max(160),
  fallback_model: z.string().trim().max(160).nullable().optional(),
  max_context_tokens: z.number().int().min(4096).max(2_000_000).default(128_000),
  max_output_tokens: z.number().int().min(256).max(200_000).default(8192),
  thinking_level: thinkingLevelSchema.default('off'),
  input_cost_per_million: z.number().finite().nonnegative().max(10_000).nullable().optional(),
  output_cost_per_million: z.number().finite().nonnegative().max(10_000).nullable().optional(),
  is_default: z.boolean().optional(),
}).strict();
export type ModelProfileCreateInput = z.infer<typeof modelProfileCreateSchema>;

export const modelProfileUpdateSchema = z.object({
  id,
  base_version: version,
  title: z.string().trim().min(1).max(100).optional(),
  base_url: z.string().trim().min(1).max(500).optional(),
  api_key: z.string().trim().min(1).max(500).optional(),
  model_name: z.string().trim().min(1).max(160).optional(),
  fallback_model: z.string().trim().max(160).nullable().optional(),
  max_context_tokens: z.number().int().min(4096).max(2_000_000).optional(),
  max_output_tokens: z.number().int().min(256).max(200_000).optional(),
  thinking_level: thinkingLevelSchema.optional(),
  input_cost_per_million: z.number().finite().nonnegative().max(10_000).nullable().optional(),
  output_cost_per_million: z.number().finite().nonnegative().max(10_000).nullable().optional(),
  is_default: z.boolean().optional(),
}).strict();
export type ModelProfileUpdateInput = z.infer<typeof modelProfileUpdateSchema>;

export const modelProfileDeleteSchema = z.object({
  id,
  base_version: version,
}).strict();

export const modelProfileStoredPayloadSchema = z.object({
  base_url: z.string().min(1).max(500),
  encrypted_key: z.string().min(1).max(2000),
  key_hint: z.string().min(1).max(40),
  model_name: z.string().min(1).max(160),
  fallback_model: z.string().max(160).nullable(),
  max_context_tokens: z.number().int().min(4096).max(2_000_000),
  max_output_tokens: z.number().int().min(256).max(200_000),
  thinking_level: thinkingLevelSchema,
  input_cost_per_million: z.number().finite().nonnegative().nullable(),
  output_cost_per_million: z.number().finite().nonnegative().nullable(),
  is_default: z.boolean(),
});
export type ModelProfileStoredPayload = z.infer<typeof modelProfileStoredPayloadSchema>;

export const modelProfileSummarySchema = z.object({
  id: z.string().min(1).max(64),
  source_kind: z.enum(['env', 'custom']),
  title: z.string(),
  base_url: z.string(),
  key_hint: z.string(),
  model_name: z.string(),
  fallback_model: z.string().nullable(),
  max_context_tokens: z.number().int().positive(),
  max_output_tokens: z.number().int().positive(),
  thinking_level: thinkingLevelSchema,
  input_cost_per_million: z.number().finite().nonnegative().nullable(),
  output_cost_per_million: z.number().finite().nonnegative().nullable(),
  is_default: z.boolean(),
  version: z.number().int().nonnegative(),
  updated_at: z.string().datetime().nullable(),
});
export type ModelProfileSummary = z.infer<typeof modelProfileSummarySchema>;

export const modelProfileListResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    profiles: z.array(modelProfileSummarySchema),
    secret_configured: z.boolean(),
  }),
});
