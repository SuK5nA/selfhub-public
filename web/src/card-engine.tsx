import { Component, useCallback, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import {
  approvalListSchema,
  auditResponseSchema,
  budgetSummarySchema,
  cardListResponseSchema,
  githubIssueListResponseSchema,
  noteListResponseSchema,
  resolveCardSize,
  serviceListDataSchema,
  serviceProbeResultSchema,
  taskListResponseSchema,
  type CardBlock,
  type CardBlockType,
  type CardDensity,
  type CardItem,
  type CardPage,
  type CardQuerySource,
  type CardSize,
  type CardTone,
} from '@selfhub/shared';
import { triggerShellStatusRefresh } from './app';
import { triggerCardsRefresh } from './float-dock';
import { Icon } from './icons';
import {
  CARD_DENSITY_LABELS,
  CARD_HEIGHT_LABELS,
  CARD_WIDTH_LABELS,
  cardGridClasses,
  composeCardSize,
  nextCardDensity,
  nextCardHeight,
  nextCardWidth,
  parseCardSize,
  readPageCardsOrder,
  savePageCardsOrder,
  sortCardsByOrder,
  useGlobalLayoutEdit,
  useLongPress,
  type PageSectionPref,
} from './layout-prefs';
import { desktopWorkspace } from './platform';
import { jsonPost, type ApiRequest } from './task-page';

export const WIDGET_BLOCK_META: Array<{ type: CardBlockType; name: string; desc: string }> = [
  { type: 'countdown', name: '倒计时 / 正计时', desc: '目标日期、剩余天数与进度条' },
  { type: 'metric', name: '数值指标', desc: '醒目数字 + 单位 + 副标题' },
  { type: 'progress', name: '目标进度条', desc: '当前值 / 目标值 + 百分比' },
  { type: 'counter', name: '快捷计数器', desc: '卡片上直接点 +1 / -1 打卡' },
  { type: 'checklist', name: '打卡清单', desc: '卡片内轻量待办与习惯勾选' },
  { type: 'query_list', name: '实时模块输出', desc: '零费用直连任务/服务/预算/审计/Issue' },
  { type: 'action_output', name: '按需动作输出', desc: '点刷新执行探测/Git只读/AI简报' },
  { type: 'kv_table', name: '键值摘要表', desc: '多行结构化参数或预算明细' },
  { type: 'button_group', name: '可配多按钮组', desc: '1–4 个按钮（跳转 / 问 AI / 调动作）' },
  { type: 'markdown', name: '置顶便签 / 链接', desc: '固定备忘文本或常用链接' },
];

export const CARD_TARGET_PAGES: Array<[CardPage, string]> = [
  ['home', '首页'],
  ['tasks', '任务页'],
  ['notes', '笔记页'],
  ['ws', '工作区'],
  ['services', '服务页'],
  ['activity', '活动日志'],
];

export const NAV_TARGET_ROUTES: Record<string, string> = {
  home: '/',
  tasks: '/tasks',
  notes: '/notes',
  ws: '/workspaces',
  services: '/services',
  activity: '/activity',
  ai: '/ai',
  cards: '/cards',
  devices: '/devices',
  connectors: '/connectors',
  sync: '/sync',
};

export const TONE_CLASSES: Record<CardTone, string> = {
  b: '',
  y: 'y',
  g: 'g',
  r: 'r',
};

export function buildSampleBlock(type: CardBlockType): CardBlock {
  const today = new Date().toISOString().slice(0, 10);
  const nextWeek = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  switch (type) {
    case 'countdown':
      return { type: 'countdown', label: '目标倒计时', target: nextWeek, start: today };
    case 'metric':
      return { type: 'metric', label: '核心指标', val: '88', unit: '%', sub: '实时示例数值' };
    case 'progress':
      return { type: 'progress', label: '进度目标', current: 2, target: 5, unit: '项' };
    case 'counter':
      return { type: 'counter', label: '打卡计数', val: 1, goal: 5, unit: '次' };
    case 'checklist':
      return { type: 'checklist', items: [{ text: '子任务 A', done: false }, { text: '子任务 B', done: true }] };
    case 'query_list':
      return { type: 'query_list', source: 'tasks_todo', limit: 3, label: '未完成待办（实时绑定）' };
    case 'action_output':
      return { type: 'action_output', action: 'ai.brief', lastAt: '未刷新', output: '点击右侧「↻ 刷新」拉取实时简报' };
    case 'kv_table':
      return { type: 'kv_table', rows: [{ key: '阶段', value: '进行中' }, { key: '负责人', value: 'self' }] };
    case 'button_group':
      return {
        type: 'button_group',
        buttons: [
          { kind: 'ai', label: '✨ AI 总结', style: 'primary', prompt: '请帮我总结一下今天的任务与活动进度' },
          { kind: 'action', label: '＋ 记一条待办', action: 'task.create', arg: '跟进卡片事项' },
          { kind: 'nav', label: '去任务页', target: 'tasks' },
        ],
      };
    case 'markdown':
      return { type: 'markdown', text: '可在「卡片管理」中调整此便签内容或投放页面。' };
  }
}

export type LiveFeedMap = Partial<Record<CardQuerySource, string[]>>;

export function useCardLiveFeeds(
  cards: readonly CardItem[],
  request: ApiRequest,
  online: boolean,
): LiveFeedMap {
  const [feeds, setFeeds] = useState<LiveFeedMap>({});
  const needed = new Set<CardQuerySource>();
  for (const card of cards) {
    for (const block of card.blocks) {
      if (block.type === 'query_list') needed.add(block.source);
    }
  }
  const sourceKey = [...needed].sort().join(',');

  useEffect(() => {
    if (!online || !sourceKey) return;
    const sources = sourceKey.split(',') as CardQuerySource[];
    const controller = new AbortController();
    const { signal } = controller;

    async function load() {
      const next: LiveFeedMap = {};
      const needTasks = sources.includes('tasks_p1') || sources.includes('tasks_todo');
      const jobs: Array<Promise<void>> = [];

      if (needTasks) {
        jobs.push(
          request('/api/tasks', { signal })
            .then(async (r) => {
              if (!r.ok) return;
              const tasks = taskListResponseSchema.parse(await r.json()).data.tasks;
              next.tasks_todo = tasks.filter((t) => t.status !== 'done').map((t) => t.title + (t.due ? ' · ' + t.due : ''));
              next.tasks_p1 = tasks.filter((t) => t.status !== 'done' && t.priority === 1).map((t) => t.title + (t.due ? ' · ' + t.due : ''));
            })
            .catch(() => {}),
        );
      }
      if (sources.includes('notes_recent')) {
        jobs.push(
          request('/api/notes', { signal })
            .then(async (r) => {
              if (!r.ok) return;
              const notes = noteListResponseSchema.parse(await r.json()).data.notes;
              next.notes_recent = notes.filter((n) => !n.archived_at).map((n) => n.title);
            })
            .catch(() => {}),
        );
      }
      if (sources.includes('services_health')) {
        jobs.push(
          request('/api/actions/service.list', { ...jsonPost({}), signal })
            .then(async (r) => {
              if (!r.ok) return;
              const services = serviceListDataSchema.parse(((await r.json()) as { data: unknown }).data).services;
              next.services_health = services.map((s) => {
                const status = !s.last_checked_at ? '未探测' : s.last_error ? '异常' : '在线';
                return `${s.title} · ${status}${s.last_latency_ms !== null ? ` (${s.last_latency_ms} ms)` : ''}`;
              });
            })
            .catch(() => {}),
        );
      }
      if (sources.includes('budget_live')) {
        jobs.push(
          request('/api/budget', { signal })
            .then(async (r) => {
              if (!r.ok) return;
              const budget = budgetSummarySchema.parse(((await r.json()) as { data: unknown }).data);
              const label = budget.status === 'ok' ? '正常' : budget.status === 'warning' ? '预警' : '超限';
              next.budget_live = [
                `本月已用 $${budget.month_cost.toFixed(2)} / $${budget.monthly_limit}`,
                `今日已用 $${budget.today_cost.toFixed(4)}（${label}）`,
              ];
            })
            .catch(() => {}),
        );
      }
      if (sources.includes('github_issues')) {
        jobs.push(
          request('/api/connectors/issues', { signal })
            .then(async (r) => {
              if (!r.ok) return;
              const issues = githubIssueListResponseSchema.parse(await r.json()).data.issues;
              next.github_issues = issues.filter((i) => i.state === 'open').map((i) => `#${i.number} ${i.title}`);
            })
            .catch(() => {}),
        );
      }
      if (sources.includes('audit_ai')) {
        jobs.push(
          request('/api/activity?actor=ai', { signal })
            .then(async (r) => {
              if (!r.ok) return;
              const events = auditResponseSchema.parse(await r.json()).data.events;
              next.audit_ai = events.map((e) => `${e.kind} · ${e.title ?? e.subject_id}`);
            })
            .catch(() => {}),
        );
      }

      await Promise.allSettled(jobs);
      if (!signal.aborted) setFeeds(next);
    }

    void load();
    return () => controller.abort();
  }, [online, request, sourceKey]);

  return feeds;
}

function daysBetweenToday(targetStr: string) {
  const now = new Date();
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const parts = targetStr.split('-').map(Number);
  const targetUtc = Date.UTC(parts[0] ?? 2026, (parts[1] ?? 1) - 1, parts[2] ?? 1);
  return Math.ceil((targetUtc - todayUtc) / 86_400_000);
}

export class CardErrorBoundary extends Component<
  { title: string; onRecover?: () => void; children: ReactNode },
  { hasError: boolean; message: string }
> {
  override state = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, message: error.message || '积木渲染失败' };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Error isolated to this single card; other cards and page remain functional.
  }

  override render() {
    if (this.state.hasError) {
      return (
        <>
          <div className="k">
            <span>{this.props.title}</span>
            <span className="sp" />
            <span className="bd bad">已隔离</span>
          </div>
          <div className="card-err" role="alert">
            <strong>⚠ 卡片渲染异常（ErrorBoundary 已拦截）</strong>
            <span className="mut">该卡片内部积木解析失败（{this.state.message}），仅本卡降级显示，不影响页面其他功能。</span>
            {this.props.onRecover && (
              <div>
                <button
                  type="button"
                  className="btn ghost xs"
                  onClick={() => {
                    this.setState({ hasError: false, message: '' });
                    this.props.onRecover?.();
                  }}
                >
                  重试渲染
                </button>
              </div>
            )}
          </div>
        </>
      );
    }
    return this.props.children;
  }
}

function BrokenRenderProbe(): ReactNode {
  throw new Error('模拟积木渲染异常');
}

export function WidgetCardBody({
  card,
  feeds,
  request,
  online,
  simulateBroken = false,
  onCardUpdated,
  onFeedback,
}: {
  card: CardItem;
  feeds: LiveFeedMap;
  request: ApiRequest;
  online: boolean;
  simulateBroken?: boolean;
  onCardUpdated?: () => void;
  onFeedback?: (msg: string, isError?: boolean) => void;
}) {
  const navigate = useNavigate();
  const [busyKey, setBusyKey] = useState('');

  if (simulateBroken) {
    return <BrokenRenderProbe />;
  }

  async function updateBlocks(nextBlocks: CardBlock[], label: string) {
    if (!online || busyKey) return;
    setBusyKey(label);
    try {
      const response = await request('/api/actions/card.update', jsonPost({
        id: card.id,
        base_version: card.version,
        blocks: nextBlocks,
      }));
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: { message?: string } };
        onFeedback?.(body.error?.message ?? '更新卡片失败', true);
        return;
      }
      onFeedback?.(label);
      onCardUpdated?.();
    } catch {
      onFeedback?.('更新卡片失败，请稍后重试', true);
    } finally {
      setBusyKey('');
    }
  }

  async function refreshActionBlock(blockIdx: number) {
    const block = card.blocks[blockIdx];
    if (!block || block.type !== 'action_output' || !online || busyKey) return;
    setBusyKey('refresh-' + blockIdx);
    const nowTime = new Date().toTimeString().slice(0, 5);
    let outputText = '';
    try {
      if (block.action === 'workspace.exec') {
        const bridge = desktopWorkspace();
        if (!bridge?.exec) {
          outputText = '请在 Selfhub 桌面客户端中刷新本机只读命令';
        } else {
          const wsRes = await bridge.workspaces();
          const wsId = wsRes.ok ? wsRes.data.workspaces[0]?.id : undefined;
          if (!wsId) {
            outputText = '尚未登记本机工作区';
          } else {
            const cmd = (block.cmd && ['git status', 'git diff', 'git log', 'ls'].includes(block.cmd) ? block.cmd : 'git status') as 'git status' | 'git diff' | 'git log' | 'ls';
            const res = await bridge.exec({ workspace_id: wsId, command: cmd, argv: [] });
            outputText = res.ok
              ? `[${nowTime}] ${res.data.output.trim().slice(0, 400) || '(无输出)'}`
              : res.error.message;
          }
        }
      } else if (block.action === 'service.probe') {
        const listRes = await request('/api/actions/service.list', jsonPost({}));
        const services = listRes.ok ? serviceListDataSchema.parse(((await listRes.json()) as { data: unknown }).data).services : [];
        const target = (block.target_id && services.find((s) => s.id === block.target_id)) ?? services[0];
        if (!target) {
          outputText = '尚未登记可探测的服务';
        } else {
          const probeRes = await request('/api/actions/service.probe', jsonPost({ service_id: target.id }));
          const probeBody = await probeRes.json() as { ok?: boolean; data?: unknown; error?: { message?: string } };
          if (!probeRes.ok || !probeBody.ok) {
            outputText = `[${nowTime}] ${target.title} · ${probeBody.error?.message ?? '探测失败'}`;
          } else {
            const parsed = serviceProbeResultSchema.parse(probeBody.data);
            outputText = parsed.reachable
              ? `[${nowTime}] ${target.title} · HTTP ${parsed.http_status} · ${parsed.latency_ms} ms`
              : `[${nowTime}] ${target.title} · 异常（${parsed.error_code}）`;
          }
        }
      } else {
        const [tasksRes, approvalsRes] = await Promise.all([
          request('/api/tasks'),
          request('/api/approvals'),
        ]);
        const todoCount = tasksRes.ok ? taskListResponseSchema.parse(await tasksRes.json()).data.tasks.filter((t) => t.status !== 'done').length : 0;
        const apvCount = approvalsRes.ok ? approvalListSchema.parse(await approvalsRes.json()).data.length : 0;
        outputText = `[简报 ${nowTime}] 当前未完成待办 ${todoCount} 项，待处理审批 ${apvCount} 项。`;
      }
      const nextBlocks = card.blocks.map((item, idx) =>
        idx === blockIdx && item.type === 'action_output' ? { ...item, lastAt: nowTime, output: outputText } : item,
      );
      const saveRes = await request('/api/actions/card.update', jsonPost({
        id: card.id,
        base_version: card.version,
        blocks: nextBlocks,
      }));
      if (saveRes.ok) {
        onFeedback?.(`已执行 ${block.action} 并更新卡片`);
        onCardUpdated?.();
      } else {
        onFeedback?.('动作已执行，但保存输出失败', true);
      }
    } catch {
      onFeedback?.('按需刷新执行失败', true);
    } finally {
      setBusyKey('');
    }
  }

  async function execButton(blockIdx: number, btnIdx: number) {
    const block = card.blocks[blockIdx];
    if (!block || block.type !== 'button_group') return;
    const btn = block.buttons[btnIdx];
    if (!btn) return;
    if (btn.kind === 'nav') {
      if (btn.url && /^https?:\/\//i.test(btn.url)) {
        globalThis.open(btn.url, '_blank', 'noopener,noreferrer');
        return;
      }
      void navigate(NAV_TARGET_ROUTES[btn.target] ?? '/');
      return;
    }
    if (btn.kind === 'ai') {
      void navigate('/ai', { state: { prefillPrompt: btn.prompt } });
      return;
    }
    if (!online || busyKey) return;
    setBusyKey(`btn-${blockIdx}-${btnIdx}`);
    try {
      if (btn.action === 'task.create') {
        const res = await request('/api/actions/task.create', jsonPost({
          title: btn.arg?.trim() || '卡片快捷待办',
          due: null,
          priority: 2,
          project_id: null,
        }));
        if (!res.ok) throw new Error('新建待办失败');
        onFeedback?.(`已执行 task.create：${btn.arg?.trim() || '卡片快捷待办'}`);
        onCardUpdated?.();
      } else if (btn.action === 'connector.sync') {
        const res = await request('/api/connectors/sync', jsonPost());
        if (!res.ok) throw new Error('触发 GitHub 同步失败');
        onFeedback?.('已触发 GitHub 同步');
      } else if (btn.action === 'service.probe') {
        const listRes = await request('/api/actions/service.list', jsonPost({}));
        const services = listRes.ok ? serviceListDataSchema.parse(((await listRes.json()) as { data: unknown }).data).services : [];
        const target = (btn.arg && services.find((s) => s.title === btn.arg || s.id === btn.arg)) ?? services[0];
        if (!target) throw new Error('未找到可探测的服务');
        const res = await request('/api/actions/service.probe', jsonPost({ service_id: target.id }));
        if (!res.ok) throw new Error('服务探测失败');
        const result = serviceProbeResultSchema.parse(((await res.json()) as { data: unknown }).data);
        await request('/api/actions/service.record', jsonPost({
          service_id: target.id,
          base_version: target.version,
          checked_at: new Date().toISOString(),
          result,
        }));
        triggerShellStatusRefresh();
        onFeedback?.(`已探测 ${target.title}：${result.reachable ? result.latency_ms + ' ms' : result.error_code}`);
        onCardUpdated?.();
      } else if (btn.action === 'workspace.exec') {
        const bridge = desktopWorkspace();
        if (!bridge?.exec) throw new Error('请在桌面端工作区执行只读命令');
        const wsRes = await bridge.workspaces();
        const wsId = wsRes.ok ? wsRes.data.workspaces[0]?.id : undefined;
        if (!wsId) throw new Error('尚未登记工作区');
        const res = await bridge.exec({ workspace_id: wsId, command: 'git status', argv: [] });
        if (!res.ok) throw new Error(res.error.message);
        onFeedback?.(`git status 退出码 ${res.data.exit_code ?? 'null'}`);
      }
    } catch (err) {
      onFeedback?.(err instanceof Error ? err.message : '按钮动作执行失败', true);
    } finally {
      setBusyKey('');
    }
  }

  return (
    <>
      <div className="k">
        <span className="sp" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{card.title}</span>
        {card.tpl && <span className="bd">{card.tpl}</span>}
      </div>
      {card.blocks.map((block, bIdx) => {
        if (block.type === 'countdown') {
          const left = daysBetweenToday(block.target);
          const startMs = new Date((block.start ?? block.target) + 'T00:00:00Z').getTime();
          const targetMs = new Date(block.target + 'T00:00:00Z').getTime();
          const total = Math.max(1, Math.round((targetMs - startMs) / 86_400_000));
          const pct = Math.max(5, Math.min(100, Math.round(((total - left) / total) * 100)));
          return (
            <div className="wblock" key={bIdx}>
              <div className="row">
                <span className="mut" style={{ fontSize: 12 }}>{block.label}</span>
                <span className="sp" />
                <span className="mono mut" style={{ fontSize: 12 }}>{block.target}</span>
              </div>
              <div className="big">
                {Math.abs(left)}<small> {left >= 0 ? '天后' : '天前'}</small>
              </div>
              <div className="pbar"><i style={{ width: `${pct}%` }} /></div>
            </div>
          );
        }
        if (block.type === 'metric') {
          return (
            <div className="wblock" key={bIdx}>
              <span className="mut" style={{ fontSize: 12 }}>{block.label}</span>
              <div className="big">{block.val}{block.unit && <small> {block.unit}</small>}</div>
              {block.sub && <span className="mut" style={{ fontSize: 12 }}>{block.sub}</span>}
            </div>
          );
        }
        if (block.type === 'progress') {
          const pct = Math.min(100, Math.round((block.current / Math.max(1, block.target)) * 100));
          return (
            <div className="wblock" key={bIdx}>
              <div className="row">
                <span className="mut" style={{ fontSize: 12 }}>{block.label}</span>
                <span className="sp" />
                <span className="mono mut" style={{ fontSize: 12 }}>
                  {block.current} / {block.target}{block.unit ? ' ' + block.unit : ''}
                </span>
              </div>
              <div className={`pbar ${pct >= 100 ? 'g' : ''}`}><i style={{ width: `${pct}%` }} /></div>
            </div>
          );
        }
        if (block.type === 'counter') {
          return (
            <div className="wblock" key={bIdx}>
              <div className="row">
                <span className="mut" style={{ fontSize: 12 }}>{block.label}</span>
                <span className="sp" />
                <button
                  type="button"
                  className="btn ghost xs"
                  disabled={!online || Boolean(busyKey)}
                  onClick={(e) => {
                    e.stopPropagation();
                    const next = card.blocks.map((item, idx) =>
                      idx === bIdx && item.type === 'counter' ? { ...item, val: Math.max(0, item.val - 1) } : item,
                    );
                    void updateBlocks(next, '已更新计数（card.update）');
                  }}
                >－</button>
                <strong className="n">{block.val} / {block.goal}{block.unit ? ' ' + block.unit : ''}</strong>
                <button
                  type="button"
                  className="btn xs"
                  disabled={!online || Boolean(busyKey)}
                  onClick={(e) => {
                    e.stopPropagation();
                    const next = card.blocks.map((item, idx) =>
                      idx === bIdx && item.type === 'counter' ? { ...item, val: item.val + 1 } : item,
                    );
                    void updateBlocks(next, '已更新计数（card.update）');
                  }}
                >＋1</button>
              </div>
            </div>
          );
        }
        if (block.type === 'checklist') {
          return (
            <div className="wblock" key={bIdx}>
              {block.items.map((it, iIdx) => (
                <label className={`w-chk${it.done ? ' done' : ''}`} key={iIdx} onClick={(e) => e.stopPropagation()}>
                  <input
                    type="checkbox"
                    checked={it.done}
                    disabled={!online || Boolean(busyKey)}
                    onChange={() => {
                      const next = card.blocks.map((item, idx) => {
                        if (idx !== bIdx || item.type !== 'checklist') return item;
                        return {
                          ...item,
                          items: item.items.map((row, k) => k === iIdx ? { ...row, done: !row.done } : row),
                        };
                      });
                      void updateBlocks(next, '已更新打卡（card.update）');
                    }}
                  />
                  <span>{it.text}</span>
                </label>
              ))}
            </div>
          );
        }
        if (block.type === 'query_list') {
          const rows = (feeds[block.source] ?? []).slice(0, block.limit || 3);
          return (
            <div className="wblock" key={bIdx}>
              <span className="mut" style={{ fontSize: 11.5 }}>{block.label}</span>
              {rows.length > 0
                ? rows.map((row, idx) => <div className="li" key={idx}>{row}</div>)
                : <span className="mut" style={{ fontSize: 12 }}>{online ? '当前无匹配条目' : '离线不可实时查询'}</span>}
            </div>
          );
        }
        if (block.type === 'action_output') {
          return (
            <div className="wblock" key={bIdx}>
              <div className="row">
                <span className="mut" style={{ fontSize: 11.5 }}>动作输出 · <code>{block.action}</code></span>
                <span className="sp" />
                {block.lastAt && <span className="mut mono" style={{ fontSize: 11 }}>{block.lastAt}</span>}
                <button
                  type="button"
                  className="btn ghost xs"
                  disabled={!online || Boolean(busyKey)}
                  onClick={(e) => { e.stopPropagation(); void refreshActionBlock(bIdx); }}
                >
                  ↻ 刷新
                </button>
              </div>
              <div className="soft mono" style={{ fontSize: 12, background: 'var(--panel3)', padding: '5px 8px', border: '1px solid var(--line)', borderRadius: 2 }}>
                {block.output || '点击「↻ 刷新」按需获取输出'}
              </div>
            </div>
          );
        }
        if (block.type === 'kv_table') {
          return (
            <div className="wblock" key={bIdx}>
              {block.rows.map((r, rIdx) => (
                <div className="w-kv" key={rIdx}>
                  <span className="mut">{r.key}</span>
                  <b className="mono">{r.value}</b>
                </div>
              ))}
            </div>
          );
        }
        if (block.type === 'button_group') {
          return (
            <div className="wblock" key={bIdx}>
              <div className="row w" style={{ gap: 6 }}>
                {block.buttons.slice(0, 4).map((btn, kIdx) => {
                  const needsOnline = btn.kind === 'action';
                  return (
                    <button
                      type="button"
                      key={kIdx}
                      className={`btn sm${btn.style === 'primary' ? '' : ' ghost'}`}
                      disabled={(needsOnline && !online) || Boolean(busyKey)}
                      onClick={(e) => { e.stopPropagation(); void execButton(bIdx, kIdx); }}
                    >
                      {btn.label}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        }
        return (
          <div className="wblock" key={bIdx}>
            <div className="soft" style={{ fontSize: 12.5, whiteSpace: 'pre-wrap' }}>{block.text}</div>
          </div>
        );
      })}
    </>
  );
}

export function PageCardSlot({
  pageKey,
  request,
  online,
  editing: controlledEditing,
  onEditingChange,
}: {
  pageKey: Exclude<CardPage, 'home'>;
  request: ApiRequest;
  online: boolean;
  editing?: boolean;
  onEditingChange?: (next: boolean) => void;
}) {
  const [cards, setCards] = useState<CardItem[]>([]);
  const [orderIds, setOrderIds] = useState<string[]>(() => readPageCardsOrder(pageKey));
  const [localEditing, setLocalEditing] = useState(false);
  const editing = controlledEditing ?? localEditing;
  useGlobalLayoutEdit(
    localEditing,
    useCallback((updater) => {
      if (controlledEditing !== undefined) return;
      setLocalEditing(updater);
    }, [controlledEditing]),
  );
  const setEditing = useCallback((next: boolean) => {
    setLocalEditing(next);
    onEditingChange?.(next);
  }, [onEditingChange]);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [busyCard, setBusyCard] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; isError?: boolean }>();
  const cardQueueRef = useRef<Map<string, Promise<void>>>(new Map());
  const cardVersionsRef = useRef<Map<string, number>>(new Map());

  const loadCards = useCallback(async (signal?: AbortSignal) => {
    if (!online) return;
    const res = await request('/api/cards', { signal }).catch(() => undefined);
    if (!res?.ok || signal?.aborted) return;
    const parsed = cardListResponseSchema.safeParse(await res.json());
    if (parsed.success && !signal?.aborted) {
      for (const c of parsed.data.data.cards) cardVersionsRef.current.set(c.id, c.version);
      setCards(parsed.data.data.cards.filter((c) => c.pages.includes(pageKey)));
    }
  }, [online, pageKey, request]);

  useEffect(() => {
    const controller = new AbortController();
    void loadCards(controller.signal);
    const onRefresh = (ev: Event) => {
      const updated = (ev as CustomEvent<CardItem | undefined>).detail;
      if (updated) {
        cardVersionsRef.current.set(updated.id, updated.version);
        setCards((cur) => {
          const onPage = updated.pages.includes(pageKey);
          const exists = cur.some((c) => c.id === updated.id);
          if (!onPage) return cur.filter((c) => c.id !== updated.id);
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
  }, [loadCards, pageKey]);

  const orderedCards = sortCardsByOrder(cards, orderIds);
  const feeds = useCardLiveFeeds(orderedCards, request, online);
  const longPress = useLongPress(() => { if (!editing) setEditing(true); });

  function moveCard(cardId: string, dir: -1 | 1) {
    const ids = orderedCards.map((c) => c.id);
    const i = ids.indexOf(cardId);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j]!, ids[i]!];
    setOrderIds(ids);
    savePageCardsOrder(pageKey, ids);
  }

  function dropCardOn(targetId: string) {
    if (!dragId || dragId === targetId) return;
    const ids = orderedCards.map((c) => c.id);
    const from = ids.indexOf(dragId);
    const to = ids.indexOf(targetId);
    if (from < 0 || to < 0) return;
    const [moved] = ids.splice(from, 1);
    ids.splice(to, 0, moved!);
    setOrderIds(ids);
    savePageCardsOrder(pageKey, ids);
    setDragId(null);
    setDragOverId(null);
  }

  function updateSizeOrDensity(card: CardItem, patch: { size?: CardSize; density?: CardDensity }) {
    if (!online) return;
    const optimistic: CardItem = {
      ...card,
      ...patch,
      ...(patch.size !== undefined ? { w2: patch.size.startsWith('2x') || patch.size.startsWith('4x') } : {}),
    };
    setCards((cur) => cur.map((c) => c.id === card.id ? optimistic : c));
    triggerCardsRefresh(optimistic);

    const prev = cardQueueRef.current.get(card.id) ?? Promise.resolve();
    const task = prev.then(async () => {
      const baseVersion = cardVersionsRef.current.get(card.id) ?? card.version;
      const res = await request('/api/actions/card.update', jsonPost({
        id: card.id, base_version: baseVersion, ...patch,
      }));
      if (res.ok) {
        const body = await res.json().catch(() => ({})) as { data?: { version?: number } };
        if (typeof body.data?.version === 'number') {
          cardVersionsRef.current.set(card.id, body.data.version);
          setCards((cur) => cur.map((c) => c.id === card.id ? { ...c, version: body.data!.version! } : c));
        }
      } else {
        await loadCards();
      }
    }).catch(() => {
      void loadCards();
    });
    cardQueueRef.current.set(card.id, task);
  }

  async function removeFromPage(card: CardItem) {
    if (!online || busyCard) return;
    setBusyCard(true);
    const nextPages = card.pages.filter((p) => p !== pageKey);
    const optimistic: CardItem = { ...card, pages: nextPages };
    setCards((cur) => cur.filter((c) => c.id !== card.id));
    setFeedback({ text: `已从本页移出「${card.title}」（卡片仍保留在卡片管理）` });
    triggerCardsRefresh(optimistic);
    try {
      const baseVersion = cardVersionsRef.current.get(card.id) ?? card.version;
      const res = await request('/api/actions/card.update', jsonPost({
        id: card.id, base_version: baseVersion, pages: nextPages,
      }));
      if (res.ok) {
        const body = await res.json().catch(() => ({})) as { data?: { version?: number } };
        if (typeof body.data?.version === 'number') {
          cardVersionsRef.current.set(card.id, body.data.version);
        }
      } else {
        await loadCards();
      }
    } finally {
      setBusyCard(false);
    }
  }

  if (!online && orderedCards.length === 0 && !editing) return null;

  return (
    <div className="col" style={{ gap: 8 }}>
      <div className="row w">
        <span className="mut" style={{ fontSize: 12 }}>本页挂载卡片（{orderedCards.length} 张 · 可在「卡片管理」投放）</span>
        <span className="sp" />
        <Link to="/cards" className="btn ghost xs" style={{ textDecoration: 'none' }}>＋ 管理 / 生成卡片</Link>
        <button
          type="button"
          className={`btn xs${editing ? '' : ' ghost'}`}
          onClick={() => setEditing(!editing)}
        >
          <Icon name="grid" small />{editing ? '完成页面编辑' : '自定义本页卡片'}
        </button>
      </div>
      {editing && (
        <div className="bar b">
          <span>当前页面处于卡片编排模式：可拖拽调整本页挂载的自定义卡片顺序、宽窄或移出本页，带有 <Icon name="lock" small /> 的核心联动/安全区保持锁定。</span>
        </div>
      )}
      {feedback && (
        <div className={`bar ${feedback.isError ? 'r' : 'b'}`} role="status">{feedback.text}</div>
      )}
      {orderedCards.length > 0 && (
        <div className="slot-grid">
          {orderedCards.map((card, idx) => {
            const size = resolveCardSize(card);
            const { w, h } = parseCardSize(size);
            return (
              <div
                key={card.id}
                className={`t static ${TONE_CLASSES[card.tone]} ${cardGridClasses(size, card.density)} ${editing ? 'editing-card' : ''} ${dragOverId === card.id ? 'drag-over' : ''}`}
                draggable={editing}
                onDragStart={() => setDragId(card.id)}
                onDragOver={(e) => {
                  if (!editing) return;
                  e.preventDefault();
                  if (dragOverId !== card.id) setDragOverId(card.id);
                }}
                onDragLeave={() => { if (dragOverId === card.id) setDragOverId(null); }}
                onDrop={(e) => {
                  if (!editing) return;
                  e.preventDefault();
                  dropCardOn(card.id);
                }}
                onDragEnd={() => { setDragId(null); setDragOverId(null); }}
                {...(!editing ? longPress : {})}
              >
                {editing && (
                  <div className="layout-ctrl" onClick={(e) => e.stopPropagation()}>
                    <span className="bd info">自定义</span>
                    <span className="sp" />
                    <button type="button" className="btn ghost xs" disabled={idx === 0} onClick={() => moveCard(card.id, -1)}>↑</button>
                    <button type="button" className="btn ghost xs" disabled={idx === orderedCards.length - 1} onClick={() => moveCard(card.id, 1)}>↓</button>
                    <button type="button" className="btn ghost xs" disabled={!online} title="切换卡片宽度（支持 0.5 格）" onClick={() => updateSizeOrDensity(card, { size: composeCardSize(nextCardWidth(w), h) })}>
                      {CARD_WIDTH_LABELS[w]}
                    </button>
                    <button type="button" className="btn ghost xs" disabled={!online} title="切换卡片高度（支持 0.5 格）" onClick={() => updateSizeOrDensity(card, { size: composeCardSize(w, nextCardHeight(h)) })}>
                      {CARD_HEIGHT_LABELS[h]}
                    </button>
                    <button type="button" className="btn ghost xs" disabled={!online} onClick={() => updateSizeOrDensity(card, { density: nextCardDensity(card.density) })}>
                      {CARD_DENSITY_LABELS[card.density]}
                    </button>
                    <button type="button" className="btn d xs" disabled={!online || busyCard} onClick={() => void removeFromPage(card)}>
                      移出本页
                    </button>
                  </div>
                )}
                <CardErrorBoundary title={card.title} onRecover={() => void loadCards()}>
                  <WidgetCardBody
                    card={card}
                    feeds={feeds}
                    request={request}
                    online={online}
                    onCardUpdated={() => void loadCards()}
                    onFeedback={(text, isError) => setFeedback({ text, isError })}
                  />
                </CardErrorBoundary>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function PageSectionBox({
  section,
  index,
  total,
  editing,
  onMove,
  onToggleHidden,
  children,
}: {
  section: PageSectionPref;
  index: number;
  total: number;
  editing: boolean;
  onMove: (dir: -1 | 1) => void;
  onToggleHidden: () => void;
  children: ReactNode;
}) {
  if (section.hidden && !section.locked && !editing) return null;
  if (!editing) return <>{children}</>;

  return (
    <div className="sec-edit card col" style={{ padding: 10, gap: 8 }}>
      <div className="layout-ctrl">
        <span className={`bd ${section.locked ? 'warn' : ''}`}>
          {section.locked && <Icon name="lock" small />}
          {section.label}
        </span>
        <span className="sp" />
        <button type="button" className="btn ghost xs" disabled={index === 0} onClick={() => onMove(-1)}>↑</button>
        <button type="button" className="btn ghost xs" disabled={index === total - 1} onClick={() => onMove(1)}>↓</button>
        {section.locked ? (
          <span className="mut" style={{ fontSize: 11.5 }}>核心区不可隐藏</span>
        ) : (
          <button
            type="button"
            className={`btn xs ${section.hidden ? 'ok' : 'd'}`}
            onClick={onToggleHidden}
          >
            {section.hidden ? '显示' : '隐藏'}
          </button>
        )}
      </div>
      {section.hidden ? (
        <div className="mut" style={{ fontSize: 12 }}>已隐藏（仅布局编辑模式可见）</div>
      ) : (
        children
      )}
    </div>
  );
}
