import { contextBridge, ipcRenderer } from 'electron';
import type { WorkspaceBridge } from '../../shared/dist/workspaces.js';
import type { LocalModelBridge } from '../../shared/dist/ai.js';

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
