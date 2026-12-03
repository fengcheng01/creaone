import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, nativeImage, safeStorage, shell, Tray } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import { startRuntime } from '../src/runtime/server.ts';
import type { Runtime } from '../src/runtime/server.ts';
import { isHttpUrl } from '../src/shared/contract.ts';
import { createBrowserHost } from './browser-host.ts';
import { createKeychain } from './keychain.ts';

let window: BrowserWindow | undefined;
let tray: Tray | undefined;
let runtime: Runtime | undefined;
let browser: ReturnType<typeof createBrowserHost> | undefined;
let quitting = false;
let stopped = false;
let rendererUrl: URL;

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
  rendererUrl = dev ? new URL(dev) : pathToFileURL(join(app.getAppPath(), 'renderer', 'dist', 'index.html'));
  if (dev && (!['http:', 'https:'].includes(rendererUrl.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(rendererUrl.hostname) ||
    rendererUrl.username || rendererUrl.password)) {
    throw new Error('开发服务器必须使用本机回环地址');
  }
  browser = createBrowserHost();
  runtime = await startRuntime({
    host: { ...createKeychain(safeStorage), browser }, appPath: app.getAppPath(), version: app.getVersion(),
  });
  const health = await fetch(runtime.config.baseUrl + '/health', { signal: AbortSignal.timeout(5000) });
  if (!health.ok || (await health.json() as { code?: number }).code !== 0) throw new Error('本机运行时未就绪');

  setupIpc();
  window = new BrowserWindow({
    width: 1440, height: 920, minWidth: 840, minHeight: 600, show: false, frame: false,
    webPreferences: {
      preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
      contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true,
    },
  });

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
  globalShortcut.register('Alt+Space', showWindow);
  if (dev) await window.loadURL(rendererUrl.href);
  else await window.loadFile(fileURLToPath(rendererUrl));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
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
        try { await runtime?.close(); } finally { await browser?.close(); }
      } finally {
        stopped = true;
        app.quit();
      }
    })().catch(() => {});
  });
  void app.whenReady().then(bootstrap).catch(() => {
    dialog.showErrorBox('CreaOne 启动失败', '无法启动本机运行时或加载工作台，请检查桌面环境和应用构建。');
    app.quit();
  });
}
