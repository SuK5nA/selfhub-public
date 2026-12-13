import { app, dialog, type BrowserWindow } from 'electron';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { DesktopUpdateStatus } from '../../shared/dist/cards.js';

const feed = new URL('https://hub.sukuna.xin/desktop/updates/windows/x64/');
const checkDelayMs = 5_000;

export type UpdateEvent = 'update_check_started' | 'update_available' | 'update_current'
  | 'update_downloaded' | 'update_deferred' | 'update_install_requested' | 'update_failed';

export function startUpdater(
  window: BrowserWindow,
  log: (event: UpdateEvent, code?: number) => void,
  onStatus?: (status: DesktopUpdateStatus) => void,
) {
  const canAutoUpdate = app.isPackaged && process.platform === 'win32'
    && existsSync(join(dirname(process.execPath), 'Uninstall ' + basename(process.execPath)));

  let status: DesktopUpdateStatus = {
    version: app.getVersion(),
    phase: canAutoUpdate ? 'idle' : 'unavailable',
    ...(canAutoUpdate ? {} : { message: '当前为开发或免安装模式，请覆盖安装更新包' }),
  };

  function updateStatus(patch: Partial<DesktopUpdateStatus>) {
    status = { ...status, ...patch, version: app.getVersion() };
    if (!window.isDestroyed()) {
      window.setProgressBar(status.phase === 'downloading' ? (status.percent ?? 0) / 100 : -1);
    }
    onStatus?.(status);
  }

  let stopped = false;
  let running = false;
  let installing = false;
  let autoUpdaterRef: Awaited<ReturnType<typeof load>> | undefined;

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
    autoUpdater.on('download-progress', (progress: { percent?: number }) => {
      if (stopped) return;
      const pct = Math.max(0, Math.min(100, Math.round(progress.percent ?? 0)));
      updateStatus({
        phase: 'downloading',
        percent: pct,
        message: status.availableVersion ? `正在下载 v${status.availableVersion}（${pct}%）` : `正在下载更新（${pct}%）`,
      });
    });
    autoUpdater.on('error', () => {
      if (installing) {
        installing = false;
        log('update_failed');
        updateStatus({ phase: 'error', percent: undefined, message: '安装更新失败，请手动下载安装包覆盖安装' });
      }
    });
    autoUpdaterRef = autoUpdater;
    return autoUpdater;
  };
  let updater: ReturnType<typeof load> | undefined;

  async function promptInstall() {
    if (stopped || window.isDestroyed() || !autoUpdaterRef || !status.availableVersion) return false;
    const { response } = await dialog.showMessageBox(window, {
      type: 'info',
      title: 'Selfhub 更新',
      message: '新版 Selfhub 已下载',
      detail: '版本 ' + status.availableVersion,
      buttons: ['重启安装', '稍后'],
      defaultId: 1,
      cancelId: 1,
    });
    if (stopped) return false;
    if (response !== 0) {
      log('update_deferred');
      return false;
    }
    installing = true;
    log('update_install_requested');
    autoUpdaterRef.quitAndInstall(true, true);
    return true;
  }

  async function runCheck(showDialog: boolean): Promise<DesktopUpdateStatus> {
    if (stopped) return status;
    if (!canAutoUpdate) {
      if (showDialog && !window.isDestroyed()) {
        void dialog.showMessageBox(window, {
          type: 'info',
          title: '桌面版本信息',
          message: `当前版本：v${app.getVersion()}`,
          detail: status.message ?? '开发或免安装模式不支持在线自动更新。',
        });
      }
      return status;
    }
    if (status.phase === 'downloaded') {
      if (showDialog) void promptInstall();
      return status;
    }
    if (running) {
      if (showDialog && !window.isDestroyed()) {
        const isDl = status.phase === 'downloading';
        void dialog.showMessageBox(window, {
          type: 'info',
          title: '检查更新',
          message: isDl
            ? `正在下载新版 v${status.availableVersion ?? ''}（${status.percent ?? 0}%）`
            : '正在检查更新…',
          detail: '请稍候，下载完成后会自动弹出安装提示；也可在「设置 → 桌面客户端与更新」查看实时进度。',
        });
      }
      return status;
    }

    running = true;
    log('update_check_started');
    updateStatus({ phase: 'checking', percent: undefined, message: '正在检查更新…' });
    try {
      updater ??= load();
      const autoUpdater = await updater;
      if (stopped) return status;
      const result = await autoUpdater.checkForUpdates();
      if (stopped || !result) return status;
      if (!result.isUpdateAvailable) {
        log('update_current');
        updateStatus({
          phase: 'current',
          availableVersion: undefined,
          percent: undefined,
          message: `当前已是最新版本 v${app.getVersion()}`,
        });
        if (showDialog && !window.isDestroyed()) {
          void dialog.showMessageBox(window, {
            type: 'info',
            title: '检查更新',
            message: '当前已是最新版本',
            detail: `当前桌面端版本：v${app.getVersion()}`,
          });
        }
        return status;
      }
      const nextVersion = result.updateInfo.version;
      log('update_available');
      updateStatus({
        phase: 'downloading',
        availableVersion: nextVersion,
        percent: 0,
        message: `发现新版 v${nextVersion}，正在后台下载…`,
      });
      await autoUpdater.downloadUpdate();
      if (stopped || window.isDestroyed()) return status;
      log('update_downloaded');
      updateStatus({
        phase: 'downloaded',
        availableVersion: nextVersion,
        percent: 100,
        message: `新版 v${nextVersion} 已下载，等待重启安装`,
      });
      await promptInstall();
      return status;
    } catch (error) {
      if (stopped) return status;
      const value = error as { code?: unknown; statusCode?: unknown };
      const code = value?.code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' ? 404 : value?.statusCode;
      const numeric = typeof code === 'number' ? code : undefined;
      log('update_failed', numeric);
      const errMsg = numeric ? `检查或下载更新失败（HTTP ${numeric}）` : '检查或下载更新超时或网络失败，请稍后重试';
      updateStatus({ phase: 'error', percent: undefined, message: errMsg });
      if (showDialog && !window.isDestroyed()) {
        void dialog.showMessageBox(window, {
          type: 'warning',
          title: '检查更新失败',
          message: errMsg,
          detail: `当前桌面端版本：v${app.getVersion()}。可在「设置 → 桌面客户端与更新」或托盘再次重试。`,
        });
      }
      return status;
    } finally {
      running = false;
    }
  }

  const timer = canAutoUpdate ? setTimeout(() => { void runCheck(false); }, checkDelayMs) : undefined;
  return {
    getStatus: () => status,
    check(options?: { manual?: boolean; showDialog?: boolean }) {
      if (timer) clearTimeout(timer);
      const promise = runCheck(Boolean(options?.showDialog));
      return options?.manual ? status : promise;
    },
    checkManual: () => {
      if (timer) clearTimeout(timer);
      void runCheck(false);
      return status;
    },
    install: async () => {
      if (status.phase !== 'downloaded' || !autoUpdaterRef) return false;
      installing = true;
      log('update_install_requested');
      autoUpdaterRef.quitAndInstall(true, true);
      return true;
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (!window.isDestroyed()) window.setProgressBar(-1);
    },
  };
}
