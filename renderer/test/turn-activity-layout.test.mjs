import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";

const here = name => fileURLToPath(new URL(name, import.meta.url));
const rootDir = dirname(dirname(here("package.json")));

function resolveElectron() {
  for (const candidate of [
    process.env.ELECTRON_BINARY,
    join(dirname(rootDir), "node_modules", "electron", "path.txt"),
    join(rootDir, "node_modules", "electron", "path.txt"),
  ]) {
    if (!candidate) continue;
    try {
      if (candidate.endsWith("path.txt")) {
        const rel = readFileSync(candidate, "utf8").trim();
        const exe = join(dirname(candidate), "dist", rel);
        if (rel && existsSync(exe)) {
          accessSync(exe, constants.X_OK);
          return exe;
        }
      } else if (existsSync(candidate)) {
        accessSync(candidate, constants.X_OK);
        return candidate;
      }
    } catch {
      // 忽略不可用候选
    }
  }
  return null;
}

test("真实 TurnActivity 组件回归：展开/收起宽度与左右边界零跳变（<=1px）、长内容局部滚动、运行中无果冻屏与多 DPI 缩放", async t => {
  const electronBinary = resolveElectron();
  if (!electronBinary) {
    t.skip("当前环境未安装 Electron，跳过真实浏览器几何回归");
    return;
  }

  const tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), "creaone-turn-activity-")));
  t.after(() => rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  const stylesDir = join(rootDir, "src", "styles");
  const cssFiles = [
    "tokens.css",
    "lucian-uxui.css",
    "app.css",
    "navigation.css",
    "select.css",
    "prompt-polish.css",
    "workbench.css",
    "project-control.css",
    "workbench-slim.css",
    "motion.css",
  ];
  const cssBundle = cssFiles.map(name => readFileSync(join(stylesDir, name), "utf8")).join("\n");

  await build({
    entryPoints: [here("turn-activity-harness.jsx")],
    bundle: true,
    jsx: "automatic",
    platform: "browser",
    format: "esm",
    outfile: join(tempDir, "bundle.js"),
    define: { "import.meta.env": "{}", "process.env.NODE_ENV": '"production"' },
    loader: { ".css": "empty", ".png": "dataurl", ".woff": "dataurl", ".woff2": "dataurl" },
    plugins: [{
      name: "turn-activity-assets",
      setup(builder) {
        builder.onResolve({ filter: /\?(url|worker|raw)$/ }, args => ({ path: args.path, namespace: "ta-mock-asset" }));
        builder.onLoad({ filter: /.*/, namespace: "ta-mock-asset" }, () => ({ contents: 'export default ""' }));
      },
    }],
  });

  const htmlPath = join(tempDir, "index.html");
  writeFileSync(
    htmlPath,
    `<!doctype html><html data-theme="dark"><head><meta charset="utf-8" /><style>${cssBundle}</style><style>html,body,#root,.app-shell{margin:0;padding:0;height:100vh;width:100vw;overflow:hidden;background:var(--bg-canvas);color:var(--text-primary);}.app-shell{display:flex;flex-direction:column;}</style></head><body><div id="root"></div><script type="module" src="./bundle.js"></script></body></html>`,
    "utf8",
  );

  const driverPath = join(tempDir, "driver.mjs");
  writeFileSync(driverPath, `
import { app, BrowserWindow, ipcMain } from 'electron';
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('no-sandbox');

const cases = [
  { label: 'wide-100', width: 1280, height: 800, zoom: 1.0, checkLive: true, checkReduced: true },
  { label: 'wide-125', width: 1280, height: 800, zoom: 1.25 },
  { label: 'wide-150', width: 1280, height: 800, zoom: 1.5 },
  { label: 'mid-100', width: 960, height: 760, zoom: 1.0 },
  { label: 'mid-125', width: 960, height: 760, zoom: 1.25 },
  { label: 'mid-150', width: 960, height: 760, zoom: 1.5 },
  { label: 'narrow-100', width: 520, height: 700, zoom: 1.0 },
  { label: 'narrow-125', width: 520, height: 700, zoom: 1.25 },
  { label: 'narrow-150', width: 520, height: 700, zoom: 1.5, checkLive: true },
];

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    useContentSize: true,
    width: 1280,
    height: 800,
    webPreferences: {
      backgroundThrottling: false,
      contextIsolation: false,
      nodeIntegration: true,
    },
  });
  ipcMain.handle('ta-resize', (_e, w, h, z) => {
    win.setContentSize(w, h);
    win.webContents.setZoomFactor(z);
    return true;
  });
  await win.loadFile(${JSON.stringify(htmlPath)});
  const out = await win.webContents.executeJavaScript(\`
    const { ipcRenderer } = require('electron');
    window.__ipcResizeAndZoom = (w, h, z) => ipcRenderer.invoke('ta-resize', w, h, z);
    window.runTurnActivityLayoutChecks(\${JSON.stringify(cases)});
  \`);
  console.log('TURN_ACTIVITY_PASSED ' + JSON.stringify(out));
  app.exit(0);
}).catch(err => {
  console.error('TURN_ACTIVITY_FAILED', err);
  app.exit(1);
});
`, "utf8");

  const { stdout, stderr } = await promisify(execFile)(electronBinary, [driverPath], {
    timeout: 60000,
    maxBuffer: 4 * 1024 * 1024,
  });
  assert.match(stdout, /TURN_ACTIVITY_PASSED/u, `${stdout}\n${stderr}`);
});
