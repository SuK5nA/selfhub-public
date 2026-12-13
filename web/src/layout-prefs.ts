import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';
import { resolveCardSize, type CardDensity, type CardItem, type CardPage, type CardSize } from '@selfhub/shared';
import { noteStorage } from './platform';

export type CardWidth = '0.5' | '1' | '2' | '4';
export type CardHeight = '0.5' | '1' | '2';

export const CARD_WIDTHS: readonly CardWidth[] = ['0.5', '1', '2', '4'];
export const CARD_HEIGHTS: readonly CardHeight[] = ['0.5', '1', '2'];

export const CARD_WIDTH_LABELS: Record<CardWidth, string> = {
  '0.5': '0.5 格宽',
  '1': '1 格宽',
  '2': '2 格宽',
  '4': '通栏宽',
};

export const CARD_HEIGHT_LABELS: Record<CardHeight, string> = {
  '0.5': '0.5 格高',
  '1': '1 格高',
  '2': '2 格高',
};

export const CARD_SIZES: readonly CardSize[] = [
  '0.5x0.5', '0.5x1', '1x0.5', '1x1', '2x0.5', '2x1', '1x2', '2x2', '4x0.5', '4x1', '0.5x2', '4x2',
];
export const CARD_DENSITIES: readonly CardDensity[] = ['compact', 'normal', 'spacious'];

export const CARD_SIZE_LABELS: Record<CardSize, string> = {
  '0.5x0.5': '0.5×0.5 迷你',
  '0.5x1': '0.5×1 窄半格',
  '0.5x2': '0.5×2 窄高',
  '1x0.5': '1×0.5 扁半格',
  '1x1': '1×1 标准',
  '1x2': '1×2 高卡',
  '2x0.5': '2×0.5 扁宽',
  '2x1': '2×1 宽卡',
  '2x2': '2×2 大卡',
  '4x0.5': '4×0.5 扁通栏',
  '4x1': '通栏',
  '4x2': '4×2 超大通栏',
};

export const CARD_DENSITY_LABELS: Record<CardDensity, string> = {
  compact: '紧凑',
  normal: '标准',
  spacious: '舒展',
};

export function parseCardSize(size: CardSize): { w: CardWidth; h: CardHeight } {
  const [w, h] = size.split('x') as [CardWidth, CardHeight];
  return { w, h };
}

export function composeCardSize(w: CardWidth, h: CardHeight): CardSize {
  return `${w}x${h}` as CardSize;
}

export function nextCardWidth(current: CardWidth): CardWidth {
  const i = CARD_WIDTHS.indexOf(current);
  return CARD_WIDTHS[(i + 1) % CARD_WIDTHS.length]!;
}

export function nextCardHeight(current: CardHeight): CardHeight {
  const i = CARD_HEIGHTS.indexOf(current);
  return CARD_HEIGHTS[(i + 1) % CARD_HEIGHTS.length]!;
}

export function nextCardSize(current: CardSize): CardSize {
  const i = CARD_SIZES.indexOf(current);
  return CARD_SIZES[(i + 1) % CARD_SIZES.length]!;
}

export function nextCardDensity(current: CardDensity): CardDensity {
  const i = CARD_DENSITIES.indexOf(current);
  return CARD_DENSITIES[(i + 1) % CARD_DENSITIES.length]!;
}

export function entryCardSize(entry: { size?: CardSize; w2?: boolean; h2?: boolean }): CardSize {
  if (entry.size) return entry.size;
  if (entry.w2 && entry.h2) return '2x2';
  if (entry.w2) return '2x1';
  if (entry.h2) return '1x2';
  return '1x1';
}

export function cardGridClasses(size: CardSize, density: CardDensity = 'normal'): string {
  const { w, h } = parseCardSize(size);
  const span = w === '0.5' ? 'w05' : w === '2' ? 'w2' : w === '4' ? 'w4' : '';
  const row = h === '0.5' ? 'h05' : h === '2' ? 'h2' : '';
  const dens = density !== 'normal' ? `dens-${density}` : '';
  return [span, row, dens].filter(Boolean).join(' ');
}

export type HomeLayoutEntry = {
  kind: 'sys' | 'card';
  id: string;
  label: string;
  w2: boolean;
  h2: boolean;
  size?: CardSize;
  density?: CardDensity;
  hidden: boolean;
};

export const DEFAULT_HOME_LAYOUT: HomeLayoutEntry[] = [
  { kind: 'sys', id: 'quick_task', label: '快速添加待办', w2: true, h2: false, hidden: false },
  { kind: 'sys', id: 'ai_run', label: 'AI 多步运行', w2: true, h2: true, hidden: false },
  { kind: 'sys', id: 'approvals', label: '待审批', w2: false, h2: false, hidden: false },
  { kind: 'sys', id: 'services', label: '本机服务', w2: false, h2: false, hidden: false },
  { kind: 'sys', id: 'notes', label: '最近笔记', w2: false, h2: true, hidden: false },
  { kind: 'sys', id: 'tasks', label: '待办清单', w2: false, h2: true, hidden: false },
  { kind: 'sys', id: 'sync', label: '同步游标', w2: false, h2: false, hidden: false },
  { kind: 'sys', id: 'devices', label: '设备', w2: false, h2: false, hidden: false },
  { kind: 'sys', id: 'connectors', label: 'GitHub 连接器', w2: false, h2: false, hidden: false },
  { kind: 'sys', id: 'ws', label: '工作区', w2: false, h2: false, hidden: false },
];

const HOME_LAYOUT_KEY = 'selfhub.home_layout.v1';

export function readHomeLayout(): HomeLayoutEntry[] {
  try {
    const raw = noteStorage()?.getItem(HOME_LAYOUT_KEY);
    if (!raw) return DEFAULT_HOME_LAYOUT.map((item) => ({ ...item }));
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return DEFAULT_HOME_LAYOUT.map((item) => ({ ...item }));
    const valid = parsed.filter((x): x is HomeLayoutEntry =>
      Boolean(x) && typeof x === 'object'
      && (x.kind === 'sys' || x.kind === 'card')
      && typeof x.id === 'string' && typeof x.label === 'string'
      && typeof x.w2 === 'boolean' && typeof x.h2 === 'boolean' && typeof x.hidden === 'boolean',
    );
    // Ensure all system entries exist even if older storage missed a new tile.
    const seenSys = new Set(valid.filter((e) => e.kind === 'sys').map((e) => e.id));
    for (const def of DEFAULT_HOME_LAYOUT) {
      if (!seenSys.has(def.id)) valid.push({ ...def });
    }
    return valid;
  } catch {
    return DEFAULT_HOME_LAYOUT.map((item) => ({ ...item }));
  }
}

export function saveHomeLayout(layout: HomeLayoutEntry[]) {
  try {
    noteStorage()?.setItem(HOME_LAYOUT_KEY, JSON.stringify(layout));
  } catch {
    /* Storage may be unavailable. */
  }
}

export function resetHomeLayout(homeCards: readonly CardItem[]): HomeLayoutEntry[] {
  const base = DEFAULT_HOME_LAYOUT.map((item) => ({ ...item }));
  const synced = syncHomeLayoutWithCards(base, homeCards);
  saveHomeLayout(synced);
  return synced;
}

export function syncHomeLayoutWithCards(
  layout: readonly HomeLayoutEntry[],
  homeCards: readonly CardItem[],
): HomeLayoutEntry[] {
  const wantedMap = new Map(homeCards.map((c) => [c.id, c]));
  const next = layout
    .filter((entry) => entry.kind === 'sys' || wantedMap.has(entry.id))
    .map((entry) => {
      if (entry.kind !== 'card') return entry;
      const card = wantedMap.get(entry.id)!;
      const size = resolveCardSize(card);
      return {
        ...entry,
        label: card.title,
        w2: size.startsWith('2x') || size.startsWith('4x'),
        h2: size.endsWith('x2'),
        size,
        density: card.density,
      };
    });

  const existingIds = new Set(next.filter((e) => e.kind === 'card').map((e) => e.id));
  const toInsert = homeCards.filter((c) => !existingIds.has(c.id));
  if (toInsert.length > 0) {
    const insertAt = Math.min(2, next.length);
    const additions: HomeLayoutEntry[] = toInsert.map((c) => {
      const size = resolveCardSize(c);
      return {
        kind: 'card',
        id: c.id,
        label: c.title,
        w2: size.startsWith('2x') || size.startsWith('4x'),
        h2: size.endsWith('x2'),
        size,
        density: c.density,
        hidden: false,
      };
    });
    next.splice(insertAt, 0, ...additions);
  }
  return next;
}

export type PageSectionPref = {
  id: string;
  label: string;
  locked: boolean;
  hidden: boolean;
};

export const DEFAULT_PAGE_SECTIONS: Record<'ws' | 'activity', PageSectionPref[]> = {
  ws: [
    { id: 'ws_list', label: '工作区列表与登记', locked: false, hidden: false },
    { id: 'ws_browser', label: '文件树与预览（核心联动）', locked: true, hidden: false },
    { id: 'ws_diff', label: '文件差异预览', locked: false, hidden: false },
    { id: 'ws_cmds', label: '只读命令 & 受控验证区', locked: false, hidden: false },
    { id: 'ws_snaps', label: '快照与批量回滚', locked: false, hidden: false },
  ],
  activity: [
    { id: 'act_filter', label: '活动筛选栏', locked: false, hidden: false },
    { id: 'act_approvals', label: '待处理审批（安全护栏）', locked: true, hidden: false },
    { id: 'act_timeline', label: '操作流水', locked: false, hidden: false },
  ],
};

const PAGE_SECTIONS_KEY = 'selfhub.page_sections.v1.';
const PAGE_CARDS_ORDER_KEY = 'selfhub.page_cards_order.v1.';

export function readPageSections(pageKey: 'ws' | 'activity'): PageSectionPref[] {
  const defaults = DEFAULT_PAGE_SECTIONS[pageKey];
  try {
    const raw = noteStorage()?.getItem(PAGE_SECTIONS_KEY + pageKey);
    if (!raw) return defaults.map((s) => ({ ...s }));
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return defaults.map((s) => ({ ...s }));
    const defMap = new Map(defaults.map((s) => [s.id, s]));
    const result: PageSectionPref[] = [];
    for (const row of parsed) {
      if (!row || typeof row !== 'object' || typeof (row as PageSectionPref).id !== 'string') continue;
      const def = defMap.get((row as PageSectionPref).id);
      if (!def) continue;
      result.push({
        id: def.id,
        label: def.label,
        locked: def.locked,
        // Locked sections can never be persisted as hidden.
        hidden: def.locked ? false : Boolean((row as PageSectionPref).hidden),
      });
      defMap.delete(def.id);
    }
    for (const rest of defMap.values()) result.push({ ...rest });
    return result;
  } catch {
    return defaults.map((s) => ({ ...s }));
  }
}

export function savePageSections(pageKey: 'ws' | 'activity', sections: PageSectionPref[]) {
  try {
    noteStorage()?.setItem(PAGE_SECTIONS_KEY + pageKey, JSON.stringify(sections));
  } catch {
    /* Storage may be unavailable. */
  }
}

export function readPageCardsOrder(pageKey: CardPage): string[] {
  try {
    const raw = noteStorage()?.getItem(PAGE_CARDS_ORDER_KEY + pageKey);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function savePageCardsOrder(pageKey: CardPage, ids: string[]) {
  try {
    noteStorage()?.setItem(PAGE_CARDS_ORDER_KEY + pageKey, JSON.stringify(ids));
  } catch {
    /* Storage may be unavailable. */
  }
}

export function sortCardsByOrder(cards: readonly CardItem[], orderIds: readonly string[]): CardItem[] {
  if (!orderIds.length) return [...cards];
  const rank = new Map(orderIds.map((id, idx) => [id, idx]));
  return [...cards].sort((a, b) => {
    const ra = rank.get(a.id);
    const rb = rank.get(b.id);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return 0;
  });
}

export function useLongPress(onLongPress: () => void, delayMs = 480) {
  const timer = useRef<ReturnType<typeof globalThis.setTimeout>>();
  const origin = useRef<{ x: number; y: number }>();

  function clear() {
    if (timer.current !== undefined) {
      globalThis.clearTimeout(timer.current);
      timer.current = undefined;
    }
    origin.current = undefined;
  }

  return {
    onPointerDown(event: ReactPointerEvent) {
      if (event.button !== 0 && event.pointerType === 'mouse') return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('button, input, select, textarea, a')) return;
      clear();
      origin.current = { x: event.clientX, y: event.clientY };
      timer.current = globalThis.setTimeout(() => {
        clear();
        onLongPress();
      }, delayMs);
    },
    onPointerMove(event: ReactPointerEvent) {
      if (!origin.current) return;
      if (Math.hypot(event.clientX - origin.current.x, event.clientY - origin.current.y) > 8) {
        clear();
      }
    },
    onPointerUp: clear,
    onPointerCancel: clear,
    onPointerLeave: clear,
  };
}

const TOGGLE_LAYOUT_EVENT = 'selfhub:toggle-layout-edit';
const LAYOUT_STATE_EVENT = 'selfhub:layout-edit-state';

export function triggerPageLayoutEditToggle() {
  if (typeof globalThis.dispatchEvent === 'function') {
    globalThis.dispatchEvent(new CustomEvent(TOGGLE_LAYOUT_EVENT));
  }
}

export function useGlobalLayoutEdit(
  editing: boolean,
  setEditing: (updater: (current: boolean) => boolean) => void,
) {
  const toggleRef = useRef(setEditing);
  toggleRef.current = setEditing;

  useEffect(() => {
    if (typeof globalThis.dispatchEvent === 'function') {
      globalThis.dispatchEvent(new CustomEvent(LAYOUT_STATE_EVENT, { detail: editing }));
    }
  }, [editing]);

  useEffect(() => {
    const onToggle = () => {
      toggleRef.current((current) => !current);
    };
    globalThis.addEventListener(TOGGLE_LAYOUT_EVENT, onToggle);
    return () => {
      globalThis.removeEventListener(TOGGLE_LAYOUT_EVENT, onToggle);
      if (typeof globalThis.dispatchEvent === 'function') {
        globalThis.dispatchEvent(new CustomEvent(LAYOUT_STATE_EVENT, { detail: false }));
      }
    };
  }, []);
}

export function onLayoutEditStateChange(listener: (editing: boolean) => void) {
  const handler = (event: Event) => {
    listener(Boolean((event as CustomEvent<boolean>).detail));
  };
  globalThis.addEventListener(LAYOUT_STATE_EVENT, handler);
  return () => globalThis.removeEventListener(LAYOUT_STATE_EVENT, handler);
}
