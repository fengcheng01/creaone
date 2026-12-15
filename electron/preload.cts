type Host = import('../src/shared/contract.ts').CreaOneHostBridge;
type Progress = import('../src/shared/contract.ts').UpdateDownloadProgress;
const { contextBridge, ipcRenderer } = require('electron') as typeof import('electron');

const activityListeners = new Set<() => void>();
const traySleepListeners = new Set<() => void | Promise<void>>();

ipcRenderer.on('creaone:activity-changed', () => {
  for (const listener of activityListeners) {
    try { listener(); } catch { /* 单个界面订阅失败不影响其它订阅方 */ }
  }
});

ipcRenderer.on('creaone:prepare-tray-sleep', (_event, requestId: unknown) => {
  const tasks = [...traySleepListeners].map(listener => Promise.resolve().then(listener));
  void Promise.allSettled(tasks).then(results => {
    ipcRenderer.send('creaone:tray-sleep-ready', requestId, results.every(result => result.status === 'fulfilled'));
  });
});

const bridge: Host = {
  saveVersionAs: (...args) => ipcRenderer.invoke('creaone:save-version-as', ...args),
  saveDiffAs: (...args) => ipcRenderer.invoke('creaone:save-diff-as', ...args),
  exportWorkbookFilters: (...args) => ipcRenderer.invoke('creaone:export-workbook-filters', ...args),
  importWorkbookFilters: () => ipcRenderer.invoke('creaone:import-workbook-filters'),
  revealStorageEntry: (...args) => ipcRenderer.invoke('creaone:reveal-storage-entry', ...args),
  deliverable: (...args) => ipcRenderer.invoke('creaone:deliverable', ...args),
  getRuntimeConfig: () => ipcRenderer.invoke('creaone:runtime'),
  pickDirectory: () => ipcRenderer.invoke('creaone:directory'),
  windowControl: action => ipcRenderer.invoke('creaone:window', action),
  onTraySleepPrepare: listener => {
    traySleepListeners.add(listener);
    return () => traySleepListeners.delete(listener);
  },
  onActivityChanged: listener => {
    activityListeners.add(listener);
    return () => activityListeners.delete(listener);
  },
  setApprovalNotifications: enabled => ipcRenderer.invoke('creaone:approval-notifications', enabled),
  notifyApproval: () => ipcRenderer.invoke('creaone:notify-approval'),
  setTaskNotifications: enabled => ipcRenderer.invoke('creaone:task-notifications', enabled),
  notifyStorage: () => ipcRenderer.invoke('creaone:notify-storage'),
  notificationStatus: () => ipcRenderer.invoke('creaone:notification-status'),
  copyText: text => ipcRenderer.invoke('creaone:copy-text', text),
  diagnoseProcesses: () => ipcRenderer.invoke('creaone:diagnose-processes'),
  getPlatformInfo: () => ipcRenderer.invoke('creaone:platform'),
  openExternal: url => ipcRenderer.invoke('creaone:open-external', url),
  setGlobalShortcut: accelerator => ipcRenderer.invoke('creaone:shortcut', accelerator),
  downloadUpdate: (asset, onProgress) => {
    const pending = ipcRenderer.invoke('creaone:update-download', asset);
    if (!onProgress) return pending;
    const listener = (...args: unknown[]) => onProgress(args[1] as Progress);
    ipcRenderer.on('creaone:update-progress', listener);
    return pending.finally(() => ipcRenderer.removeListener('creaone:update-progress', listener));
  },
  cancelUpdateDownload: () => ipcRenderer.invoke('creaone:update-cancel'),
  installUpdate: filePath => ipcRenderer.invoke('creaone:update-install', filePath),
};

contextBridge.exposeInMainWorld('creaoneHost', bridge);
