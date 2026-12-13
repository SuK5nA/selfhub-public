import { z } from 'zod';

export const themePresetIdSchema = z.enum(['v6-dark', 'warm-light', 'oled-black']);
export type ThemePresetId = z.infer<typeof themePresetIdSchema>;

export const uiThemeColorKeySchema = z.enum([
  'bg',
  'panel',
  'panel2',
  'text',
  'muted',
  'accent',
  'ok',
  'warn',
  'bad',
]);
export type UiThemeColorKey = z.infer<typeof uiThemeColorKeySchema>;

const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/);

export const uiThemeColorsSchema = z.object({
  bg: hexColor.optional(),
  panel: hexColor.optional(),
  panel2: hexColor.optional(),
  text: hexColor.optional(),
  muted: hexColor.optional(),
  accent: hexColor.optional(),
  ok: hexColor.optional(),
  warn: hexColor.optional(),
  bad: hexColor.optional(),
}).strict();
export type UiThemeColors = z.infer<typeof uiThemeColorsSchema>;

export const uiThemePayloadSchema = z.object({
  base_preset: themePresetIdSchema.default('v6-dark'),
  colors: uiThemeColorsSchema.default({}),
  radius: z.number().int().min(0).max(16).nullable().default(null),
});
export type UiThemePayload = z.infer<typeof uiThemePayloadSchema>;

export const uiThemeGetInputSchema = z.object({}).strict();

export const uiThemeUpdateInputSchema = z.object({
  base_version: z.number().int().positive().optional(),
  base_preset: themePresetIdSchema.optional(),
  colors: uiThemeColorsSchema.optional(),
  clear_colors: z.array(uiThemeColorKeySchema).max(9).optional(),
  radius: z.number().int().min(0).max(16).nullable().optional(),
}).strict();

export const uiThemeResetInputSchema = z.object({
  base_preset: themePresetIdSchema.default('v6-dark'),
}).strict();

export const uiThemeStateSchema = uiThemePayloadSchema.extend({
  version: z.number().int().nonnegative(),
  updated_at: z.string().datetime().nullable(),
});
export type UiThemeState = z.infer<typeof uiThemeStateSchema>;

export const uiThemeResponseSchema = z.object({
  ok: z.literal(true),
  data: uiThemeStateSchema,
});

export const THEME_PRESET_COLORS: Record<ThemePresetId, Record<UiThemeColorKey, string>> = {
  'v6-dark': {
    bg: '#090c11',
    panel: '#161e2b',
    panel2: '#1e293b',
    text: '#e6ebf2',
    muted: '#758496',
    accent: '#5c9ded',
    ok: '#4cc38a',
    warn: '#e2b341',
    bad: '#e5534b',
  },
  'warm-light': {
    bg: '#f6f0e6',
    panel: '#fffdf9',
    panel2: '#f4ecdf',
    text: '#2b241c',
    muted: '#8a7a64',
    accent: '#d9622b',
    ok: '#1f9d63',
    warn: '#b7791f',
    bad: '#d64545',
  },
  'oled-black': {
    bg: '#000000',
    panel: '#0a0c10',
    panel2: '#11161f',
    text: '#edf2f7',
    muted: '#7b8898',
    accent: '#5c9ded',
    ok: '#4cc38a',
    warn: '#e2b341',
    bad: '#e5534b',
  },
};

export function resolveUiThemeColors(state: Pick<UiThemePayload, 'base_preset' | 'colors'>): Record<UiThemeColorKey, string> {
  return { ...THEME_PRESET_COLORS[state.base_preset], ...state.colors };
}
