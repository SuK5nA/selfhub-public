import { z } from 'zod';

const ulid = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);

export const cardToneSchema = z.enum(['b', 'y', 'g', 'r']);
export const cardSizeSchema = z.enum([
  '0.5x0.5', '0.5x1', '0.5x2',
  '1x0.5', '1x1', '1x2',
  '2x0.5', '2x1', '2x2',
  '4x0.5', '4x1', '4x2',
]);
export const cardDensitySchema = z.enum(['compact', 'normal', 'spacious']);
export const cardPageSchema = z.enum(['home', 'tasks', 'notes', 'ws', 'services', 'activity']);
export const cardFloatSchema = z.enum(['none', 'global', 'ai', 'notes', 'ws']);
export const cardBlockTypeSchema = z.enum([
  'countdown',
  'metric',
  'progress',
  'counter',
  'checklist',
  'query_list',
  'action_output',
  'kv_table',
  'button_group',
  'markdown',
]);

export const cardQuerySourceSchema = z.enum([
  'tasks_p1',
  'tasks_todo',
  'notes_recent',
  'services_health',
  'budget_live',
  'github_issues',
  'audit_ai',
]);

export const cardRefreshActionSchema = z.enum(['service.probe', 'workspace.exec', 'ai.brief']);
export const cardButtonActionSchema = z.enum(['task.create', 'service.probe', 'connector.sync', 'workspace.exec']);
export const cardNavTargetSchema = z.enum(['home', 'tasks', 'notes', 'ws', 'services', 'activity', 'ai', 'cards', 'devices', 'connectors', 'sync']);

export const cardButtonSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('nav'),
    label: z.string().trim().min(1).max(32),
    style: z.enum(['default', 'primary']).optional(),
    target: cardNavTargetSchema,
    url: z.string().trim().max(500).optional(),
  }).strict(),
  z.object({
    kind: z.literal('ai'),
    label: z.string().trim().min(1).max(32),
    style: z.enum(['default', 'primary']).optional(),
    prompt: z.string().trim().min(1).max(500),
  }).strict(),
  z.object({
    kind: z.literal('action'),
    label: z.string().trim().min(1).max(32),
    style: z.enum(['default', 'primary']).optional(),
    action: cardButtonActionSchema,
    arg: z.string().trim().max(200).optional(),
  }).strict(),
]);

export const cardBlockSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('countdown'),
    label: z.string().trim().min(1).max(80),
    target: z.string().date(),
    start: z.string().date().optional(),
  }).strict(),
  z.object({
    type: z.literal('metric'),
    label: z.string().trim().min(1).max(80),
    val: z.string().trim().min(1).max(40),
    unit: z.string().trim().max(24).optional(),
    sub: z.string().trim().max(120).optional(),
  }).strict(),
  z.object({
    type: z.literal('progress'),
    label: z.string().trim().min(1).max(80),
    current: z.number().finite().min(0),
    target: z.number().finite().positive(),
    unit: z.string().trim().max(24).optional(),
  }).strict(),
  z.object({
    type: z.literal('counter'),
    label: z.string().trim().min(1).max(80),
    val: z.number().int().min(0).max(1_000_000),
    goal: z.number().int().min(1).max(1_000_000),
    unit: z.string().trim().max(24).optional(),
  }).strict(),
  z.object({
    type: z.literal('checklist'),
    items: z.array(z.object({
      text: z.string().trim().min(1).max(160),
      done: z.boolean(),
    }).strict()).min(1).max(20),
  }).strict(),
  z.object({
    type: z.literal('query_list'),
    label: z.string().trim().min(1).max(80),
    source: cardQuerySourceSchema,
    limit: z.number().int().min(1).max(10).default(3),
  }).strict(),
  z.object({
    type: z.literal('action_output'),
    action: cardRefreshActionSchema,
    cmd: z.string().trim().max(120).optional(),
    target_id: ulid.optional(),
    lastAt: z.string().trim().max(40).optional(),
    output: z.string().max(2000).optional(),
  }).strict(),
  z.object({
    type: z.literal('kv_table'),
    rows: z.array(z.object({
      key: z.string().trim().min(1).max(60),
      value: z.string().trim().max(200),
    }).strict()).min(1).max(12),
  }).strict(),
  z.object({
    type: z.literal('button_group'),
    buttons: z.array(cardButtonSchema).min(1).max(4),
  }).strict(),
  z.object({
    type: z.literal('markdown'),
    text: z.string().trim().min(1).max(1000),
  }).strict(),
]);

export const cardPayloadSchema = z.object({
  tone: cardToneSchema.default('b'),
  w2: z.boolean().default(false),
  size: cardSizeSchema.optional(),
  density: cardDensitySchema.default('normal'),
  pages: z.array(cardPageSchema).max(6).default(['home']),
  float: cardFloatSchema.default('none'),
  tpl: z.string().trim().max(80).default('自定义卡片'),
  blocks: z.array(cardBlockSchema).min(1).max(8),
});

export const cardCreateSchema = z.object({
  title: z.string().trim().min(1).max(100),
  tone: cardToneSchema.default('b'),
  w2: z.boolean().default(false),
  size: cardSizeSchema.optional(),
  density: cardDensitySchema.default('normal'),
  pages: z.array(cardPageSchema).max(6).default(['home']),
  float: cardFloatSchema.default('none'),
  tpl: z.string().trim().max(80).default('自定义卡片'),
  blocks: z.array(cardBlockSchema).min(1).max(8),
}).strict();

export const cardUpdateSchema = z.object({
  id: ulid,
  base_version: z.number().int().positive(),
  title: z.string().trim().min(1).max(100).optional(),
  tone: cardToneSchema.optional(),
  w2: z.boolean().optional(),
  size: cardSizeSchema.optional(),
  density: cardDensitySchema.optional(),
  pages: z.array(cardPageSchema).max(6).optional(),
  float: cardFloatSchema.optional(),
  tpl: z.string().trim().max(80).optional(),
  blocks: z.array(cardBlockSchema).min(1).max(8).optional(),
}).strict();

export const cardVersionSchema = z.object({
  id: ulid,
  base_version: z.number().int().positive(),
}).strict();

export const cardListInputSchema = z.object({}).strict();

export const cardSchema = cardPayloadSchema.extend({
  id: ulid,
  title: z.string(),
  version: z.number().int().positive(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});

export const cardListResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    cards: z.array(cardSchema),
  }),
});

export const cardTemplatePayloadSchema = z.object({
  tone: cardToneSchema.default('b'),
  w2: z.boolean().default(false),
  blocks: z.array(cardBlockTypeSchema).min(1).max(8),
  desc: z.string().trim().max(240).default(''),
});

export const cardTemplateCreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  tone: cardToneSchema.default('b'),
  w2: z.boolean().default(false),
  blocks: z.array(cardBlockTypeSchema).min(1).max(8),
  desc: z.string().trim().max(240).default(''),
}).strict();

export const cardTemplateUpdateSchema = z.object({
  id: ulid,
  base_version: z.number().int().positive(),
  name: z.string().trim().min(1).max(80).optional(),
  tone: cardToneSchema.optional(),
  w2: z.boolean().optional(),
  blocks: z.array(cardBlockTypeSchema).min(1).max(8).optional(),
  desc: z.string().trim().max(240).optional(),
}).strict();

export const cardTemplateVersionSchema = z.object({
  id: ulid,
  base_version: z.number().int().positive(),
}).strict();

export const cardTemplateListInputSchema = z.object({}).strict();

export const cardTemplateSchema = cardTemplatePayloadSchema.extend({
  id: ulid,
  name: z.string(),
  version: z.number().int().positive(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});

export const cardTemplateListResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    templates: z.array(cardTemplateSchema),
  }),
});

export type CardTone = z.infer<typeof cardToneSchema>;
export type CardSize = z.infer<typeof cardSizeSchema>;
export type CardDensity = z.infer<typeof cardDensitySchema>;

export function resolveCardSize(card: { size?: CardSize; w2?: boolean }): CardSize {
  return card.size ?? (card.w2 ? '2x1' : '1x1');
}
export type CardPage = z.infer<typeof cardPageSchema>;
export type CardFloat = z.infer<typeof cardFloatSchema>;
export type CardBlockType = z.infer<typeof cardBlockTypeSchema>;
export type CardQuerySource = z.infer<typeof cardQuerySourceSchema>;
export type CardButton = z.infer<typeof cardButtonSchema>;
export type CardBlock = z.infer<typeof cardBlockSchema>;
export type CardPayload = z.infer<typeof cardPayloadSchema>;
export type CardItem = z.infer<typeof cardSchema>;
export type CardTemplatePayload = z.infer<typeof cardTemplatePayloadSchema>;
export type CardTemplateItem = z.infer<typeof cardTemplateSchema>;

/** Options passed when detaching a card into a standalone desktop window. */
export interface WidgetDetachOptions {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  alwaysOnTop?: boolean;
}

/** Restricted preload bridge exposed for managing detached desktop widget windows. */
export interface WidgetBridge {
  detachCard: (cardId: string, options?: WidgetDetachOptions) => Promise<{ ok: boolean; error?: string }>;
  reattachCard: (cardId: string) => Promise<{ ok: boolean }>;
  closeWidget: (cardId: string) => Promise<{ ok: boolean }>;
  setAlwaysOnTop: (cardId: string, alwaysOnTop: boolean) => Promise<{ ok: boolean; alwaysOnTop: boolean }>;
  isAlwaysOnTop: (cardId: string) => Promise<boolean>;
  listDetached: () => Promise<string[]>;
  onDetachedChange: (listener: (detachedIds: string[]) => void) => () => void;
}

export type DesktopUpdatePhase =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'downloaded'
  | 'current'
  | 'error'
  | 'unavailable';

export interface DesktopUpdateStatus {
  version: string;
  phase: DesktopUpdatePhase;
  availableVersion?: string;
  percent?: number;
  message?: string;
}

/** Restricted preload bridge exposing desktop app version and update controls to main pages. */
export interface DesktopBridge {
  getStatus: () => Promise<DesktopUpdateStatus>;
  checkForUpdates: () => Promise<DesktopUpdateStatus>;
  installUpdate: () => Promise<{ ok: boolean }>;
  onStatusChange: (listener: (status: DesktopUpdateStatus) => void) => () => void;
}
