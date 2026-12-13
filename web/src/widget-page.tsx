import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { cardListResponseSchema, type CardItem } from '@selfhub/shared';
import { CardErrorBoundary, TONE_CLASSES, useCardLiveFeeds, WidgetCardBody } from './card-engine';
import { triggerCardsRefresh } from './float-dock';
import { desktopWidget, onPageVisible } from './platform';
import type { ApiRequest } from './task-page';

export function WidgetPage({
  cardId,
  request,
  offline,
}: {
  cardId: string;
  request: ApiRequest;
  offline: boolean;
}) {
  const navigate = useNavigate();
  const bridge = desktopWidget();
  const [cards, setCards] = useState<CardItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [pinned, setPinned] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');

  const online = !offline;

  const loadCards = useCallback(async (signal?: AbortSignal) => {
    if (!online) {
      setLoaded(true);
      return;
    }
    const res = await request('/api/cards', { signal }).catch(() => undefined);
    if (!res?.ok || signal?.aborted) {
      setLoaded(true);
      return;
    }
    const parsed = cardListResponseSchema.safeParse(await res.json());
    if (parsed.success && !signal?.aborted) {
      setCards(parsed.data.data.cards);
    }
    setLoaded(true);
  }, [online, request]);

  useEffect(() => {
    const controller = new AbortController();
    void loadCards(controller.signal);
    const onRefresh = () => { void loadCards(); };
    const stopVisible = onPageVisible(onRefresh);
    const timer = globalThis.setInterval(onRefresh, 15_000);
    globalThis.addEventListener('selfhub:cards-refresh', onRefresh);
    return () => {
      controller.abort();
      stopVisible();
      globalThis.clearInterval(timer);
      globalThis.removeEventListener('selfhub:cards-refresh', onRefresh);
    };
  }, [loadCards]);

  useEffect(() => {
    if (!bridge) return;
    void bridge.isAlwaysOnTop(cardId).then(setPinned).catch(() => {});
  }, [bridge, cardId]);

  const card = useMemo(() => cards.find((item) => item.id === cardId), [cards, cardId]);
  const liveList = useMemo(() => (card ? [card] : []), [card]);
  const feeds = useCardLiveFeeds(liveList, request, online);

  async function togglePin() {
    if (!bridge) {
      setPinned((v) => !v);
      return;
    }
    const res = await bridge.setAlwaysOnTop(cardId, !pinned).catch(() => undefined);
    if (res?.ok) setPinned(res.alwaysOnTop);
  }

  async function reattach() {
    if (bridge) {
      await bridge.reattachCard(cardId).catch(() => {});
    } else {
      void navigate('/cards');
    }
  }

  async function unfloatAndClose() {
    if (busy) return;
    setBusy(true);
    try {
      if (online && card && card.float !== 'none') {
        await request('/api/actions/card.update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: card.id, base_version: card.version, float: 'none' }),
        }).catch(() => {});
      }
      if (bridge) {
        await bridge.closeWidget(cardId).catch(() => {});
      } else {
        void navigate('/');
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="widget-win">
      <header className="widget-bar">
        <span className="bd info">{pinned ? '📌 置顶小窗' : '▫ 独立小窗'}</span>
        <strong className="sp" style={{ fontSize: 13, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {card?.title ?? '卡片小窗'}
        </strong>
        <button
          type="button"
          className="btn ghost xs"
          title={pinned ? '取消置顶' : '窗口置顶'}
          onClick={() => void togglePin()}
        >
          {pinned ? '取消置顶' : '置顶'}
        </button>
        <button
          type="button"
          className="btn ghost xs"
          title="贴回主窗口悬浮区"
          onClick={() => void reattach()}
        >
          ↩ 贴回
        </button>
        <button
          type="button"
          className="btn ghost xs"
          title="关闭小窗并取消悬浮"
          disabled={busy}
          onClick={() => void unfloatAndClose()}
        >
          ×
        </button>
      </header>

      <div className="widget-body col" style={{ gap: 8 }}>
        {offline && (
          <div className="bar y" role="status">当前离线，只读展示</div>
        )}
        {feedback && (
          <div className="bar b" role="status">{feedback}</div>
        )}
        {card ? (
          <div className={`fcard ${TONE_CLASSES[card.tone]}`} style={{ flex: 1 }}>
            <div className="col" style={{ gap: 6 }}>
              <CardErrorBoundary title={card.title} onRecover={() => void loadCards()}>
                <WidgetCardBody
                  card={card}
                  feeds={feeds}
                  request={request}
                  online={online}
                  onCardUpdated={() => {
                    void loadCards();
                    triggerCardsRefresh();
                  }}
                  onFeedback={(text) => setFeedback(text)}
                />
              </CardErrorBoundary>
            </div>
          </div>
        ) : loaded ? (
          <div className="card col" style={{ gap: 8 }}>
            <div className="mut">未找到该卡片，或已被删除。</div>
            <button type="button" className="btn sm" onClick={() => void reattach()}>↩ 返回主窗</button>
          </div>
        ) : (
          <div className="mut">正在加载卡片…</div>
        )}
      </div>
    </div>
  );
}
