import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import {
  cardListResponseSchema,
  cardTemplateListResponseSchema,
  resolveCardSize,
  type CardBlock,
  type CardBlockType,
  type CardButton,
  type CardDensity,
  type CardFloat,
  type CardItem,
  type CardPage,
  type CardTemplateItem,
  type CardTone,
} from '@selfhub/shared';
import {
  CARD_DENSITIES,
  CARD_DENSITY_LABELS,
  CARD_HEIGHTS,
  CARD_HEIGHT_LABELS,
  CARD_SIZE_LABELS,
  CARD_WIDTHS,
  CARD_WIDTH_LABELS,
  composeCardSize,
  parseCardSize,
  type CardHeight,
  type CardWidth,
} from './layout-prefs';
import {
  buildSampleBlock,
  CARD_TARGET_PAGES,
  CardErrorBoundary,
  TONE_CLASSES,
  useCardLiveFeeds,
  WIDGET_BLOCK_META,
  WidgetCardBody,
} from './card-engine';
import { CARD_FLOAT_SCOPES, triggerCardsRefresh } from './float-dock';
import { confirmAction, isOnline } from './platform';
import { jsonPost, useOnline, type ApiRequest } from './task-page';

type BuiltinTemplate = {
  id: string;
  name: string;
  tone: CardTone;
  w2: boolean;
  blocks: CardBlockType[];
  desc: string;
};

const BUILTIN_TEMPLATES: BuiltinTemplate[] = [
  {
    id: 'BUILTIN_SPRINT',
    name: '项目冲刺双拼模板',
    tone: 'b',
    w2: true,
    blocks: ['countdown', 'progress', 'query_list', 'button_group'],
    desc: '倒计时 + 进度条 + 高优任务实时列表 + 多按钮操作栏',
  },
  {
    id: 'BUILTIN_OPS',
    name: '本机运维与监控模板',
    tone: 'g',
    w2: false,
    blocks: ['query_list', 'action_output', 'button_group'],
    desc: '实时绑定服务健康 + 按需刷新简报/探测 + 快捷按钮组',
  },
  {
    id: 'BUILTIN_HABIT',
    name: '习惯与计数模板',
    tone: 'g',
    w2: false,
    blocks: ['counter', 'checklist'],
    desc: '每日次数 +1 与子项打勾，自动记录事件',
  },
  {
    id: 'BUILTIN_BUDGET',
    name: '主题摘要表模板',
    tone: 'y',
    w2: false,
    blocks: ['metric', 'kv_table'],
    desc: '汇总指标 + 多行键值对明细',
  },
];

function ButtonGroupEditor({
  card,
  online,
  busy,
  onSaveButtons,
}: {
  card: CardItem;
  online: boolean;
  busy: boolean;
  onSaveButtons: (nextBlocks: CardBlock[]) => Promise<void>;
}) {
  const grpIdx = card.blocks.findIndex((b) => b.type === 'button_group');
  const existing = grpIdx >= 0 && card.blocks[grpIdx]?.type === 'button_group'
    ? card.blocks[grpIdx].buttons
    : [];
  const [buttons, setButtons] = useState<CardButton[]>(existing);

  useEffect(() => {
    const idx = card.blocks.findIndex((b) => b.type === 'button_group');
    const next = idx >= 0 && card.blocks[idx]?.type === 'button_group' ? card.blocks[idx].buttons : [];
    setButtons(next);
  }, [card.blocks]);

  function addBtn() {
    if (buttons.length >= 4) return;
    setButtons([...buttons, { kind: 'action', label: '＋ 记一条待办', action: 'task.create', arg: '跟进事项' }]);
  }

  function updateBtn(idx: number, patch: Partial<CardButton> & { kind?: CardButton['kind'] }) {
    setButtons((current) => current.map((btn, i) => {
      if (i !== idx) return btn;
      const nextKind = patch.kind ?? btn.kind;
      if (nextKind === 'nav') {
        const navBtn = btn.kind === 'nav' ? btn : undefined;
        return {
          kind: 'nav',
          label: (patch.label ?? btn.label) || '跳页',
          target: (patch as { target?: CardButton & { kind: 'nav' } extends never ? never : 'home' }).target ?? navBtn?.target ?? 'tasks',
          ...((patch as { url?: string }).url ?? navBtn?.url ? { url: (patch as { url?: string }).url ?? navBtn?.url } : {}),
        };
      }
      if (nextKind === 'ai') {
        const aiBtn = btn.kind === 'ai' ? btn : undefined;
        return {
          kind: 'ai',
          label: (patch.label ?? btn.label) || '问 AI',
          prompt: (patch as { prompt?: string }).prompt ?? aiBtn?.prompt ?? '帮我总结一下当前进度',
        };
      }
      const actBtn = btn.kind === 'action' ? btn : undefined;
      return {
        kind: 'action',
        label: (patch.label ?? btn.label) || '执行动作',
        action: (patch as { action?: 'task.create' | 'service.probe' | 'connector.sync' | 'workspace.exec' }).action ?? actBtn?.action ?? 'task.create',
        ...((patch as { arg?: string }).arg ?? actBtn?.arg ? { arg: (patch as { arg?: string }).arg ?? actBtn?.arg } : {}),
      };
    }));
  }

  function removeBtn(idx: number) {
    setButtons((current) => current.filter((_, i) => i !== idx));
  }

  async function save() {
    const clean = buttons.filter((b) => b.label.trim().length > 0);
    let nextBlocks: CardBlock[];
    if (clean.length === 0) {
      nextBlocks = card.blocks.filter((_, idx) => idx !== grpIdx);
      if (nextBlocks.length === 0) {
        nextBlocks = [{ type: 'markdown', text: card.title }];
      }
    } else if (grpIdx >= 0) {
      nextBlocks = card.blocks.map((b, idx) => idx === grpIdx ? { type: 'button_group', buttons: clean } : b);
    } else {
      nextBlocks = [...card.blocks, { type: 'button_group', buttons: clean }];
    }
    await onSaveButtons(nextBlocks);
  }

  return (
    <div className="card col" style={{ marginTop: 8, padding: 10, background: 'var(--panel3)', gap: 8 }}>
      <div className="row">
        <strong style={{ fontSize: 12.5 }}>按钮组配置（最多 4 个，仅白名单安全动作）</strong>
        <span className="sp" />
        {buttons.length < 4 && (
          <button type="button" className="btn xs" disabled={!online || busy} onClick={addBtn}>＋ 加按钮</button>
        )}
      </div>
      {buttons.length === 0 && <div className="mut" style={{ fontSize: 12 }}>暂无按钮，点「＋ 加按钮」添加。</div>}
      {buttons.map((b, i) => (
        <div key={i} className="row w" style={{ gap: 6, paddingTop: 6, borderTop: '1px dashed var(--line)' }}>
          <select
            aria-label={`按钮 ${i + 1} 类型`}
            style={{ width: 'auto', padding: '3px 6px', fontSize: 12 }}
            value={b.kind}
            disabled={busy}
            onChange={(e) => updateBtn(i, { kind: e.target.value as CardButton['kind'] })}
          >
            <option value="nav">站内跳页</option>
            <option value="ai">一键问 AI</option>
            <option value="action">调 Selfhub 动作</option>
          </select>
          <input
            aria-label={`按钮 ${i + 1} 文字`}
            style={{ width: 110, padding: '3px 6px', fontSize: 12 }}
            value={b.label}
            maxLength={32}
            placeholder="按钮文字"
            onChange={(e) => updateBtn(i, { label: e.target.value })}
          />
          {b.kind === 'nav' && (
            <select
              aria-label={`按钮 ${i + 1} 目标页面`}
              style={{ width: 'auto', padding: '3px 6px', fontSize: 12 }}
              value={b.target}
              onChange={(e) => updateBtn(i, { target: e.target.value } as Partial<CardButton>)}
            >
              {CARD_TARGET_PAGES.concat([['ai' as CardPage, 'AI 面板'], ['cards' as CardPage, '卡片管理']]).map(([key, label]) => (
                <option key={key} value={key}>{label}</option>
              ))}
            </select>
          )}
          {b.kind === 'ai' && (
            <input
              aria-label={`按钮 ${i + 1} AI 指令`}
              className="sp"
              style={{ minWidth: 140, padding: '3px 6px', fontSize: 12 }}
              value={b.prompt}
              maxLength={500}
              placeholder="发送给 AI 的指令"
              onChange={(e) => updateBtn(i, { prompt: e.target.value })}
            />
          )}
          {b.kind === 'action' && (
            <>
              <select
                aria-label={`按钮 ${i + 1} 动作`}
                style={{ width: 'auto', padding: '3px 6px', fontSize: 12 }}
                value={b.action}
                onChange={(e) => updateBtn(i, { action: e.target.value } as Partial<CardButton>)}
              >
                <option value="task.create">task.create（新建待办）</option>
                <option value="service.probe">service.probe（探测服务）</option>
                <option value="connector.sync">connector.sync（同步 GitHub）</option>
                <option value="workspace.exec">workspace.exec（只读 Git）</option>
              </select>
              <input
                aria-label={`按钮 ${i + 1} 参数`}
                className="sp"
                style={{ minWidth: 110, padding: '3px 6px', fontSize: 12 }}
                value={b.arg ?? ''}
                maxLength={200}
                placeholder="参数（待办标题/服务名）"
                onChange={(e) => updateBtn(i, { arg: e.target.value })}
              />
            </>
          )}
          <button type="button" className="btn d xs" onClick={() => removeBtn(i)}>删</button>
        </div>
      ))}
      <div className="row">
        <button type="button" className="btn sm" disabled={!online || busy} onClick={() => void save()}>保存按钮配置</button>
      </div>
    </div>
  );
}

export function CardsPage({ request, offline = false }: { request: ApiRequest; offline?: boolean }) {
  const networkOnline = useOnline();
  const online = networkOnline && !offline;

  const [tab, setTab] = useState<'library' | 'templates'>('library');
  const [cards, setCards] = useState<CardItem[]>([]);
  const [templates, setTemplates] = useState<CardTemplateItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<{ text: string; seq?: string; activityLink?: boolean }>();

  const [editBtnsId, setEditBtnsId] = useState<string>();
  const [brokenIds, setBrokenIds] = useState<Record<string, boolean>>({});
  const cardQueueRef = useRef<Map<string, Promise<void>>>(new Map());
  const cardVersionsRef = useRef<Map<string, number>>(new Map());
  const cardsMapRef = useRef<Map<string, CardItem>>(new Map());

  const [tplName, setTplName] = useState('');
  const [tplDesc, setTplDesc] = useState('');
  const [tplTone, setTplTone] = useState<CardTone>('b');
  const [tplW2, setTplW2] = useState(false);
  const [tplBlocks, setTplBlocks] = useState<CardBlockType[]>(['countdown', 'progress']);

  const loadAll = useCallback(async (signal?: AbortSignal) => {
    if (!online) return;
    const [cardsRes, tplsRes] = await Promise.all([
      request('/api/cards', { signal }),
      request('/api/card-templates', { signal }),
    ]);
    if (signal?.aborted) return;
    if (cardsRes.ok) {
      const nextCards = cardListResponseSchema.parse(await cardsRes.json()).data.cards;
      for (const c of nextCards) {
        cardVersionsRef.current.set(c.id, c.version);
        cardsMapRef.current.set(c.id, c);
      }
      setCards(nextCards);
    }
    if (tplsRes.ok) setTemplates(cardTemplateListResponseSchema.parse(await tplsRes.json()).data.templates);
  }, [online, request]);

  useEffect(() => {
    const controller = new AbortController();
    void loadAll(controller.signal).catch(() => {
      if (!controller.signal.aborted) setError('卡片与模板读取失败。');
    });
    const onRefresh = (ev: Event) => {
      const updated = (ev as CustomEvent<CardItem | undefined>).detail;
      if (updated) {
        cardVersionsRef.current.set(updated.id, updated.version);
        cardsMapRef.current.set(updated.id, updated);
        setCards((cur) => cur.map((c) => c.id === updated.id ? updated : c));
        return;
      }
      void loadAll();
    };
    globalThis.addEventListener('selfhub:cards-refresh', onRefresh);
    return () => {
      controller.abort();
      globalThis.removeEventListener('selfhub:cards-refresh', onRefresh);
    };
  }, [loadAll]);

  const feeds = useCardLiveFeeds(cards, request, online);

  async function callAction(name: string, body: unknown, successMsg: string) {
    if (!online || !isOnline() || busy) return undefined;
    setBusy(true);
    setError('');
    setNotice(undefined);
    try {
      const res = await request('/api/actions/' + name, jsonPost(body));
      const payload = await res.json() as {
        ok?: boolean;
        data?: { id?: string; seq?: string; status?: string };
        error?: { message?: string };
      };
      if (!res.ok || !payload.ok) {
        throw new Error(payload.error?.message ?? '操作失败');
      }
      await loadAll();
      triggerCardsRefresh();
      if (res.status === 202) {
        setNotice({ text: '删除申请已提交，请在活动日志审批。', activityLink: true });
      } else {
        setNotice({ text: successMsg, seq: payload.data?.seq });
      }
      return payload.data;
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败，请稍后重试。');
      return undefined;
    } finally {
      setBusy(false);
    }
  }

  async function undoSeq(seq: string) {
    if (!online || !isOnline() || busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await request('/api/events/' + seq + '/undo', jsonPost());
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: { message?: string } };
        throw new Error(body.error?.message ?? '撤销失败');
      }
      setNotice({ text: '已撤销刚才的操作。' });
      await loadAll();
      triggerCardsRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '撤销失败');
    } finally {
      setBusy(false);
    }
  }

  function updateCardOptimistic(
    card: CardItem,
    buildPatch: (latest: CardItem) => Partial<Pick<CardItem, 'pages' | 'float' | 'tone' | 'size' | 'density' | 'blocks'>>,
    successMsg: string,
  ) {
    if (!online || !isOnline()) return;
    setError('');
    const latest = cardsMapRef.current.get(card.id) ?? card;
    const patch = buildPatch(latest);
    const optimistic: CardItem = {
      ...latest,
      ...patch,
      ...(patch.size !== undefined ? { w2: patch.size.startsWith('2x') || patch.size.startsWith('4x') } : {}),
    };
    cardsMapRef.current.set(card.id, optimistic);
    setCards((cur) => cur.map((c) => c.id === card.id ? optimistic : c));
    triggerCardsRefresh(optimistic);

    const prev = cardQueueRef.current.get(card.id) ?? Promise.resolve();
    const task = prev.then(async () => {
      const baseVersion = cardVersionsRef.current.get(card.id) ?? latest.version;
      const res = await request('/api/actions/card.update', jsonPost({
        id: card.id,
        base_version: baseVersion,
        ...patch,
      }));
      const payload = await res.json().catch(() => ({})) as {
        ok?: boolean;
        data?: { version?: number; seq?: string };
        error?: { message?: string };
      };
      if (!res.ok || !payload.ok) {
        throw new Error(payload.error?.message ?? '操作失败');
      }
      if (typeof payload.data?.version === 'number') {
        cardVersionsRef.current.set(card.id, payload.data.version);
        const curLatest = cardsMapRef.current.get(card.id);
        if (curLatest) cardsMapRef.current.set(card.id, { ...curLatest, version: payload.data.version });
        setCards((cur) => cur.map((c) => c.id === card.id ? { ...c, version: payload.data!.version! } : c));
      }
      setNotice({ text: successMsg, seq: payload.data?.seq });
    }).catch((err: unknown) => {
      setError(err instanceof Error ? err.message : '操作失败，请稍后重试。');
      void loadAll();
    });
    cardQueueRef.current.set(card.id, task);
  }

  function toggleCardPage(card: CardItem, pageKey: CardPage) {
    updateCardOptimistic(
      card,
      (latest) => ({
        pages: latest.pages.includes(pageKey)
          ? latest.pages.filter((p) => p !== pageKey)
          : [...latest.pages, pageKey],
      }),
      `已更新「${card.title}」投放页面`,
    );
  }

  async function deleteCard(card: CardItem) {
    if (!confirmAction(`删除卡片「${card.title}」？可在活动日志或此处撤销。`)) return;
    await callAction('card.delete', { id: card.id, base_version: card.version }, `已删除卡片「${card.title}」`);
  }

  async function saveNewTemplate(e: FormEvent) {
    e.preventDefault();
    if (!tplName.trim() || tplBlocks.length === 0) {
      setError('请填写模板名称并至少选择 1 个积木。');
      return;
    }
    const created = await callAction('card_template.create', {
      name: tplName.trim(),
      tone: tplTone,
      w2: tplW2,
      blocks: tplBlocks,
      desc: tplDesc.trim() || '自定义积木组合模板',
    }, `已保存模板「${tplName.trim()}」`);
    if (created) {
      setTplName('');
      setTplDesc('');
    }
  }

  async function instantiateTemplate(tpl: { name: string; tone: CardTone; w2: boolean; blocks: CardBlockType[] }) {
    const created = await callAction('card.create', {
      title: `${tpl.name} · 新卡片`,
      tone: tpl.tone,
      w2: tpl.w2,
      pages: ['home'],
      float: 'none',
      tpl: tpl.name,
      blocks: tpl.blocks.map((b) => buildSampleBlock(b)),
    }, `已按「${tpl.name}」创建卡片并投放到首页`);
    if (created) setTab('library');
  }

  return (
    <section className="workspace-page col">
      <div className="card col" style={{ gap: 10 }}>
        <div className="row w">
          <h2 style={{ margin: 0, fontSize: 16 }} className="sp">卡片管理 · 声明式卡片与模板工坊</h2>
          <div className="seg" role="tablist" aria-label="卡片管理标签">
            <button type="button" role="tab" aria-selected={tab === 'library'} className={tab === 'library' ? 'on' : ''}
              onClick={() => setTab('library')}>我的卡片库（{cards.length}）</button>
            <button type="button" role="tab" aria-selected={tab === 'templates'} className={tab === 'templates' ? 'on' : ''}
              onClick={() => setTab('templates')}>🧩 积木与模板工坊（{templates.length + BUILTIN_TEMPLATES.length}）</button>
          </div>
          <Link
            to="/ai"
            state={{ startNewThread: true, prefillPrompt: '请帮我创建一张声明式卡片：' }}
            className="btn ghost sm"
            style={{ textDecoration: 'none' }}
          >
            ✨ 去 AI 对话生成卡片 →
          </Link>
        </div>
        <p className="mut" style={{ margin: 0, fontSize: 13 }}>
          卡片以受 Zod 校验的声明式 JSON 存储（<code>item.type='card'</code>），走统一动作入口并记录事件与支持撤销。想用自然语言制卡时，直接开一个 AI 会话描述需求即可。
        </p>
      </div>

      {!online && <p className="bar y" role="status">离线只读模式下不可创建或修改卡片。</p>}
      {error && <p className="bar r" role="alert">{error}</p>}
      {notice && (
        <div className="bar b" role="status">
          <span className="sp">{notice.text}</span>
          {notice.activityLink && <Link to="/activity">打开活动日志 →</Link>}
          {notice.seq && (
            <button type="button" className="btn sm" disabled={!online || busy} onClick={() => void undoSeq(notice.seq!)}>
              撤销
            </button>
          )}
        </div>
      )}

      {tab === 'library' && (
        cards.length === 0 ? (
          <div className="card col" style={{ alignItems: 'flex-start' }}>
            <div className="mut">还没有自定义卡片。你可以开一个 AI 会话让 AI 帮你生成，或从「🧩 积木与模板工坊」一键实例化。</div>
            <div className="row">
              <button type="button" className="btn sm" onClick={() => setTab('templates')}>去模板工坊建一张 →</button>
              <Link
                to="/ai"
                state={{ startNewThread: true, prefillPrompt: '请帮我创建一张声明式卡片：' }}
                className="btn ghost sm"
                style={{ textDecoration: 'none' }}
              >
                ✨ 去 AI 对话生成卡片 →
              </Link>
            </div>
          </div>
        ) : (
          <div className="cards-lib-grid">
            {cards.map((card) => {
              const isBroken = Boolean(brokenIds[card.id]);
              const cardSize = resolveCardSize(card);
              const { w, h } = parseCardSize(cardSize);
              return (
                <div key={card.id} className={`t static ${TONE_CLASSES[card.tone]}`}>
                  <CardErrorBoundary
                    key={isBroken ? 'broken' : 'ok'}
                    title={card.title}
                    onRecover={() => setBrokenIds((cur) => ({ ...cur, [card.id]: false }))}
                  >
                    <WidgetCardBody
                      card={card}
                      feeds={feeds}
                      request={request}
                      online={online}
                      simulateBroken={isBroken}
                      onCardUpdated={() => void loadAll()}
                      onFeedback={(text, isErr) => isErr ? setError(text) : setNotice({ text })}
                    />
                  </CardErrorBoundary>

                  <div className="wblock" style={{ marginTop: 'auto' }}>
                    <div className="row w" style={{ gap: 5 }}>
                      <span className="mut" style={{ fontSize: 12 }}>内嵌页面：</span>
                      {CARD_TARGET_PAGES.map(([pageKey, label]) => (
                        <button
                          type="button"
                          key={pageKey}
                          className={`pill-tag${card.pages.includes(pageKey) ? ' on' : ''}`}
                          disabled={!online}
                          onClick={() => toggleCardPage(card, pageKey)}
                        >
                          {label}
                        </button>
                      ))}
                      <span className="bd info" style={{ marginLeft: 'auto' }}>{CARD_SIZE_LABELS[cardSize]}</span>
                    </div>
                    <div className="row w" style={{ gap: 5, marginTop: 4 }}>
                      <span className="mut" style={{ fontSize: 12 }}>悬浮与外观：</span>
                      <select
                        aria-label={`选择 ${card.title} 悬浮方式`}
                        style={{ width: 'auto', padding: '2px 8px', fontSize: 12 }}
                        value={card.float}
                        disabled={!online}
                        onChange={(e) => {
                          const float = e.target.value as CardFloat;
                          updateCardOptimistic(card, () => ({ float }), `已更新「${card.title}」悬浮设置`);
                        }}
                      >
                        {CARD_FLOAT_SCOPES.map(([scopeKey, label]) => (
                          <option key={scopeKey} value={scopeKey}>{label}</option>
                        ))}
                      </select>
                      <select
                        aria-label={`选择 ${card.title} 色调`}
                        style={{ width: 'auto', padding: '2px 8px', fontSize: 12 }}
                        value={card.tone}
                        disabled={!online}
                        onChange={(e) => {
                          const tone = e.target.value as CardTone;
                          updateCardOptimistic(card, () => ({ tone }), `已更新「${card.title}」色调`);
                        }}
                      >
                        <option value="b">冷蓝</option>
                        <option value="g">健康绿</option>
                        <option value="y">提醒黄</option>
                        <option value="r">告警红</option>
                      </select>
                      <select
                        aria-label={`选择 ${card.title} 宽度`}
                        style={{ width: 'auto', padding: '2px 8px', fontSize: 12 }}
                        value={w}
                        disabled={!online}
                        onChange={(e) => {
                          const nextW = e.target.value as CardWidth;
                          updateCardOptimistic(card, (latest) => ({
                            size: composeCardSize(nextW, parseCardSize(resolveCardSize(latest)).h),
                          }), `已更新「${card.title}」宽度`);
                        }}
                      >
                        {CARD_WIDTHS.map((widthOpt) => (
                          <option key={widthOpt} value={widthOpt}>{CARD_WIDTH_LABELS[widthOpt]}</option>
                        ))}
                      </select>
                      <select
                        aria-label={`选择 ${card.title} 高度`}
                        style={{ width: 'auto', padding: '2px 8px', fontSize: 12 }}
                        value={h}
                        disabled={!online}
                        onChange={(e) => {
                          const nextH = e.target.value as CardHeight;
                          updateCardOptimistic(card, (latest) => ({
                            size: composeCardSize(parseCardSize(resolveCardSize(latest)).w, nextH),
                          }), `已更新「${card.title}」高度`);
                        }}
                      >
                        {CARD_HEIGHTS.map((heightOpt) => (
                          <option key={heightOpt} value={heightOpt}>{CARD_HEIGHT_LABELS[heightOpt]}</option>
                        ))}
                      </select>
                      <select
                        aria-label={`选择 ${card.title} 紧凑度`}
                        style={{ width: 'auto', padding: '2px 8px', fontSize: 12 }}
                        value={card.density}
                        disabled={!online}
                        onChange={(e) => {
                          const density = e.target.value as CardDensity;
                          updateCardOptimistic(card, () => ({ density }), `已更新「${card.title}」紧凑度`);
                        }}
                      >
                        {CARD_DENSITIES.map((d) => (
                          <option key={d} value={d}>{CARD_DENSITY_LABELS[d]}</option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="btn ghost xs"
                        disabled={!online || busy}
                        onClick={() => setEditBtnsId(editBtnsId === card.id ? undefined : card.id)}
                      >
                        🔘 配置按钮
                      </button>
                      <Link
                        to="/ai"
                        state={{ startNewThread: true, prefillPrompt: `请修改卡片「${card.title}」（id=${card.id}，base_version=${card.version}）：` }}
                        className="btn ghost xs"
                        style={{ textDecoration: 'none' }}
                      >
                        ✨ AI 调整
                      </Link>
                      <button
                        type="button"
                        className="btn ghost xs"
                        onClick={() => setBrokenIds((cur) => ({ ...cur, [card.id]: !cur[card.id] }))}
                      >
                        {isBroken ? '恢复正常' : '演示异常隔离'}
                      </button>
                      <button
                        type="button"
                        className="btn d xs"
                        style={{ marginLeft: 'auto' }}
                        disabled={!online || busy}
                        onClick={() => void deleteCard(card)}
                      >
                        删除
                      </button>
                    </div>

                    {editBtnsId === card.id && (
                      <ButtonGroupEditor
                        card={card}
                        online={online}
                        busy={busy}
                        onSaveButtons={async (nextBlocks) => {
                          await callAction('card.update', { id: card.id, base_version: card.version, blocks: nextBlocks }, `已保存「${card.title}」按钮组`);
                          setEditBtnsId(undefined);
                        }}
                      />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )
      )}

      {tab === 'templates' && (
        <div className="g2">
          <form className="card col" onSubmit={(e) => void saveNewTemplate(e)}>
            <h3>1. 创建新卡片模板（自由拼装积木）</h3>
            <label className="f">
              模板名称
              <input placeholder="例如：每周学习冲刺模板" value={tplName} onChange={(e) => setTplName(e.target.value)} maxLength={80} required />
            </label>
            <label className="f">
              模板说明（选填）
              <input placeholder="简述模板用途" value={tplDesc} onChange={(e) => setTplDesc(e.target.value)} maxLength={240} />
            </label>
            <div className="row w">
              <label className="f" style={{ flex: 1 }}>
                默认色调
                <select value={tplTone} onChange={(e) => setTplTone(e.target.value as CardTone)}>
                  <option value="b">冷蓝</option>
                  <option value="g">健康绿</option>
                  <option value="y">提醒黄</option>
                  <option value="r">告警红</option>
                </select>
              </label>
              <label className="f" style={{ flex: 1 }}>
                默认宽度
                <select value={tplW2 ? '2' : '1'} onChange={(e) => setTplW2(e.target.value === '2')}>
                  <option value="1">标准宽（1 格）</option>
                  <option value="2">双倍宽（2 格）</option>
                </select>
              </label>
            </div>
            <div className="mut" style={{ fontSize: 12 }}>点击选择要拼入模板的积木原件（可多选组合，已选 {tplBlocks.length} 块）：</div>
            <div className="palette">
              {WIDGET_BLOCK_META.map((b) => {
                const selected = tplBlocks.includes(b.type);
                return (
                  <button
                    type="button"
                    key={b.type}
                    className={`pbrick${selected ? ' on' : ''}`}
                    onClick={() => setTplBlocks((cur) => cur.includes(b.type) ? cur.filter((x) => x !== b.type) : [...cur, b.type])}
                  >
                    <strong>{b.name}</strong>
                    <small className="mut">{b.desc}</small>
                  </button>
                );
              })}
            </div>
            <button type="submit" className="btn" disabled={!online || busy}>＋ 保存为可复用模板</button>
          </form>

          <div className="card col">
            <h3>2. 现有模板库（点击直接实例化卡片）</h3>
            {templates.map((t) => (
              <div key={t.id} className="card col" style={{ padding: 12, background: 'var(--panel2)', gap: 6 }}>
                <div className="row w">
                  <strong className="sp">{t.name}</strong>
                  <span className="bd ok">自定义模板</span>
                  <span className="bd">{t.w2 ? '2×1' : '1×1'}</span>
                  <span className="bd info">{t.blocks.length} 个积木</span>
                </div>
                {t.desc && <div className="mut" style={{ fontSize: 12 }}>{t.desc}</div>}
                <div className="row w">
                  {t.blocks.map((b, i) => (
                    <span className="bd" key={i}>{WIDGET_BLOCK_META.find((m) => m.type === b)?.name ?? b}</span>
                  ))}
                </div>
                <div className="row">
                  <button type="button" className="btn sm" disabled={!online || busy} onClick={() => void instantiateTemplate(t)}>
                    从此模板建一张卡片
                  </button>
                  <button
                    type="button"
                    className="btn d sm"
                    style={{ marginLeft: 'auto' }}
                    disabled={!online || busy}
                    onClick={() => {
                      if (confirmAction(`删除模板「${t.name}」？`)) {
                        void callAction('card_template.delete', { id: t.id, base_version: t.version }, `已删除模板「${t.name}」`);
                      }
                    }}
                  >
                    删除模板
                  </button>
                </div>
              </div>
            ))}
            {BUILTIN_TEMPLATES.map((t) => (
              <div key={t.id} className="card col" style={{ padding: 12, background: 'var(--panel2)', gap: 6 }}>
                <div className="row w">
                  <strong className="sp">{t.name}</strong>
                  <span className="bd">内置预设</span>
                  <span className="bd">{t.w2 ? '2×1' : '1×1'}</span>
                  <span className="bd info">{t.blocks.length} 个积木</span>
                </div>
                <div className="mut" style={{ fontSize: 12 }}>{t.desc}</div>
                <div className="row w">
                  {t.blocks.map((b, i) => (
                    <span className="bd" key={i}>{WIDGET_BLOCK_META.find((m) => m.type === b)?.name ?? b}</span>
                  ))}
                </div>
                <div className="row">
                  <button type="button" className="btn sm" disabled={!online || busy} onClick={() => void instantiateTemplate(t)}>
                    从此模板建一张卡片
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
