import { contextBridge, ipcRenderer } from 'electron';
import type { WidgetBridge, WidgetDetachOptions } from '../../shared/dist/cards.js';

const channelPrefix = 'selfhub:widget:';

// Widget windows intentionally omit selfhubWorkspace and selfhubLocalModel to isolate high-risk IPCs.
const widgetBridge: WidgetBridge = {
  detachCard: (cardId: string, options?: WidgetDetachOptions) => ipcRenderer.invoke(channelPrefix + 'detach', cardId, options),
  reattachCard: (cardId: string) => ipcRenderer.invoke(channelPrefix + 'reattach', cardId),
  closeWidget: (cardId: string) => ipcRenderer.invoke(channelPrefix + 'close', cardId),
  setAlwaysOnTop: (cardId: string, alwaysOnTop: boolean) => ipcRenderer.invoke(channelPrefix + 'set-always-on-top', cardId, alwaysOnTop),
  isAlwaysOnTop: (cardId: string) => ipcRenderer.invoke(channelPrefix + 'is-always-on-top', cardId),
  listDetached: () => ipcRenderer.invoke(channelPrefix + 'list-detached'),
  onDetachedChange(listener) {
    const channel = channelPrefix + 'detached-changed';
    const handler = (_event: Electron.IpcRendererEvent, ids: string[]) => listener(ids);
    ipcRenderer.on(channel, handler);
    return () => { ipcRenderer.removeListener(channel, handler); };
  },
};

contextBridge.exposeInMainWorld('selfhubWidget', widgetBridge);
