import type { DesktopBridge, LocalModelBridge, WidgetBridge, WorkspaceBridge } from '@selfhub/shared';

export function desktopWorkspace() {
  return (globalThis as typeof globalThis & { selfhubWorkspace?: WorkspaceBridge }).selfhubWorkspace;
}

export function desktopLocalModel() {
  return (globalThis as typeof globalThis & { selfhubLocalModel?: LocalModelBridge }).selfhubLocalModel;
}

export function desktopWidget() {
  return (globalThis as typeof globalThis & { selfhubWidget?: WidgetBridge }).selfhubWidget;
}

export function desktopShell() {
  return (globalThis as typeof globalThis & { selfhubDesktop?: DesktopBridge }).selfhubDesktop;
}

export function noteStorage() {
  try { return globalThis.localStorage; } catch { return undefined; }
}

export function confirmAction(message: string) {
  return globalThis.confirm(message);
}

export function isOnline() {
  return navigator.onLine;
}

export function onNetworkChange(becameOnline: () => void, becameOffline: () => void) {
  globalThis.addEventListener('online', becameOnline);
  globalThis.addEventListener('offline', becameOffline);
  return () => {
    globalThis.removeEventListener('online', becameOnline);
    globalThis.removeEventListener('offline', becameOffline);
  };
}

export function onPageVisible(callback: () => void) {
  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') callback();
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  return () => document.removeEventListener('visibilitychange', onVisibilityChange);
}

export async function registerServiceWorker() {
  await navigator.serviceWorker?.register('/service-worker.js');
}
