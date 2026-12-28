import { execFile, spawn } from 'node:child_process';
import { closeSync, constants as fsConstants, openSync, writeSync } from 'node:fs';
import { promisify } from 'node:util';
import { ApiError } from '../src/shared/errors.ts';
import type { DeliverableContext, DeliverableResult, ProcessMemoryDiagnostic, VersionDiffCellChange, VersionDiffExportField } from '../src/shared/contract.ts';
import { buildProcessMemoryDiagnostic, parsePsProcesses, parseWindowsProcesses } from '../src/shared/desktop-processes.ts';
import type { SystemProcess } from '../src/shared/desktop-processes.ts';
import { dataHome, hostPathProtection, realHostPath, registerProtectedRuntimeDir } from '../src/platform/paths.ts';
import { describeDeliverable, inspectDeliverable, serializeDeliverableError } from '../src/runtime/deliverables.ts';
import { basename, extname, join, resolve } from 'node:path';
import { types } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, net, Notification, powerMonitor, safeStorage, screen, shell, Tray } from 'electron';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import { startRuntime } from '../src/runtime/server.ts';
import type { Runtime } from '../src/runtime/server.ts';
import { isHttpUrl } from '../src/shared/contract.ts';
import { isSecureUpdateUrl } from '../src/shared/update-url.ts';
import { redactSensitiveText } from '../src/shared/redaction.ts';
import { createBrowserHost } from './browser-host.ts';
import { createDesktopHost } from './desktop-host.ts';
import { openMacOsPrivacySettings } from './macos-permissions.ts';
import { appendCrashLog } from './crash-log.ts';
import { attachDevTools, devToolsEnabled } from './devtools.ts';
import { createKeychain } from './keychain.ts';
import { saveTaskHistoryCsv } from './task-history-export.ts';
import { createGlobalShortcutBinding } from './global-shortcut.ts';
import { createUpdateFetcher } from './update-fetcher.ts';
import { createBackgroundUpdateScheduler } from './background-update-scheduler.ts';
import { acknowledgeMacUpdateReady, consumeMacUpdateRollbackResult, createUpdateInstaller } from './update-installer.ts';
import type { UpdateInstaller } from './update-installer.ts';
import { createTrayLowMemoryController } from './tray-low-memory.ts';
import type { TrayLowMemoryController } from './tray-low-memory.ts';
import { ApprovalReminderState } from './approval-reminders.ts';
import { APP_USER_MODEL_ID } from './app-identity.ts';
import { createFontCatalog } from './system-fonts.ts';
import { readWindowPreference, saveWindowAppearance, syncWindowAppearance, workbenchBackgroundColor } from './window-appearance.ts';
import type { WorkbenchTheme } from './window-appearance.ts';
import {
  createWorkbenchRestoreController,
  normalizeWinRestoreMode,
} from './window-restore.ts';
import type { WorkbenchRestoreController, WorkbenchVisibilitySnapshot } from './window-restore.ts';
import {
  isTaskNotificationQuiet,
  normalizeTaskNotificationSettings,
  TaskReminderState
} from './task-reminders.ts';
import { normalizeTaskNavigationTarget, TaskNavigationState } from './task-navigation.ts';
import { MainEventLoopJankMonitor, normalizeRendererJank } from './jank-monitor.ts';
import type { TaskResultSignal } from '../src/runtime/activity-results.ts';
import type { TaskNavigationTarget, TaskNotificationSettings, UpdateCheckResult, UpdateTaskState, WorkbenchRestoreDiagSample } from '../src/shared/contract.ts';

let window: BrowserWindow | undefined;
let windowRestoreController: WorkbenchRestoreController | undefined;
let latestWindowState: WorkbenchVisibilitySnapshot | null = null;
const winRestoreMode = normalizeWinRestoreMode(process.env.CREAONE_WIN_RESTORE_MODE);
const winRestoreDiagEnabled = process.env.CREAONE_WIN_RESTORE_DIAG === '1';
let windowCreating: Promise<BrowserWindow> | undefined;
let tray: Tray | undefined;
let runtime: Runtime | undefined;
let shortcutBinding: ReturnType<typeof createGlobalShortcutBinding> | undefined;
let browser: ReturnType<typeof createBrowserHost> | undefined;
let desktop: ReturnType<typeof createDesktopHost> | undefined;
let installer: UpdateInstaller | undefined;
let trayLowMemory: TrayLowMemoryController | undefined;
let lastWindowBounds: { x: number; y: number; width: number; height: number } | undefined;
let lastWindowMaximized = false;
let workbenchTheme: WorkbenchTheme;
// 启动时等工作台读取并同步本地偏好，避免抢在用户已关闭的设置之前发送。
let approvalNotificationsEnabled = false;
let approvalReminders: ApprovalReminderState | undefined;
let approvalNotifyTimer: NodeJS.Timeout | undefined;
let approvalWorkbenchBackground = false;
let taskNotificationSettings: TaskNotificationSettings = { completed: false, failed: false };
let taskReminders: TaskReminderState | undefined;
let taskNotifyTimer: NodeJS.Timeout | undefined;
let pendingApprovalNavigation = new Map<string, TaskNavigationTarget>();
let workbenchLoaded = false;
const taskNavigation = new TaskNavigationState();
let activityChangeTimer: NodeJS.Timeout | undefined;
let activityApprovalsChanged = false;
let metricsTraceTimer: NodeJS.Timeout | undefined;
let unsubscribeRuntimeActivity: (() => void) | undefined;
let traySleepRequestId = 0;
let updateTaskState: UpdateTaskState | null = null;
let macRollbackPackage: { filePath: string; sha256: string } | null = null;
let latestUpdateCheck: UpdateCheckResult | null = null;
let backgroundUpdateScheduler: ReturnType<typeof createBackgroundUpdateScheduler> | undefined;
let mainJankMonitor: MainEventLoopJankMonitor | undefined;
const rendererJankLoggedAt = new Map<string, number>();

function wakeUpdateChecks() {
  backgroundUpdateScheduler?.wake();
}
let updateTaskSequence = 0;
let pendingTraySleep: {
  id: number;
  sender: WebContents;
  finish(ready: boolean): void;
} | undefined;
let quitting = false;
let stopped = false;
let rendererUrl: URL;
const crashCodes = new Set(['EPIPE', 'ECONNRESET', 'ETIMEDOUT', 'ERR_STREAM_DESTROYED',
  'ERR_STREAM_PREMATURE_CLOSE', 'ERR_STREAM_WRITE_AFTER_END', 'ERR_IPC_CHANNEL_CLOSED']);

function writeCrashLog(event: string, detail: object) {
  appendCrashLog(join(app.getPath('userData'), 'logs'), { timestamp: new Date().toISOString(), event, ...detail });
}

function startMainJankMonitor() {
  if (mainJankMonitor) return;
  mainJankMonitor = new MainEventLoopJankMonitor({
    onJank: sample => writeCrashLog('main-event-loop-jank', sample),
  });
  mainJankMonitor.start();
}

/** 主进程持有的更新快照：托盘释放窗口后新窗口仍能恢复下载/安装进度与入口。 */
function publishUpdateTaskState(next: UpdateTaskState | null) {
  const changedBusy = updateTaskBusy(updateTaskState) !== updateTaskBusy(next);
  updateTaskState = next;
  if (changedBusy) backgroundUpdateScheduler?.refresh();
  if (!window || window.isDestroyed()) return;
  window.webContents.send('creaone:update-state', next);
}

function updateTaskBusy(state: UpdateTaskState | null) {
  return Boolean(state && (state.phase === 'downloading' || state.phase === 'verifying' ||
    state.phase === 'preparing' || state.phase === 'staging' || state.phase === 'restarting'));
}

function logMainError(event: 'uncaughtException' | 'unhandledRejection' | 'bootstrap', error: unknown) {
  const nativeError = types.isNativeError(error);
  const code: unknown = nativeError ? Object.getOwnPropertyDescriptor(error, 'code')?.value : undefined;
  const message: unknown = nativeError ? Object.getOwnPropertyDescriptor(error, 'message')?.value : undefined;
  const summary = typeof message === 'string'
    ? redactSensitiveText(message).split(/[\r\n\u2028\u2029]/u, 1)[0].trim().slice(0, 240) : '';
  writeCrashLog(event, { kind: nativeError ? 'Error' : typeof error,
    ...(typeof code === 'string' && crashCodes.has(code) && { code }), ...(summary && { summary }) });
}

/** 校验诊断采样文件路径，拒绝受保护目录与符号链接目标。 */
function safeMetricsTracePath(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const resolved = realHostPath(raw);
    if (hostPathProtection(resolved, dataHome())) return null;
    return resolved;
  } catch {
    return null;
  }
}

/** 性能基线专用的被动采样：仅设置 CREAONE_METRICS_FILE 时启用，不改变正常运行时行为。 */
function startMetricsTrace() {
  const file = safeMetricsTracePath(process.env.CREAONE_METRICS_FILE);
  if (!file || metricsTraceTimer) return;
  metricsTraceTimer = setInterval(() => {
    let fd: number | undefined;
    try {
      const metrics = app.getAppMetrics().map(metric => ({
        pid: metric.pid,
        type: metric.type,
        cpuPercent: metric.cpu.percentCPUUsage,
        workingSetKb: metric.memory.workingSetSize,
        ...(typeof metric.memory.privateBytes === 'number' ? { privateKb: metric.memory.privateBytes } : {}),
      }));
      const flags = fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT |
        (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
      fd = openSync(file, flags, 0o600);
      writeSync(fd, JSON.stringify({
        timestamp: Date.now(), pid: process.pid, platform: process.platform, arch: process.arch,
        version: app.getVersion(), metrics,
      }) + '\n', undefined, 'utf8');
    } catch {
      // 诊断文件不可写或被替换为链接时不影响应用。
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* 忽略关闭错误 */ }
      }
    }
  }, 500);
  metricsTraceTimer.unref();
}

function runProcessTable(command: string, args: string[]) {
  return new Promise<{ stdout: string; pid?: number }>((resolve, reject) => {
    const child = execFile(command, args, {
      maxBuffer: 16 * 1024 * 1024,
      timeout: 5_000,
      windowsHide: true,
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve({ stdout: String(stdout), pid: child.pid });
    });
  });
}

async function listSystemProcesses() {
  if (process.platform === 'win32') {
    const { stdout, pid } = await runProcessTable('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,Name | ConvertTo-Json -Compress',
    ]);
    return { processes: parseWindowsProcesses(stdout), helperPid: pid };
  }
  const { stdout, pid } = await runProcessTable('ps', ['-axo', 'pid=,ppid=,rss=,comm=']);
  return { processes: parsePsProcesses(stdout), helperPid: pid };
}

async function diagnoseProcessMemory(): Promise<ProcessMemoryDiagnostic> {
  const metrics = app.getAppMetrics().map(metric => ({
    pid: metric.pid,
    type: metric.type,
    workingSetKb: metric.memory.workingSetSize,
  }));
  let processes: SystemProcess[] = [];
  let warning: string | undefined;
  let helperPid: number | undefined;
  try {
    const listed = await listSystemProcesses();
    processes = listed.processes;
    helperPid = listed.helperPid;
  } catch {
    warning = '系统进程表暂时不可读，仅显示 Electron 自身进程；可稍后重试。';
  }
  return buildProcessMemoryDiagnostic({
    appPid: process.pid,
    appVersion: app.getVersion(),
    platform: process.platform,
    metrics,
    processes,
    warning,
    helperPrefix: app.isPackaged ? 'CreaOne Helper' : 'Electron Helper',
    excludePids: helperPid ? [helperPid] : [],
  });
}

function loadWorkbench(target: BrowserWindow) {
  return rendererUrl.protocol === 'file:' ? target.loadFile(fileURLToPath(rendererUrl)) : target.loadURL(rendererUrl.href);
}

function monitorWorkbench(target: BrowserWindow) {
  let reloadAttempted = false;
  let notified = false;
  const showLoadError = () => {
    if (notified || quitting || target.isDestroyed()) return;
    notified = true;
    dialog.showErrorBox('CreaOne 工作台进程已退出', '工作台无法重新加载。请重新启动 CreaOne。');
  };
  target.on('unresponsive', () => {
    if (!quitting) writeCrashLog('unresponsive', { windowId: target.id });
  });
  target.webContents.on('render-process-gone', (_event, { reason, exitCode }) => {
    writeCrashLog('render-process-gone', { reason, exitCode });
    if (quitting || target.isDestroyed() || window !== target) return;
    if (reloadAttempted) {
      showLoadError();
      return;
    }
    reloadAttempted = true;
    void Promise.resolve().then(() => {
      if (!quitting && !target.isDestroyed()) return loadWorkbench(target);
    }).catch(() => {
      writeCrashLog('renderer-reload-failed', { windowId: target.id });
      showLoadError();
    });
  });
}

function appIcon() {
  return nativeImage.createFromPath(join(app.getAppPath(), 'assets', 'brand', 'app-icon.png'));
}

function showSystemNotification(title: string, body: string, onClick?: () => void) {
  if (!Notification.isSupported()) return false;
  // 锁屏与系统通知中不展示项目名称、路径或命令。
  const notification = new Notification({ title, body, icon: appIcon() });
  notification.once('click', onClick ?? showWindow);
  notification.show();
  return true;
}

function workbenchBounds() {
  if (!lastWindowBounds) return { width: 1440, height: 920 };
  const display = screen.getDisplayMatching(lastWindowBounds);
  const area = display.workArea;
  const width = Math.min(Math.max(840, lastWindowBounds.width), area.width);
  const height = Math.min(Math.max(600, lastWindowBounds.height), area.height);
  return {
    x: Math.max(area.x, Math.min(lastWindowBounds.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(lastWindowBounds.y, area.y + area.height - height)),
    width,
    height,
  };
}

async function createWorkbenchWindow() {
  if (window && !window.isDestroyed()) return window;
  if (windowCreating) return windowCreating;
  const creating = (async () => {
    // 打包版彻底忽略开发服务器地址，避免外部环境变量绕过 ASAR 完整性与 Fuses。
    const dev = app.isPackaged ? undefined : process.env.VITE_DEV_SERVER_URL;
    const devTools = devToolsEnabled(dev, process.env.CREAONE_DEVTOOLS);
    workbenchTheme = syncWindowAppearance(readWindowPreference(app.getPath('userData')), nativeTheme).resolvedTheme;
    const target = new BrowserWindow({
      ...workbenchBounds(), minWidth: 840, minHeight: 600, show: false, frame: false,
      backgroundColor: workbenchBackgroundColor(workbenchTheme),
      webPreferences: {
        preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
        contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true,
        backgroundThrottling: !(process.platform === 'win32' && winRestoreMode === 'a1'),
        devTools,
      },
    });
    window = target;
    workbenchLoaded = false;
    const restoreController = createWorkbenchRestoreController({
      platform: process.platform,
      mode: winRestoreMode,
      windowId: target.id,
      setBackgroundThrottling: allowed => {
        if (!target.isDestroyed() && !target.webContents.isDestroyed()) {
          target.webContents.setBackgroundThrottling(allowed);
        }
      },
      invalidate: () => {
        if (!target.isDestroyed() && !target.webContents.isDestroyed()) {
          target.webContents.invalidate();
        }
      },
      isDestroyed: () => target.isDestroyed() || target.webContents.isDestroyed(),
      onStateChange: snapshot => {
        if (window !== target) return;
        latestWindowState = snapshot;
        if (!target.isDestroyed() && !target.webContents.isDestroyed()) {
          target.webContents.send('creaone:workbench-window-state', snapshot);
        }
      },
      onDiag: winRestoreDiagEnabled
        ? entry => writeCrashLog('win-restore-diag', entry)
        : undefined,
    });
    windowRestoreController = restoreController;
    latestWindowState = restoreController.snapshot();
    monitorWorkbench(target);
    target.on('focus', () => {
      markApprovalWorkbenchForeground();
      markTaskWorkbenchActive();
      restoreController.onFocus();
    });
    target.on('blur', () => {
      markApprovalWorkbenchBackground();
    });
    target.on('minimize', () => {
      markApprovalWorkbenchBackground();
      restoreController.onMinimize();
    });
    target.on('restore', () => {
      restoreController.onRestore();
      wakeUpdateChecks();
    });
    // 打包版的工作台窗口没有可见菜单栏，开发者工具开启时自动弹出，之后可用快捷键开关。
    if (devTools && !dev) attachDevTools(target.webContents, process.platform);
    target.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    target.webContents.on('will-navigate', event => event.preventDefault());
    target.webContents.on('will-redirect', event => event.preventDefault());
    target.webContents.on('will-frame-navigate', details => {
      if (details.isMainFrame) {
        details.preventDefault();
        return;
      }
      if (details.url !== 'about:srcdoc' && details.url !== 'about:blank') {
        details.preventDefault();
      }
    });
    target.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    target.webContents.on('did-start-loading', () => {
      if (window === target) workbenchLoaded = false;
    });
    target.webContents.on('did-finish-load', () => {
      if (window !== target) return;
      workbenchLoaded = true;
      deliverTaskNavigation();
    });
    target.on('close', event => {
      if (quitting) return;
      event.preventDefault();
      hideWorkbench();
    });
    target.on('closed', () => {
      restoreController.onDestroy();
      if (window === target) {
        window = undefined;
        windowRestoreController = undefined;
        latestWindowState = null;
        workbenchLoaded = false;
      }
    });
    target.on('show', () => {
      if (window === target) {
        restoreController.onShow();
        deliverTaskNavigation();
      }
    });
    target.once('ready-to-show', () => {
      if (!quitting && !target.isDestroyed()) showWindow();
    });
    await loadWorkbench(target);
    if (lastWindowMaximized && !target.isDestroyed()) target.maximize();
    return target;
  })();
  windowCreating = creating.finally(() => { windowCreating = undefined; });
  try {
    return await windowCreating;
  } catch (error) {
    const broken = window;
    window = undefined;
    workbenchLoaded = false;
    if (broken && !broken.isDestroyed()) broken.destroy();
    throw error;
  }
}

function deliverTaskNavigation() {
  if (!workbenchLoaded || !window || window.isDestroyed() || !window.isVisible()) return;
  const target = taskNavigation.take(true);
  if (target) window.webContents.send('creaone:open-task', target);
}

function openTaskFromNotification(value: unknown) {
  taskNavigation.request(value);
  showWindow();
  deliverTaskNavigation();
}

function showWindow() {
  trayLowMemory?.resume();
  markApprovalWorkbenchForeground();
  markTaskWorkbenchActive();
  if (quitting) return;
  wakeUpdateChecks();
  const existing = window;
  if (existing && !existing.isDestroyed()) {
    windowRestoreController?.onBeforeShowFromTray();
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    deliverTaskNavigation();
    return;
  }
  void createWorkbenchWindow()
    .then(target => {
      if (quitting || target.isDestroyed()) return;
      if (target.isMinimized()) target.restore();
      target.show();
      target.focus();
      deliverTaskNavigation();
    })
    .catch(error => {
      writeCrashLog('window-recreate-failed', {
        summary: error instanceof Error ? redactSensitiveText(error.message).slice(0, 240) : 'unknown',
      });
      dialog.showErrorBox('CreaOne 工作台无法恢复', '无法重新创建工作台窗口，请重新启动 CreaOne。');
    });
}

function scheduleLowMemoryRelease() {
  if (!trayLowMemory) return;
  let config;
  try { config = runtime?.desktopConfig().trayLowMemory; }
  catch (error) {
    writeCrashLog('tray-low-memory-config', {
      summary: error instanceof Error ? redactSensitiveText(error.message).slice(0, 240) : 'unknown',
    });
    trayLowMemory.cancel();
    return;
  }
  if (!config?.enabled) {
    trayLowMemory.cancel();
    return;
  }
  trayLowMemory.schedule(config.delaySeconds * 1000);
}

function hideWorkbench() {
  if (!window || window.isDestroyed()) return;
  windowRestoreController?.onHideToTray();
  window.hide();
  markApprovalWorkbenchBackground();
  scheduleLowMemoryRelease();
}

function prepareWorkbenchForSleep() {
  const target = window;
  if (!target || target.isDestroyed()) return Promise.resolve(true);
  const id = ++traySleepRequestId;
  return new Promise<boolean>(resolve => {
    const finish = (ready: boolean) => {
      if (pendingTraySleep?.id !== id) return;
      clearTimeout(timeout);
      pendingTraySleep = undefined;
      resolve(ready);
    };
    const timeout = setTimeout(() => finish(false), 2500);
    timeout.unref();
    pendingTraySleep = { id, sender: target.webContents, finish };
    target.webContents.send('creaone:prepare-tray-sleep', id);
  });
}

function suspendWorkbenchForTray() {
  const target = window;
  if (!target || target.isDestroyed() || target.isVisible() || quitting) return;
  lastWindowMaximized = target.isMaximized();
  lastWindowBounds = target.getNormalBounds();
  window = undefined;
  workbenchLoaded = false;
  target.destroy();
}

function scheduleActivityChanged(approvalsChanged = false) {
  activityApprovalsChanged ||= approvalsChanged;
  if (!window || window.isDestroyed() || activityChangeTimer) return;
  activityChangeTimer = setTimeout(() => {
    activityChangeTimer = undefined;
    const signal = { approvalsChanged: activityApprovalsChanged };
    activityApprovalsChanged = false;
    if (window && !window.isDestroyed()) window.webContents.send('creaone:activity-changed', signal);
  }, 80);
  activityChangeTimer.unref();
}

function approvalNavigationTarget(item: {
  approvalId: string;
  sessionId: string;
  dagRunId?: string;
  dagNodeId?: string;
}): TaskNavigationTarget {
  return {
    sessionId: item.sessionId,
    approvalId: item.approvalId,
    ...(item.dagRunId ? { dagRunId: item.dagRunId } : {}),
    ...(item.dagNodeId ? { dagNodeId: item.dagNodeId } : {}),
  };
}

function clearApprovalNotifyTimer() {
  if (!approvalNotifyTimer) return;
  clearTimeout(approvalNotifyTimer);
  approvalNotifyTimer = undefined;
}

/** 仅在前后台边沿切换时标记，防止失焦后转最小化/隐藏误清后台期间已产生的待提醒审批。 */
function markApprovalWorkbenchForeground() {
  approvalWorkbenchBackground = false;
  clearApprovalNotifyTimer();
  approvalReminders?.markVisible();
}

function markApprovalWorkbenchBackground() {
  if (approvalWorkbenchBackground) return;
  approvalWorkbenchBackground = true;
  approvalReminders?.markHidden();
}

function syncApprovalReminders() {
  if (!approvalReminders) return;
  // 失焦、最小化、隐藏统一走主进程唯一出口，按“运行 + 节点 + 审批尝试”/审批 ID 去重。
  const background = taskWorkbenchBackground();
  const targets = runtime?.pendingApprovalTargets() ?? [];
  pendingApprovalNavigation = new Map(targets.map(item => [item.approvalId, approvalNavigationTarget(item)]));
  approvalReminders.sync(targets.map(item => item.approvalId), !background);
  if (!approvalReminders.shouldNotify(background, approvalNotificationsEnabled) || approvalNotifyTimer) return;
  approvalNotifyTimer = setTimeout(() => {
    approvalNotifyTimer = undefined;
    const stillBackground = taskWorkbenchBackground();
    if (!approvalReminders?.shouldNotify(stillBackground, approvalNotificationsEnabled)) return;
    const approvalId = approvalReminders.notificationApprovalId();
    const target = approvalId ? pendingApprovalNavigation.get(approvalId) : undefined;
    approvalReminders.acknowledge();
    showSystemNotification('CreaOne · 任务需要确认', '有任务等待你的确认，点击进入 CreaOne 处理。',
      target ? () => openTaskFromNotification(target) : undefined);
  }, 160);
  approvalNotifyTimer.unref();
}

function taskWorkbenchBackground() {
  const target = window;
  return !target || target.isDestroyed() || !target.isVisible() || target.isMinimized() || !target.isFocused();
}

function clearTaskNotifyTimer() {
  if (!taskNotifyTimer) return;
  clearTimeout(taskNotifyTimer);
  taskNotifyTimer = undefined;
}

function markTaskWorkbenchActive() {
  taskReminders?.markActive();
  clearTaskNotifyTimer();
}

function syncTaskReminders(result?: TaskResultSignal) {
  if (!taskReminders) return;
  const background = taskWorkbenchBackground();
  if (result) taskReminders.record(result, background, taskNotificationSettings);
  if (!taskReminders.shouldNotify(background, taskNotificationSettings) || taskNotifyTimer) return;
  taskNotifyTimer = setTimeout(() => {
    taskNotifyTimer = undefined;
    const stillBackground = taskWorkbenchBackground();
    if (!stillBackground) {
      taskReminders?.markActive();
      return;
    }
    const now = new Date();
    if (!taskReminders?.shouldNotify(stillBackground, taskNotificationSettings, now)) {
      if (isTaskNotificationQuiet(taskNotificationSettings, now)) taskReminders?.markActive();
      return;
    }
    const content = taskReminders.notificationContent();
    const target = taskReminders.notificationTarget();
    taskReminders.acknowledge();
    showSystemNotification(content.title, content.body, target ? () => openTaskFromNotification(target) : undefined);
  }, 160);
  taskNotifyTimer.unref();
}

function trusted(event: IpcMainInvokeEvent) {
  const frame = event.senderFrame;
  if (!window || event.sender !== window.webContents || !frame || frame !== window.webContents.mainFrame) {
    throw new Error('宿主接口仅允许工作台主窗口调用');
  }
  const current = new URL(frame.url);
  if (rendererUrl.protocol === 'file:'
    ? current.protocol !== 'file:' || current.pathname !== rendererUrl.pathname
    : current.origin !== rendererUrl.origin) {
    throw new Error('宿主接口调用来源无效');
  }
}

function normalizeDeliverableContext(value: unknown): DeliverableContext | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const safeStr = (item: unknown, max = 4096) => typeof item === 'string' && item.length > 0 && item.length <= max ? item : undefined;
  const messageId = safeStr(record.messageId, 256);
  const turnId = safeStr(record.turnId, 256);
  const rawReference = safeStr(record.rawReference, 4096);
  const grantId = safeStr(record.grantId, 256);
  const source = record.source === 'catalog' ? 'catalog' as const : undefined;
  if (!messageId && !turnId && !rawReference && !grantId && !source) return undefined;
  return {
    ...(messageId ? { messageId } : {}),
    ...(turnId ? { turnId } : {}),
    ...(rawReference ? { rawReference } : {}),
    ...(grantId ? { grantId } : {}),
    ...(source ? { source } : {}),
  };
}

function setupIpc() {
  ipcMain.handle('creaone:runtime', event => {
    trusted(event);
    return runtime!.config;
  });
  ipcMain.handle('creaone:directory', async event => {
    trusted(event);
    const result = await dialog.showOpenDialog(window!, { properties: ['openDirectory'], title: '选择工作空间目录' });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  ipcMain.handle('creaone:window', (event, action: unknown) => {
    trusted(event);
    if (action === 'minimize') window!.minimize();
    else if (action === 'maximize') {
      if (window!.isMaximized()) window!.unmaximize();
      else window!.maximize();
    } else if (action === 'close-to-tray') hideWorkbench();
    else throw new Error('不支持此窗口操作');
  });
  ipcMain.handle('creaone:window-theme', (event, rawTheme: unknown) => {
    trusted(event);
    const appearance = syncWindowAppearance(rawTheme, nativeTheme);
    workbenchTheme = appearance.resolvedTheme;
    window!.setBackgroundColor(workbenchBackgroundColor(workbenchTheme));
    try {
      saveWindowAppearance(app.getPath('userData'), appearance);
    } catch {
      writeCrashLog('window-appearance', { message: '保存启动主题失败' });
    }
  });
  const listSystemFonts = createFontCatalog();
  ipcMain.handle('creaone:list-system-fonts', (event, options: unknown) => {
    trusted(event);
    return listSystemFonts(!!options && typeof options === 'object' && 'refresh' in options && options.refresh === true);
  });
  ipcMain.handle('creaone:workbench-window-state', event => {
    trusted(event);
    return windowRestoreController?.snapshot() ?? latestWindowState;
  });
  ipcMain.on('creaone:restore-diag', (event, raw: unknown) => {
    if (!winRestoreDiagEnabled || !window || event.sender !== window.webContents) return;
    if (!raw || typeof raw !== 'object') return;
    const sample = raw as Partial<WorkbenchRestoreDiagSample>;
    if (typeof sample.windowId !== 'number' || typeof sample.seq !== 'number' || typeof sample.restoreSeq !== 'number') return;
    if (sample.phase !== 'raf1' && sample.phase !== 'raf2' && sample.phase !== 'resume-refresh') return;
    if (typeof sample.elapsedMs !== 'number' || !Number.isFinite(sample.elapsedMs)) return;
    writeCrashLog('win-restore-renderer-diag', {
      windowId: sample.windowId,
      seq: sample.seq,
      restoreSeq: sample.restoreSeq,
      phase: sample.phase,
      elapsedMs: Math.round(sample.elapsedMs * 10) / 10,
      ...(typeof sample.refreshCount === 'number' ? { refreshCount: sample.refreshCount } : {}),
    });
  });
  ipcMain.on('creaone:jank', (event, raw: unknown) => {
    if (!window || event.sender !== window.webContents) return;
    const sample = normalizeRendererJank(raw);
    if (!sample) return;
    const now = Date.now();
    if (now - (rendererJankLoggedAt.get(sample.kind) ?? -Infinity) < 5_000) return;
    rendererJankLoggedAt.set(sample.kind, now);
    writeCrashLog('renderer-jank', {
      kind: sample.kind,
      durationMs: Math.round(sample.durationMs * 10) / 10,
      thresholdMs: Math.round(sample.thresholdMs),
    });
  });
  ipcMain.on('creaone:tray-sleep-ready', (event, requestId: unknown, ready: unknown) => {
    if (!pendingTraySleep || event.sender !== pendingTraySleep.sender) return;
    if (requestId === pendingTraySleep.id) pendingTraySleep.finish(ready === true);
  });
  ipcMain.handle('creaone:approval-notifications', (event, enabled: unknown) => {
    trusted(event);
    approvalNotificationsEnabled = enabled === true;
    return true;
  });
  ipcMain.handle('creaone:notify-approval', (event, rawTarget: unknown) => {
    trusted(event);
    const target = normalizeTaskNavigationTarget(rawTarget);
    return showSystemNotification('CreaOne · 任务需要确认', '有任务等待你的确认，点击进入 CreaOne 处理。',
      target ? () => openTaskFromNotification(target) : undefined);
  });
  ipcMain.handle('creaone:task-notifications', (event, rawSettings: unknown) => {
    trusted(event);
    const settings = normalizeTaskNotificationSettings(rawSettings);
    if (!settings) return false;
    taskNotificationSettings = settings;
    taskReminders?.retainEnabled(settings);
    clearTaskNotifyTimer();
    syncTaskReminders();
    return true;
  });
  ipcMain.handle('creaone:notify-test', event => {
    trusted(event);
    return showSystemNotification('CreaOne · 通知测试', 'CreaOne 桌面提醒工作正常。');
  });
  ipcMain.handle('creaone:notify-storage', event => {
    trusted(event);
    return showSystemNotification('CreaOne · 需要整理工作区', '历史副本空间需要整理，点击打开工作台查看。');
  });
  ipcMain.handle('creaone:notification-status', event => {
    trusted(event);
    return { supported: Notification.isSupported() };
  });
  ipcMain.handle('creaone:copy-text', (event, text: unknown) => {
    trusted(event);
    if (typeof text !== 'string' || text.length > 2_000_000) return false;
    clipboard.writeText(text);
    return true;
  });
  ipcMain.handle('creaone:diagnose-processes', event => {
    trusted(event);
    return diagnoseProcessMemory();
  });
  ipcMain.handle('creaone:platform', event => {
    trusted(event);
    return { platform: process.platform, version: app.getVersion() };
  });
  ipcMain.handle('creaone:open-external', async (event, url: unknown) => {
    trusted(event);
    if (!isHttpUrl(url)) return { opened: false };
    try {
      await shell.openExternal(new URL(url).href);
      return { opened: true };
    } catch {
      return { opened: false };
    }
  });
  // 受信任的 macOS 系统权限页跳转：仅接收固定枚举，不开放任意 URL Scheme。
  ipcMain.handle('creaone:open-desktop-permission-settings', async (event, pane: unknown) => {
    trusted(event);
    return openMacOsPrivacySettings(pane, url => shell.openExternal(url));
  });
  ipcMain.handle('creaone:save-version-as', async (event, sid: unknown, path: unknown, version: unknown, digest: unknown) => {
    trusted(event);
    if (typeof sid !== 'string' || typeof path !== 'string' || typeof version !== 'string' || typeof digest !== 'string' ||
        path.length > 4096 || version.length > 256 || !/^[a-f0-9]{64}$/u.test(digest)) {
      return { saved: false, message: '无效的文件参数' };
    }
    try {
      const name = basename(path.replaceAll('\\', '/'));
      const ext = extname(name);
      const pick = await dialog.showSaveDialog(window!, {
        title: '另存历史版本', buttonLabel: '保存副本',
        defaultPath: basename(name, ext) + '-副本' + ext,
        filters: ext ? [{ name: ext.slice(1).toUpperCase(), extensions: [ext.slice(1)] }] : undefined,
      });
      if (pick.canceled || !pick.filePath) return { saved: false };
      // 目标路径只能来自用户在系统对话框中的选择，不能由网页或模型指定。
      await runtime!.saveVersionAs(sid, path, version, digest, pick.filePath);
      return { saved: true };
    } catch (error) {
      return { saved: false, message: error instanceof ApiError ? error.message : '无法另存文件，请检查目标目录' };
    }
  });
  ipcMain.handle('creaone:save-diff-as', async (event, sid: unknown, path: unknown, version: unknown,
    versionHash: unknown, currentHash: unknown, base?: unknown, sheet?: unknown, query?: unknown,
    fields?: unknown, kinds?: unknown) => {
    trusted(event);
    const hashValue = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
    const validFields = fields === undefined || (Array.isArray(fields) && fields.length <= 3 &&
      fields.every(value => value === 'address' || value === 'before' || value === 'after'));
    const validKinds = kinds === undefined || (Array.isArray(kinds) && kinds.length <= 3 &&
      kinds.every(value => value === 'changed' || value === 'added' || value === 'removed'));
    if (typeof sid !== 'string' || typeof path !== 'string' || typeof version !== 'string' ||
        !hashValue(versionHash) || !hashValue(currentHash) || (base !== undefined && typeof base !== 'string') ||
        (sheet !== undefined && (typeof sheet !== 'string' || sheet.length > 128)) ||
        (query !== undefined && (typeof query !== 'string' || query.length > 200)) || !validFields || !validKinds ||
        path.length > 4096 || version.length > 256) {
      return { saved: false, message: '无效的差异导出参数' };
    }
    try {
      const name = basename(path.replaceAll('\\', '/')).replace(/\.xlsx$/iu, '');
      const safeSheet = typeof sheet === 'string' ? sheet.replace(/[\x00-\x1f\\/:*?"<>|]/gu, '_').slice(0, 60) : '';
      const kindFiltered = Array.isArray(kinds) && kinds.length > 0 && kinds.length < 3;
      const suffix = (safeSheet ? '-' + safeSheet : '') +
        ((typeof query === 'string' && query.trim()) || kindFiltered ? '-筛选' : '');
      const pick = await dialog.showSaveDialog(window!, {
        title: '导出工作表差异', buttonLabel: '导出 CSV',
        defaultPath: (name || '工作簿') + suffix + '-差异.csv',
        filters: [{ name: 'CSV', extensions: ['csv'] }],
      });
      if (pick.canceled || !pick.filePath) return { saved: false };
      const result = await runtime!.saveDiffAs(sid, path, version, versionHash as string, currentHash as string,
        pick.filePath, base as string | undefined, sheet as string | undefined, query as string | undefined,
        fields as VersionDiffExportField[] | undefined, kinds as VersionDiffCellChange[] | undefined);
      return {
        saved: true, rows: result.rows,
        ...(result.truncated ? { message: '差异内容较多，已导出前 32 MiB。' } : {}),
      };
    } catch (error) {
      return { saved: false, message: error instanceof ApiError ? error.message : '无法导出差异，请检查目标目录' };
    }
  });
  ipcMain.handle('creaone:save-task-history', (event, name: unknown, csv: unknown) => {
    trusted(event);
    return saveTaskHistoryCsv(name, csv, defaultPath => dialog.showSaveDialog(window!, {
      title: '导出历史任务', buttonLabel: '保存 CSV', defaultPath, filters: [{ name: 'CSV', extensions: ['csv'] }],
    }));
  });
  ipcMain.handle('creaone:export-workbook-filters', async (event, presets: unknown, suggestedName: unknown) => {
    trusted(event);
    if (!Array.isArray(presets) || presets.length > 8 || typeof suggestedName !== 'string' || suggestedName.length > 200) {
      return { saved: false, message: '无效的筛选预设' };
    }
    try {
      const base = basename(suggestedName.replaceAll('\\', '/')).replace(/\.xlsx$/iu, '')
        .replace(/[\x00-\x1f\\/:*?"<>|]/gu, '_').slice(0, 60) || '工作簿';
      const pick = await dialog.showSaveDialog(window!, {
        title: '导出筛选预设', buttonLabel: '导出预设',
        defaultPath: base + '-筛选预设.json',
        filters: [{ name: '筛选预设', extensions: ['json'] }],
      });
      if (pick.canceled || !pick.filePath) return { saved: false };
      const result = await runtime!.saveWorkbookFilters(pick.filePath, presets);
      return { saved: true, count: result.count };
    } catch (error) {
      return { saved: false, message: error instanceof ApiError ? error.message : '无法导出筛选预设，请检查目标目录' };
    }
  });
  ipcMain.handle('creaone:import-workbook-filters', async event => {
    trusted(event);
    try {
      const pick = await dialog.showOpenDialog(window!, {
        title: '导入筛选预设', buttonLabel: '导入预设', properties: ['openFile'],
        filters: [{ name: '筛选预设', extensions: ['json'] }],
      });
      if (pick.canceled || !pick.filePaths[0]) return { opened: false };
      const presets = await runtime!.readWorkbookFilters(pick.filePaths[0]);
      return { opened: true, presets };
    } catch (error) {
      return { opened: false, message: error instanceof ApiError ? error.message : '无法读取筛选预设文件' };
    }
  });
  ipcMain.handle('creaone:reveal-storage-entry', async (event, area: unknown, path: unknown) => {
    trusted(event);
    if ((area !== 'attachments' && area !== 'exports') || typeof path !== 'string' || path.length > 4096) {
      return { ok: false, message: '无效的存储文件路径' };
    }
    try {
      const target = runtime!.resolveStorageEntry(area, path);
      shell.showItemInFolder(target);
      return { ok: true };
    } catch (error) {
      return { ok: false, message: error instanceof ApiError ? error.message : '无法定位存储文件' };
    }
  });
  ipcMain.handle('creaone:deliverable', async (event, sessionId: unknown, path: unknown, action: unknown, sheet?: unknown, rawContext?: unknown): Promise<DeliverableResult> => {
    trusted(event);
    if (typeof sessionId !== 'string' || typeof path !== 'string' ||
        (sheet !== undefined && (typeof sheet !== 'string' || sheet.length > 128))) {
      return { ok: false, reason: 'read_failed', message: '无效的文件参数' };
    }
    const context = normalizeDeliverableContext(rawContext);
    try {
      const file = await runtime!.deliverable(sessionId, path, context);
      if (action === 'inspect') return { ok: true, info: describeDeliverable(file) };
      if (action === 'preview') return { ok: true, info: await inspectDeliverable(file, sheet) };
      if (action === 'reveal') shell.showItemInFolder(file.target);
      else if (action === 'copyPath') clipboard.writeText(file.target);
      else if (action === 'openDirectory') {
        if (file.kind !== 'directory') {
          return { ok: false, reason: 'read_failed', message: '目标不是目录' };
        }
        const failure = await shell.openPath(file.target);
        if (failure) return { ok: false, reason: 'read_failed', message: `无法打开目录：${failure}` };
      }
      else if (action === 'openWith') {
        if (file.kind !== 'file') {
          return { ok: false, reason: 'read_failed', message: '目录请在系统文件管理器中打开' };
        }
        if (process.platform === 'win32') {
          await promisify(execFile)(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'OpenWith.exe'), [file.target]);
        } else {
          const mac = process.platform === 'darwin';
          const pick = await dialog.showOpenDialog(window!, {
            title: '选择打开此文件的应用', buttonLabel: '打开', properties: ['openFile'],
            defaultPath: mac ? '/Applications' : '/usr/bin',
            filters: mac ? [{ name: '应用程序', extensions: ['app'] }] : undefined,
          });
          if (pick.canceled) return { ok: true };
          // 选择应用期间文件和会话可能已变化，重新验证后才交给系统。
          const { target } = await runtime!.deliverable(sessionId, path, context);
          const application = pick.filePaths[0];
          if (mac) await promisify(execFile)('/usr/bin/open', ['-a', application, '--', target]);
          else spawn(application, [target], { detached: true, stdio: 'ignore' }).unref();
        }
      } else return { ok: false, reason: 'read_failed', message: '未知的文件操作' };
      return { ok: true };
    } catch (error) {
      return serializeDeliverableError(error);
    }
  });
  ipcMain.handle('creaone:deliverable-select-external', async (
    event,
    sessionId: unknown,
    expectedWorkspaceId: unknown,
    expectedPath?: unknown,
    rawReference?: unknown,
  ): Promise<DeliverableResult & { canceled?: boolean }> => {
    trusted(event);
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256
      || typeof expectedWorkspaceId !== 'string' || !expectedWorkspaceId || expectedWorkspaceId.length > 256
      || (expectedPath !== undefined && (typeof expectedPath !== 'string' || expectedPath.length > 4096))
      || (rawReference !== undefined && (typeof rawReference !== 'string' || rawReference.length > 4096))) {
      return { ok: false, reason: 'read_failed', message: '无效的文件参数' };
    }
    const currentWindow = window;
    if (!currentWindow || currentWindow.isDestroyed()) {
      return { ok: false, reason: 'expired', message: '工作台窗口已关闭，请重试' };
    }
    try {
      const pick = await dialog.showOpenDialog(currentWindow, {
        title: '选择要预览的文件',
        buttonLabel: '选择并预览',
        properties: ['openFile'],
        ...(expectedPath ? { defaultPath: expectedPath } : {}),
      });
      if (pick.canceled || !pick.filePaths[0]) {
        return { ok: false, canceled: true, message: '' };
      }
      if (window !== currentWindow || currentWindow.isDestroyed()) {
        return { ok: false, reason: 'expired', message: '工作台窗口已变化，请重新选择' };
      }
      const authorized = await runtime!.authorizeExternalDeliverable(
        sessionId,
        expectedWorkspaceId,
        pick.filePaths[0],
        expectedPath,
      );
      return { ok: true, info: await inspectDeliverable(authorized) };
    } catch (error) {
      return serializeDeliverableError(error, '无法授权所选文件，请检查文件权限或路径');
    }
  });
  ipcMain.handle('creaone:deliverable-revoke-external', (event, sessionId: unknown, grantId: unknown) => {
    trusted(event);
    if (typeof sessionId !== 'string' || !sessionId || typeof grantId !== 'string' || !grantId) {
      return { ok: false };
    }
    return { ok: runtime!.revokeExternalDeliverable(sessionId, grantId) };
  });
  ipcMain.handle('creaone:shortcut', (event, accelerator: unknown) => {
    trusted(event);
    return { ok: shortcutBinding!.apply(accelerator) };
  });
  ipcMain.handle('creaone:update-download', async (event, asset: unknown, version: unknown) => {
    trusted(event);
    const { url, fileName, sha256 } = (asset ?? {}) as { url?: unknown; fileName?: unknown; sha256?: unknown };
    if (!installer || !isSecureUpdateUrl(url) || typeof fileName !== 'string'
      || (sha256 !== undefined && typeof sha256 !== 'string')) {
      return { ok: false, error: '更新包参数无效' };
    }
    const candidate = { url, fileName, ...(sha256 ? { sha256 } : {}) };
    if (!runtime?.verifyUpdateAsset(candidate)) {
      return { ok: false, error: '更新包未通过最新清单校验，请重新检查更新' };
    }
    if (updateTaskBusy(updateTaskState)) return { ok: false, error: '已有更新正在下载或安装' };
    const safeVersion = typeof version === 'string' ? version.trim().slice(0, 64) : '';
    const taskId = `download-${++updateTaskSequence}`;
    publishUpdateTaskState({
      taskId, kind: 'download', version: safeVersion, phase: 'downloading',
      received: 0, total: null, filePath: null, error: null,
    });
    // 下载进度只能单向从主进程推出：渲染层通过 preload 订阅同名事件，快照同时供新窗口恢复。
    const result = await installer.download(candidate, progress => {
      if (updateTaskState?.taskId === taskId) {
        publishUpdateTaskState({
          ...updateTaskState, phase: progress.phase, received: progress.received, total: progress.total,
        });
      }
      if (!window || window.isDestroyed()) return;
      window.webContents.send('creaone:update-progress', progress);
    });
    if (updateTaskState?.taskId === taskId) {
      if (result.ok) {
        publishUpdateTaskState({ ...updateTaskState, phase: 'ready', filePath: result.filePath ?? null, error: null });
      } else if (result.error === '已取消下载') {
        publishUpdateTaskState(null);
      } else {
        publishUpdateTaskState({ ...updateTaskState, phase: 'idle', error: result.error ?? '下载更新失败' });
      }
    }
    return result;
  });
  ipcMain.handle('creaone:update-cancel', (event, taskId?: unknown) => {
    trusted(event);
    if (taskId !== undefined && taskId !== updateTaskState?.taskId) return;
    return installer?.cancel() ?? Promise.resolve();
  });
  ipcMain.handle('creaone:update-install', async (event, filePath: unknown, version: unknown) => {
    trusted(event);
    if (!installer || typeof filePath !== 'string') return { ok: false, error: '安装包路径无效' };
    if (updateTaskBusy(updateTaskState)) return { ok: false, error: '已有更新正在下载或安装' };
    const safeVersion = typeof version === 'string' ? version.trim().slice(0, 64) : '';
    const taskId = `install-${++updateTaskSequence}`;
    publishUpdateTaskState({
      taskId, kind: 'install', version: safeVersion, phase: 'preparing',
      received: 0, total: null, filePath, error: null,
    });
    const result = await installer.install(filePath, progress => {
      if (updateTaskState?.taskId === taskId) {
        publishUpdateTaskState({
          ...updateTaskState, phase: progress.phase, received: progress.received, total: progress.total,
        });
      }
      if (!window || window.isDestroyed()) return;
      window.webContents.send('creaone:update-install-progress', progress);
    }, safeVersion);
    if (updateTaskState?.taskId === taskId) {
      if (result.ok) {
        publishUpdateTaskState({ ...updateTaskState, phase: 'restarting', error: null });
      } else if (result.downloadRequired) {
        publishUpdateTaskState(null);
      } else {
        publishUpdateTaskState({
          ...updateTaskState, phase: 'ready', error: result.error ?? '无法自动安装更新',
          ...(result.requiresManualInstall ? { requiresManualInstall: true } : {}),
        });
      }
    }
    return result;
  });
  ipcMain.handle('creaone:update-check-result', event => {
    trusted(event);
    return latestUpdateCheck;
  });
  ipcMain.handle('creaone:update-state', event => {
    trusted(event);
    return updateTaskState;
  });
  ipcMain.handle('creaone:update-rollback', async event => {
    trusted(event);
    if (process.platform !== 'darwin' || !app.isPackaged) return null;
    const result = await consumeMacUpdateRollbackResult(
      join(app.getPath('userData'), 'updates'),
      resolve(process.execPath, '../../..'),
    );
    if (!result) return null;
    if (result.packagePath && result.packageSha256) {
      macRollbackPackage = { filePath: result.packagePath, sha256: result.packageSha256 };
    }
    return {
      status: result.status,
      reason: result.reason,
      version: result.version,
      packagePath: result.packagePath,
      at: result.at,
    };
  });
  ipcMain.handle('creaone:update-open-package', async (event, filePath: unknown) => {
    trusted(event);
    if (!installer || typeof filePath !== 'string') return { ok: false, error: '安装包路径无效' };
    const rollbackSha256 = macRollbackPackage && resolve(macRollbackPackage.filePath) === resolve(filePath)
      ? macRollbackPackage.sha256 : undefined;
    const verified = await installer.manualPackage(filePath, rollbackSha256);
    if (!verified) {
      if (rollbackSha256) macRollbackPackage = null;
      // 安装包已被替换或删除：同步清掉主进程快照，新窗口也不会再恢复失效的就绪入口。
      if (updateTaskState?.filePath === filePath) publishUpdateTaskState(null);
      return { ok: false, error: '安装包已失效，请重新下载' };
    }
    const error = await shell.openPath(verified);
    return error ? { ok: false, error: '无法打开安装包，请手动运行已下载的安装包' } : { ok: true };
  });
  ipcMain.handle('creaone:update-workbench-ready', async event => {
    trusted(event);
    if (process.platform !== 'darwin' || !app.isPackaged) return false;
    return acknowledgeMacUpdateReady(
      join(app.getPath('userData'), 'updates'),
      resolve(process.execPath, '../../..'),
    );
  });
}

function trayIcon() {
  const file = process.platform === 'darwin' ? 'trayTemplate.png'
    : process.platform === 'win32' ? 'tray-win.ico' : 'tray.png';
  const icon = nativeImage.createFromPath(join(app.getAppPath(), 'assets', 'brand', file));
  if (process.platform === 'darwin') icon.setTemplateImage(true);
  return icon;
}

async function bootstrap() {
  // 打包版强制从 ASAR 内的构建产物加载，禁止外部 VITE_DEV_SERVER_URL 劫持。
  const dev = app.isPackaged ? undefined : process.env.VITE_DEV_SERVER_URL;
  rendererUrl = dev ? new URL(dev) : pathToFileURL(join(app.getAppPath(), 'renderer', 'dist', 'index.html'));
  if (dev && (!['http:', 'https:'].includes(rendererUrl.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(rendererUrl.hostname) ||
    rendererUrl.username || rendererUrl.password)) {
    throw new Error('开发服务器必须使用本机回环地址');
  }
  // 将 Electron userData 纳入运行时红线，保护更新脚本与工作浏览器持久化登录态。
  registerProtectedRuntimeDir(app.getPath('userData'));
  browser = createBrowserHost();
  // 电脑操作 helper 只在用户启用并实际调用时才启动；清单核验失败只让这项能力不可用，不阻塞应用启动。
  desktop = createDesktopHost({
    resourcesPath: app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'electron', 'dist'),
    hostVersion: app.getVersion(),
  });
  installer = createUpdateInstaller({
    request: url => net.request({ url, method: 'GET', redirect: 'manual' }),
    directory: join(app.getPath('userData'), 'updates'),
    quit: () => app.quit(),
  });
  runtime = await startRuntime({
    host: { ...createKeychain(safeStorage), browser, desktop }, appPath: app.getAppPath(), version: app.getVersion(),
    updateFetch: createUpdateFetcher(),
    requireUpdateSignature: app.isPackaged,
    onUpdateChecked(result) {
      latestUpdateCheck = result;
      if (result) backgroundUpdateScheduler?.refresh();
      if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('creaone:update-check-result', result);
      }
    },
    onUpdateConfigChanged: () => backgroundUpdateScheduler?.refresh(),
  });
  const health = await fetch(runtime.config.baseUrl + '/health', { signal: AbortSignal.timeout(5000) });
  if (!health.ok || (await health.json() as { code?: number }).code !== 0) throw new Error('本机运行时未就绪');

  setupIpc();
  trayLowMemory = createTrayLowMemoryController({
    canSuspend: () => !quitting && !!window && !window.isDestroyed() && !window.isVisible(),
    prepare: prepareWorkbenchForSleep,
    suspend: suspendWorkbenchForTray,
    onError: error => writeCrashLog('tray-low-memory', {
      summary: error instanceof Error ? redactSensitiveText(error.message).slice(0, 240) : 'unknown',
    }),
  });
  const pendingApprovals = runtime.pendingApprovalTargets();
  pendingApprovalNavigation = new Map(pendingApprovals.map(item => [item.approvalId, approvalNavigationTarget(item)]));
  approvalReminders = new ApprovalReminderState(pendingApprovals.map(item => item.approvalId));
  taskReminders = new TaskReminderState();
  unsubscribeRuntimeActivity = runtime.subscribeActivity(change => {
    if (change.approvalsChanged) syncApprovalReminders();
    if (change.taskResult) syncTaskReminders(change.taskResult);
    if (window && !window.isDestroyed()) scheduleActivityChanged(change.approvalsChanged);
  });

  tray = new Tray(trayIcon());
  tray.setToolTip('CreaOne 工作台');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开工作台', click: showWindow },
    { label: '退出 CreaOne', click: () => app.quit() },
  ]));
  tray.on('click', () => showWindow());
  // 注册失败（通常是被其它应用占用）时不会抛出异常，只能通过返回值发现；记入诊断日志以便排查「快捷键无效」。
  shortcutBinding = createGlobalShortcutBinding(globalShortcut, showWindow, accelerator => {
    writeCrashLog('global-shortcut-register-failed', { accelerator });
  });
  shortcutBinding.apply(runtime.desktopConfig().globalShortcut);
  backgroundUpdateScheduler = createBackgroundUpdateScheduler({
    readPreferences: () => {
      const prefs = runtime!.updateCheckPreferences();
      return { ...prefs, enabled: prefs.enabled && !quitting && !updateTaskBusy(updateTaskState) };
    },
    check: async () => { await runtime!.checkAppUpdate(); },
  });
  powerMonitor.on('resume', wakeUpdateChecks);
  backgroundUpdateScheduler.start();
  await createWorkbenchWindow();
}

if (process.platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  process.on('uncaughtException', error => logMainError('uncaughtException', error));
  process.on('unhandledRejection', error => logMainError('unhandledRejection', error));
  app.on('second-instance', showWindow);
  app.on('activate', showWindow);
  app.on('window-all-closed', () => { /* 托盘保留运行时。 */ });
  app.on('before-quit', event => {
    if (stopped) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    backgroundUpdateScheduler?.dispose();
    if (backgroundUpdateScheduler) powerMonitor.off('resume', wakeUpdateChecks);
    trayLowMemory?.dispose();
    unsubscribeRuntimeActivity?.();
    if (activityChangeTimer) clearTimeout(activityChangeTimer);
    if (approvalNotifyTimer) clearTimeout(approvalNotifyTimer);
    if (taskNotifyTimer) clearTimeout(taskNotifyTimer);
    if (metricsTraceTimer) clearInterval(metricsTraceTimer);
    mainJankMonitor?.stop();
    mainJankMonitor = undefined;
    pendingTraySleep?.finish(false);
    void (async () => {
      try {
        globalShortcut.unregisterAll();
        tray?.destroy();
        const waitWithTimeout = (work?: Promise<void>) => work
          ? Promise.race([work, new Promise<void>(resolve => setTimeout(resolve, 8_000).unref())])
          : Promise.resolve();
        try { await waitWithTimeout(runtime?.close()); } finally {
          await waitWithTimeout(browser?.close());
          await waitWithTimeout(desktop?.stop());
        }
      } finally {
        stopped = true;
        app.quit();
      }
    })().catch(() => {});
  });
  void app.whenReady().then(() => {
    if (process.platform === 'darwin') app.dock?.setIcon(appIcon());
    startMetricsTrace();
    startMainJankMonitor();
    return bootstrap();
  }).catch(error => {
    logMainError('bootstrap', error);
    dialog.showErrorBox('CreaOne 启动失败', '无法启动本机运行时或加载工作台，请检查桌面环境和应用构建。');
    app.quit();
  });
}
