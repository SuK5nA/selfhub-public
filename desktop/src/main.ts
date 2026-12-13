import { app, BrowserWindow, dialog, ipcMain, Menu, session, Tray, type IpcMainInvokeEvent, type MenuItem } from 'electron';
import type { LocalModelErrorCode } from '../../shared/dist/ai.js';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { persistWindowState, readWindowState } from './window-state.js';
import { startLocalService } from './local-service.js';
import { createRuntimeConnection } from './runtime-connection.js';
import { createWorkspaceCatalog, installWorkspaceBridge, workspaceCommandHandler } from './workspace-bridge.js';
import { startUpdater, type UpdateEvent } from './updater.js';
import { createLocalModel, validLocalMessages } from './local-model.js';
import type { DesktopUpdateStatus } from '../../shared/dist/cards.js';
import { isAllowedDesktopPage } from './widget-rules.js';
import { installWidgetWindows } from './widget-windows.js';

const origin = 'https://hub.sukuna.xin';
const eventStream = 'wss://hub.sukuna.xin/api/events/stream';
const appId = 'xin.sukuna.selfhub';
let desktopWindow: BrowserWindow | undefined;
let tray: Tray | undefined;
let quitting = false;
let stopLocalService: (() => void) | undefined;
let stopRuntime: (() => void) | undefined;
let closeWidgets: (() => void) | undefined;
let updater: ReturnType<typeof startUpdater>;
const assetRoute = /^\/(?:assets|icons)\/[A-Za-z0-9_-]+\.(?:js|css|png)$/;
const apiRoute = /^\/api\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const assetTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.png', 'image/png'],
  ['.webmanifest', 'application/manifest+json'],
]);
const contentSecurityPolicy = [
  "default-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "object-src 'none'",
  "worker-src 'none'",
  'script-src ' + origin + '/assets/',
  'style-src ' + origin + '/assets/',
  "img-src 'self'",
  "connect-src 'self' " + eventStream,
].join('; ');

type DesktopEvent = 'startup' | 'exit' | 'window_state_read_failed' | 'window_state_write_failed'
  | 'load_failed' | 'renderer_gone' | 'startup_failed' | 'uncaught_exception' | 'login_item_failed'
  | 'local_service_failed' | 'runtime_connection_failed' | 'local_model_chat' | UpdateEvent;
const launchId = randomUUID();

function logDesktop(event: DesktopEvent, code?: number | LocalModelErrorCode, requestId: string = launchId, durationMs?: number) {
  try {
    const directory = join(app.getPath('userData'), 'logs');
    mkdirSync(directory, { recursive: true });
    const path = join(directory, 'desktop.log');
    if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) >= 256 * 1024) writeFileSync(path, '');
    appendFileSync(path, JSON.stringify({
      time: new Date().toISOString(), request_id: requestId, event, code, duration_ms: durationMs,
    }) + '\n', 'utf8');
  } catch {
    console.error('Selfhub could not write its desktop log.');
  }
}

function installLocalModel(window: BrowserWindow) {
  const model = createLocalModel();
  const prefix = 'selfhub:local-model:';
  let active: { id: string; controller: AbortController } | undefined;
  function isAiPage(address: string) {
    const url = URL.parse(address);
    return url?.origin === origin && url.pathname === '/ai';
  }
  function allowed(event: IpcMainInvokeEvent) {
    const frame = event.senderFrame;
    return !window.isDestroyed() && event.sender === window.webContents && frame
      && frame === window.webContents.mainFrame && isAiPage(frame.url);
  }
  const reject = (error: LocalModelErrorCode) => ({ ok: false as const, error });
  ipcMain.handle(prefix + 'status', (event) => allowed(event) ? model.status()
    : { ready: false, error: 'local_model_forbidden' });
  ipcMain.handle(prefix + 'chat', async (event, id: unknown, messages: unknown) => {
    if (!allowed(event)) return reject('local_model_forbidden');
    if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
      || !validLocalMessages(messages)) return reject('local_model_invalid');
    if (active) return reject('local_model_busy');
    const controller = new AbortController();
    active = { id, controller };
    const start = performance.now();
    try {
      const result = await model.chat({ messages }, (text) => {
        if (!controller.signal.aborted && allowed(event)) window.webContents.send(prefix + 'delta', { requestId: id, text });
      }, controller.signal);
      logDesktop('local_model_chat', result.ok ? undefined : result.error, id, Math.round(performance.now() - start));
      return controller.signal.aborted ? reject('local_model_aborted')
        : allowed(event) ? result : reject('local_model_forbidden');
    } finally {
      active = undefined;
    }
  });
  ipcMain.handle(prefix + 'abort', (event, id: unknown) => {
    if (!allowed(event)) return reject('local_model_forbidden');
    if (active && active.id === id) active.controller.abort();
  });
  const cancel = () => active?.controller.abort();
  window.on('close', cancel);
  window.webContents.on('render-process-gone', cancel);
  window.webContents.on('did-start-navigation', ({ isMainFrame, isSameDocument, url }) => {
    if (isMainFrame && (!isSameDocument || !isAiPage(url))) cancel();
  });
  window.once('closed', () => {
    cancel();
    for (const name of ['status', 'chat', 'abort']) ipcMain.removeHandler(prefix + name);
  });
}

function showDesktop() {
  const window = desktopWindow;
  if (!window || quitting) return;
  if (window.isMinimized()) window.restore();
  if (!window.isVisible()) window.show();
  window.focus();
}

function quitDesktop() {
  app.quit();
}

function isLoginItemEnabled() {
  return app.getLoginItemSettings({ path: process.execPath }).launchItems.some(
    (item) => item.name === appId && item.scope === 'user' && item.args.length === 0 && item.enabled,
  );
}

function toggleLoginItem(item: MenuItem) {
  const requested = item.checked;
  let enabled = !requested;
  try {
    app.setLoginItemSettings({ name: appId, path: process.execPath, openAtLogin: requested });
    enabled = isLoginItemEnabled();
    if (enabled === requested) return;
  } catch {
    // Retain the last known state if Windows cannot report the result.
  }
  item.checked = enabled;
  logDesktop('login_item_failed');
  showDesktop();
  if (desktopWindow) {
    void dialog.showMessageBox(desktopWindow, {
      type: 'warning',
      title: 'Selfhub',
      message: '无法更改开机启动设置。',
      detail: '请检查 Windows 的启动应用设置后重试。',
    }).catch(() => {});
  }
}

function installTray() {
  const icon = app.isPackaged
    ? join(process.resourcesPath, 'selfhub.ico')
    : join(app.getAppPath(), 'build', 'selfhub.ico');
  const iconTray = new Tray(icon);
  tray = iconTray;
  iconTray.setToolTip('Selfhub v' + app.getVersion());
  iconTray.on('click', showDesktop);
  iconTray.on('right-click', () => {
    let checked = false;
    let enabled = true;
    try {
      checked = isLoginItemEnabled();
    } catch {
      enabled = false;
      logDesktop('login_item_failed');
    }
    const status = updater?.getStatus();
    const updateItem = status?.phase === 'downloaded'
      ? { label: `重启安装 v${status.availableVersion ?? ''}`, click: () => { void updater?.install(); } }
      : status?.phase === 'downloading'
        ? {
            label: `正在下载 v${status.availableVersion ?? ''} (${status.percent ?? 0}%)`,
            click: () => { updater?.check({ manual: true, showDialog: true }); },
          }
        : status?.phase !== 'unavailable'
          ? { label: '检查更新', click: () => { updater?.check({ manual: true, showDialog: true }); } }
          : null;
    iconTray.popUpContextMenu(Menu.buildFromTemplate([
      { label: `Selfhub v${app.getVersion()}`, enabled: false },
      { type: 'separator' },
      { label: '打开 Selfhub', click: showDesktop },
      { label: '开机启动', type: 'checkbox', checked, enabled, click: toggleLoginItem },
      ...(updateItem ? [updateItem] : []),
      { type: 'separator' },
      { label: '退出', click: quitDesktop },
    ]));
  });
}

function installMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Selfhub', submenu: [{ label: '退出', click: quitDesktop }] },
    { role: 'editMenu', label: '编辑' },
    { label: '帮助', submenu: [{
      label: '关于 Selfhub',
      click: () => {
        const options = {
          type: 'info' as const, title: '关于 Selfhub', message: 'Selfhub', detail: '版本 ' + app.getVersion(),
        };
        if (desktopWindow) dialog.showMessageBoxSync(desktopWindow, options);
      },
    }] },
  ]));
}

function isLocalPage(url: URL) {
  return isAllowedDesktopPage(origin, url.href);
}

function isLocalResource(url: URL) {
  return url.origin === origin
    && (isLocalPage(url) || assetRoute.test(url.pathname) || url.pathname === '/manifest.webmanifest');
}

async function serveLocal(url: URL) {
  const filename = isLocalPage(url) ? 'index.html' : url.pathname.slice(1);
  // Only fixed filenames and validated one-segment asset names reach the filesystem.
  const mediaType = assetTypes.get(extname(filename));
  if (!mediaType) return new Response(null, { status: 404 });
  try {
    const file = await readFile(join(app.getAppPath(), 'dist', 'renderer', filename));
    return new Response(new Uint8Array(file), {
      headers: {
        'Content-Type': mediaType,
        'Content-Security-Policy': contentSecurityPolicy,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'X-Selfhub-Content': 'app.asar',
      },
    });
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
    return new Response(null, { status: missing ? 404 : 500 });
  }
}

async function openDesktop() {
  const desktopSession = session.fromPartition('persist:selfhub-desktop');
  const userData = app.getPath('userData');
  const version = app.getVersion();
  const localError = () => logDesktop('local_service_failed');
  const runtime = createRuntimeConnection(
    desktopSession, origin, version, join(userData, 'runtime-credential.bin'),
    () => logDesktop('runtime_connection_failed'),
    () => {
      if (desktopWindow) {
        void dialog.showMessageBox(desktopWindow, {
          type: 'warning', title: 'Selfhub', message: '桌面运行时需要重新登录。',
          detail: '请在 Selfhub 登录页重新登录，以恢复桌面运行时。',
        }).catch(() => {});
      }
    },
  );
  stopRuntime = runtime.stop;
  const catalog = createWorkspaceCatalog(runtime);
  const local = await startLocalService(version, localError, catalog.find, catalog.count, join(userData, 'workspace-snapshots')).catch(() => {
    localError();
    return undefined;
  });
  stopLocalService = local?.stop;
  if (local) runtime.setWorkspaceHandler(workspaceCommandHandler(catalog, local));
  if (quitting) { stopLocalService?.(); return; }
  desktopSession.setPermissionCheckHandler(() => false);
  desktopSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  desktopSession.on('will-download', (event) => event.preventDefault());

  desktopSession.webRequest.onBeforeRequest((details, callback) => {
    const url = new URL(details.url);
    const local = isLocalResource(url);
    // Session.fetch also passes through webRequest, without a renderer frame.
    const fromMain = details.resourceType === 'other' && details.webContentsId === undefined;
    const isApi = url.origin === origin && apiRoute.test(url.pathname)
      && (details.resourceType === 'xhr' || fromMain);
    const isStream = details.resourceType === 'webSocket' && details.url === eventStream;
    callback({ cancel: !local && !isApi && !isStream });
  });

  desktopSession.protocol.handle('https', async (request) => {
    const url = new URL(request.url);
    if (url.origin !== origin || url.username || url.password) return new Response(null, { status: 403 });
    if (apiRoute.test(url.pathname)) {
      if (request.method !== 'GET' && request.method !== 'POST') return new Response(null, { status: 405 });
      try {
        // Use the same cookie jar and Chromium's direct HTTPS handler. Keep the response body streaming.
        const response = await desktopSession.fetch(request, {
          bypassCustomProtocolHandlers: true,
          credentials: 'include',
          redirect: 'error',
          cache: 'no-store',
        });
        if (request.method === 'POST') runtime.observeAuth(url.pathname, response);
        return response;
      } catch {
        return new Response(null, { status: 502 });
      }
    }
    if (request.method !== 'GET' || !isLocalResource(url)) return new Response(null, { status: 404 });
    return serveLocal(url);
  });

  const savedWindow = await readWindowState(() => logDesktop('window_state_read_failed'));
  const window = new BrowserWindow({
    ...savedWindow.bounds,
    show: false,
    title: 'Selfhub',
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#00000000',
      symbolColor: '#94a3b8',
      height: 36,
    },
    webPreferences: {
      session: desktopSession,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
      preload: fileURLToPath(new URL('./workspace-preload.cjs', import.meta.url)),
    },
  });
  desktopWindow = window;
  installWorkspaceBridge(window, origin, catalog, local);
  installLocalModel(window);
  const widgets = installWidgetWindows(window, desktopSession, origin, showDesktop, () => quitting);
  closeWidgets = widgets.closeAll;
  window.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    window.hide();
  });
  persistWindowState(window, () => logDesktop('window_state_write_failed'));
  installMenu();
  installTray();
  if (savedWindow.maximized) window.maximize();
  window.show();
  updater = startUpdater(window, logDesktop, (status: DesktopUpdateStatus) => {
    if (tray) {
      const tip = status.phase === 'downloading'
        ? `Selfhub v${status.version} · 下载 v${status.availableVersion ?? ''} (${status.percent ?? 0}%)`
        : status.phase === 'downloaded'
          ? `Selfhub v${status.version} · 新版 v${status.availableVersion ?? ''} 待安装`
          : `Selfhub v${status.version}`;
      tray.setToolTip(tip);
    }
    if (!window.isDestroyed()) {
      window.webContents.send('selfhub:desktop:status-changed', status);
    }
  });
  const desktopPrefix = 'selfhub:desktop:';
  const desktopAllowed = (event: IpcMainInvokeEvent) => {
    const frame = event.senderFrame;
    return !window.isDestroyed() && event.sender === window.webContents && frame
      && frame === window.webContents.mainFrame && isLocalPage(new URL(frame.url));
  };
  ipcMain.handle(desktopPrefix + 'get-status', (event) => {
    if (!desktopAllowed(event)) throw new Error('forbidden');
    return updater?.getStatus() ?? { version: app.getVersion(), phase: 'unavailable' };
  });
  ipcMain.handle(desktopPrefix + 'check-updates', (event) => {
    if (!desktopAllowed(event)) throw new Error('forbidden');
    return updater?.checkManual() ?? { version: app.getVersion(), phase: 'unavailable' };
  });
  ipcMain.handle(desktopPrefix + 'install-update', async (event) => {
    if (!desktopAllowed(event)) return { ok: false };
    return { ok: Boolean(await updater?.install()) };
  });
  window.once('closed', () => {
    for (const name of ['get-status', 'check-updates', 'install-update']) ipcMain.removeHandler(desktopPrefix + name);
    desktopWindow = undefined;
  });
  window.webContents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame || !isLocalPage(new URL(event.url))) event.preventDefault();
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  let loadFailed = false;
  function showLoadFailure(code?: number) {
    if (quitting || loadFailed || window.isDestroyed()) return;
    loadFailed = true;
    logDesktop('load_failed', code);
    void dialog.showMessageBox(window, {
      type: 'error',
      title: 'Selfhub 加载失败',
      message: '无法打开 Selfhub。',
      detail: '请关闭窗口后重试。若问题持续，请检查本地日志。',
    }).catch(() => {});
  }
  window.webContents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
    if (isMainFrame && code !== -3) showLoadFailure(code);
  });
  window.webContents.on('did-frame-navigate', (_event, _url, statusCode, _statusText, isMainFrame) => {
    if (isMainFrame && statusCode >= 400) showLoadFailure(statusCode);
  });
  window.webContents.on('render-process-gone', (_event, details) => {
    if (details.reason !== 'clean-exit') logDesktop('renderer_gone', details.exitCode);
  });
  try {
    await window.loadURL(origin + '/');
  } catch {
    showLoadFailure();
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setAppUserModelId(appId);
  process.on('uncaughtExceptionMonitor', () => logDesktop('uncaught_exception'));
  app.on('quit', (_event, code) => logDesktop('exit', code));
  app.on('second-instance', showDesktop);
  app.on('before-quit', () => {
    quitting = true;
    closeWidgets?.();
    updater?.stop();
    stopRuntime?.();
    stopLocalService?.();
  });
  app.on('will-quit', () => {
    app.removeListener('second-instance', showDesktop);
    tray?.destroy();
    tray = undefined;
  });
  app.on('window-all-closed', () => app.quit());
  void app.whenReady().then(() => {
    logDesktop('startup');
    return openDesktop();
  }).catch(() => {
    stopRuntime?.();
    stopLocalService?.();
    logDesktop('startup_failed');
    dialog.showErrorBox('Selfhub 启动失败', '无法启动 Selfhub。请检查本地日志后重试。');
    app.exit(1);
  });
}
