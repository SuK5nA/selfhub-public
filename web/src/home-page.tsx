import { useCallback, useEffect, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { useNavigate } from 'react-router';
import {
  approvalListSchema,
  connectorStatusResponseSchema,
  deviceListResponseSchema,
  noteListResponseSchema,
  runListResponseSchema,
  serviceListDataSchema,
  taskListResponseSchema,
  type RunSummary,
  type Service,
  type Task,
  type Workspace,
} from '@selfhub/shared';
import type { NoteCache, NoteList } from './note-cache';
import type { NoteSyncState } from './notes';
import { desktopWorkspace } from './platform';
import { readServiceCache } from './service-page';
import { jsonPost, useOnline, type ApiRequest } from './task-page';

type Connector = ReturnType<typeof connectorStatusResponseSchema.parse>['data'];

const runStatusMeta: Record<RunSummary['status'], [string, string]> = {
  running: ['运行中', 'b'],
  waiting_approval: ['等待审批', 'y'],
  completed: ['已完成', 'g'],
  failed: ['运行失败', 'r'],
  aborted: ['已中断', ''],
  limit_reached: ['触及上限', 'r'],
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

  const [quickTask, setQuickTask] = useState('');
  const [addingTask, setAddingTask] = useState(false);
  const [quickNotice, setQuickNotice] = useState('');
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
      workspacesRes,
    ] = await tasksReq;

    if (signal?.aborted) return;

    if (notesRes.status === 'fulfilled') {
      cache.saveList('', notesRes.value);
      setNotes(notesRes.value.notes);
    }
    if (tasksRes.status === 'fulfilled') setTasks(tasksRes.value.tasks);
    if (runsRes.status === 'fulfilled') setRuns(runsRes.value.runs);
    if (approvalsRes.status === 'fulfilled') {
      setApprovalCount(approvalsRes.value.length);
    }
    if (servicesRes.status === 'fulfilled') setServices(servicesRes.value.services);
    if (devicesRes.status === 'fulfilled') setDeviceCount(devicesRes.value.devices.length);
    if (connectorsRes.status === 'fulfilled') setConnector(connectorsRes.value);
    if (workspacesRes.status === 'fulfilled' && workspacesRes.value?.ok) {
      setWorkspaces(workspacesRes.value.data.workspaces);
    }
  }, [bridge, cache, online, request]);

  useEffect(() => {
    const controller = new AbortController();
    void loadDashboard(controller.signal);
    return () => controller.abort();
  }, [loadDashboard]);

  async function submitQuickTask(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Enter' || !quickTask.trim() || !online || addingTask) return;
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
      setQuickNotice('已添加到待办');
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

  async function abortLatestRun(event: MouseEvent<HTMLButtonElement>, runId: string) {
    event.stopPropagation();
    if (!online || abortingRun) return;
    setAbortingRun(true);
    try {
      await request('/api/actions/run.abort', jsonPost({ run_id: runId }));
      const res = await request('/api/runs');
      if (res.ok) setRuns(runListResponseSchema.parse(await res.json()).data.runs);
    } finally {
      setAbortingRun(false);
    }
  }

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

  return (
    <div className="bento">
      {/* 1. 问候与快捷待办 */}
      <div className="t c1 w2 static">
        <div className="mut">{dateFormat.format(new Date())}</div>
        <h1>{greetingText()} 👋</h1>
        <div className="mut">
          {online ? '已连接云端中枢，数据实时同步' : '离线只读模式 · 显示本地缓存'}
        </div>
        <input
          className="qc"
          value={quickTask}
          onChange={(e) => setQuickTask(e.target.value)}
          onKeyDown={(e) => void submitQuickTask(e)}
          disabled={!online || addingTask}
          placeholder={online ? '＋ 快速添加待办，回车确认…' : '离线只读模式下不可添加'}
          aria-label="快速添加待办"
        />
        {quickNotice && <div className="mut" role="status">{quickNotice}</div>}
      </div>

      {/* 2. AI 多步运行主卡 */}
      <div className="t c3 w2 h2" role="button" tabIndex={0} onClick={() => void navigate('/ai')}
        onKeyDown={(e) => { if (e.key === 'Enter') void navigate('/ai'); }}>
        <div className="row">
          <b>✨ AI 多步运行</b>
          <span className="sp" />
          {latestRun
            ? <span className={`tag ${runStatusMeta[latestRun.status][1]}`}>{runStatusMeta[latestRun.status][0]}</span>
            : <span className="tag">空闲</span>}
        </div>
        {latestRun ? (
          <>
            <div className="mut" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {latestRun.title || '工作区多步任务'}
            </div>
            <div className="big" style={{ marginTop: 8 }}>
              {latestRun.steps_used}<small> / {latestRun.limits.max_steps} 步</small>
            </div>
            <div className="prog" style={{ margin: '6px 0' }}>
              <i style={{ width: `${Math.min(100, (latestRun.steps_used / latestRun.limits.max_steps) * 100)}%` }} />
            </div>
            <div className="mut">
              {latestRun.tool_calls_used} 次工具调用 · 花费 ${latestRun.cost_used.toFixed(2)} / ${latestRun.limits.max_cost.toFixed(2)}
            </div>
            <div style={{ marginTop: 'auto' }} className="row">
              {(latestRun.status === 'running' || latestRun.status === 'waiting_approval') && (
                <button
                  type="button"
                  className="d sm"
                  disabled={!online || abortingRun}
                  onClick={(e) => void abortLatestRun(e, latestRun.id)}
                >
                  ■ 停止运行
                </button>
              )}
              <span className="mut" style={{ marginLeft: 'auto' }}>点击进入 AI 面板 →</span>
            </div>
          </>
        ) : (
          <>
            <div className="mut">暂无近期运行记录</div>
            <div className="big" style={{ marginTop: 12 }}>就绪</div>
            <div className="mut" style={{ marginTop: 'auto' }}>点击打开 AI 面板发起对话或工作区任务 →</div>
          </>
        )}
      </div>

      {/* 3. 待审批计数卡 */}
      <div className="t c4" role="button" tabIndex={0} onClick={() => void navigate('/activity')}
        onKeyDown={(e) => { if (e.key === 'Enter') void navigate('/activity'); }}>
        <span className="mut">待审批</span>
        <div className="big">{online ? approvalCount : '—'}</div>
        <div className="mut">{online ? 'AI / 敏感操作申请' : '离线不可审批'}</div>
      </div>

      {/* 4. 本机服务健康卡 */}
      <div className="t c5" role="button" tabIndex={0} onClick={() => void navigate('/services')}
        onKeyDown={(e) => { if (e.key === 'Enter') void navigate('/services'); }}>
        <span className="mut">本机服务</span>
        <div className="big">
          {services.length ? `${healthyServices}` : '0'}
          <small>/{services.length} 正常</small>
        </div>
        <div className="mut">
          {!online ? '离线缓存状态' : badServices ? `⚠ ${badServices} 个异常` : services.length ? '全部正常' : '暂未登记服务'}
        </div>
      </div>

      {/* 5. 最近笔记卡 */}
      <div className="t c2 h2" role="button" tabIndex={0} onClick={() => void navigate('/notes')}
        onKeyDown={(e) => { if (e.key === 'Enter') void navigate('/notes'); }}>
        <b>📝 最近笔记</b>
        {activeNotes.slice(0, 4).map((note) => (
          <button type="button" className="li" key={note.id}
            onClick={(e) => { e.stopPropagation(); void navigate('/notes/' + note.id); }}>
            {note.title || '未命名笔记'}
          </button>
        ))}
        {activeNotes.length === 0 && <div className="mut">暂无笔记</div>}
        <div className="mut" style={{ marginTop: 'auto' }}>
          {activeNotes.length} 篇{archivedCount > 0 ? ` · 已归档 ${archivedCount}` : ''}
        </div>
      </div>

      {/* 6. 待办卡 */}
      <div className="t c6 h2" role="button" tabIndex={0} onClick={() => void navigate('/tasks')}
        onKeyDown={(e) => { if (e.key === 'Enter') void navigate('/tasks'); }}>
        <b>✅ 待办</b>
        <div className="big">
          {online ? todoTasks.length : '—'}<small> 项未完成</small>
        </div>
        {todoTasks.slice(0, 3).map((task) => (
          <div className="li" key={task.id}>{task.title}</div>
        ))}
        {online && todoTasks.length === 0 && <div className="mut">全部完成 🎉</div>}
      </div>

      {/* 7. 同步游标卡 */}
      <div className="t c1" role="button" tabIndex={0} onClick={() => void navigate('/sync')}
        onKeyDown={(e) => { if (e.key === 'Enter') void navigate('/sync'); }}>
        <span className="mut">🔄 同步游标</span>
        <div className="big" style={{ fontSize: 24 }}>#{sync.cursor}</div>
        <div className="mut">
          {sync.lastError ? '同步异常' : sync.lastSuccessAt ? `上次 ${timeFormat.format(new Date(sync.lastSuccessAt))}` : '尚未同步'}
        </div>
      </div>

      {/* 8. 设备卡 */}
      <div className="t c7" role="button" tabIndex={0} onClick={() => void navigate('/devices')}
        onKeyDown={(e) => { if (e.key === 'Enter') void navigate('/devices'); }}>
        <span className="mut">💻 设备</span>
        <div className="big">
          {online && deviceCount !== undefined ? deviceCount : '—'}<small> 台</small>
        </div>
        <div className="mut">管理登录设备与吊销</div>
      </div>

      {/* 9. GitHub 连接器卡 */}
      <div className="t c1" role="button" tabIndex={0} onClick={() => void navigate('/connectors')}
        onKeyDown={(e) => { if (e.key === 'Enter') void navigate('/connectors'); }}>
        <span className="mut">🔌 GitHub</span>
        <div className="big" style={{ fontSize: 20 }}>
          {!online ? '离线' : repoName ? (connector?.last_error ? '异常' : '已配置') : '未配置'}
        </div>
        <div className="mut" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {repoName ?? '点击关联只读仓库'}
        </div>
      </div>

      {/* 10. 工作区卡（仅桌面端） */}
      {bridge && (
        <div className="t c5" role="button" tabIndex={0} onClick={() => void navigate('/workspaces')}
          onKeyDown={(e) => { if (e.key === 'Enter') void navigate('/workspaces'); }}>
          <span className="mut">🗂 工作区</span>
          <div className="big" style={{ fontSize: 20 }}>
            {primaryWorkspace ? primaryWorkspace.name : '未登记'}
          </div>
          <div className="mut">
            {primaryWorkspace ? (primaryWorkspace.tier === 'write' ? '可写档' : '只读档') : '点击登记本地目录'}
          </div>
        </div>
      )}
    </div>
  );
}
