type Host = import('../src/shared/contract.ts').CreaOneHostBridge;
type Progress = import('../src/shared/contract.ts').UpdateDownloadProgress;
type InstallProgress = import('../src/shared/contract.ts').UpdateInstallProgress;
type UpdateCheckResult = import('../src/shared/contract.ts').UpdateCheckResult;
type UpdateTaskState = import('../src/shared/contract.ts').UpdateTaskState;
type TaskTarget = import('../src/shared/contract.ts').TaskNavigationTarget;
type WorkbenchVisibilitySnapshot = import('../src/shared/contract.ts').WorkbenchVisibilitySnapshot;
const { contextBridge, ipcRenderer } = require('electron') as typeof import('electron');

const activityListeners = new Set<(change: { approvalsChanged: boolean }) => void>();
const traySleepListeners = new Set<() => void | Promise<void>>();
const taskOpenListeners = new Set<(target: TaskTarget) => void>();
const updateStateListeners = new Set<(state: UpdateTaskState | null) => void>();
const windowStateListeners = new Set<(snapshot: WorkbenchVisibilitySnapshot) => void>();
let pendingTaskOpen: TaskTarget | undefined;

function normalizeTaskTarget(value: unknown): TaskTarget | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const id = (item: unknown) => typeof item === 'string' && item.length > 0 && item.length <= 256 ? item : undefined;
  const sessionId = id(record.sessionId);
  if (!sessionId) return undefined;
  const workflowId = record.workflowId === undefined ? undefined : id(record.workflowId);
  if (record.workflowId !== undefined && !workflowId) return undefined;
  const approvalId = record.approvalId === undefined ? undefined : id(record.approvalId);
  if (record.approvalId !== undefined && !approvalId) return undefined;
  const dagRunId = record.dagRunId === undefined ? undefined : id(record.dagRunId);
  if (record.dagRunId !== undefined && !dagRunId) return undefined;
  const dagNodeId = record.dagNodeId === undefined ? undefined : id(record.dagNodeId);
  if (record.dagNodeId !== undefined && !dagNodeId) return undefined;
  return {
    sessionId,
    ...(workflowId ? { workflowId } : {}),
    ...(approvalId ? { approvalId } : {}),
    ...(dagRunId ? { dagRunId } : {}),
    ...(dagNodeId ? { dagNodeId } : {}),
  };
}

ipcRenderer.on('creaone:activity-changed', (_event, raw: unknown) => {
  const approvalFlag = raw && typeof raw === 'object'
    ? (raw as { approvalsChanged?: unknown }).approvalsChanged
    : undefined;
  const change = { approvalsChanged: approvalFlag === true };
  for (const listener of activityListeners) {
    try { listener(change); } catch { /* 单个界面订阅失败不影响其它订阅方 */ }
  }
});

ipcRenderer.on('creaone:open-task', (_event, rawTarget: unknown) => {
  const target = normalizeTaskTarget(rawTarget);
  if (!target) return;
  if (!taskOpenListeners.size) {
    pendingTaskOpen = target;
    return;
  }
  for (const listener of taskOpenListeners) {
    try { listener(target); } catch { /* 单个界面订阅失败不影响其它订阅方 */ }
  }
});

ipcRenderer.on('creaone:prepare-tray-sleep', (_event, requestId: unknown) => {
  const tasks = [...traySleepListeners].map(listener => Promise.resolve().then(listener));
  void Promise.allSettled(tasks).then(results => {
    ipcRenderer.send('creaone:tray-sleep-ready', requestId, results.every(result => result.status === 'fulfilled'));
  });
});

ipcRenderer.on('creaone:update-state', (_event, raw: unknown) => {
  const state = raw && typeof raw === 'object' ? raw as UpdateTaskState : null;
  for (const listener of updateStateListeners) {
    try { listener(state); } catch { /* 单个界面订阅失败不影响其它订阅方 */ }
  }
});

ipcRenderer.on('creaone:workbench-window-state', (_event, raw: unknown) => {
  if (!raw || typeof raw !== 'object') return;
  const candidate = raw as Partial<WorkbenchVisibilitySnapshot>;
  if (typeof candidate.windowId !== 'number' || typeof candidate.seq !== 'number' || typeof candidate.restoreSeq !== 'number') return;
  if (candidate.state !== 'visible' && candidate.state !== 'minimized' && candidate.state !== 'tray') return;
  const snapshot: WorkbenchVisibilitySnapshot = {
    windowId: candidate.windowId,
    state: candidate.state,
    seq: candidate.seq,
    restoreSeq: candidate.restoreSeq,
  };
  for (const listener of windowStateListeners) {
    try { listener(snapshot); } catch { /* 单个界面订阅失败不影响其它订阅方 */ }
  }
});

const bridge: Host = {
  saveVersionAs: (...args) => ipcRenderer.invoke('creaone:save-version-as', ...args),
  saveDiffAs: (...args) => ipcRenderer.invoke('creaone:save-diff-as', ...args),
  saveTaskHistory: (name, csv) => ipcRenderer.invoke('creaone:save-task-history', name, csv),
  exportWorkbookFilters: (...args) => ipcRenderer.invoke('creaone:export-workbook-filters', ...args),
  importWorkbookFilters: () => ipcRenderer.invoke('creaone:import-workbook-filters'),
  revealStorageEntry: (...args) => ipcRenderer.invoke('creaone:reveal-storage-entry', ...args),
  deliverable: (...args) => ipcRenderer.invoke('creaone:deliverable', ...args),
  selectExternalDeliverable: (...args) => ipcRenderer.invoke('creaone:deliverable-select-external', ...args),
  revokeExternalDeliverable: (...args) => ipcRenderer.invoke('creaone:deliverable-revoke-external', ...args),
  getRuntimeConfig: () => ipcRenderer.invoke('creaone:runtime'),
  pickDirectory: () => ipcRenderer.invoke('creaone:directory'),
  windowControl: action => ipcRenderer.invoke('creaone:window', action),
  listSystemFonts: options => ipcRenderer.invoke('creaone:list-system-fonts', options),
  setWindowTheme: theme => ipcRenderer.invoke('creaone:window-theme', theme),
  getWorkbenchWindowState: () => ipcRenderer.invoke('creaone:workbench-window-state'),
  onWorkbenchWindowState: listener => {
    windowStateListeners.add(listener);
    return () => windowStateListeners.delete(listener);
  },
  reportRestoreDiag: sample => {
    ipcRenderer.send('creaone:restore-diag', sample);
  },
  reportJank: sample => {
    ipcRenderer.send('creaone:jank', sample);
  },
  onTraySleepPrepare: listener => {
    traySleepListeners.add(listener);
    return () => traySleepListeners.delete(listener);
  },
  onActivityChanged: listener => {
    activityListeners.add(listener);
    return () => activityListeners.delete(listener);
  },
  onTaskOpen: listener => {
    taskOpenListeners.add(listener);
    if (pendingTaskOpen) {
      const target = pendingTaskOpen;
      pendingTaskOpen = undefined;
      for (const current of taskOpenListeners) {
        try { current(target); } catch { /* 单个界面订阅失败不影响其它订阅方 */ }
      }
    }
    return () => taskOpenListeners.delete(listener);
  },
  setApprovalNotifications: enabled => ipcRenderer.invoke('creaone:approval-notifications', enabled),
  notifyApproval: target => ipcRenderer.invoke('creaone:notify-approval', target),
  setTaskNotifications: settings => ipcRenderer.invoke('creaone:task-notifications', settings),
  notifyTest: () => ipcRenderer.invoke('creaone:notify-test'),
  notifyStorage: () => ipcRenderer.invoke('creaone:notify-storage'),
  notificationStatus: () => ipcRenderer.invoke('creaone:notification-status'),
  copyText: text => ipcRenderer.invoke('creaone:copy-text', text),
  diagnoseProcesses: () => ipcRenderer.invoke('creaone:diagnose-processes'),
  getPlatformInfo: () => ipcRenderer.invoke('creaone:platform'),
  openExternal: url => ipcRenderer.invoke('creaone:open-external', url),
  openDesktopPermissionSettings: pane => ipcRenderer.invoke('creaone:open-desktop-permission-settings', pane),
  setGlobalShortcut: accelerator => ipcRenderer.invoke('creaone:shortcut', accelerator),
  downloadUpdate: (asset, onProgress, version) => {
    const pending = version === undefined
      ? ipcRenderer.invoke('creaone:update-download', asset)
      : ipcRenderer.invoke('creaone:update-download', asset, version);
    if (!onProgress) return pending;
    const listener = (...args: unknown[]) => onProgress(args[1] as Progress);
    ipcRenderer.on('creaone:update-progress', listener);
    return pending.finally(() => ipcRenderer.removeListener('creaone:update-progress', listener));
  },
  cancelUpdateDownload: (taskId?: string) => taskId
    ? ipcRenderer.invoke('creaone:update-cancel', taskId)
    : ipcRenderer.invoke('creaone:update-cancel'),
  installUpdate: (filePath, onProgress, version) => {
    const pending = version === undefined
      ? ipcRenderer.invoke('creaone:update-install', filePath)
      : ipcRenderer.invoke('creaone:update-install', filePath, version);
    if (!onProgress) return pending;
    const listener = (...args: unknown[]) => onProgress(args[1] as InstallProgress);
    ipcRenderer.on('creaone:update-install-progress', listener);
    return pending.finally(() => ipcRenderer.removeListener('creaone:update-install-progress', listener));
  },
  getUpdateCheckResult: () => ipcRenderer.invoke('creaone:update-check-result'),
  onUpdateCheckResult: listener => {
    const receive = (_event: unknown, result: UpdateCheckResult | null) => listener(result);
    ipcRenderer.on('creaone:update-check-result', receive);
    return () => ipcRenderer.removeListener('creaone:update-check-result', receive);
  },
  getUpdateState: () => ipcRenderer.invoke('creaone:update-state'),
  consumeUpdateRollback: () => ipcRenderer.invoke('creaone:update-rollback'),
  onUpdateState: listener => {
    updateStateListeners.add(listener);
    return () => updateStateListeners.delete(listener);
  },
  openUpdatePackage: filePath => ipcRenderer.invoke('creaone:update-open-package', filePath),
  acknowledgeUpdateReady: () => ipcRenderer.invoke('creaone:update-workbench-ready'),
};

contextBridge.exposeInMainWorld('creaoneHost', bridge);
