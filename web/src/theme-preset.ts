import {
  THEME_PRESET_COLORS,
  resolveUiThemeColors,
  uiThemePayloadSchema,
  type ThemePresetId,
  type UiThemeColorKey,
  type UiThemeColors,
  type UiThemePayload,
} from '@selfhub/shared';
import { noteStorage } from './platform';

export type { ThemePresetId, UiThemeColorKey, UiThemeColors, UiThemePayload };

export interface ThemePresetMeta {
  id: ThemePresetId;
  label: string;
  shortLabel: string;
  themeColor: string;
}

export const THEME_PRESETS: readonly ThemePresetMeta[] = [
  { id: 'v6-dark', label: 'V6 冷调暗色', shortLabel: '冷调暗色', themeColor: '#090c11' },
  { id: 'warm-light', label: 'Warm Focus 暖光浅色', shortLabel: '暖光浅色', themeColor: '#f6f0e6' },
  { id: 'oled-black', label: '纯黑 OLED', shortLabel: '纯黑 OLED', themeColor: '#000000' },
] as const;

export const UI_COLOR_FIELDS: ReadonlyArray<{
  key: UiThemeColorKey;
  label: string;
  hint: string;
}> = [
  { key: 'bg', label: '页面背景', hint: '整页底层底色' },
  { key: 'panel', label: '主卡片底色', hint: '面板与卡片表面' },
  { key: 'panel2', label: '次级/输入框底', hint: '输入框、次级区块' },
  { key: 'text', label: '主文字颜色', hint: '正文与标题' },
  { key: 'muted', label: '辅助文字色', hint: '说明与时间戳' },
  { key: 'accent', label: '主题强调色', hint: '主按钮、高亮边框' },
  { key: 'ok', label: '成功/正常色', hint: '健康、已完成状态' },
  { key: 'warn', label: '提醒/审批色', hint: '待审批与预警' },
  { key: 'bad', label: '告警/危险色', hint: '故障与删除按钮' },
];

export const UI_COLOR_SWATCHES: ReadonlyArray<{
  name: string;
  base_preset: ThemePresetId;
  colors: UiThemeColors;
  radius?: number | null;
}> = [
  {
    name: '护眼暗绿',
    base_preset: 'v6-dark',
    colors: { bg: '#071310', panel: '#10211c', panel2: '#172e27', text: '#e5f2ec', muted: '#7ba395', accent: '#34d399' },
    radius: 8,
  },
  {
    name: '暮色靛紫',
    base_preset: 'v6-dark',
    colors: { bg: '#0b0a14', panel: '#171528', panel2: '#221f3a', text: '#eeeafd', muted: '#8b84ad', accent: '#a78bfa' },
    radius: 8,
  },
  {
    name: '琥珀夜读',
    base_preset: 'v6-dark',
    colors: { bg: '#110d09', panel: '#1e1711', panel2: '#2a2017', text: '#f5eadc', muted: '#a89279', accent: '#f59e0b' },
    radius: 6,
  },
  {
    name: '冰川极简浅',
    base_preset: 'warm-light',
    colors: { bg: '#f1f5f9', panel: '#ffffff', panel2: '#e8eef5', text: '#0f172a', muted: '#64748b', accent: '#2563eb' },
    radius: 8,
  },
];

const STORAGE_KEY = 'selfhub.theme.v1';
const CUSTOM_STORAGE_KEY = 'selfhub.ui_theme.v1';
const THEME_REFRESH_EVENT = 'selfhub:theme-refresh';

const CUSTOM_CSS_PROPS = [
  '--bg', '--bg-glow', '--panel', '--panel2', '--panel3', '--side-bg', '--bottom-bg',
  '--code-bg', '--term-bg', '--text', '--soft', '--muted', '--accent', '--line', '--lineA',
  '--ok', '--warn', '--bad', '--okbg', '--warnbg', '--badbg', '--accbg', '--hover', '--num',
  '--grad', '--btn-fg', '--tile-bg', '--tile-y', '--tile-g', '--tile-r',
  '--tstat-bg', '--tstat-w-bg', '--tstat-r-bg', '--r',
] as const;

export function triggerThemeRefresh() {
  if (typeof globalThis.dispatchEvent === 'function') {
    globalThis.dispatchEvent(new CustomEvent(THEME_REFRESH_EVENT));
  }
}

export function onThemeRefresh(listener: () => void) {
  globalThis.addEventListener(THEME_REFRESH_EVENT, listener);
  return () => globalThis.removeEventListener(THEME_REFRESH_EVENT, listener);
}

export function isThemePreset(value: unknown): value is ThemePresetId {
  return value === 'v6-dark' || value === 'warm-light' || value === 'oled-black';
}

export function readStoredTheme(): ThemePresetId {
  try {
    const raw = noteStorage()?.getItem(STORAGE_KEY);
    return isThemePreset(raw) ? raw : 'v6-dark';
  } catch {
    return 'v6-dark';
  }
}

export function readStoredUiThemeConfig(): UiThemePayload {
  try {
    const raw = noteStorage()?.getItem(CUSTOM_STORAGE_KEY);
    if (raw) {
      const parsed = uiThemePayloadSchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
    }
  } catch {
    /* ignore malformed cache */
  }
  return { base_preset: readStoredTheme(), colors: {}, radius: null };
}

export function getThemeMeta(id: ThemePresetId): ThemePresetMeta {
  return THEME_PRESETS.find((item) => item.id === id) ?? THEME_PRESETS[0]!;
}

export function nextThemePreset(current: ThemePresetId): ThemePresetId {
  const index = THEME_PRESETS.findIndex((item) => item.id === current);
  return THEME_PRESETS[(index + 1) % THEME_PRESETS.length]!.id;
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function mixHex(a: string, b: string, weightB: number): string {
  const [r1, g1, b1] = hexToRgb(a);
  const [r2, g2, b2] = hexToRgb(b);
  const w = Math.max(0, Math.min(1, weightB));
  const r = Math.round(r1 * (1 - w) + r2 * w);
  const g = Math.round(g1 * (1 - w) + g2 * w);
  const bl = Math.round(b1 * (1 - w) + b2 * w);
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${bl.toString(16).padStart(2, '0')}`;
}

function rgba(hex: string, alpha: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

let lastAppliedSignature = '';
let switchRafId: number | undefined;

export function applyUiThemeConfig(config: UiThemePayload, persist = true): ThemePresetMeta {
  const meta = getThemeMeta(config.base_preset);
  const hasCustomColors = Object.keys(config.colors).length > 0;
  const effective = resolveUiThemeColors(config);
  const signature = JSON.stringify({ base_preset: meta.id, colors: config.colors, radius: config.radius });

  if (typeof document !== 'undefined' && signature !== lastAppliedSignature) {
    const root = document.documentElement;
    const isInitial = lastAppliedSignature === '';
    lastAppliedSignature = signature;

    if (!isInitial) {
      root.dataset.themeSwitching = '1';
      if (switchRafId !== undefined && typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(switchRafId);
      }
      if (typeof globalThis.requestAnimationFrame === 'function') {
        switchRafId = globalThis.requestAnimationFrame(() => {
          switchRafId = globalThis.requestAnimationFrame(() => {
            delete root.dataset.themeSwitching;
            switchRafId = undefined;
          });
        });
      }
    }

    root.dataset.theme = meta.id;
    if (config.radius !== null) {
      root.dataset.customRadius = '1';
    } else {
      delete root.dataset.customRadius;
    }

    for (const prop of CUSTOM_CSS_PROPS) {
      root.style.removeProperty(prop);
    }

    if (hasCustomColors) {
      const isLight = relativeLuminance(effective.bg) > 0.45;
      const panel3 = mixHex(effective.panel, effective.bg, 0.48);
      const soft = mixHex(effective.text, effective.muted, 0.42);
      const codeBg = isLight ? mixHex(effective.panel2, '#000000', 0.04) : mixHex(effective.bg, '#000000', 0.28);
      const btnFg = relativeLuminance(effective.accent) > 0.48 ? '#090c11' : '#ffffff';
      const num = isLight ? mixHex(effective.accent, '#000000', 0.18) : mixHex(effective.accent, '#ffffff', 0.26);

      root.style.setProperty('color-scheme', isLight ? 'light' : 'dark');
      root.style.setProperty('--bg', effective.bg);
      root.style.setProperty('--bg-glow', `radial-gradient(circle at 86% -8%, ${rgba(effective.accent, 0.16)} 0, transparent 45%), ${effective.bg}`);
      root.style.setProperty('--panel', effective.panel);
      root.style.setProperty('--panel2', effective.panel2);
      root.style.setProperty('--panel3', panel3);
      root.style.setProperty('--side-bg', `linear-gradient(180deg, ${mixHex(effective.panel, effective.bg, 0.22)}, ${effective.bg})`);
      root.style.setProperty('--bottom-bg', effective.panel);
      root.style.setProperty('--code-bg', codeBg);
      root.style.setProperty('--term-bg', isLight ? '#1b1f2a' : codeBg);
      root.style.setProperty('--text', effective.text);
      root.style.setProperty('--soft', soft);
      root.style.setProperty('--muted', effective.muted);
      root.style.setProperty('--accent', effective.accent);
      root.style.setProperty('--line', rgba(effective.text, isLight ? 0.15 : 0.12));
      root.style.setProperty('--lineA', rgba(effective.accent, 0.46));
      root.style.setProperty('--ok', effective.ok);
      root.style.setProperty('--warn', effective.warn);
      root.style.setProperty('--bad', effective.bad);
      root.style.setProperty('--okbg', rgba(effective.ok, 0.14));
      root.style.setProperty('--warnbg', rgba(effective.warn, 0.14));
      root.style.setProperty('--badbg', rgba(effective.bad, 0.15));
      root.style.setProperty('--accbg', rgba(effective.accent, 0.15));
      root.style.setProperty('--hover', rgba(effective.text, isLight ? 0.055 : 0.06));
      root.style.setProperty('--num', num);
      root.style.setProperty('--grad', `linear-gradient(135deg, ${mixHex(effective.accent, '#ffffff', 0.14)}, ${mixHex(effective.accent, '#000000', 0.12)})`);
      root.style.setProperty('--btn-fg', btnFg);
      root.style.setProperty('--tile-bg', `linear-gradient(180deg, ${effective.panel}, ${panel3})`);
      root.style.setProperty('--tile-y', `linear-gradient(180deg, ${mixHex(effective.panel, effective.warn, 0.12)}, ${panel3})`);
      root.style.setProperty('--tile-g', `linear-gradient(180deg, ${mixHex(effective.panel, effective.ok, 0.12)}, ${panel3})`);
      root.style.setProperty('--tile-r', `linear-gradient(180deg, ${mixHex(effective.panel, effective.bad, 0.12)}, ${panel3})`);
      root.style.setProperty('--tstat-bg', `linear-gradient(180deg, ${rgba(effective.accent, 0.13)}, ${rgba(effective.accent, 0.04)}), ${effective.panel}`);
      root.style.setProperty('--tstat-w-bg', `linear-gradient(180deg, ${rgba(effective.warn, 0.14)}, ${rgba(effective.warn, 0.04)}), ${effective.panel}`);
      root.style.setProperty('--tstat-r-bg', `linear-gradient(180deg, ${rgba(effective.bad, 0.15)}, ${rgba(effective.bad, 0.04)}), ${effective.panel}`);
    } else {
      root.style.removeProperty('color-scheme');
    }

    if (config.radius !== null) {
      root.style.setProperty('--r', `${config.radius}px`);
    }

    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) {
      themeMeta.setAttribute('content', effective.bg);
    }
  }

  if (persist) {
    try {
      noteStorage()?.setItem(STORAGE_KEY, meta.id);
      noteStorage()?.setItem(CUSTOM_STORAGE_KEY, JSON.stringify(config));
    } catch {
      /* Storage may be unavailable. */
    }
  }
  return meta;
}

export function applyThemePreset(id: ThemePresetId, persist = true): ThemePresetMeta {
  const current = readStoredUiThemeConfig();
  return applyUiThemeConfig({ ...current, base_preset: id }, persist);
}

export { THEME_PRESET_COLORS, resolveUiThemeColors };
