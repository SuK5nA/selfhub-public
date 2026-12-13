/**
 * shared 包：前后端共用的 schema 与类型。
 * 铁律：这里不许有副作用，不许依赖数据库或浏览器 API。
 * zod schema 是唯一真相，TS 类型一律从 schema 推导，不手写第二份。
 */
import { z } from 'zod';

export { encodeUlid } from './ulid.js';
export * from './tasks.js';
export * from './ai.js';
export * from './runs.js';
export * from './audit.js';
export * from './connectors.js';
export * from './runtimes.js';
export * from './services.js';
export * from './workspaces.js';
export * from './workspace-diff.js';
export * from './web.js';
export * from './model-profiles.js';
export * from './cards.js';
export * from './theme.js';
export { sseData } from './sse.js';

/**
 * 健康检查的返回体。
 * 形状必须符合 AGENTS.md §5 的统一信封：{ ok: true, data }。
 * data 现在是空对象 —— A0 阶段健康检查不需要带回别的信息。
 */
export const healthResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({}),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;

export const maxPasswordLength = 128;

export const loginInputSchema = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(1).refine((value) => [...value].length <= maxPasswordLength),
  deviceName: z.string().trim().min(1).max(80).optional(),
});

const ulidSchema = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);

export const revokeDeviceInputSchema = z.object({ deviceId: ulidSchema });

export const noteBlockSchema = z.object({
  block_id: ulidSchema,
  type: z.literal('text'),
  text: z.string(),
});

export const notePayloadSchema = z.object({
  title: z.string().min(1),
  blocks: z.array(noteBlockSchema),
});

export const noteIdSchema = z.object({ id: ulidSchema });

export const noteVersionInputSchema = noteIdSchema.extend({
  base_version: z.number().int().min(1).max(2147483647),
});

export const noteUpdateInputSchema = noteVersionInputSchema.merge(notePayloadSchema.partial());

export const noteAppendInputSchema = noteVersionInputSchema.extend({
  blocks: notePayloadSchema.shape.blocks.min(1),
});

export const noteRemoveInputSchema = noteVersionInputSchema.extend({
  block_id: noteBlockSchema.shape.block_id,
});

export const noteStoredPayloadSchema = notePayloadSchema.extend({
  archived_at: z.string().datetime({ precision: 3 }).nullable().optional(),
});

export const noteUpdateUndoSchema = z.object({
  version: noteVersionInputSchema.shape.base_version,
  before: noteStoredPayloadSchema.partial(),
});

export const maxNoteQueryLength = 200;

export const noteListQuerySchema = z.object({
  q: z.string().trim().max(maxNoteQueryLength).refine((value) => !value.includes('\0')).optional(),
  limit: z.string().regex(/^[1-9][0-9]{0,2}$/).transform(Number).pipe(z.number().max(100)).default('20'),
  cursor: z.string().max(51).transform((value) => value.split(',')).pipe(z.tuple([
    z.string().datetime({ precision: 3 }), ulidSchema,
  ])).optional(),
});

const noteSummarySchema = noteIdSchema.extend({
  title: z.string(),
  version: noteVersionInputSchema.shape.base_version,
  updated_at: z.string().datetime({ precision: 3 }),
  archived_at: noteStoredPayloadSchema.shape.archived_at.unwrap(),
});

export const noteListResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    notes: noteSummarySchema.extend({ snippet: z.string().optional() }).array(),
    next_cursor: z.string().nullable(),
  }),
});

export const noteDetailResponseSchema = z.object({
  ok: z.literal(true),
  data: noteSummarySchema.extend({
    created_at: noteSummarySchema.shape.updated_at,
    blocks: notePayloadSchema.shape.blocks,
  }),
});

export const noteWriteResponseSchema = z.object({
  ok: z.literal(true),
  data: noteIdSchema.extend({
    version: noteVersionInputSchema.shape.base_version,
    seq: z.string(),
  }),
});

const eventCursorSchema = z.string().regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((value) => value.length < 19 || value <= '9223372036854775807');

export const eventFeedQuerySchema = z.object({
  after: eventCursorSchema.default('0'),
  limit: z.string().regex(/^[1-9][0-9]{0,2}$/).transform(Number).pipe(z.number().max(100)).default('100'),
});

export const eventFeedResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    events: z.object({
      seq: eventCursorSchema,
      actor: z.string(),
      kind: z.string(),
      subject_type: z.string(),
      subject_id: z.string(),
      at: z.string().datetime(),
      undoes_seq: eventCursorSchema.nullable(),
    }).array(),
    next_after: eventCursorSchema,
    has_more: z.boolean(),
  }),
});

export const noteUpdateConflictResponseSchema = z.object({
  ok: z.literal(false),
  error: z.object({
    code: z.literal('version_conflict'),
    message: z.string(),
    conflict_copy: noteWriteResponseSchema.shape.data,
  }),
});

export const noteDeleteRequestResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({ status: z.literal('pending_approval'), approvalId: ulidSchema }),
});

export const noteDeleteApprovalResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({ status: z.literal('approved'), result: noteWriteResponseSchema.shape.data }),
});

export type NoteBlock = z.infer<typeof noteBlockSchema>;
export type NoteVersionInput = z.infer<typeof noteVersionInputSchema>;
export type NotePatch = z.infer<typeof noteUpdateUndoSchema>['before'];

export const accessTokenResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({ accessToken: z.string() }),
});

export const deviceListResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    currentDeviceId: z.string(),
    devices: z.array(z.object({
      id: z.string(),
      name: z.string(),
      platform: z.string(),
      lastSeenAt: z.string().datetime(),
      refreshRevoked: z.boolean(),
    })),
  }),
});

export type DeviceList = z.infer<typeof deviceListResponseSchema>['data'];
