import { z } from 'zod';

export const githubRepositorySchema = z.object({
  owner: z.string().trim().min(1).max(39).regex(/^[a-z\d]+(?:-[a-z\d]+)*$/i),
  repo: z.string().trim().min(1).max(100).regex(/^(?!\.{1,2}$)[a-z\d_.-]+$/i),
}).strict();
export const issuePayloadSchema = z.object({
  number: z.number().int().positive().safe(),
  state: z.enum(['open', 'closed']),
  labels: z.array(z.string().max(100)).max(100),
  url: z.string().url().regex(/^https:\/\/github\.com\/[a-z\d_.-]+\/[a-z\d_.-]+\/issues\/[1-9]\d*$/i),
}).strict();
export const githubIssueSchema = issuePayloadSchema.extend({
  title: z.string().min(1).max(512),
  updated_at: z.string().datetime(),
}).strict();
export const githubSyncErrorSchema = z.enum([
  'token_missing', 'github_unauthorized', 'github_forbidden', 'github_rate_limited',
  'github_unavailable', 'github_invalid_response', 'github_timeout', 'sync_failed',
]);
export const connectorStatusResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    repository: githubRepositorySchema,
    enabled: z.boolean(),
    last_sync_at: z.string().datetime().nullable(),
    last_error: githubSyncErrorSchema.nullable(),
    next_sync_at: z.string().datetime().nullable(),
    status: z.enum(['pending', 'running', 'retry', 'disabled']),
  }).nullable(),
});
export const githubIssueListResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    issues: z.array(issuePayloadSchema.extend({ title: z.string(), version: z.number().int() })),
    next_before: z.string().nullable(),
  }),
});
export const issueListQuerySchema = z.object({
  before: z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/).optional(),
}).strict();

const claim = z.object({ lease: z.string().uuid() });
export const connectorEmptySchema = z.object({}).strict();
export const connectorApplySchema = claim.extend({ issues: z.array(githubIssueSchema).max(100) }).strict();
export const connectorFinishSchema = claim.extend({
  result: z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), cursor: z.string().datetime().nullable() }).strict(),
    z.object({ ok: z.literal(false), error: githubSyncErrorSchema, retry_at: z.string().datetime().nullable() }).strict(),
  ]),
}).strict();
export type GithubIssue = z.infer<typeof githubIssueSchema>;
export type GithubRepository = z.infer<typeof githubRepositorySchema>;
export type GithubSyncError = z.infer<typeof githubSyncErrorSchema>;
