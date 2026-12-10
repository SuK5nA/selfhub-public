import { app, dialog, type BrowserWindow } from 'electron';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const feed = new URL('https://selfhub.example.com/desktop/updates/windows/x64/');
const checkDelayMs = 5_000;

export type UpdateEvent = 'update_check_started' | 'update_available' | 'update_current'
  | 'update_downloaded' | 'update_deferred' | 'update_install_requested' | 'update_failed';

export function startUpdater(window: BrowserWindow, log: (event: UpdateEvent, code?: number) => void) {
  if (!app.isPackaged || process.platform !== 'win32'
    || !existsSync(join(dirname(process.execPath), 'Uninstall ' + basename(process.execPath)))) return;

  let stopped = false;
  let running = false;
  let prompted = false;
  let installing = false;
  const load = async () => {
    const { default: { autoUpdater } } = await import('electron-updater');
    autoUpdater.logger = null;
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.autoRunAppAfterInstall = true;
    autoUpdater.allowDowngrade = false;
    autoUpdater.disableDifferentialDownload = true;
    autoUpdater.netSession.webRequest.onBeforeRequest(({ url }, reply) => {
      const target = new URL(url);
      const entry = target.pathname.slice(feed.pathname.length);
      const allowed = target.origin === feed.origin && target.pathname.startsWith(feed.pathname)
        && !target.username && !target.password
        && (entry === 'latest.yml' || /^[\w.-]+\.exe$/i.test(entry));
      reply({ cancel: !allowed });
    });
    autoUpdater.on('error', () => {
      if (installing) {
        installing = false;
        log('update_failed');
      }
    });
    return autoUpdater;
  };
  let updater: ReturnType<typeof load> | undefined;

  async function check() {
    if (stopped || running || prompted) return;
    running = true;
    log('update_check_started');
    try {
      updater ??= load();
      const autoUpdater = await updater;
      if (stopped) return;
      const result = await autoUpdater.checkForUpdates();
      if (stopped || !result) return;
      if (!result.isUpdateAvailable) {
        log('update_current');
        return;
      }
      log('update_available');
      await autoUpdater.downloadUpdate();
      if (stopped || window.isDestroyed()) return;
      log('update_downloaded');
      prompted = true;
      const { response } = await dialog.showMessageBox(window, {
        type: 'info', title: 'Selfhub 更新', message: '新版 Selfhub 已下载',
        detail: '版本 ' + result.updateInfo.version,
        buttons: ['重启安装', '稍后'], defaultId: 1, cancelId: 1,
      });
      if (stopped) return;
      if (response !== 0) {
        log('update_deferred');
        return;
      }
      installing = true;
      log('update_install_requested');
      autoUpdater.quitAndInstall(true, true);
    } catch (error) {
      if (stopped) return;
      const value = error as { code?: unknown; statusCode?: unknown };
      const status = value?.code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' ? 404 : value?.statusCode;
      log('update_failed', typeof status === 'number' ? status : undefined);
    } finally {
      running = false;
    }
  }

  const timer = setTimeout(() => { void check(); }, checkDelayMs);
  return {
    check() {
      clearTimeout(timer);
      void check();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
