import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { taskListResponseSchema, type Task } from '@selfhub/shared';
import { Link } from 'react-router';
import { isOnline, onNetworkChange } from './platform';

export type ApiRequest = (url: string, options?: RequestInit) => Promise<Response>;

export function useOnline() {
  const [online, setOnline] = useState(isOnline);
  useEffect(() => onNetworkChange(() => setOnline(true), () => setOnline(false)), []);
  return online;
}

export function jsonPost(body?: unknown): RequestInit {
  return body === undefined ? { method: 'POST' } : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  };
}

export function TaskPage({ request }: { request: ApiRequest }) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'todo' | 'done'>('all');
  const [quickTitle, setQuickTitle] = useState('');
  const [undoInfo, setUndoInfo] = useState<{ label: string; seq: string }>();
  const [editing, setEditing] = useState<Task>();
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const online = useOnline();
  const load = useCallback(async (before?: string, signal?: AbortSignal) => {
    const response = await request('/api/tasks' + (before ? '?before=' + encodeURIComponent(before) : ''), { signal });
    const result = taskListResponseSchema.parse(await response.json()).data;
    if (signal?.aborted) return;
    setTasks((current) => before ? [...current, ...result.tasks] : result.tasks);
    setCursor(result.next_before);
  }, [request]);
  useEffect(() => {
    const controller = new AbortController();
    void load(undefined, controller.signal).catch(() => {
      if (!controller.signal.aborted) setError('任务读取失败。');
    });
    return () => controller.abort();
  }, [load]);

  async function run(action: string, body: unknown) {
    if (busy || !isOnline()) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await request('/api/actions/task.' + action, jsonPost(body));
      const result = await response.json() as { data?: { seq?: string }; error?: { message?: string; conflict_copy?: unknown } };
      if (response.status === 202) setNotice('删除申请已提交，请在活动日志审批。');
      else if (!response.ok) {
        if (result.error?.conflict_copy) await load();
        setError(result.error?.message ?? '任务操作失败。');
        return;
      } else {
        setEditing(undefined);
        setCreating(false);
        const seq = result.data?.seq;
        const labels: Record<string, string> = {
          create: '已添加待办',
          update: '已更新待办',
          complete: '已完成待办',
          reopen: '已重开待办',
        };
        if (seq && labels[action]) setUndoInfo({ label: labels[action], seq });
        await load();
      }
    } catch { setError('任务操作失败，请刷新列表核对结果。'); }
    finally { setBusy(false); }
  }

  async function submitQuick(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const title = quickTitle.trim();
    if (!title || busy || !isOnline()) return;
    setQuickTitle('');
    await run('create', { title, due: null, priority: 2, project_id: null });
  }

  async function undoLast() {
    if (!undoInfo || busy || !isOnline()) return;
    setBusy(true);
    setError('');
    try {
      const response = await request('/api/events/' + undoInfo.seq + '/undo', { method: 'POST' });
      if (!response.ok) {
        setError(response.status === 409 ? '该操作已无法撤销。' : '撤销失败，请重试。');
        return;
      }
      setUndoInfo(undefined);
      setNotice('已撤销上次操作。');
      await load();
    } catch {
      setError('撤销失败，请刷新列表核对。');
    } finally {
      setBusy(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const input = {
      title: fields.get('title'),
      due: fields.get('due') || null, priority: Number(fields.get('priority')),
      project_id: String(fields.get('project') ?? '').trim() || null,
    };
    void run(editing ? 'update' : 'create', editing ? { ...input, id: editing.id, base_version: editing.version } : input);
  }

  const visibleTasks = tasks.filter((t) => filter === 'all' || (filter === 'todo' ? t.status !== 'done' : t.status === 'done'));

  return <section className="workspace-page col" style={{ gap: 14 }}>
    <div className="card col" style={{ gap: 12 }}>
      <header className="row w">
        <h1 style={{ margin: 0, fontSize: 18 }} className="sp">任务</h1>
        <button type="button" className="sm" disabled={!online || busy}
          onClick={() => { setEditing(undefined); setCreating(!creating); }}>
          {creating ? '收起表单' : '详细新建'}
        </button>
      </header>
      <form className="row" onSubmit={(e) => void submitQuick(e)}>
        <input value={quickTitle} onChange={(e) => setQuickTitle(e.target.value)} maxLength={200}
          placeholder={online ? '添加待办，回车确认…' : '离线只读模式下不可添加'} disabled={!online || busy} aria-label="快速添加待办" />
        <button type="submit" className="p" disabled={!online || busy || !quickTitle.trim()}>添加</button>
      </form>
      <div className="row w">
        <div className="seg" role="group" aria-label="任务筛选">
          <button type="button" className={filter === 'all' ? 'on' : ''} onClick={() => setFilter('all')}>全部 ({tasks.length})</button>
          <button type="button" className={filter === 'todo' ? 'on' : ''} onClick={() => setFilter('todo')}>未完成 ({tasks.filter((t) => t.status !== 'done').length})</button>
          <button type="button" className={filter === 'done' ? 'on' : ''} onClick={() => setFilter('done')}>已完成 ({tasks.filter((t) => t.status === 'done').length})</button>
        </div>
        <span className="sp" />
        {undoInfo && (
          <div className="bar b" style={{ padding: '4px 10px' }}>
            <span>{undoInfo.label}</span>
            <button type="button" className="sm" disabled={!online || busy} onClick={() => void undoLast()}>撤销</button>
          </div>
        )}
      </div>
    </div>

    {!online && <p className="bar y" role="status">离线，仅可查看。</p>}
    {error && <p className="bar r" role="alert">{error}</p>}
    {notice && <p className="bar b" role="status"><span className="sp">{notice}</span><Link to="/activity">打开活动日志</Link></p>}

    {(creating || editing) && <form className="card task-form col" key={editing?.id ?? 'new'} onSubmit={save}>
      <div className="row w">
        <label style={{ flex: 2, minWidth: 180 }}>标题<input name="title" type="text" maxLength={200} required defaultValue={editing?.title} /></label>
        <label style={{ flex: 1, minWidth: 140 }}>截止日期<input name="due" type="date" defaultValue={editing?.due ?? ''} /></label>
        <label style={{ width: 100 }}>优先级<select name="priority" defaultValue={editing?.priority ?? 2}><option value={1}>高</option><option value={2}>中</option><option value={3}>低</option></select></label>
        <label style={{ flex: 1, minWidth: 160 }}>项目 ID<input name="project" type="text" pattern="[0-7][0-9A-HJKMNP-TV-Z]{25}" defaultValue={editing?.project_id ?? ''} /></label>
      </div>
      <div className="row">
        <button type="submit" className="p" disabled={!online || busy}>保存任务</button>
        <button type="button" disabled={busy} onClick={() => { setEditing(undefined); setCreating(false); }}>取消</button>
      </div>
    </form>}

    <div className="card" style={{ padding: 6 }}>
      {!visibleTasks.length && !error && <p className="mut" style={{ padding: 14, margin: 0 }}>暂无任务。</p>}
      <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {visibleTasks.map((task) => <li className="row w task-row" key={task.id} style={{ padding: '10px 12px', borderBottom: '1px solid var(--soft)' }}>
          <label className="row sp" style={{ minWidth: 0, cursor: 'pointer' }}>
            <input type="checkbox" checked={task.status === 'done'} disabled={!online || busy}
              onChange={() => void run(task.status === 'done' ? 'reopen' : 'complete', { id: task.id, base_version: task.version })} />
            <span className={task.status === 'done' ? 'done-t task-done' : ''}>{task.title}</span>
          </label>
          <div className="row w">
            {task.due && <span className="tag">截止 {task.due}</span>}
            <span className={`tag ${task.priority === 1 ? 'r' : task.priority === 2 ? 'b' : ''}`}>
              {['高', '中', '低'][task.priority - 1]}优先级
            </span>
            {task.project_id && <span className="tag">项目 {task.project_id.slice(0, 8)}…</span>}
            <button type="button" className="sm" disabled={!online || busy} onClick={() => { setCreating(false); setEditing(task); }}>编辑</button>
            <button type="button" className="sm d" disabled={!online || busy} onClick={() => void run('delete', { id: task.id, base_version: task.version })}>申请删除</button>
          </div>
        </li>)}
      </ul>
    </div>
    {cursor && <button type="button" disabled={!online} onClick={() => void load(cursor).catch(() => setError('下一页读取失败。'))}>加载更多</button>}
  </section>;
}
