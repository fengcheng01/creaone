import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ApiError } from '../src/shared/errors.ts';
import type { DeliverableResult, VersionDiffCellChange, VersionDiffExportField } from '../src/shared/contract.ts';
import { inspectDeliverable } from '../src/runtime/deliverables.ts';
import { basename, extname, join } from 'node:path';
import { types } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, Menu, nativeImage, net, Notification, safeStorage, shell, Tray } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import { startRuntime } from '../src/runtime/server.ts';
import type { Runtime } from '../src/runtime/server.ts';
import { isHttpUrl } from '../src/shared/contract.ts';
import { redactSensitiveText } from '../src/shared/redaction.ts';
import { createBrowserHost } from './browser-host.ts';
import { appendCrashLog } from './crash-log.ts';
import { attachDevTools, devToolsEnabled } from './devtools.ts';
import { createKeychain } from './keychain.ts';
import { createGlobalShortcutBinding } from './global-shortcut.ts';
import { createUpdateFetcher } from './update-fetcher.ts';
import { createUpdateInstaller } from './update-installer.ts';
import type { UpdateInstaller } from './update-installer.ts';

let window: BrowserWindow | undefined;
let tray: Tray | undefined;
let runtime: Runtime | undefined;
let shortcutBinding: ReturnType<typeof createGlobalShortcutBinding> | undefined;
let browser: ReturnType<typeof createBrowserHost> | undefined;
let installer: UpdateInstaller | undefined;
let quitting = false;
let stopped = false;
let rendererUrl: URL;
const crashCodes = new Set(['EPIPE', 'ECONNRESET', 'ETIMEDOUT', 'ERR_STREAM_DESTROYED',
  'ERR_STREAM_PREMATURE_CLOSE', 'ERR_STREAM_WRITE_AFTER_END', 'ERR_IPC_CHANNEL_CLOSED']);

function writeCrashLog(event: string, detail: object) {
  appendCrashLog(join(app.getPath('userData'), 'logs'), { timestamp: new Date().toISOString(), event, ...detail });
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
    if (quitting || target.isDestroyed()) return;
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

function showWindow() {
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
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
    } else if (action === 'close-to-tray') window!.hide();
    else throw new Error('不支持此窗口操作');
  });
  ipcMain.handle('creaone:notify-approval', event => {
    trusted(event);
    if (!Notification.isSupported()) return false;
    // 锁屏与系统通知中不展示项目名称、路径或命令。
    const notification = new Notification({ title: 'CreaOne', body: '有任务等待确认，请打开任务中心查看。' });
    notification.once('click', showWindow);
    notification.show();
    return true;
  });
  ipcMain.handle('creaone:notify-storage', event => {
    trusted(event);
    if (!Notification.isSupported()) return false;
    // 不在通知正文中展示路径或文件名。
    const notification = new Notification({ title: 'CreaOne', body: '历史副本空间需要整理，请打开工作台查看。' });
    notification.once('click', showWindow);
    notification.show();
    return true;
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
  ipcMain.handle('creaone:deliverable', async (event, sessionId: unknown, path: unknown, action: unknown, sheet?: unknown): Promise<DeliverableResult> => {
    trusted(event);
    if (typeof sessionId !== 'string' || typeof path !== 'string' ||
        (sheet !== undefined && (typeof sheet !== 'string' || sheet.length > 128))) return { ok: false, message: '无效的文件参数' };
    try {
      const file = runtime!.deliverable(sessionId, path);
      if (action === 'preview') return { ok: true, info: await inspectDeliverable(file, sheet) };
      if (action === 'reveal') shell.showItemInFolder(file.target);
      else if (action === 'openWith') {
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
          const { target } = runtime!.deliverable(sessionId, path);
          const application = pick.filePaths[0];
          if (mac) await promisify(execFile)('/usr/bin/open', ['-a', application, target]);
          else await promisify(execFile)(application, [target]);
        }
      } else return { ok: false, message: '未知的文件操作' };
      return { ok: true };
    } catch (error) {
      return { ok: false, message: error instanceof ApiError ? error.message : '文件操作失败，请检查文件或应用是否可用' };
    }
  });
  ipcMain.handle('creaone:shortcut', (event, accelerator: unknown) => {
    trusted(event);
    return { ok: shortcutBinding!.apply(accelerator) };
  });
  ipcMain.handle('creaone:update-download', async (event, asset: unknown) => {
    trusted(event);
    const { url, fileName, sha256 } = (asset ?? {}) as { url?: unknown; fileName?: unknown; sha256?: unknown };
    if (!installer || !isHttpUrl(url) || typeof fileName !== 'string'
      || (sha256 !== undefined && typeof sha256 !== 'string')) {
      return { ok: false, error: '更新包参数无效' };
    }
    // 下载进度只能单向从主进程推出：渲染层通过 preload 订阅同名事件。
    return installer.download({ url, fileName, ...(sha256 ? { sha256 } : {}) }, progress => {
      if (!window || window.isDestroyed()) return;
      window.webContents.send('creaone:update-progress', progress);
    });
  });
  ipcMain.handle('creaone:update-cancel', event => {
    trusted(event);
    installer?.cancel();
  });
  ipcMain.handle('creaone:update-install', async (event, filePath: unknown) => {
    trusted(event);
    if (!installer || typeof filePath !== 'string') return { ok: false, error: '安装包路径无效' };
    return installer.install(filePath);
  });
}

function trayIcon() {
  const size = 20;
  const bitmap = Buffer.alloc(size * size * 4);
  for (let y = 2; y < size - 2; y++) {
    for (let x = 2; x < size - 2; x++) {
      const corner = (x < 4 || x >= size - 4) && (y < 4 || y >= size - 4);
      const middle = x >= 7 && y >= 6 && y <= 13;
      if (corner || middle) continue;
      const offset = (y * size + x) * 4;
      if (process.platform !== 'darwin') bitmap.set([47, 83, 217, 255], offset);
      else bitmap[offset + 3] = 255;
    }
  }
  const icon = nativeImage.createFromBitmap(bitmap, { width: size, height: size });
  if (process.platform === 'darwin') icon.setTemplateImage(true);
  return icon;
}

async function bootstrap() {
  const dev = process.env.VITE_DEV_SERVER_URL;
  // 开发服务器下始终保留开发者工具；打包版默认关闭，排查问题时在启动前设置 CREAONE_DEVTOOLS=1。
  const devTools = devToolsEnabled(dev, process.env.CREAONE_DEVTOOLS);
  rendererUrl = dev ? new URL(dev) : pathToFileURL(join(app.getAppPath(), 'renderer', 'dist', 'index.html'));
  if (dev && (!['http:', 'https:'].includes(rendererUrl.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(rendererUrl.hostname) ||
    rendererUrl.username || rendererUrl.password)) {
    throw new Error('开发服务器必须使用本机回环地址');
  }
  browser = createBrowserHost();
  installer = createUpdateInstaller({
    request: url => net.request({ url, method: 'GET', redirect: 'manual' }),
    directory: join(app.getPath('userData'), 'updates'),
    quit: () => app.quit(),
  });
  runtime = await startRuntime({
    host: { ...createKeychain(safeStorage), browser }, appPath: app.getAppPath(), version: app.getVersion(),
    updateFetch: createUpdateFetcher(),
  });
  const health = await fetch(runtime.config.baseUrl + '/health', { signal: AbortSignal.timeout(5000) });
  if (!health.ok || (await health.json() as { code?: number }).code !== 0) throw new Error('本机运行时未就绪');

  setupIpc();
  window = new BrowserWindow({
    width: 1440, height: 920, minWidth: 840, minHeight: 600, show: false, frame: false,
    webPreferences: {
      preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
      contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true,
      devTools,
    },
  });
  monitorWorkbench(window);
  // 打包版的工作台窗口没有可见菜单栏，开发者工具开启时自动弹出，之后可用快捷键开关。
  if (devTools && !dev) attachDevTools(window.webContents, process.platform);

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-redirect', event => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  window.on('close', event => {
    if (quitting) return;
    event.preventDefault();
    window?.hide();
  });
  window.on('closed', () => { window = undefined; });
  window.once('ready-to-show', showWindow);

  tray = new Tray(trayIcon());
  tray.setToolTip('CreaOne 工作台');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开工作台', click: showWindow },
    { label: '退出 CreaOne', click: () => app.quit() },
  ]));
  tray.on('click', showWindow);
  // 注册失败（通常是被其它应用占用）时不会抛出异常，只能通过返回值发现；记入诊断日志以便排查「快捷键无效」。
  shortcutBinding = createGlobalShortcutBinding(globalShortcut, showWindow, accelerator => {
    writeCrashLog('global-shortcut-register-failed', { accelerator });
  });
  shortcutBinding.apply(runtime.desktopConfig().globalShortcut);
  await loadWorkbench(window);
}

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
    void (async () => {
      try {
        globalShortcut.unregisterAll();
        tray?.destroy();
        const waitWithTimeout = (work?: Promise<void>) => work
          ? Promise.race([work, new Promise<void>(resolve => setTimeout(resolve, 8_000).unref())])
          : Promise.resolve();
        try { await waitWithTimeout(runtime?.close()); } finally { await waitWithTimeout(browser?.close()); }
      } finally {
        stopped = true;
        app.quit();
      }
    })().catch(() => {});
  });
  void app.whenReady().then(bootstrap).catch(error => {
    logMainError('bootstrap', error);
    dialog.showErrorBox('CreaOne 启动失败', '无法启动本机运行时或加载工作台，请检查桌面环境和应用构建。');
    app.quit();
  });
}
