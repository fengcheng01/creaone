type Host = import('../src/shared/contract.ts').CreaOneHostBridge;
const { contextBridge, ipcRenderer } = require('electron') as typeof import('electron');

const bridge: Host = {
  deliverable: (sessionId, path, action) => ipcRenderer.invoke('creaone:deliverable', sessionId, path, action),
  getRuntimeConfig: () => ipcRenderer.invoke('creaone:runtime'),
  pickDirectory: () => ipcRenderer.invoke('creaone:directory'),
  windowControl: action => ipcRenderer.invoke('creaone:window', action),
  notifyApproval: () => ipcRenderer.invoke('creaone:notify-approval'),
  getPlatformInfo: () => ipcRenderer.invoke('creaone:platform'),
  openExternal: url => ipcRenderer.invoke('creaone:open-external', url),
  setGlobalShortcut: accelerator => ipcRenderer.invoke('creaone:shortcut', accelerator),
};

contextBridge.exposeInMainWorld('creaoneHost', bridge);
