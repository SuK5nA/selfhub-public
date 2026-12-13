import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { Link, Navigate, NavLink, Outlet, Route, Routes, useLocation, useNavigate } from 'react-router';
import {
  accessTokenResponseSchema,
  approvalListSchema,
  budgetSummarySchema,
  serviceListDataSchema,
  uiThemeResponseSchema,
  type BudgetSummary,
  type DesktopUpdateStatus,
  type Service,
} from '@selfhub/shared';
import { DevicePage } from './devices';
import { TaskPage } from './task-page';
import { ActivityPage } from './activity-page';
import { ConnectorPage } from './connector-page';
import { ServicePage, readServiceCache, clearServiceCache } from './service-page';
import { WorkspacePage } from './workspace-page';
import { desktopLocalModel, desktopShell, desktopWidget, desktopWorkspace, isOnline, onNetworkChange, onPageVisible } from './platform';
import { AiPanel } from './ai-panel';
import { NoteCache } from './note-cache';
import { HomePage } from './home-page';
import { NotePage, type NoteSyncState } from './notes';
import { CardsPage } from './cards-page';
import { FloatDock } from './float-dock';
import { WidgetPage } from './widget-page';
import { Icon, type IconName } from './icons';
import { onLayoutEditStateChange, triggerPageLayoutEditToggle } from './layout-prefs';
import { SettingsPage, SyncStatusView } from './settings-page';
import {
  applyUiThemeConfig,
  getThemeMeta,
  nextThemePreset,
  onThemeRefresh,
  readStoredUiThemeConfig,
  triggerThemeRefresh,
  type ThemePresetId,
  type UiThemePayload,
} from './theme-preset';

class SessionExpired extends Error {}

const initialSync: NoteSyncState = { cursor: '0' };
const protectedPath = /^\/(?:|notes(?:\/(?:new|[0-7][0-9A-HJKMNP-TV-Z]{25}(?:\/edit)?))?|devices|sync|tasks|ai|activity|connectors|workspaces|services|cards|settings|widget\/[0-7][0-9A-HJKMNP-TV-Z]{25})\/?$/;
const widgetPathRegex = /^\/widget\/([0-7][0-9A-HJKMNP-TV-Z]{25})\/?$/;
const customizableRoute = /^\/(?:|notes|tasks|activity|services|workspaces)\/?$/;

const pageTitles: Array<[RegExp, string]> = [
  [/^\/$/, '首页'],
  [/^\/notes/, '笔记'],
  [/^\/tasks/, '任务'],
  [/^\/ai/, 'AI 面板 · 对话与工作区运行'],
  [/^\/workspaces/, '本地工作区'],
  [/^\/cards/, '卡片管理 · AI 卡片与模板工坊'],
  [/^\/services/, '本机服务监控'],
  [/^\/activity/, '活动日志与审批'],
  [/^\/settings/, '系统设置'],
  [/^\/connectors/, '连接器'],
  [/^\/devices/, '设备管理'],
  [/^\/sync/, '同步状态'],
];

type NavEntry = {
  to: string;
  label: string;
  icon: IconName;
  group: 'main' | 'ops';
  end?: boolean;
};

const NAV_ITEMS: NavEntry[] = [
  { to: '/', label: '首页', icon: 'home', group: 'main', end: true },
  { to: '/ai', label: 'AI 面板', icon: 'ai', group: 'main' },
  { to: '/notes', label: '笔记', icon: 'note', group: 'main' },
  { to: '/tasks', label: '任务', icon: 'task', group: 'main' },
  { to: '/workspaces', label: '工作区', icon: 'ws', group: 'main' },
  { to: '/cards', label: '卡片管理', icon: 'cards', group: 'main' },
  { to: '/activity', label: '活动日志', icon: 'log', group: 'ops' },
  { to: '/services', label: '服务', icon: 'svc', group: 'ops' },
  { to: '/settings', label: '设置', icon: 'settings', group: 'ops' },
  { to: '/sync', label: '同步状态', icon: 'sync', group: 'ops' },
];

const MOBILE_PRIMARY = new Set(['/', '/ai', '/notes', '/tasks']);
const MOBILE_HIDE = new Set(['/sync']);

function currentTitle(pathname: string) {
  return pageTitles.find(([re]) => re.test(pathname))?.[1] ?? 'Selfhub';
}

export function triggerShellStatusRefresh() {
  if (typeof globalThis.dispatchEvent === 'function') {
    globalThis.dispatchEvent(new CustomEvent('selfhub:status-refresh'));
  }
}

function SyncPage({ sync }: { sync: NoteSyncState }) {
  return (
    <section className="card col" aria-labelledby="sync-heading">
      <h2 id="sync-heading" style={{ margin: 0, fontSize: 16 }}>同步状态</h2>
      <p className="mut" style={{ margin: 0 }}>打开笔记页时会自动接收更新，也可以在笔记页点「同步笔记」手动获取更新。</p>
      <SyncStatusView sync={sync} />
    </section>
  );
}

async function readAccessToken(response: Response) {
  return accessTokenResponseSchema.parse(await response.json()).data.accessToken;
}

async function refreshAccess(signal?: AbortSignal, timeoutMs = 5_000) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await fetch('/api/auth/refresh', { method: 'POST', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (response.status === 401) throw new SessionExpired();
  if (!response.ok) throw new Error();
  return readAccessToken(response);
}

export function App() {
  const location = useLocation();
  const navigate = useNavigate();
  const contextNote = /^(?:\/notes\/)([0-7][0-9A-HJKMNP-TV-Z]{25})(?:\/edit)?\/?$/.exec(location.pathname)?.[1];
  const aiContext = useRef({ page: '/notes', noteId: undefined as string | undefined });
  useEffect(() => {
    if (location.pathname !== '/ai' && location.pathname !== '/login') {
      aiContext.current = { page: location.pathname, noteId: contextNote };
    }
  }, [contextNote, location.pathname]);

  const [uiTheme, setUiTheme] = useState<UiThemePayload>(() => readStoredUiThemeConfig());
  const themeId = uiTheme.base_preset;
  const themeMeta = useMemo(() => getThemeMeta(themeId), [themeId]);
  const themeEpochRef = useRef(0);

  useEffect(() => {
    applyUiThemeConfig(uiTheme, true);
  }, [uiTheme]);

  const [token, setToken] = useState<string>();
  const accessToken = useRef<string>();
  const refreshing = useRef<{ token: string; result: Promise<string> }>();
  const [noteCache, setNoteCache] = useState(() => new NoteCache());
  const [shellServices, setShellServices] = useState<Service[]>(() => readServiceCache());
  const hasStartupCache = noteCache.hasSnapshot || shellServices.length > 0;
  const [restoring, setRestoring] = useState(() => !hasStartupCache);
  const [loggingIn, setLoggingIn] = useState(false);
  const [loginError, setLoginError] = useState('');
  const [sync, setSync] = useState<NoteSyncState>(initialSync);
  const [offline, setOffline] = useState(() => hasStartupCache);

  const [budget, setBudget] = useState<BudgetSummary>();
  const [approvalCount, setApprovalCount] = useState(0);
  const [popOpen, setPopOpen] = useState(false);
  const [mobilePopOpen, setMobilePopOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [layoutEditing, setLayoutEditing] = useState(false);
  const [desktopStatus, setDesktopStatus] = useState<DesktopUpdateStatus>();
  const budgetTileRef = useRef<HTMLDivElement>(null);
  const mobilePopRef = useRef<HTMLDivElement>(null);

  useEffect(() => onLayoutEditStateChange(setLayoutEditing), []);
  useEffect(() => {
    const bridge = desktopShell();
    if (!bridge) return;
    let active = true;
    void bridge.getStatus().then((status) => { if (active) setDesktopStatus(status); }).catch(() => {});
    const unlisten = bridge.onStatusChange((status) => { if (active) setDesktopStatus(status); });
    return () => { active = false; unlisten(); };
  }, []);

  useEffect(() => {
    setSheetOpen(false);
    setPopOpen(false);
    setMobilePopOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!popOpen && !mobilePopOpen) return;
    const onDown = (event: MouseEvent) => {
      if (popOpen && budgetTileRef.current && !budgetTileRef.current.contains(event.target as Node)) {
        setPopOpen(false);
      }
      if (mobilePopOpen && mobilePopRef.current && !mobilePopRef.current.contains(event.target as Node)) {
        setMobilePopOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [mobilePopOpen, popOpen]);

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
    setBudget(undefined);
    setApprovalCount(0);
    setShellServices([]);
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
      void refreshAccess(signal, initial ? 2_000 : 5_000).then((value) => {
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

  // Keep top bar tiles (budget, approvals, services) synced while signed in & online.
  useEffect(() => {
    if (!token || offline) {
      setShellServices(readServiceCache());
      return;
    }
    const controller = new AbortController();
    let loading = false;
    async function loadShellStats() {
      if (loading || controller.signal.aborted || !isOnline()) return;
      loading = true;
      const themeEpoch = themeEpochRef.current;
      try {
        const [budgetRes, approvalsRes, servicesRes, themeRes] = await Promise.allSettled([
          request('/api/budget', { signal: controller.signal }),
          request('/api/approvals', { signal: controller.signal }),
          request('/api/actions/service.list', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
            signal: controller.signal,
          }),
          request('/api/ui-theme', { signal: controller.signal }),
        ]);
        if (controller.signal.aborted) return;
        if (budgetRes.status === 'fulfilled' && budgetRes.value.ok) {
          const parsed = budgetSummarySchema.safeParse(((await budgetRes.value.json()) as { data?: unknown }).data);
          if (parsed.success) setBudget(parsed.data);
        }
        if (approvalsRes.status === 'fulfilled' && approvalsRes.value.ok) {
          const parsed = approvalListSchema.safeParse(await approvalsRes.value.json());
          if (parsed.success) setApprovalCount(parsed.data.data.length);
        }
        if (servicesRes.status === 'fulfilled' && servicesRes.value.ok) {
          const parsed = serviceListDataSchema.safeParse(((await servicesRes.value.json()) as { data?: unknown }).data);
          if (parsed.success) setShellServices(parsed.data.services);
        }
        if (themeRes.status === 'fulfilled' && themeRes.value.ok && themeEpoch === themeEpochRef.current) {
          const parsed = uiThemeResponseSchema.safeParse(await themeRes.value.json());
          if (parsed.success && themeEpoch === themeEpochRef.current) {
            const payload: UiThemePayload = {
              base_preset: parsed.data.data.base_preset,
              colors: parsed.data.data.colors,
              radius: parsed.data.data.radius,
            };
            setUiTheme((prev) => JSON.stringify(prev) === JSON.stringify(payload) ? prev : payload);
          }
        }
      } finally {
        loading = false;
      }
    }
    void loadShellStats();
    const onRefresh = () => { void loadShellStats(); };
    globalThis.addEventListener('selfhub:status-refresh', onRefresh);
    const stopTheme = onThemeRefresh(onRefresh);
    const stopVisible = onPageVisible(onRefresh);
    const timer = globalThis.setInterval(onRefresh, 30_000);
    return () => {
      controller.abort();
      globalThis.removeEventListener('selfhub:status-refresh', onRefresh);
      stopTheme();
      stopVisible();
      globalThis.clearInterval(timer);
    };
  }, [offline, request, token, location.pathname]);

  const selectTheme = useCallback((next: ThemePresetId) => {
    themeEpochRef.current += 1;
    setUiTheme((current) => ({ ...current, base_preset: next }));
    if (token && !offline && isOnline()) {
      void request('/api/actions/ui_theme.update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ base_preset: next }),
      }).then(() => triggerThemeRefresh()).catch(() => {});
    }
  }, [offline, request, token]);

  const cycleTheme = useCallback(() => {
    selectTheme(nextThemePreset(themeId));
  }, [selectTheme, themeId]);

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

  const logOut = useCallback(async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } catch {
      /* Still clear local session on network error. */
    }
    accessToken.current = undefined;
    setToken(undefined);
    setSync(initialSync);
    setBudget(undefined);
    setApprovalCount(0);
    setShellServices([]);
    clearServiceCache();
    setNoteCache((cache) => { cache.clear(); return new NoteCache(); });
    setLoginError('');
    setOffline(false);
    void navigate('/login', { replace: true });
  }, [navigate]);

  const pending = <p role="status" className="mut" style={{ padding: 24 }}>正在恢复登录…</p>;
  const signedIn = Boolean(token) || offline;
  const offlineRoute = location.pathname === '/'
    || /^\/notes(?:\/[0-7][0-9A-HJKMNP-TV-Z]{25})?\/?$/.test(location.pathname)
    || location.pathname === '/services'
    || location.pathname === '/settings'
    || (location.pathname === '/ai' && Boolean(desktopLocalModel()));
  const protectedOutlet = restoring ? pending : offline && !offlineRoute ? <Navigate to="/" replace />
    : signedIn ? <Outlet /> : (
    <Navigate to="/login" replace state={{ from: location.pathname + location.search + location.hash }} />
  );
  const isHome = location.pathname === '/';
  const isCustomizablePage = customizableRoute.test(location.pathname);
  const hasDesktop = Boolean(desktopWorkspace());
  const hasLocalModel = Boolean(desktopLocalModel());

  const visibleNav = useMemo(() => NAV_ITEMS.filter((item) => {
    if (item.to === '/workspaces' && !hasDesktop) return false;
    if (offline) {
      return item.to === '/' || item.to === '/notes' || item.to === '/services' || item.to === '/settings' || (item.to === '/ai' && hasLocalModel);
    }
    return true;
  }), [hasDesktop, hasLocalModel, offline]);

  const mainNav = visibleNav.filter((item) => item.group === 'main');
  const opsNav = visibleNav.filter((item) => item.group === 'ops');
  const mobilePrimary = visibleNav.filter((item) => MOBILE_PRIMARY.has(item.to));
  const mobileRest = visibleNav.filter((item) => !MOBILE_PRIMARY.has(item.to) && !MOBILE_HIDE.has(item.to));
  const mobileRestActive = mobileRest.some((item) => item.to === location.pathname || (item.to !== '/' && location.pathname.startsWith(item.to)));

  const badServices = shellServices.filter((s) => Boolean(s.last_error)).length;
  const healthyServices = shellServices.length - badServices;
  const budgetPct = budget ? Math.min(100, Math.round((budget.month_cost / Math.max(0.01, budget.monthly_limit)) * 100)) : 0;
  const budgetCls = budget?.status === 'exceeded' ? 'r' : budget?.status === 'warning' ? 'w' : '';

  const themeSwitcher = (
    <button
      type="button"
      className="pill theme-btn"
      onClick={cycleTheme}
      title={`外观配色：${themeMeta.label}（点击一键切换）`}
      aria-label={`切换外观配色（当前：${themeMeta.label}）`}
    >
      <Icon name="palette" small />
      <span>{themeMeta.shortLabel}</span>
    </button>
  );

  const widgetMatch = widgetPathRegex.exec(location.pathname);
  if (widgetMatch?.[1]) {
    const widgetId = widgetMatch[1];
    if (restoring) {
      return <div className="widget-win"><div className="widget-body">{pending}</div></div>;
    }
    if (!signedIn) {
      return (
        <div className="widget-win">
          <div className="widget-body col" style={{ gap: 8 }}>
            <div className="card col" style={{ gap: 8 }}>
              <strong>需要先登录 Selfhub</strong>
              <div className="mut">请在主窗口登录后再打开独立卡片小窗。</div>
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  const wb = desktopWidget();
                  if (wb) void wb.reattachCard(widgetId);
                  else void navigate('/login');
                }}
              >
                {desktopWidget() ? '↩ 回到主窗口登录' : '前往登录页'}
              </button>
            </div>
          </div>
        </div>
      );
    }
    return <WidgetPage cardId={widgetId} request={request} offline={offline} />;
  }

  if (!signedIn && location.pathname === '/login') {
    return (
      <div className="login">
        <div className="card col">
          <div className="row">
            <div className="brand" style={{ padding: 0 }}>
              <div className="logo"><Icon name="ai" /></div>
              <span>Selfhub</span>
            </div>
            <span className="sp" />
            {themeSwitcher}
          </div>
          <div className="mut">你的个人工作台 · 笔记、任务、AI 与本机工作区</div>
          {restoring ? pending : (
            <form className="col" onSubmit={(event) => void logIn(event)}>
              {loginError && <div className="bar r" role="alert">{loginError}</div>}
              <label className="f" htmlFor="password">
                账号 self 的密码
                <input id="password" name="password" type="password" autoComplete="current-password" placeholder="请输入密码" required disabled={loggingIn} />
              </label>
              <label className="f" htmlFor="deviceName">
                设备名称（选填）
                <input id="deviceName" name="deviceName" maxLength={80} placeholder="例如：家用台式机" disabled={loggingIn} />
              </label>
              <button type="submit" className="btn sp" style={{ width: '100%' }} disabled={loggingIn}>
                {loggingIn ? '正在登录…' : '登录'}
              </button>
            </form>
          )}
        </div>
      </div>
    );
  }

  const fitClass = location.pathname === '/ai'
    ? ' fit fit-ai'
    : location.pathname.startsWith('/notes')
      ? ' fit fit-notes'
      : '';

  return (
    <div className={`app-shell${hasDesktop ? ' is-desktop' : ''}`}>
      {signedIn && (
        <aside className="side">
          <div className="brand">
            <div className="logo"><Icon name="ai" /></div>
            <span className="sp">Selfhub</span>
            {desktopStatus && (
              <Link
                to="/settings#desktop-update"
                className={`bd ${desktopStatus.phase === 'downloaded' ? 'ok' : desktopStatus.phase === 'error' ? 'warn' : 'info'}`}
                style={{ textDecoration: 'none', fontSize: 11, WebkitAppRegion: 'no-drag' } as CSSProperties}
                title={desktopStatus.phase === 'downloaded'
                  ? `新版 v${desktopStatus.availableVersion ?? ''} 已下载，点击前往安装`
                  : `桌面端 v${desktopStatus.version}（点击查看或检查更新）`}
              >
                v{desktopStatus.version}
              </Link>
            )}
          </div>
          <nav className="side-nav" aria-label="主导航">
            <div className="grp">工作台</div>
            {mainNav.map((item) => (
              <NavLink key={item.to} to={item.to} end={item.end} className="nav">
                <Icon name={item.icon} />
                <strong>{item.label}</strong>
              </NavLink>
            ))}
            {opsNav.length > 0 && (
              <>
                <div className="grp">运维与系统</div>
                {opsNav.map((item) => (
                  <NavLink key={item.to} to={item.to} end={item.end} className="nav">
                    <Icon name={item.icon} />
                    <strong>{item.label}</strong>
                    {item.to === '/activity' && !offline && approvalCount > 0 && <em>{approvalCount}</em>}
                  </NavLink>
                ))}
              </>
            )}
          </nav>
          <div className="fill" />
          <div className="me">
            <div className="av">S</div>
            <div className="sp" style={{ minWidth: 0 }}>
              <b>self</b>
              <small>
                {hasDesktop
                  ? (desktopStatus ? `桌面客户端 v${desktopStatus.version}` : '桌面客户端')
                  : '网页端'}
              </small>
            </div>
            {desktopStatus?.phase === 'downloaded' && (
              <Link to="/settings#desktop-update" className="bd ok" style={{ textDecoration: 'none', fontSize: 11 }}>
                有新版
              </Link>
            )}
          </div>
        </aside>
      )}

      <main className="app-main">
        {signedIn && (
          <header className="top">
            {!isHome && (
              <Link to="/" className="btn ghost sm" style={{ textDecoration: 'none' }}>← 首页</Link>
            )}
            <h1>{currentTitle(location.pathname)}</h1>
            <div className="tstats">
              <div
                ref={budgetTileRef}
                className={`tstat ${budgetCls}${popOpen ? ' open' : ''}`}
                role="button"
                tabIndex={0}
                aria-expanded={popOpen}
                onClick={() => setPopOpen((v) => !v)}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setPopOpen((v) => !v); } }}
              >
                <span className="k">本月模型费用</span>
                <span className="v">
                  {offline || !budget ? '—' : `$${budget.month_cost.toFixed(2)}`}
                  {budget && !offline && <small> / {budget.monthly_limit}</small>}
                </span>
                <div className={`pbar ${budgetCls}`}>
                  <i style={{ width: `${offline || !budget ? 0 : budgetPct}%` }} />
                </div>
                {budget && !offline && (
                  <div className="tpop" onClick={(e) => e.stopPropagation()}>
                    <h5>
                      月度预算
                      <span className={`bd ${budgetCls === 'w' ? 'warn' : budgetCls === 'r' ? 'bad' : 'ok'}`}>
                        {budget.status === 'exceeded' ? '已超限' : budgetCls === 'w' ? '接近上限' : '正常'}
                      </span>
                    </h5>
                    <div className="ln"><span>今日已用</span><b>${budget.today_cost.toFixed(4)}</b></div>
                    <div className="ln"><span>预警线</span><b>{Math.round(budget.warning_ratio * 100)}%</b></div>
                    <div className="ln"><span>超限后</span><b>拒绝多步自动运行</b></div>
                    <div style={{ marginTop: 8 }}>
                      <button type="button" className="btn sm ghost" style={{ width: '100%' }}
                        onClick={() => { setPopOpen(false); void navigate('/ai'); }}>
                        打开 AI 面板 →
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <button
                type="button"
                className={`tstat${!offline && approvalCount > 0 ? ' w' : ''}`}
                disabled={offline}
                onClick={() => void navigate('/activity')}
              >
                <span className="k">待审批</span>
                <span className="v">{offline ? '—' : approvalCount}<small> 项</small></span>
              </button>

              <button
                type="button"
                className={`tstat${badServices > 0 ? ' r' : ''}`}
                onClick={() => void navigate('/services')}
              >
                <span className="k">本机服务</span>
                <span className="v">{healthyServices}<small> / {shellServices.length} 正常</small></span>
              </button>
            </div>
            <div className="sp" />
            {isCustomizablePage && (
              <button
                type="button"
                className={`pill top-icon-btn${layoutEditing ? ' on' : ''}`}
                onClick={triggerPageLayoutEditToggle}
                title={layoutEditing ? '完成卡片编排' : '编排本页卡片'}
                aria-label={layoutEditing ? '完成卡片编排' : '编排本页卡片'}
              >
                <Icon name={layoutEditing ? 'check' : 'grid'} small />
                <span className="desk-only">{layoutEditing ? '完成' : '编排'}</span>
              </button>
            )}
            <Link
              to="/settings"
              className={`pill top-icon-btn mobile-only${location.pathname === '/settings' ? ' on' : ''}`}
              title="设置"
              aria-label="设置"
              style={{ textDecoration: 'none' }}
            >
              <Icon name="settings" small />
            </Link>
            {themeSwitcher}
            <div className="mobile-status-wrap" ref={mobilePopRef}>
              <button
                type="button"
                className="pill status-trigger"
                aria-expanded={mobilePopOpen}
                onClick={() => setMobilePopOpen((v) => !v)}
              >
                <span className={`dot ${offline ? 'off' : ''}`} />
                <span>{offline ? '离线只读' : '在线'}</span>
              </button>
              {mobilePopOpen && (
                <div className="mobile-status-pop" role="dialog" aria-label="运行概况">
                  <div className="row" style={{ marginBottom: 4 }}>
                    <strong style={{ fontSize: 13 }}>运行概况</strong>
                    <span className="sp" />
                    <span className={`bd ${offline ? 'warn' : 'ok'}`}>{offline ? '离线只读' : '已连云端'}</span>
                  </div>
                  <div className="ln">
                    <span>本月模型费用</span>
                    <b>{offline || !budget ? '—' : `$${budget.month_cost.toFixed(2)} / $${budget.monthly_limit}`}</b>
                  </div>
                  {budget && !offline && (
                    <div className={`pbar ${budgetCls}`} style={{ margin: '4px 0' }}>
                      <i style={{ width: `${budgetPct}%` }} />
                    </div>
                  )}
                  <div className="ln">
                    <span>待处理审批</span>
                    <button
                      type="button"
                      className={`bd ${!offline && approvalCount > 0 ? 'warn' : 'ok'}`}
                      disabled={offline}
                      onClick={() => { setMobilePopOpen(false); void navigate('/activity'); }}
                    >
                      {offline ? '离线' : `${approvalCount} 项 →`}
                    </button>
                  </div>
                  <div className="ln">
                    <span>本机服务</span>
                    <button
                      type="button"
                      className={`bd ${badServices > 0 ? 'bad' : 'ok'}`}
                      onClick={() => { setMobilePopOpen(false); void navigate('/services'); }}
                    >
                      {healthyServices} / {shellServices.length} 正常 →
                    </button>
                  </div>
                </div>
              )}
            </div>
          </header>
        )}

        <div className={`view${fitClass}`}>
          {offline && (
            <p className="bar y" role="status">离线缓存，只读。联网并恢复登录后可继续同步。</p>
          )}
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
              <Route path="/cards" element={<CardsPage request={request} offline={offline} />} />
              <Route path="/settings" element={(
                <SettingsPage
                  request={request}
                  offline={offline}
                  sync={sync}
                  theme={themeId}
                  uiTheme={uiTheme}
                  desktopStatus={desktopStatus}
                  onSelectTheme={selectTheme}
                  onLogout={logOut}
                />
              )} />
            </Route>
            <Route path="*" element={
              <div className="card col" style={{ alignItems: 'flex-start' }}>
                <h2 style={{ margin: 0 }}>找不到页面</h2>
                <p className="mut" style={{ margin: 0 }}>访问的网页路径不存在。</p>
                <Link to="/" className="btn sm" style={{ textDecoration: 'none' }}>返回首页</Link>
              </div>
            } />
          </Routes>
        </div>
      </main>

      <FloatDock request={request} signedIn={signedIn} offline={offline} />

      {signedIn && (
        <>
          <div className="bottom" role="navigation" aria-label="移动端导航">
            {mobilePrimary.map((item) => (
              <NavLink key={item.to} to={item.to} end={item.end}>
                <Icon name={item.icon} />
                <span>{item.label}</span>
              </NavLink>
            ))}
            {mobileRest.length > 0 && (
              <button
                type="button"
                className={mobileRestActive || sheetOpen ? 'on' : ''}
                onClick={() => setSheetOpen((v) => !v)}
              >
                <Icon name="plus" />
                <span>更多</span>
                {!offline && approvalCount > 0 && <em>{approvalCount}</em>}
              </button>
            )}
          </div>
          {mobileRest.length > 0 && (
            <div className={`sheet${sheetOpen ? ' show' : ''}`}>
              {mobileRest.map((item) => (
                <NavLink key={item.to} to={item.to} onClick={() => setSheetOpen(false)}>
                  <Icon name={item.icon} />
                  <span>{item.label}</span>
                  {item.to === '/activity' && !offline && approvalCount > 0 && <em>{approvalCount}</em>}
                </NavLink>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
