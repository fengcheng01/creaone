/**
 * 真实 Electron Chromium 交互回归：
 * 验证 ComposerModelPopover 的「更多」溢出子菜单 Portal 事件边界、键盘导航、窄窗与 125%/150% DPI 缩放、
 * OMP 未原生登录但已接入 Magpie 时展示模型分组与供应商图标、以及未接入 Magpie 时隐藏。
 */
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

function resolveElectron() {
  for (const candidate of [
    process.env.ELECTRON_BINARY,
    join(dirname(dirname(here("package.json"))), "node_modules", "electron", "path.txt"),
    join(here("."), "..", "..", "node_modules", "electron", "path.txt"),
  ]) {
    if (!candidate) continue;
    try {
      if (candidate.endsWith("path.txt")) {
        const rel = readFileSync(candidate, "utf8").trim();
        const exe = join(dirname(candidate), "dist", rel);
        if (rel && existsSync(exe)) { accessSync(exe, constants.X_OK); return exe; }
      } else if (existsSync(candidate)) { accessSync(candidate, constants.X_OK); return candidate; }
    } catch { /* 继续 */ }
  }
  return null;
}

test("ComposerModelPopover 真实 DOM 交互：更多溢出引擎选择、键盘导航、窄窗与 125%/150% DPI、Magpie 展示与隐藏", async t => {
  const electronBinary = resolveElectron();
  if (!electronBinary) {
    t.skip("当前环境未安装 Electron，跳过真实 DOM 交互回归");
    return;
  }
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "creaone-mp-e2e-")));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  const entryFile = join(home, "entry.jsx");
  const rootDir = dirname(dirname(here("package.json")));
  writeFileSync(entryFile, `
import React, { useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ComposerModelPopover } from ${JSON.stringify(join(rootDir, "src/components/ComposerModelPopover.tsx"))};

window.creaoneHost = { getRuntimeConfig: async () => ({ baseUrl: "http://mock.invalid/api/v1", token: "" }) };

const harnesses = [
  { id: "creaone-native", name: "CreaOne", available: true, authenticated: true, defaultModel: "", models: [], capabilities: { canBeMaster: true } },
  { id: "claude-code", name: "Claude Code", available: true, authenticated: true, defaultModel: "claude-sonnet", models: [{ id: "claude-sonnet", label: "Claude Sonnet" }], capabilities: { canBeMaster: true } },
  { id: "codex", name: "Codex", available: true, authenticated: true, defaultModel: "gpt-5", models: [{ id: "gpt-5", label: "GPT-5" }], capabilities: { canBeMaster: true } },
  { id: "opencode", name: "OpenCode", available: true, authenticated: true, defaultModel: "oc-1", models: [{ id: "oc-1", label: "OpenCode 1" }], capabilities: { canBeMaster: true } },
  { id: "antigravity", name: "Antigravity", available: true, authenticated: true, defaultModel: "ag-1", models: [{ id: "ag-1", label: "AGY 1" }], capabilities: { canBeMaster: true } },
  { id: "zcode", name: "ZCode", available: true, authenticated: true, defaultModel: "glm-5", models: [{ id: "glm-5", label: "GLM-5" }], capabilities: { canBeMaster: true } },
  { id: "omp", name: "Oh My Pi (ACP)", available: true, authenticated: false, nativeAuthenticated: false, probeStatus: "auth_or_model_failed", defaultModel: "", models: [], capabilities: { canBeMaster: true, supportsWriteWorker: false } },
];

const magpieConn = {
  id: "automatic:openai-chat-completions:magpie-router",
  providerId: "magpie-router",
  name: "Magpie 本地路由",
  providerName: "Magpie 本地路由",
  protocol: "openai-chat-completions",
  upstreamProtocol: "openai-chat-completions",
  baseUrl: "http://127.0.0.1:3425/v1",
  authMode: "bearer",
  revision: "r1",
  automatic: true,
  hasApiKey: false,
  models: ["qwen-local", "group/balanced"],
  supportedHarnesses: ["omp", "opencode"],
};

function HarnessApp() {
  const anchorRef = useRef(null);
  const [open, setOpen] = useState(true);
  const [withMagpie, setWithMagpie] = useState(true);
  const [activeHarness, setActiveHarness] = useState("claude-code");
  const [browsingHarnessId, setBrowsingHarnessId] = useState("claude-code");
  const [q, setQ] = useState("");
  const [selectedSource, setSelectedSource] = useState("default");
  const [selectedProv, setSelectedProv] = useState("");
  const [selectedModel, setSelectedModel] = useState("");
  const [commits, setCommits] = useState([]);
  const [failNextCommit, setFailNextCommit] = useState(false);

  window.__mpTest = {
    setWithMagpie,
    setFailNextCommit,
    getState: () => ({ open, activeHarness, browsingHarnessId, selectedSource, selectedProv, selectedModel, commits }),
    resetOpen: () => { setOpen(true); setBrowsingHarnessId("claude-code"); },
  };

  // 与 ChatStage.tsx 完全一致的外部点击关闭判断
  React.useEffect(() => {
    const onClick = (e) => {
      const target = e.target;
      if (anchorRef.current && !anchorRef.current.contains(target) &&
          !(target instanceof Element && target.closest('[data-composer-model-popover="true"], .slim-mp-popover, .slim-mp-engine-menu'))) {
        setOpen(false);
      }
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, []);

  const browsingHarnessInfo = harnesses.find(h => h.id === browsingHarnessId) ?? harnesses[0];
  const conns = useMemo(() => withMagpie ? [magpieConn] : [], [withMagpie]);
  const browsingSharedConnections = useMemo(() => conns.filter(c => c.supportedHarnesses.includes(browsingHarnessId)).map(connection => ({ connection, models: connection.models })), [conns, browsingHarnessId]);

  return (
    <div style={{ paddingTop: 420, paddingLeft: 20 }}>
      <div ref={anchorRef} style={{ width: 120, height: 32 }}>
        <button id="anchor-btn" onClick={() => setOpen(v => !v)}>选择模型</button>
      </div>
      <ComposerModelPopover
        open={open}
        anchorRef={anchorRef}
        activeHarness={activeHarness}
        browsingHarnessId={browsingHarnessId}
        setBrowsingHarnessId={setBrowsingHarnessId}
        harnessChoiceGroups={[{ key: "all", label: "全部", items: harnesses }]}
        harnesses={harnesses}
        browsingHarnessInfo={browsingHarnessInfo}
        browsingHarnessMeta={{ name: browsingHarnessInfo.name, shortLabel: browsingHarnessInfo.name }}
        modelSearchQuery={q}
        setModelSearchQuery={setQ}
        modelOptions={[{ key: "p::m", providerId: "p", providerName: "P", modelId: "m", displayName: "M", triggerLabel: "M", isMagpieProvider: false, isRoutingGroup: false, offlineEstimated: false, contextResolution: { source: "default", tokens: 128000 } }]}
        selectedModelMeta={null}
        selectedHarnessModelSource={selectedSource}
        selectedHarnessProviderId={selectedProv}
        selectedHarnessModelId={selectedModel}
        browsingExternalModels={browsingHarnessInfo.models}
        browsingSharedConnections={browsingSharedConnections}
        browsingOpenCodeSharedVersionBlocked={false}
        browsingOpenCodeSharedVersionError=""
        supportedReasoningLevels={[]}
        reasoningLevel="auto"
        setReasoningLevel={() => {}}
        isStreaming={false}
        switchingHarness={false}
        showMagpie={withMagpie}
        magpieModels={[{ id: "group/balanced", displayName: "Balanced 路由组", label: "Balanced 路由组", ownedBy: "magpie", isRoutingGroup: true }]}
        sessionHandoffMap={new Map()}
        selectEngineAndModel={(params) => {
          if (failNextCommit) {
            setFailNextCommit(false);
            return;
          }
          setCommits(prev => [...prev, { target: params.targetHarnessId, modelId: params.modelId, options: params.options }]);
          setActiveHarness(params.targetHarnessId);
          setSelectedSource(params.options?.modelSource ?? "default");
          setSelectedProv(params.options?.providerId ?? "");
          setSelectedModel(params.modelId ?? "");
          setOpen(false);
        }}
        setSelectedModelKey={() => {}}
        setSelectedHarnessModelId={() => {}}
        openSettings={() => {}}
        onClose={() => setOpen(false)}
      />
    </div>
  );
}
createRoot(document.getElementById("root")).render(<HarnessApp />);
`);

  await build({
    entryPoints: [entryFile],
    bundle: true,
    jsx: "automatic",
    platform: "browser",
    format: "esm",
    nodePaths: [join(rootDir, "node_modules")],
    outfile: join(home, "bundle.js"),
    define: { "import.meta.env": "{}", "process.env.NODE_ENV": '"production"' },
    loader: { ".css": "empty", ".png": "dataurl", ".woff": "dataurl", ".woff2": "dataurl" },
    plugins: [{
      name: "mock-assets",
      setup(builder) {
        builder.onResolve({ filter: /\?(url|worker|raw)$/ }, args => ({ path: args.path, namespace: "mock" }));
        builder.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: 'export default ""' }));
      },
    }],
  });

  const slimCss = readFileSync(join(rootDir, "src/styles/workbench-slim.css"), "utf8");
  writeFileSync(join(home, "index.html"), `<!doctype html><html><head><style>${slimCss}</style></head><body><div id="root"></div></body></html>`);

  const runner = join(home, "runner.mjs");
  writeFileSync(runner, `
import { app, BrowserWindow } from "electron";
import { join } from "node:path";
const home = process.env.MP_E2E_HOME;
app.setPath("userData", join(home, "profile"));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("no-sandbox");
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 520, height: 640, webPreferences: { backgroundThrottling: false, contextIsolation: false } });
  await win.loadFile(join(home, "index.html"));
  await win.webContents.executeJavaScript(\`
    const s = document.createElement('script');
    s.type = 'module';
    s.src = './bundle.js';
    document.body.appendChild(s);
  \`);
  const wait = async (expr, msg) => {
    for (let i = 0; i < 120; i++) {
      if (await win.webContents.executeJavaScript(expr)) return;
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error("timeout: " + msg);
  };
  await wait("Boolean(document.querySelector('.slim-mp-engine-more'))", "窄窗出现更多按钮");

  const runScaleCase = async (zoomFactor, targetId) => {
    win.webContents.setZoomFactor(zoomFactor);
    await new Promise(r => setTimeout(r, 80));
    await win.webContents.executeJavaScript("window.__mpTest.resetOpen()");
    await wait("Boolean(document.querySelector('.slim-mp-engine-more'))", "more button at zoom " + zoomFactor);
    await win.webContents.executeJavaScript("document.querySelector('.slim-mp-engine-more').click()");
    await wait("Boolean(document.querySelector('.slim-mp-engine-menu'))", "overflow menu open");
    const clicked = await win.webContents.executeJavaScript(\`(() => {
      const btn = document.querySelector('[data-engine-menu-id="\${targetId}"]');
      if (!btn) return false;
      btn.click();
      return true;
    })()\`);
    if (!clicked) {
      // 目标引擎已直接在顶部栏可见也合法
      await win.webContents.executeJavaScript(\`document.querySelector('[data-engine-pill-id="\${targetId}"]')?.click()\`);
    }
    await new Promise(r => setTimeout(r, 80));
    const st = await win.webContents.executeJavaScript(\`({
      popoverOpen: Boolean(document.querySelector('.slim-mp-popover')),
      menuOpen: Boolean(document.querySelector('.slim-mp-engine-menu')),
      topVisible: Boolean(document.querySelector('[data-engine-pill-id="\${targetId}"]')),
      state: window.__mpTest.getState(),
      text: document.querySelector('.slim-mp-popover')?.textContent || '',
    })\`);
    if (!st.popoverOpen) throw new Error("点击溢出引擎误关闭主弹窗: " + targetId + " @" + zoomFactor);
    if (st.menuOpen) throw new Error("选中后子菜单未关闭: " + targetId);
    if (!st.topVisible) throw new Error("选中引擎未进入顶部可见栏: " + targetId);
    if (st.state.browsingHarnessId !== targetId) throw new Error("browsingHarnessId 未切换为 " + targetId);
    return st;
  };

  // 测试 OMP / OpenCode / Antigravity / ZCode（覆盖窄窗、125% 与 150% DPI）
  const ompRes = await runScaleCase(1.0, "omp");
  if (!ompRes.text.includes("Magpie") || !ompRes.text.includes("Balanced 路由组")) {
    throw new Error("OMP 未原生登录但接入 Magpie 时应展示 Magpie 模型与路由组: " + ompRes.text);
  }
  await runScaleCase(1.25, "zcode");
  await runScaleCase(1.5, "antigravity");
  await runScaleCase(1.0, "opencode");

  // 键盘 Escape 只关子菜单不关主弹窗
  await win.webContents.executeJavaScript("window.__mpTest.resetOpen()");
  await wait("Boolean(document.querySelector('.slim-mp-engine-more'))", "more btn for esc");
  await win.webContents.executeJavaScript("document.querySelector('.slim-mp-engine-more').click()");
  await wait("Boolean(document.querySelector('.slim-mp-engine-menu'))", "menu open for esc");
  await win.webContents.executeJavaScript("document.querySelector('.slim-mp-engine-menu').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))");
  await new Promise(r => setTimeout(r, 60));
  const afterEsc = await win.webContents.executeJavaScript("({ pop: Boolean(document.querySelector('.slim-mp-popover')), menu: Boolean(document.querySelector('.slim-mp-engine-menu')) })");
  if (!afterEsc.pop || afterEsc.menu) throw new Error("Escape 应仅关闭子菜单保持主弹窗");

  // 未接入 Magpie 时隐藏 Magpie 且不展示无效连接
  await win.webContents.executeJavaScript("window.__mpTest.setWithMagpie(false)");
  await runScaleCase(1.0, "omp");
  const noMagpieText = await win.webContents.executeJavaScript("document.querySelector('.slim-mp-popover')?.textContent || ''");
  if (noMagpieText.includes("Magpie 本地路由") || noMagpieText.includes("Balanced 路由组")) {
    throw new Error("未接入 Magpie 时不得显示 Magpie 连接或模型");
  }

  // 重新接入 Magpie 并选中路由组原子提交；失败时保留旧配置
  await win.webContents.executeJavaScript("window.__mpTest.setWithMagpie(true); window.__mpTest.setFailNextCommit(true);");
  await runScaleCase(1.0, "omp");
  await win.webContents.executeJavaScript(\`Array.from(document.querySelectorAll('.slim-mp-model-row')).find(el => el.textContent.includes('Balanced 路由组'))?.click()\`);
  await new Promise(r => setTimeout(r, 60));
  const afterFail = await win.webContents.executeJavaScript("window.__mpTest.getState()");
  if (afterFail.activeHarness !== "claude-code" || afterFail.commits.length !== 0) {
    throw new Error("提交失败必须保留旧配置");
  }
  await win.webContents.executeJavaScript(\`Array.from(document.querySelectorAll('.slim-mp-model-row')).find(el => el.textContent.includes('Balanced 路由组'))?.click()\`);
  await new Promise(r => setTimeout(r, 60));
  const afterOk = await win.webContents.executeJavaScript("window.__mpTest.getState()");
  if (afterOk.activeHarness !== "omp" || afterOk.selectedSource !== "creaone" || afterOk.selectedModel !== "group/balanced" || afterOk.selectedProv !== "automatic:openai-chat-completions:magpie-router") {
    throw new Error("原子提交字段不一致: " + JSON.stringify(afterOk));
  }

  console.log("MP_E2E_PASSED");
  app.quit();
}).catch(err => {
  console.error("MP_E2E_FAILED", err?.stack || String(err));
  app.exit(1);
});
`);

  const command = process.platform === "linux" && !process.env.DISPLAY ? "xvfb-run" : electronBinary;
  const args = command === "xvfb-run" ? ["-a", electronBinary, ...(process.platform === "linux" ? ["--no-sandbox"] : []), runner] : [runner];
  try {
    const { stdout, stderr } = await promisify(execFile)(command, args, {
      timeout: 120_000,
      env: { ...process.env, MP_E2E_HOME: home },
      maxBuffer: 8 * 1024 * 1024,
    });
    assert.match(stdout, /MP_E2E_PASSED/, `${stdout}\n${stderr}`);
  } catch (error) {
    assert.fail(`ComposerModelPopover Electron 回归失败：\n${error?.stdout || ""}\n${error?.stderr || ""}\n${error?.message || ""}`);
  }
});
