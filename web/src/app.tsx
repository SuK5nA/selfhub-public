import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, Navigate, NavLink, Outlet, Route, Routes, useLocation } from 'react-router';
import { accessTokenResponseSchema } from '@selfhub/shared';
import { DevicePage } from './devices';
import { TaskPage } from './task-page';
import { ActivityPage } from './activity-page';
import { ConnectorPage } from './connector-page';
import { ServicePage, readServiceCache, clearServiceCache } from './service-page';
import { WorkspacePage } from './workspace-page';
import { desktopLocalModel, desktopWorkspace, isOnline, onNetworkChange, onPageVisible } from './platform';
import { AiPanel } from './ai-panel';
import { NoteCache } from './note-cache';
import { HomePage } from './home-page';
import { NotePage, type NoteSyncState } from './notes';

class SessionExpired extends Error {}

const initialSync: NoteSyncState = { cursor: '0' };
const protectedPath = /^\/(?:|notes(?:\/(?:new|[0-7][0-9A-HJKMNP-TV-Z]{25}(?:\/edit)?))?|devices|sync|tasks|ai|activity|connectors|workspaces|services)\/?$/;
const syncDateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' });

const pageTitles: Array<[RegExp, string]> = [
  [/^\/$/, 'Selfhub'],
  [/^\/notes/, '笔记'],
  [/^\/tasks/, '任务'],
  [/^\/ai/, 'AI 面板'],
  [/^\/workspaces/, '工作区'],
  [/^\/services/, '服务'],
  [/^\/activity/, '活动日志'],
  [/^\/connectors/, '连接器'],
  [/^\/devices/, '设备管理'],
  [/^\/sync/, '同步状态'],
];

function currentTitle(pathname: string) {
  return pageTitles.find(([re]) => re.test(pathname))?.[1] ?? 'Selfhub';
}

function SyncPage({ sync }: { sync: NoteSyncState }) {
  return (
    <section className="workspace-page card col" aria-labelledby="sync-heading">
      <h1 id="sync-heading" style={{ margin: 0, fontSize: 18 }}>同步状态</h1>
      <p className="mut" style={{ margin: 0 }}>打开笔记页时会自动接收更新，也可以在笔记页点「同步笔记」手动获取更新。</p>
      <dl className="sync-status stats" style={{ margin: 0, padding: 0, border: 0, background: 'transparent', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))' }}>
        <div>
          <dt className="mut">已同步事件编号</dt>
          <dd style={{ margin: '4px 0 0', fontWeight: 700, fontSize: 18 }}>{sync.lastSuccessAt ? sync.cursor : '尚未同步'}</dd>
        </div>
        <div>
          <dt className="mut">上次成功时间</dt>
          <dd style={{ margin: '4px 0 0', fontWeight: 700, fontSize: 16 }}>{sync.lastSuccessAt
            ? <time dateTime={sync.lastSuccessAt}>{syncDateFormat.format(new Date(sync.lastSuccessAt))}</time>
            : '尚未同步'}</dd>
        </div>
        <div>
          <dt className="mut">同步错误</dt>
          <dd className={sync.lastError ? 'error' : undefined} style={{ margin: '4px 0 0', fontWeight: 700, fontSize: 16 }}>{sync.lastError ?? '无'}</dd>
        </div>
      </dl>
    </section>
  );
}

async function readAccessToken(response: Response) {
  return accessTokenResponseSchema.parse(await response.json()).data.accessToken;
}

async function refreshAccess(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(5_000);
  const response = await fetch('/api/auth/refresh', { method: 'POST', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (response.status === 401) throw new SessionExpired();
  if (!response.ok) throw new Error();
  return readAccessToken(response);
}

export function App() {
  const location = useLocation();
  const contextNote = /^(?:\/notes\/)([0-7][0-9A-HJKMNP-TV-Z]{25})(?:\/edit)?\/?$/.exec(location.pathname)?.[1];
  const aiContext = useRef({ page: '/notes', noteId: undefined as string | undefined });
  useEffect(() => {
    if (location.pathname !== '/ai' && location.pathname !== '/login') {
      aiContext.current = { page: location.pathname, noteId: contextNote };
    }
  }, [contextNote, location.pathname]);
  const [token, setToken] = useState<string>();
  const accessToken = useRef<string>();
  const refreshing = useRef<{ token: string; result: Promise<string> }>();
  const [restoring, setRestoring] = useState(true);
  const [loggingIn, setLoggingIn] = useState(false);
  const [loginError, setLoginError] = useState('');
  const [sync, setSync] = useState<NoteSyncState>(initialSync);
  const [noteCache, setNoteCache] = useState(() => new NoteCache());
  const [offline, setOffline] = useState(false);

  function storeToken(value: string) {
    accessToken.current = value;
    setToken(value);
    setOffline(false);
  }

  const expireSession = useCallback((expected: string) => {
    if (accessToken.current !== expected) return;
    accessToken.current = undefined;
    setToken(undefined);
    setSync(initialSync);
    clearServiceCache();
    setNoteCache((cache) => { cache.clear(); return new NoteCache(); });
    setLoginError('登录已失效，请重新登录。');
  }, []);

  const renewAccess = useCallback(async (expected: string) => {
    const current = accessToken.current;
    if (!current) throw new SessionExpired();
    if (current !== expected) return current;
    if (refreshing.current?.token === expected) return refreshing.current.result;

    const result = refreshAccess()
      .then((value) => {
        if (accessToken.current !== expected) throw new SessionExpired();
        storeToken(value);
        return value;
      })
      .catch((error: unknown) => {
        if (error instanceof SessionExpired) expireSession(expected);
        throw error;
      })
      .finally(() => {
        if (refreshing.current?.result === result) refreshing.current = undefined;
      });
    refreshing.current = { token: expected, result };
    return result;
  }, [expireSession]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let pending = false;
    let retryOffline = false;
    function restore(initial = false) {
      if (pending || (!initial && !retryOffline)) return;
      pending = true;
      void refreshAccess(signal).then((value) => {
        if (signal.aborted) return;
        retryOffline = false;
        storeToken(value);
      }).catch((error: unknown) => {
        if (signal.aborted) return;
        if (error instanceof SessionExpired) {
          retryOffline = false;
          clearServiceCache();
          noteCache.clear();
          setNoteCache(new NoteCache());
          setOffline(false);
        } else if (noteCache.hasSnapshot || readServiceCache().length) {
          retryOffline = true;
          setOffline(true);
        } else {
          setLoginError('暂时无法恢复登录，请稍后重试。');
        }
      }).finally(() => {
        pending = false;
        if (!signal.aborted) setRestoring(false);
      });
    }
    restore(true);
    const online = onNetworkChange(() => restore(), () => {});
    const visible = onPageVisible(() => { if (isOnline()) restore(); });
    const retry = setInterval(() => { if (isOnline()) restore(); }, 5_000);
    return () => { controller.abort(); online(); visible(); clearInterval(retry); };
    // The cache present at startup belongs to the session being restored.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const request = useCallback(async (url: string, options: RequestInit = {}) => {
    const current = accessToken.current;
    if (!current) throw new SessionExpired();
    const headers = new Headers(options.headers);
    const send = (value: string) => {
      headers.set('Authorization', 'Bearer ' + value);
      return fetch(url, { ...options, headers });
    };
    const response = await send(current);
    if (response.status !== 401) return response;
    options.signal?.throwIfAborted();
    const renewed = await renewAccess(current);
    options.signal?.throwIfAborted();
    if (accessToken.current !== renewed) throw new SessionExpired();
    const retry = await send(renewed);
    if (retry.status === 401) {
      options.signal?.throwIfAborted();
      expireSession(renewed);
      throw new SessionExpired();
    }
    return retry;
  }, [expireSession, renewAccess]);

  const from: unknown = location.state?.from;
  const target = typeof from === 'string' && protectedPath.test(from.split(/[?#]/, 1)[0] ?? '') ? from : '/';

  async function logIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (loggingIn) return;
    const fields = new FormData(event.currentTarget);
    setLoggingIn(true);
    setLoginError('');
    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'self',
          password: fields.get('password'),
          deviceName: String(fields.get('deviceName') ?? '').trim() || undefined,
        }),
      });
      if (response.status === 401) {
        setLoginError('用户名或密码错误。');
      } else if (response.ok) {
        const value = await readAccessToken(response);
        clearServiceCache();
        setSync(initialSync);
        noteCache.clear();
        setNoteCache(new NoteCache());
        storeToken(value);
      } else {
        setLoginError('登录失败，请稍后重试。');
      }
    } catch {
      setLoginError('登录失败，请稍后重试。');
    } finally {
      setLoggingIn(false);
    }
  }

  const pending = <p role="status" className="mut" style={{ padding: 24 }}>正在恢复登录…</p>;
  const signedIn = Boolean(token) || offline;
  const offlineRoute = location.pathname === '/'
    || /^\/notes(?:\/[0-7][0-9A-HJKMNP-TV-Z]{25})?\/?$/.test(location.pathname)
    || location.pathname === '/services' || (location.pathname === '/ai' && Boolean(desktopLocalModel()));
  const protectedOutlet = restoring ? pending : offline && !offlineRoute ? <Navigate to="/" replace />
    : signedIn ? <Outlet /> : (
    <Navigate to="/login" replace state={{ from: location.pathname + location.search + location.hash }} />
  );
  const isHome = location.pathname === '/';

  if (!signedIn && location.pathname === '/login') {
    return (
      <div className="login-screen">
        <div className="login-card">
          <div className="login-brand"><i aria-hidden="true" />Selfhub</div>
          <div className="mut">你的个人工作台 · 笔记、任务、AI 与本机工作区</div>
          {restoring ? pending : (
            <form onSubmit={(event) => void logIn(event)}>
              {loginError && <div className="bar r" role="alert">{loginError}</div>}
              <div>
                <label htmlFor="password">账号 self 的密码</label>
                <input id="password" name="password" type="password" autoComplete="current-password" required disabled={loggingIn} />
              </div>
              <div>
                <label htmlFor="deviceName">设备名称（选填）</label>
                <input id="deviceName" name="deviceName" maxLength={80} disabled={loggingIn} />
              </div>
              <button type="submit" className="p" style={{ padding: '9px 14px' }} disabled={loggingIn}>
                {loggingIn ? '正在登录…' : '登录'}
              </button>
            </form>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className={signedIn ? 'app-shell app-signed-in' : 'app-shell'}>
      {signedIn && (
        <>
          <nav id="dock" aria-label="主导航">
            <NavLink to="/" end><span className="dock-ico" aria-hidden="true">🏠</span><strong>首页</strong></NavLink>
            <NavLink to="/notes"><span className="dock-ico" aria-hidden="true">📝</span><strong>笔记</strong></NavLink>
            <NavLink to="/services"><span className="dock-ico" aria-hidden="true">📡</span><strong>服务</strong></NavLink>
            {offline ? (desktopLocalModel() && <NavLink to="/ai"><span className="dock-ico" aria-hidden="true">✨</span><strong>AI 面板</strong></NavLink>) : <>
            <NavLink to="/tasks"><span className="dock-ico" aria-hidden="true">✅</span><strong>任务</strong></NavLink>
            <NavLink to="/ai"><span className="dock-ico" aria-hidden="true">✨</span><strong>AI 面板</strong></NavLink>
            {desktopWorkspace() && <NavLink to="/workspaces"><span className="dock-ico" aria-hidden="true">🗂</span><strong>工作区</strong></NavLink>}
            <NavLink to="/activity"><span className="dock-ico" aria-hidden="true">🕘</span><strong>活动日志</strong></NavLink>
            <NavLink to="/connectors"><span className="dock-ico" aria-hidden="true">🔌</span><strong>连接器</strong></NavLink>
            <NavLink to="/devices"><span className="dock-ico" aria-hidden="true">💻</span><strong>设备管理</strong></NavLink>
            <NavLink to="/sync"><span className="dock-ico" aria-hidden="true">🔄</span><strong>同步状态</strong></NavLink>
            </>}
          </nav>
          <header className="app-header">
            <div className="app-header-title">
              {!isHome && <Link to="/" className="sm" style={{ textDecoration: 'none', border: '1px solid var(--bd)', borderRadius: 10, padding: '3px 9px', fontSize: 12, background: 'var(--panel)' }}>← 首页</Link>}
              <span>{currentTitle(location.pathname)}</span>
            </div>
            <div className="status-pill">
              <span className={`dot ${offline ? 'off' : ''}`} />
              <span>{offline ? '离线只读' : '在线'}</span>
            </div>
          </header>
        </>
      )}
      <main className={signedIn ? 'app-main' : 'devices'}>
        <div className={signedIn ? 'app-content' : undefined}>
        {offline && <p className="bar y" role="status" style={{ marginBottom: 14 }}>离线缓存，只读。联网并恢复登录后可继续同步。</p>}
        <Routes>
          <Route path="/login" element={restoring ? pending : signedIn ? <Navigate to={offline ? '/' : target} replace /> : (
            <Navigate to="/login" replace />
          )} />
          <Route element={protectedOutlet}>
            <Route path="/" element={signedIn && <HomePage request={request} sync={sync} offline={offline} cache={noteCache} />} />
            <Route path="/notes" element={signedIn && (
              <NotePage request={request} sync={sync} setSync={setSync} token={token} renewAccess={renewAccess} cache={noteCache} />
            )}>
              <Route index />
              <Route path="new" />
              <Route path=":id" />
              <Route path=":id/edit" />
            </Route>
            <Route path="/devices" element={<DevicePage request={request} />} />
            <Route path="/sync" element={<SyncPage sync={sync} />} />
            <Route path="/tasks" element={<TaskPage request={request} />} />
            <Route path="/ai" element={<AiPanel request={request} page={aiContext.current.page} noteId={aiContext.current.noteId} offline={offline} />} />
            <Route path="/activity" element={<ActivityPage request={request} />} />
            <Route path="/connectors" element={<ConnectorPage request={request} />} />
            <Route path="/services" element={<ServicePage request={request} cached={offline} />} />
            <Route path="/workspaces" element={<WorkspacePage request={request} />} />
          </Route>
          <Route path="*" element={<div className="card"><h1>找不到页面</h1><Link to="/">返回首页</Link></div>} />
        </Routes>
        </div>
      </main>
    </div>
  );
}
