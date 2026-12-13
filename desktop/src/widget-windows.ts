import { BrowserWindow, ipcMain, screen, type IpcMainInvokeEvent, type Session } from 'electron';
import { fileURLToPath } from 'node:url';
import type { WidgetDetachOptions } from '../../shared/dist/cards.js';
import { isAllowedDesktopPage, isAllowedWidgetNavigation, isValidWidgetId, sanitizeWidgetBounds } from './widget-rules.js';

const MAX_WIDGET_WINDOWS = 6;
const CHANNEL_PREFIX = 'selfhub:widget:';

export function installWidgetWindows(
  mainWindow: BrowserWindow,
  desktopSession: Session,
  origin: string,
  showMainWindow: () => void,
  isQuitting: () => boolean,
) {
  const widgets = new Map<string, BrowserWindow>();

  function broadcastDetached() {
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send(CHANNEL_PREFIX + 'detached-changed', [...widgets.keys()]);
    }
  }

  function isFromMain(event: IpcMainInvokeEvent): boolean {
    const frame = event.senderFrame;
    return !mainWindow.isDestroyed()
      && event.sender === mainWindow.webContents
      && frame !== null
      && frame === mainWindow.webContents.mainFrame
      && isAllowedDesktopPage(origin, frame.url);
  }

  function findWidgetForSender(event: IpcMainInvokeEvent, cardId: string): BrowserWindow | undefined {
    if (!isValidWidgetId(cardId)) return undefined;
    const win = widgets.get(cardId);
    const frame = event.senderFrame;
    if (!win || win.isDestroyed() || event.sender !== win.webContents || !frame || frame !== win.webContents.mainFrame) {
      return undefined;
    }
    return isAllowedWidgetNavigation(origin, cardId, frame.url) ? win : undefined;
  }

  function canControlWidget(event: IpcMainInvokeEvent, cardId: unknown): cardId is string {
    if (!isValidWidgetId(cardId)) return false;
    return isFromMain(event) || findWidgetForSender(event, cardId) !== undefined;
  }

  function openOrFocusWidget(cardId: string, options?: WidgetDetachOptions) {
    const existing = widgets.get(cardId);
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore();
      if (typeof options?.x === 'number' || typeof options?.y === 'number') {
        const display = screen.getDisplayNearestPoint({
          x: Math.round(options.x ?? existing.getBounds().x),
          y: Math.round(options.y ?? existing.getBounds().y),
        });
        const next = sanitizeWidgetBounds({ ...options, width: existing.getBounds().width, height: existing.getBounds().height }, display.workArea);
        existing.setPosition(next.x, next.y);
      }
      existing.show();
      existing.focus();
      return { ok: true as const };
    }
    if (widgets.size >= MAX_WIDGET_WINDOWS) {
      return { ok: false as const, error: `最多同时打开 ${MAX_WIDGET_WINDOWS} 个独立小窗` };
    }

    const point = {
      x: typeof options?.x === 'number' && Number.isFinite(options.x) ? Math.round(options.x) : mainWindow.getBounds().x + 40,
      y: typeof options?.y === 'number' && Number.isFinite(options.y) ? Math.round(options.y) : mainWindow.getBounds().y + 40,
    };
    const display = screen.getDisplayNearestPoint(point);
    const bounds = sanitizeWidgetBounds(options, display.workArea);
    const alwaysOnTop = options?.alwaysOnTop ?? true;

    const win = new BrowserWindow({
      ...bounds,
      minWidth: 260,
      minHeight: 160,
      maxWidth: 680,
      maxHeight: 720,
      frame: false,
      resizable: true,
      alwaysOnTop,
      skipTaskbar: false,
      title: 'Selfhub 卡片小窗',
      webPreferences: {
        session: desktopSession,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        webviewTag: false,
        preload: fileURLToPath(new URL('./widget-preload.cjs', import.meta.url)),
      },
    });
    if (alwaysOnTop) win.setAlwaysOnTop(true, 'floating');

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-frame-navigate', (event) => {
      if (!event.isMainFrame || !isAllowedWidgetNavigation(origin, cardId, event.url)) {
        event.preventDefault();
      }
    });
    win.once('closed', () => {
      if (widgets.get(cardId) === win) {
        widgets.delete(cardId);
        broadcastDetached();
      }
    });

    widgets.set(cardId, win);
    broadcastDetached();
    void win.loadURL(`${origin}/widget/${cardId}`).catch(() => {
      if (!win.isDestroyed()) win.close();
    });
    return { ok: true as const };
  }

  ipcMain.handle(CHANNEL_PREFIX + 'detach', (event, cardId: unknown, options: unknown) => {
    if (!isFromMain(event) || !isValidWidgetId(cardId)) {
      return { ok: false, error: '当前页面不能打开独立卡片小窗' };
    }
    const opts = options && typeof options === 'object' ? (options as WidgetDetachOptions) : undefined;
    return openOrFocusWidget(cardId, opts);
  });

  ipcMain.handle(CHANNEL_PREFIX + 'reattach', (event, cardId: unknown) => {
    if (!canControlWidget(event, cardId)) return { ok: false };
    const win = widgets.get(cardId);
    if (win && !win.isDestroyed()) win.close();
    if (!isQuitting()) showMainWindow();
    return { ok: true };
  });

  ipcMain.handle(CHANNEL_PREFIX + 'close', (event, cardId: unknown) => {
    if (!canControlWidget(event, cardId)) return { ok: false };
    const win = widgets.get(cardId);
    if (win && !win.isDestroyed()) win.close();
    return { ok: true };
  });

  ipcMain.handle(CHANNEL_PREFIX + 'set-always-on-top', (event, cardId: unknown, alwaysOnTop: unknown) => {
    if (!canControlWidget(event, cardId) || typeof alwaysOnTop !== 'boolean') {
      return { ok: false, alwaysOnTop: false };
    }
    const win = widgets.get(cardId);
    if (!win || win.isDestroyed()) return { ok: false, alwaysOnTop: false };
    win.setAlwaysOnTop(alwaysOnTop, alwaysOnTop ? 'floating' : 'normal');
    return { ok: true, alwaysOnTop: win.isAlwaysOnTop() };
  });

  ipcMain.handle(CHANNEL_PREFIX + 'is-always-on-top', (event, cardId: unknown) => {
    if (!canControlWidget(event, cardId)) return false;
    const win = widgets.get(cardId);
    return Boolean(win && !win.isDestroyed() && win.isAlwaysOnTop());
  });

  ipcMain.handle(CHANNEL_PREFIX + 'list-detached', (event) => {
    if (!isFromMain(event)) return [];
    return [...widgets.keys()];
  });

  function closeAll() {
    for (const win of widgets.values()) {
      if (!win.isDestroyed()) win.close();
    }
    widgets.clear();
  }

  mainWindow.once('closed', () => {
    closeAll();
    for (const op of ['detach', 'reattach', 'close', 'set-always-on-top', 'is-always-on-top', 'list-detached']) {
      ipcMain.removeHandler(CHANNEL_PREFIX + op);
    }
  });

  return { closeAll, listDetached: () => [...widgets.keys()] };
}
