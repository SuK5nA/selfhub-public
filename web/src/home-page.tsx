import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import {
  approvalListSchema,
  cardListResponseSchema,
  connectorStatusResponseSchema,
  deviceListResponseSchema,
  noteListResponseSchema,
  runListResponseSchema,
  serviceListDataSchema,
  taskListResponseSchema,
  resolveCardSize,
  type CardDensity,
  type CardItem,
  type CardSize,
  type RunSummary,
  type Service,
  type Task,
  type Workspace,
} from '@selfhub/shared';
import { triggerShellStatusRefresh } from './app';
import { CardErrorBoundary, TONE_CLASSES, useCardLiveFeeds, WidgetCardBody } from './card-engine';
import { triggerCardsRefresh } from './float-dock';
import { Icon } from './icons';
import {
  CARD_DENSITY_LABELS,
  CARD_HEIGHT_LABELS,
  CARD_WIDTH_LABELS,
  cardGridClasses,
  composeCardSize,
  entryCardSize,
  nextCardDensity,
  nextCardHeight,
  nextCardWidth,
  parseCardSize,
  readHomeLayout,
  resetHomeLayout,
  saveHomeLayout,
  syncHomeLayoutWithCards,
  useGlobalLayoutEdit,
  useLongPress,
  type HomeLayoutEntry,
} from './layout-prefs';
import type { NoteCache, NoteList } from './note-cache';
import type { NoteSyncState } from './notes';
import { desktopWorkspace } from './platform';
import { readServiceCache } from './service-page';
import { jsonPost, useOnline, type ApiRequest } from './task-page';

type Connector = ReturnType<typeof connectorStatusResponseSchema.parse>['data'];

const runStatusMeta: Record<RunSummary['status'], [string, string]> = {
  running: ['运行中', 'info'],
  waiting_approval: ['等待审批', 'warn'],
  completed: ['已完成', 'ok'],
  failed: ['运行失败', 'bad'],
  aborted: ['已中断', ''],
  limit_reached: ['触及上限', 'bad'],
};

const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });
const dateFormat = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });

function greetingText() {
  const hour = new Date().getHours();
  if (hour < 12) return '早上好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

export function HomePage({
  request,
  sync,
  offline,
  cache,
}: {
  request: ApiRequest;
  sync: NoteSyncState;
  offline: boolean;
  cache: NoteCache;
}) {
  const navigate = useNavigate();
  const networkOnline = useOnline();
  const online = networkOnline && !offline;
  const bridge = desktopWorkspace();

  const [notes, setNotes] = useState<NoteList['notes']>(() => cache.readList('')?.notes ?? []);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [approvalCount, setApprovalCount] = useState(0);
  const [services, setServices] = useState<Service[]>(() => readServiceCache());
  const [deviceCount, setDeviceCount] = useState<number>();
  const [connector, setConnector] = useState<Connector>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [customCards, setCustomCards] = useState<CardItem[]>([]);
  const [cardNotice, setCardNotice] = useState('');

  const [editLayout, setEditLayout] = useState(false);
  useGlobalLayoutEdit(editLayout, setEditLayout);
  const [homeLayout, setHomeLayout] = useState<HomeLayoutEntry[]>(() => readHomeLayout());
  const [dragId, setDragId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  const [quickTask, setQuickTask] = useState('');
  const [addingTask, setAddingTask] = useState(false);
  const [quickNotice, setQuickNotice] = useState('');
  const [togglingTaskId, setTogglingTaskId] = useState('');
  const [abortingRun, setAbortingRun] = useState(false);

  const loadDashboard = useCallback(async (signal?: AbortSignal) => {
    if (!online) {
      setNotes(cache.readList('')?.notes ?? []);
      setServices(readServiceCache());
      return;
    }

    const tasksReq = Promise.allSettled([
      request('/api/notes', { signal }).then(async (r) => noteListResponseSchema.parse(await r.json()).data),
      request('/api/tasks', { signal }).then(async (r) => taskListResponseSchema.parse(await r.json()).data),
      request('/api/runs', { signal }).then(async (r) => runListResponseSchema.parse(await r.json()).data),
      request('/api/approvals', { signal }).then(async (r) => approvalListSchema.parse(await r.json()).data),
      request('/api/actions/service.list', jsonPost({})).then(async (r) => serviceListDataSchema.parse((await r.json() as { data: unknown }).data)),
      request('/api/devices', { signal }).then(async (r) => deviceListResponseSchema.parse(await r.json()).data),
      request('/api/connectors', { signal }).then(async (r) => connectorStatusResponseSchema.parse(await r.json()).data),
      request('/api/cards', { signal }).then(async (r) => cardListResponseSchema.parse(await r.json()).data),
      bridge ? bridge.workspaces().catch(() => null) : Promise.resolve(null),
    ]);

    const [
      notesRes,
      tasksRes,
      runsRes,
      approvalsRes,
      servicesRes,
      devicesRes,
      connectorsRes,
      cardsRes,
      workspacesRes,
    ] = await tasksReq;

    if (signal?.aborted) return;

    if (notesRes.status === 'fulfilled') {
      cache.saveList('', notesRes.value);
      setNotes(notesRes.value.notes);
    }
    if (tasksRes.status === 'fulfilled') setTasks(tasksRes.value.tasks);
    if (runsRes.status === 'fulfilled') setRuns(runsRes.value.runs);
    if (approvalsRes.status === 'fulfilled') setApprovalCount(approvalsRes.value.length);
    if (servicesRes.status === 'fulfilled') setServices(servicesRes.value.services);
    if (devicesRes.status === 'fulfilled') setDeviceCount(devicesRes.value.devices.length);
    if (connectorsRes.status === 'fulfilled') setConnector(connectorsRes.value);
    if (cardsRes.status === 'fulfilled') {
      for (const c of cardsRes.value.cards) cardVersionsRef.current.set(c.id, c.version);
      setCustomCards(cardsRes.value.cards);
    }
    if (workspacesRes.status === 'fulfilled' && workspacesRes.value?.ok) {
      setWorkspaces(workspacesRes.value.data.workspaces);
    }
  }, [bridge, cache, online, request]);

  useEffect(() => {
    const controller = new AbortController();
    void loadDashboard(controller.signal);
    return () => controller.abort();
  }, [loadDashboard]);

  const homeCustomCards = useMemo(() => customCards.filter((c) => c.pages.includes('home')), [customCards]);
  const unpinnedCards = useMemo(() => customCards.filter((c) => !c.pages.includes('home')), [customCards]);
  const cardFeeds = useCardLiveFeeds(homeCustomCards, request, online);

  useEffect(() => {
    setHomeLayout((current) => {
      const next = syncHomeLayoutWithCards(current, homeCustomCards);
      saveHomeLayout(next);
      return next;
    });
  }, [homeCustomCards]);

  function updateLayout(updater: (current: HomeLayoutEntry[]) => HomeLayoutEntry[]) {
    setHomeLayout((current) => {
      const next = updater(current);
      saveHomeLayout(next);
      return next;
    });
  }

  function moveVisible(id: string, dir: -1 | 1) {
    updateLayout((current) => {
      const vis = current.filter((c) => !c.hidden && (c.id !== 'ws' || Boolean(bridge)));
      const i = vis.findIndex((c) => c.id === id);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= vis.length) return current;
      const ai = current.indexOf(vis[i]!);
      const bi = current.indexOf(vis[j]!);
      const copy = [...current];
      [copy[ai], copy[bi]] = [copy[bi]!, copy[ai]!];
      return copy;
    });
  }

  function dropCardOn(targetId: string) {
    if (!dragId || dragId === targetId) return;
    updateLayout((current) => {
      const from = current.findIndex((c) => c.id === dragId);
      const to = current.findIndex((c) => c.id === targetId);
      if (from < 0 || to < 0) return current;
      const copy = [...current];
      const [moved] = copy.splice(from, 1);
      copy.splice(to, 0, moved!);
      return copy;
    });
    setDragId(null);
    setDragOverId(null);
  }

  const cardQueueRef = useRef<Map<string, Promise<void>>>(new Map());
  const cardVersionsRef = useRef<Map<string, number>>(new Map());

  function updateCardLayout(card: CardItem, patch: { size?: CardSize; density?: CardDensity }) {
    if (!online) return;
    const optimistic: CardItem = {
      ...card,
      ...patch,
      ...(patch.size !== undefined ? { w2: patch.size.startsWith('2x') || patch.size.startsWith('4x') } : {}),
    };
    setCustomCards((cur) => cur.map((c) => c.id === card.id ? optimistic : c));
    triggerCardsRefresh(optimistic);

    const prev = cardQueueRef.current.get(card.id) ?? Promise.resolve();
    const task = prev.then(async () => {
      const baseVersion = cardVersionsRef.current.get(card.id) ?? card.version;
      const res = await request('/api/actions/card.update', jsonPost({
        id: card.id,
        base_version: baseVersion,
        ...patch,
      }));
      if (res.ok) {
        const body = await res.json().catch(() => ({})) as { data?: { version?: number } };
        if (typeof body.data?.version === 'number') {
          cardVersionsRef.current.set(card.id, body.data.version);
          setCustomCards((cur) => cur.map((c) => c.id === card.id ? { ...c, version: body.data!.version! } : c));
        }
      } else {
        await loadDashboard();
      }
    }).catch(() => {
      void loadDashboard();
    });
    cardQueueRef.current.set(card.id, task);
  }

  async function pinCardToHome(card: CardItem) {
    if (!online) return;
    const res = await request('/api/actions/card.update', jsonPost({
      id: card.id,
      base_version: card.version,
      pages: [...card.pages, 'home'],
    }));
    if (res.ok) {
      setCardNotice(`已将「${card.title}」加入首页`);
      await loadDashboard();
    }
  }

  async function addQuickTask() {
    if (!quickTask.trim() || !online || addingTask) return;
    const title = quickTask.trim();
    setAddingTask(true);
    setQuickNotice('');
    try {
      const response = await request('/api/actions/task.create', jsonPost({
        title,
        due: null,
        priority: 2,
        project_id: null,
      }));
      if (!response.ok) {
        setQuickNotice('添加失败，请重试');
        return;
      }
      setQuickTask('');
      setQuickNotice('已添加到待办（task.create）');
      const refreshed = await request('/api/tasks');
      if (refreshed.ok) {
        const parsed = taskListResponseSchema.parse(await refreshed.json()).data;
        setTasks(parsed.tasks);
      }
    } catch {
      setQuickNotice('添加失败，请重试');
    } finally {
      setAddingTask(false);
    }
  }

  function submitQuickTask(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Enter') return;
    void addQuickTask();
  }

  function submitQuickTaskForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void addQuickTask();
  }

  async function completeHomeTask(event: MouseEvent<HTMLButtonElement>, task: Task) {
    event.stopPropagation();
    if (!online || togglingTaskId) return;
    setTogglingTaskId(task.id);
    try {
      const response = await request('/api/actions/task.update', jsonPost({
        id: task.id,
        base_version: task.version,
        status: task.status === 'done' ? 'todo' : 'done',
      }));
      if (response.ok) {
        const refreshed = await request('/api/tasks');
        if (refreshed.ok) {
          setTasks(taskListResponseSchema.parse(await refreshed.json()).data.tasks);
        }
      }
    } finally {
      setTogglingTaskId('');
    }
  }

  async function abortLatestRun(event: MouseEvent<HTMLButtonElement>, runId: string) {
    event.stopPropagation();
    if (!online || abortingRun) return;
    setAbortingRun(true);
    try {
      await request('/api/actions/run.abort', jsonPost({ run_id: runId }));
      const res = await request('/api/runs');
      if (res.ok) setRuns(runListResponseSchema.parse(await res.json()).data.runs);
      triggerShellStatusRefresh();
    } finally {
      setAbortingRun(false);
    }
  }

  const longPressHandlers = useLongPress(() => {
    if (!editLayout) setEditLayout(true);
  });

  const activeNotes = notes.filter((n) => !n.archived_at);
  const archivedCount = notes.length - activeNotes.length;
  const todoTasks = tasks.filter((t) => t.status !== 'done');
  const latestRun = runs[0];
  const badServices = services.filter((s) => Boolean(s.last_error)).length;
  const healthyServices = services.length - badServices;
  const repoName = connector?.repository
    ? (typeof connector.repository === 'string' ? connector.repository : `${connector.repository.owner}/${connector.repository.repo}`)
    : undefined;
  const primaryWorkspace = workspaces[0];

  const runTileTone = latestRun
    ? (latestRun.status === 'waiting_approval' || latestRun.status === 'running' ? 'y'
      : latestRun.status === 'completed' ? 'g'
      : latestRun.status === 'failed' || latestRun.status === 'limit_reached' ? 'r' : '')
    : '';

  const visibleEntries = homeLayout.filter((c) => !c.hidden && (c.id !== 'ws' || Boolean(bridge)));
  const hiddenEntries = homeLayout.filter((c) => c.hidden && (c.id !== 'ws' || Boolean(bridge)));

  const sysRouteMap: Record<string, string> = {
    ai_run: '/ai',
    approvals: '/activity',
    services: '/services',
    notes: '/notes',
    tasks: '/tasks',
    sync: '/sync',
    devices: '/devices',
    connectors: '/connectors',
    ws: '/workspaces',
  };

  function renderSysTileBody(id: string) {
    switch (id) {
      case 'quick_task':
        return (
          <>
            <span className="k">快速添加待办</span>
            <input
              className="qc"
              value={quickTask}
              onChange={(e) => setQuickTask(e.target.value)}
              onKeyDown={(e) => void submitQuickTask(e)}
              onClick={(e) => e.stopPropagation()}
              disabled={!online || addingTask}
              placeholder={online ? '＋ 快速添加待办，回车确认…' : '离线只读模式下不可添加'}
              aria-label="快速添加待办"
            />
            {quickNotice && <span className="mut" style={{ fontSize: 12 }} role="status">{quickNotice}</span>}
          </>
        );
      case 'ai_run':
        return (
          <>
            <div className="row">
              <span className="k"><Icon name="ai" small />AI 多步运行</span>
              <span className="sp" />
              {latestRun
                ? <span className={`bd ${runStatusMeta[latestRun.status][1]}`}>{runStatusMeta[latestRun.status][0]}</span>
                : <span className="bd">空闲</span>}
            </div>
            {latestRun ? (
              <>
                <div className="soft" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {latestRun.title || '工作区多步任务'}
                </div>
                <div className="big">
                  {latestRun.steps_used}<small> / {latestRun.limits.max_steps} 步</small>
                </div>
                <div className={`pbar ${runTileTone === 'y' ? 'w' : runTileTone}`}>
                  <i style={{ width: `${Math.min(100, (latestRun.steps_used / latestRun.limits.max_steps) * 100)}%` }} />
                </div>
                <div className="mut" style={{ fontSize: 12.5 }}>
                  {latestRun.tool_calls_used} 次工具调用 · 花费 <span className="mono">${latestRun.cost_used.toFixed(2)} / ${latestRun.limits.max_cost.toFixed(2)}</span>
                </div>
                <div className="row" style={{ marginTop: 'auto' }}>
                  {(latestRun.status === 'running' || latestRun.status === 'waiting_approval') && (
                    <button
                      type="button"
                      className="btn d sm"
                      disabled={!online || abortingRun}
                      onClick={(e) => void abortLatestRun(e, latestRun.id)}
                    >
                      ■ 停止运行
                    </button>
                  )}
                  <span className="mut sp" style={{ textAlign: 'right', fontSize: 12 }}>进入 AI 面板 →</span>
                </div>
              </>
            ) : (
              <>
                <div className="soft">暂无近期运行记录</div>
                <div className="big">就绪</div>
                <div className="mut" style={{ marginTop: 'auto', fontSize: 12 }}>点击打开 AI 面板发起对话或工作区任务 →</div>
              </>
            )}
          </>
        );
      case 'approvals':
        return (
          <>
            <span className="k">待审批</span>
            <div className="big">{online ? approvalCount : '—'}</div>
            <span className="mut" style={{ fontSize: 12 }}>{online ? 'AI / 敏感操作申请' : '离线不可审批'}</span>
          </>
        );
      case 'services':
        return (
          <>
            <span className="k">本机服务</span>
            <div className="big">
              {healthyServices}<small>/{services.length} 正常</small>
            </div>
            <span className="mut" style={{ fontSize: 12 }}>
              {!online ? '离线缓存状态' : badServices ? `⚠ ${badServices} 个异常` : services.length ? '全部正常' : '暂未登记服务'}
            </span>
          </>
        );
      case 'notes':
        return (
          <>
            <span className="k"><Icon name="note" small />最近笔记</span>
            {activeNotes.slice(0, 4).map((note) => (
              <button
                type="button"
                className="li"
                key={note.id}
                onClick={(e) => { e.stopPropagation(); if (!editLayout) void navigate('/notes/' + note.id); }}
              >
                {note.title || '未命名笔记'}
              </button>
            ))}
            {activeNotes.length === 0 && <span className="mut" style={{ fontSize: 12 }}>暂无笔记</span>}
            <span className="mut" style={{ marginTop: 'auto', fontSize: 12 }}>
              {activeNotes.length} 篇{archivedCount > 0 ? ` · 已归档 ${archivedCount}` : ''}
            </span>
          </>
        );
      case 'tasks':
        return (
          <>
            <div className="row">
              <span className="k sp"><Icon name="task" small />待办</span>
              <span className="mut" style={{ fontSize: 12 }}>全部 {tasks.length} →</span>
            </div>
            <div className="big">
              {online ? todoTasks.length : '—'}<small> 项未完成</small>
            </div>
            {todoTasks.slice(0, 4).map((task) => (
              <div className="row home-task-item" key={task.id} onClick={(e) => e.stopPropagation()}>
                <button
                  type="button"
                  className="chk"
                  aria-label={`完成待办：${task.title}`}
                  disabled={!online || togglingTaskId === task.id}
                  onClick={(e) => void completeHomeTask(e, task)}
                >
                  ✓
                </button>
                <button
                  type="button"
                  className="li sp"
                  style={{ borderTop: 'none', padding: 0 }}
                  onClick={() => void navigate('/tasks')}
                >
                  {task.title}
                </button>
              </div>
            ))}
            {online && todoTasks.length === 0 && <span className="mut" style={{ fontSize: 12 }}>全部完成</span>}
          </>
        );
      case 'sync':
        return (
          <>
            <span className="k"><Icon name="sync" small />同步游标</span>
            <div className="big" style={{ fontSize: 24 }}>#{sync.cursor}</div>
            <span className="mut" style={{ fontSize: 12 }}>
              {sync.lastError ? '同步异常' : sync.lastSuccessAt ? `上次 ${timeFormat.format(new Date(sync.lastSuccessAt))}` : '尚未同步'}
            </span>
          </>
        );
      case 'devices':
        return (
          <>
            <span className="k"><Icon name="dev" small />设备</span>
            <div className="big">
              {online && deviceCount !== undefined ? deviceCount : '—'}<small> 台已登记</small>
            </div>
            <span className="mut" style={{ fontSize: 12 }}>管理登录设备与吊销</span>
          </>
        );
      case 'connectors':
        return (
          <>
            <span className="k"><Icon name="plug" small />GitHub</span>
            <div className="big" style={{ fontSize: 20 }}>
              {!online ? '离线' : repoName ? (connector?.last_error ? '异常' : '已配置') : '未配置'}
            </div>
            <span className="mut" style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {repoName ?? '点击关联只读仓库'}
            </span>
          </>
        );
      case 'ws':
        return (
          <>
            <span className="k"><Icon name="ws" small />工作区</span>
            <div className="big" style={{ fontSize: 20 }}>
              {primaryWorkspace ? primaryWorkspace.name : '未登记'}
            </div>
            <span className="mut" style={{ fontSize: 12 }}>
              {primaryWorkspace ? (primaryWorkspace.tier === 'write' ? '可写档' : '只读档') : '点击登记本地目录'}
            </span>
          </>
        );
      default:
        return null;
    }
  }

  function sysToneClass(id: string) {
    if (id === 'quick_task') return 'static';
    if (id === 'ai_run') return runTileTone;
    if (id === 'approvals') return online && approvalCount > 0 ? 'y' : '';
    if (id === 'services') return badServices > 0 ? 'r' : 'g';
    if (id === 'tasks') return 'g';
    return '';
  }

  return (
    <div className="col">
      <div className="home-mobile-focus mobile-only col" style={{ gap: 10 }}>
        <div className="greet-bar">
          <h2>{greetingText()}</h2>
          <span>{dateFormat.format(new Date())} · {online ? '已实时同步' : '离线只读'}</span>
        </div>
        <div className="kpi-strip">
          <button
            type="button"
            className={`kpi-chip${!offline && approvalCount > 0 ? ' warn' : ' ok'}`}
            disabled={offline}
            onClick={() => void navigate('/activity')}
          >
            <small>待审批</small>
            <b>{offline ? '—' : approvalCount}</b>
          </button>
          <button type="button" className="kpi-chip" onClick={() => void navigate('/tasks')}>
            <small>未完成待办</small>
            <b>{online ? todoTasks.length : '—'}</b>
          </button>
          <button
            type="button"
            className={`kpi-chip ${badServices > 0 ? 'bad' : 'ok'}`}
            onClick={() => void navigate('/services')}
          >
            <small>本机服务</small>
            <b>{healthyServices}/{services.length}</b>
          </button>
        </div>
        <div className="col" style={{ gap: 8 }}>
          <form className="row" onSubmit={submitQuickTaskForm}>
            <input
              value={quickTask}
              onChange={(e) => setQuickTask(e.target.value)}
              disabled={!online || addingTask}
              placeholder={online ? '＋ 快速记一条待办，回车添加…' : '离线只读模式下不可添加'}
              aria-label="手机端快速添加待办"
            />
            <button type="submit" className="btn" disabled={!online || addingTask || !quickTask.trim()}>添加</button>
          </form>
          {quickNotice && <span className="mut" style={{ fontSize: 12 }} role="status">{quickNotice}</span>}
          <div className="quick-actions">
            <button
              type="button"
              className="qa-btn primary"
              disabled={!online}
              onClick={() => void navigate('/notes/new')}
            >
              <Icon name="note" small />记一条笔记
            </button>
            <button
              type="button"
              className="qa-btn"
              onClick={() => void navigate('/ai')}
            >
              <Icon name="ai" small />问 AI 整理
            </button>
          </div>
        </div>
      </div>

      <div className="row w hello desk-only">
        <div className="sp">
          <h2>{greetingText()}</h2>
          <p>{dateFormat.format(new Date())} · {online ? '已连接云端中枢，数据实时同步' : '离线只读模式 · 显示本地缓存'}</p>
        </div>
        {online && (
          <Link to="/cards" className="btn ghost sm" style={{ textDecoration: 'none' }}>
            <Icon name="cards" small />卡片管理（{customCards.length}）
          </Link>
        )}
        <button
          type="button"
          className={`btn sm${editLayout ? '' : ' ghost'}`}
          onClick={() => setEditLayout((v) => !v)}
        >
          <Icon name="grid" small />{editLayout ? '完成布局编辑' : '编辑卡片布局'}
        </button>
        {editLayout && (
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => {
              setHomeLayout(resetHomeLayout(homeCustomCards));
              setCardNotice('首页布局已恢复默认');
            }}
          >
            恢复默认
          </button>
        )}
      </div>

      {editLayout && (
        <div className="bar b">
          拖拽卡片（或长按任意卡片进入编排）或点 ↑ ↓ 调整顺序，切换宽窄、隐藏，或从下方加入自定义卡片。
        </div>
      )}

      {editLayout && (hiddenEntries.length > 0 || (online && unpinnedCards.length > 0)) && (
        <div className="hidden-tray col" style={{ gap: 8 }}>
          {hiddenEntries.length > 0 && (
            <div className="row w">
              <span className="mut" style={{ fontSize: 12 }}>已隐藏卡片：</span>
              {hiddenEntries.map((c) => (
                <button
                  type="button"
                  key={c.id}
                  className="btn ghost xs"
                  onClick={() => updateLayout((cur) => cur.map((x) => x.id === c.id ? { ...x, hidden: false } : x))}
                >
                  ＋ {c.label}
                </button>
              ))}
            </div>
          )}
          {online && unpinnedCards.length > 0 && (
            <div className="row w">
              <span className="mut" style={{ fontSize: 12 }}>卡片库待加入首页：</span>
              {unpinnedCards.map((c) => (
                <button
                  type="button"
                  key={c.id}
                  className="btn xs"
                  onClick={() => void pinCardToHome(c)}
                >
                  ＋ 加入「{c.title}」
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {cardNotice && <div className="bar b" role="status">{cardNotice}</div>}

      <div className="bento">
        {visibleEntries.map((entry, idx) => {
          const cardObj = entry.kind === 'card' ? homeCustomCards.find((c) => c.id === entry.id) : undefined;
          if (entry.kind === 'card' && !cardObj) return null;
          const toneCls = entry.kind === 'card' && cardObj
            ? `${TONE_CLASSES[cardObj.tone]} static`
            : sysToneClass(entry.id);
          const route = entry.kind === 'sys' ? sysRouteMap[entry.id] : undefined;
          const isStatic = entry.kind === 'card' || entry.id === 'quick_task';

          const mobileHidden = entry.kind === 'sys' && (
            entry.id === 'quick_task' || entry.id === 'approvals' || entry.id === 'services'
            || entry.id === 'sync' || entry.id === 'devices' || entry.id === 'connectors'
          );

          const cardSize = entry.kind === 'card' && cardObj ? resolveCardSize(cardObj) : entryCardSize(entry);
          const cardDensity = entry.kind === 'card' && cardObj ? cardObj.density : (entry.density ?? 'normal');
          const sizeClasses = cardGridClasses(cardSize, cardDensity);

          return (
            <div
              key={entry.id}
              className={`t ${toneCls} ${sizeClasses} ${editLayout ? 'editing-card' : ''} ${dragOverId === entry.id ? 'drag-over' : ''} ${mobileHidden ? 't-mob-hide' : ''}`}
              draggable={editLayout}
              onDragStart={() => setDragId(entry.id)}
              onDragOver={(e) => {
                if (!editLayout) return;
                e.preventDefault();
                if (dragOverId !== entry.id) setDragOverId(entry.id);
              }}
              onDragLeave={() => { if (dragOverId === entry.id) setDragOverId(null); }}
              onDrop={(e) => {
                if (!editLayout) return;
                e.preventDefault();
                dropCardOn(entry.id);
              }}
              onDragEnd={() => { setDragId(null); setDragOverId(null); }}
              {...(!editLayout ? longPressHandlers : {})}
              role={!editLayout && !isStatic && route ? 'button' : undefined}
              tabIndex={!editLayout && !isStatic && route ? 0 : undefined}
              onClick={() => {
                if (!editLayout && !isStatic && route) void navigate(route);
              }}
              onKeyDown={(e) => {
                if (!editLayout && !isStatic && route && e.key === 'Enter') void navigate(route);
              }}
            >
              {editLayout && (
                <div className="layout-ctrl" onClick={(e) => e.stopPropagation()}>
                  <span className={`bd ${entry.kind === 'card' ? 'info' : ''}`}>
                    {entry.kind === 'card' ? '自定义卡' : entry.label}
                  </span>
                  <span className="sp" />
                  <button
                    type="button"
                    className="btn ghost xs"
                    disabled={idx === 0}
                    onClick={() => moveVisible(entry.id, -1)}
                  >↑</button>
                  <button
                    type="button"
                    className="btn ghost xs"
                    disabled={idx === visibleEntries.length - 1}
                    onClick={() => moveVisible(entry.id, 1)}
                  >↓</button>
                  <button
                    type="button"
                    className="btn ghost xs"
                    disabled={entry.kind === 'card' && !online}
                    title="切换卡片宽度（支持 0.5 格）"
                    onClick={() => {
                      const { w, h } = parseCardSize(cardSize);
                      const nextSize = composeCardSize(nextCardWidth(w), h);
                      if (entry.kind === 'card' && cardObj) {
                        updateCardLayout(cardObj, { size: nextSize });
                      } else {
                        updateLayout((cur) => cur.map((x) => x.id === entry.id
                          ? { ...x, size: nextSize, w2: nextSize.startsWith('2x') || nextSize.startsWith('4x'), h2: nextSize.endsWith('x2') }
                          : x));
                      }
                    }}
                  >
                    {CARD_WIDTH_LABELS[parseCardSize(cardSize).w]}
                  </button>
                  <button
                    type="button"
                    className="btn ghost xs"
                    disabled={entry.kind === 'card' && !online}
                    title="切换卡片高度（支持 0.5 格）"
                    onClick={() => {
                      const { w, h } = parseCardSize(cardSize);
                      const nextSize = composeCardSize(w, nextCardHeight(h));
                      if (entry.kind === 'card' && cardObj) {
                        updateCardLayout(cardObj, { size: nextSize });
                      } else {
                        updateLayout((cur) => cur.map((x) => x.id === entry.id
                          ? { ...x, size: nextSize, w2: nextSize.startsWith('2x') || nextSize.startsWith('4x'), h2: nextSize.endsWith('x2') }
                          : x));
                      }
                    }}
                  >
                    {CARD_HEIGHT_LABELS[parseCardSize(cardSize).h]}
                  </button>
                  <button
                    type="button"
                    className="btn ghost xs"
                    disabled={entry.kind === 'card' && !online}
                    title="切换紧凑度（影响手机与桌面高度）"
                    onClick={() => {
                      const nextDensity = nextCardDensity(cardDensity);
                      if (entry.kind === 'card' && cardObj) {
                        updateCardLayout(cardObj, { density: nextDensity });
                      } else {
                        updateLayout((cur) => cur.map((x) => x.id === entry.id ? { ...x, density: nextDensity } : x));
                      }
                    }}
                  >
                    {CARD_DENSITY_LABELS[cardDensity]}
                  </button>
                  <button
                    type="button"
                    className="btn d xs"
                    onClick={() => updateLayout((cur) => cur.map((x) => x.id === entry.id ? { ...x, hidden: true } : x))}
                  >
                    隐藏
                  </button>
                </div>
              )}

              {entry.kind === 'card' && cardObj ? (
                <CardErrorBoundary title={cardObj.title} onRecover={() => void loadDashboard()}>
                  <WidgetCardBody
                    card={cardObj}
                    feeds={cardFeeds}
                    request={request}
                    online={online}
                    onCardUpdated={() => void loadDashboard()}
                    onFeedback={(msg) => setCardNotice(msg)}
                  />
                </CardErrorBoundary>
              ) : (
                renderSysTileBody(entry.id)
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
