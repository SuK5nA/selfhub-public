import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { useLocation } from 'react-router';
import { cardListResponseSchema, type CardFloat, type CardItem } from '@selfhub/shared';
import { CardErrorBoundary, TONE_CLASSES, useCardLiveFeeds, WidgetCardBody } from './card-engine';
import { desktopWidget, noteStorage } from './platform';
import type { ApiRequest } from './task-page';

export const CARD_FLOAT_SCOPES: Array<[CardFloat, string]> = [
  ['none', '不悬浮'],
  ['global', '🌐 全局常驻悬浮'],
  ['ai', '📍 仅 AI 面板悬浮'],
  ['notes', '📍 仅笔记页悬浮'],
  ['ws', '📍 仅工作区悬浮'],
];

const FLOAT_POS_KEY = 'selfhub.float_pos.v1';

export function triggerCardsRefresh(updatedCard?: CardItem) {
  if (typeof globalThis.dispatchEvent === 'function') {
    globalThis.dispatchEvent(new CustomEvent<CardItem | undefined>('selfhub:cards-refresh', { detail: updatedCard }));
  }
}

function readFloatPos(): { x: number; y: number } | null {
  try {
    const raw = noteStorage()?.getItem(FLOAT_POS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed && typeof parsed === 'object'
      && typeof (parsed as { x?: unknown }).x === 'number'
      && typeof (parsed as { y?: unknown }).y === 'number'
    ) {
      return { x: (parsed as { x: number }).x, y: (parsed as { y: number }).y };
    }
    return null;
  } catch {
    return null;
  }
}

function saveFloatPos(pos: { x: number; y: number }) {
  try {
    noteStorage()?.setItem(FLOAT_POS_KEY, JSON.stringify(pos));
  } catch {
    /* Storage may be unavailable. */
  }
}

function floatScopeForPath(pathname: string): CardFloat | null {
  if (pathname.startsWith('/ai')) return 'ai';
  if (pathname.startsWith('/notes')) return 'notes';
  if (pathname.startsWith('/workspaces')) return 'ws';
  return null;
}

export function FloatDock({
  request,
  signedIn,
  offline,
}: {
  request: ApiRequest;
  signedIn: boolean;
  offline: boolean;
}) {
  const location = useLocation();
  const widgetBridge = desktopWidget();
  const [cards, setCards] = useState<CardItem[]>([]);
  const [detachedIds, setDetachedIds] = useState<string[]>([]);
  const [minimized, setMinimized] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [dragOutside, setDragOutside] = useState(false);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(() => readFloatPos());
  const [busyId, setBusyId] = useState('');
  const dockRef = useRef<HTMLDivElement>(null);

  const online = signedIn && !offline;

  useEffect(() => {
    if (!widgetBridge) return;
    void widgetBridge.listDetached().then(setDetachedIds).catch(() => {});
    return widgetBridge.onDetachedChange(setDetachedIds);
  }, [widgetBridge]);

  const loadCards = useCallback(async (signal?: AbortSignal) => {
    if (!online) {
      setCards([]);
      return;
    }
    const res = await request('/api/cards', { signal }).catch(() => undefined);
    if (!res?.ok || signal?.aborted) return;
    const parsed = cardListResponseSchema.safeParse(await res.json());
    if (parsed.success && !signal?.aborted) {
      setCards(parsed.data.data.cards);
    }
  }, [online, request]);

  useEffect(() => {
    const controller = new AbortController();
    void loadCards(controller.signal);
    const onRefresh = (ev: Event) => {
      const updated = (ev as CustomEvent<CardItem | undefined>).detail;
      if (updated) {
        setCards((cur) => {
          const exists = cur.some((c) => c.id === updated.id);
          return exists ? cur.map((c) => c.id === updated.id ? updated : c) : [updated, ...cur];
        });
        return;
      }
      void loadCards();
    };
    globalThis.addEventListener('selfhub:cards-refresh', onRefresh);
    return () => {
      controller.abort();
      globalThis.removeEventListener('selfhub:cards-refresh', onRefresh);
    };
  }, [loadCards, location.pathname]);

  const pageScope = floatScopeForPath(location.pathname);
  const detachedSet = useMemo(() => new Set(detachedIds), [detachedIds]);
  const active = useMemo(
    () => cards
      .filter((c) => (c.float === 'global' || (pageScope !== null && c.float === pageScope)) && !detachedSet.has(c.id))
      .slice(0, 3),
    [cards, detachedSet, pageScope],
  );

  const feeds = useCardLiveFeeds(active, request, online);

  if (!signedIn || active.length === 0) return null;

  function isOutsideViewport(clientX: number, clientY: number) {
    return clientX < 0 || clientX > globalThis.innerWidth || clientY < 0 || clientY > globalThis.innerHeight;
  }

  function startDrag(event: ReactMouseEvent<HTMLDivElement>, cardId: string) {
    if ((event.target as HTMLElement | null)?.closest('button')) return;
    const dock = dockRef.current;
    if (!dock) return;
    const rect = dock.getBoundingClientRect();
    const ox = event.clientX - rect.left;
    const oy = event.clientY - rect.top;
    let latestPos = pos;

    function onMove(ev: MouseEvent) {
      if (widgetBridge && isOutsideViewport(ev.clientX, ev.clientY)) {
        setDragOutside(true);
        return;
      }
      setDragOutside(false);
      const x = Math.max(8, Math.min(globalThis.innerWidth - rect.width - 8, ev.clientX - ox));
      const y = Math.max(8, Math.min(globalThis.innerHeight - 80, ev.clientY - oy));
      latestPos = { x, y };
      setPos(latestPos);
    }

    function onUp(ev: MouseEvent) {
      globalThis.removeEventListener('mousemove', onMove);
      globalThis.removeEventListener('mouseup', onUp);
      setDragOutside(false);
      if (widgetBridge && isOutsideViewport(ev.clientX, ev.clientY)) {
        void widgetBridge.detachCard(cardId, {
          x: ev.screenX - 160,
          y: ev.screenY - 24,
          alwaysOnTop: true,
        }).catch(() => {});
        return;
      }
      if (latestPos) saveFloatPos(latestPos);
    }

    globalThis.addEventListener('mousemove', onMove);
    globalThis.addEventListener('mouseup', onUp);
  }

  async function unfloatCard(card: CardItem) {
    if (!online || busyId) return;
    setBusyId(card.id);
    const optimistic: CardItem = { ...card, float: 'none' };
    setCards((cur) => cur.map((c) => c.id === card.id ? optimistic : c));
    triggerCardsRefresh(optimistic);
    try {
      const res = await request('/api/actions/card.update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: card.id, base_version: card.version, float: 'none' }),
      });
      if (res.ok) {
        const body = await res.json().catch(() => ({})) as { data?: { version?: number } };
        if (typeof body.data?.version === 'number') {
          const confirmed = { ...optimistic, version: body.data.version };
          setCards((cur) => cur.map((c) => c.id === card.id ? confirmed : c));
          triggerCardsRefresh(confirmed);
        }
      } else {
        await loadCards();
      }
    } finally {
      setBusyId('');
    }
  }

  const dockStyle = pos
    ? { left: pos.x, top: pos.y, right: 'auto' as const, bottom: 'auto' as const }
    : undefined;

  if (minimized) {
    return (
      <div className="float-dock" ref={dockRef} style={dockStyle}>
        <button type="button" className="fpill" onClick={() => setMinimized(false)}>
          📌 悬浮卡片（{active.length}）· 展开
        </button>
      </div>
    );
  }

  return (
    <div className={`float-dock${dragOutside ? ' drag-detach' : ''}`} ref={dockRef} style={dockStyle} aria-label="悬浮卡片停靠区">
      <div className="row" style={{ justifyContent: 'flex-end', gap: 4 }}>
        {(dragOutside || widgetBridge) && (
          <span className="bd info" style={{ background: 'var(--panel)' }}>
            {dragOutside ? '松手立即弹出独立置顶小窗' : '悬浮层 · 拖出窗口独立成窗'}
          </span>
        )}
        <button type="button" className="btn ghost xs" style={{ background: 'var(--panel)' }} onClick={() => setMinimized(true)}>
          收成胶囊
        </button>
      </div>
      {active.map((card) => {
        const isCollapsed = Boolean(collapsed[card.id]);
        return (
          <div className={`fcard ${TONE_CLASSES[card.tone]}`} key={card.id}>
            <div
              className="fhead"
              onMouseDown={(e) => startDrag(e, card.id)}
              title={widgetBridge ? '按住拖动，拖出窗口边界松手可独立置顶' : '按住可拖动悬浮区位置'}
            >
              <span className={`bd ${card.float === 'global' ? 'info' : 'warn'}`}>
                {card.float === 'global' ? '🌐 全局' : '📍 本页'}
              </span>
              <strong className="sp" style={{ fontSize: 13, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {card.title}
              </strong>
              {widgetBridge && (
                <button
                  type="button"
                  className="btn ghost xs"
                  title="弹出独立置顶小窗"
                  onClick={() => void widgetBridge.detachCard(card.id, { alwaysOnTop: true })}
                >
                  📌
                </button>
              )}
              <button
                type="button"
                className="btn ghost xs"
                title={isCollapsed ? '展开' : '折叠'}
                onClick={() => setCollapsed((cur) => ({ ...cur, [card.id]: !cur[card.id] }))}
              >
                {isCollapsed ? '＋' : '—'}
              </button>
              <button
                type="button"
                className="btn ghost xs"
                title="取消悬浮"
                disabled={busyId === card.id}
                onClick={() => void unfloatCard(card)}
              >
                ×
              </button>
            </div>
            {!isCollapsed && (
              <div className="col" style={{ gap: 6 }}>
                <CardErrorBoundary title={card.title} onRecover={() => void loadCards()}>
                  <WidgetCardBody
                    card={card}
                    feeds={feeds}
                    request={request}
                    online={online}
                    onCardUpdated={() => { void loadCards(); triggerCardsRefresh(); }}
                  />
                </CardErrorBoundary>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
