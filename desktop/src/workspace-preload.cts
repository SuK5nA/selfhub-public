import { contextBridge, ipcRenderer } from 'electron';
import type { WorkspaceBridge } from '../../shared/dist/workspaces.js';
import type { LocalModelBridge } from '../../shared/dist/ai.js';
import type { DesktopBridge, DesktopUpdateStatus, WidgetBridge, WidgetDetachOptions } from '../../shared/dist/cards.js';

const workspace: WorkspaceBridge = {
  workspaces: () => ipcRenderer.invoke('workspace:workspaces'),
  register: (name, excludes) => ipcRenderer.invoke('workspace:register', name, excludes),
  unregister: (id) => ipcRenderer.invoke('workspace:unregister', id),
  list: (id, path, depth) => ipcRenderer.invoke('workspace:list', id, path, depth),
  search: (id, path, keyword) => ipcRenderer.invoke('workspace:search', id, path, keyword),
  read: (id, path, maxBytes) => ipcRenderer.invoke('workspace:read', id, path, maxBytes),
  tier: (id, tier) => ipcRenderer.invoke('workspace:tier', id, tier),
  write: (input) => ipcRenderer.invoke('workspace:write', input),
  patch: (input) => ipcRenderer.invoke('workspace:patch', input),
  restore: (input) => ipcRenderer.invoke('workspace:restore', input),
  restoreBatch: (input) => ipcRenderer.invoke('workspace:restoreBatch', input),
  snapshots: (id) => ipcRenderer.invoke('workspace:snapshots', id),
  exec: (input) => ipcRenderer.invoke('workspace:exec', input),
  verify: (input) => ipcRenderer.invoke('workspace:verify', input),
};

contextBridge.exposeInMainWorld('selfhubWorkspace', workspace);

const localModelPrefix = 'selfhub:local-model:';
const localModel: LocalModelBridge = {
  status: () => ipcRenderer.invoke(localModelPrefix + 'status'),
  async chat(requestId, messages, onDelta) {
    const channel = localModelPrefix + 'delta';
    const receive = (_event: Electron.IpcRendererEvent, delta: { requestId: string; text: string }) => {
      if (delta.requestId === requestId) onDelta(delta.text);
    };
    ipcRenderer.on(channel, receive);
    try { return await ipcRenderer.invoke(localModelPrefix + 'chat', requestId, messages); }
    finally { ipcRenderer.removeListener(channel, receive); }
  },
  abort: (requestId) => ipcRenderer.invoke(localModelPrefix + 'abort', requestId),
};
contextBridge.exposeInMainWorld('selfhubLocalModel', localModel);

const widgetPrefix = 'selfhub:widget:';
const widgetBridge: WidgetBridge = {
  detachCard: (cardId: string, options?: WidgetDetachOptions) => ipcRenderer.invoke(widgetPrefix + 'detach', cardId, options),
  reattachCard: (cardId: string) => ipcRenderer.invoke(widgetPrefix + 'reattach', cardId),
  closeWidget: (cardId: string) => ipcRenderer.invoke(widgetPrefix + 'close', cardId),
  setAlwaysOnTop: (cardId: string, alwaysOnTop: boolean) => ipcRenderer.invoke(widgetPrefix + 'set-always-on-top', cardId, alwaysOnTop),
  isAlwaysOnTop: (cardId: string) => ipcRenderer.invoke(widgetPrefix + 'is-always-on-top', cardId),
  listDetached: () => ipcRenderer.invoke(widgetPrefix + 'list-detached'),
  onDetachedChange(listener) {
    const channel = widgetPrefix + 'detached-changed';
    const handler = (_event: Electron.IpcRendererEvent, ids: string[]) => listener(ids);
    ipcRenderer.on(channel, handler);
    return () => { ipcRenderer.removeListener(channel, handler); };
  },
};
contextBridge.exposeInMainWorld('selfhubWidget', widgetBridge);

const desktopPrefix = 'selfhub:desktop:';
const desktopBridge: DesktopBridge = {
  getStatus: () => ipcRenderer.invoke(desktopPrefix + 'get-status'),
  checkForUpdates: () => ipcRenderer.invoke(desktopPrefix + 'check-updates'),
  installUpdate: () => ipcRenderer.invoke(desktopPrefix + 'install-update'),
  onStatusChange(listener) {
    const channel = desktopPrefix + 'status-changed';
    const handler = (_event: Electron.IpcRendererEvent, status: DesktopUpdateStatus) => listener(status);
    ipcRenderer.on(channel, handler);
    return () => { ipcRenderer.removeListener(channel, handler); };
  },
};
contextBridge.exposeInMainWorld('selfhubDesktop', desktopBridge);
