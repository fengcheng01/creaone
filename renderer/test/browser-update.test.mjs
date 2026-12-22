/**
 * Wave 2 前端浏览器 URL 安全门禁、SSE 接管归并与轻量更新纯函数单测
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  browserReceiptText,
  formatAssetPlatformLabel,
  formatReleaseNotes,
  formatPlatformLabel,
  formatVersionTag,
  mergeBrowserStateOnHandoffRequired,
  mergeBrowserStateOnHandoffResolved,
  normalizeBrowserUrl,
  normalizeUpdateFeedPatch,
  openExternalSafe,
  formatUpdateEta,
  formatUpdateProgress,
  formatUpdateSpeed,
  formatUpdateStageText,
  shouldShowUpdateBanner,
  createOneTimeLoader,
  observeUpdateTask,
  updateTaskView
} from "../src/utils/browserUpdate.ts";
import { resolveSceneMeta } from "../src/types/contract.ts";

test("normalizeBrowserUrl 放行并规范化 http/https 与无协议域名，拒绝危险协议", () => {
  assert.deepEqual(normalizeBrowserUrl("https://github.com/fengcheng01/creaone"), {
    ok: true,
    url: "https://github.com/fengcheng01/creaone"
  });
  assert.deepEqual(normalizeBrowserUrl("github.com/fengcheng01"), {
    ok: true,
    url: "https://github.com/fengcheng01"
  });
  assert.deepEqual(normalizeBrowserUrl("localhost:47123/health"), {
    ok: true,
    url: "http://localhost:47123/health"
  });
  assert.deepEqual(normalizeBrowserUrl("127.0.0.1:3000"), {
    ok: true,
    url: "http://127.0.0.1:3000/"
  });

  for (const dangerous of [
    "",
    "   ",
    "javascript:alert(1)",
    "FILE:///C:/Windows/System32",
    "data:text/html,<script>alert(1)</script>",
    "chrome://settings",
    "about:blank",
    "vbscript:msgbox(1)"
  ]) {
    const res = normalizeBrowserUrl(dangerous);
    assert.equal(res.ok, false, `预期拒绝危险或空地址: ${dangerous}`);
  }
});

test("mergeBrowserStateOnHandoffRequired 与 Resolved 正确归并并保留已有截图与元素", () => {
  const prevState = {
    sessionId: "sess-1",
    supported: true,
    mode: "work",
    isOpen: true,
    isVisible: false,
    url: "https://sso.company.internal/login",
    title: "企业统一登录",
    handoffRequired: false,
    handoffReason: null,
    lastObservationId: "obs-123",
    screenshotDataUrl: "data:image/png;base64,AAAA",
    elements: [{ targetId: "el-1", role: "button", name: "登录", tag: "button" }],
    error: null,
    updatedAt: "2026-12-02T10:00:00.000Z"
  };

  const afterReq = mergeBrowserStateOnHandoffRequired(prevState, {
    sessionId: "sess-1",
    turnId: "turn-1",
    mode: "work",
    reason: "需要人工完成 SSO 扫码登录",
    url: "https://sso.company.internal/qr"
  });

  assert.equal(afterReq.handoffRequired, true);
  assert.equal(afterReq.handoffReason, "需要人工完成 SSO 扫码登录");
  assert.equal(afterReq.isVisible, true);
  assert.equal(afterReq.url, "https://sso.company.internal/qr");
  assert.equal(afterReq.screenshotDataUrl, "data:image/png;base64,AAAA");
  assert.equal(afterReq.elements.length, 1);
  assert.equal(afterReq.lastObservationId, "obs-123");

  const afterRes = mergeBrowserStateOnHandoffResolved(afterReq, {
    sessionId: "sess-1",
    action: "resume",
    url: "https://sso.company.internal/dashboard"
  });

  assert.equal(afterRes?.handoffRequired, false);
  assert.equal(afterRes?.handoffReason, null);
  assert.equal(afterRes?.url, "https://sso.company.internal/dashboard");
});

test("shouldShowUpdateBanner、formatVersionTag 与 formatPlatformLabel 行为符合预期", () => {
  const withUpdate = {
    currentVersion: "0.1.0",
    latestVersion: "0.2.0",
    hasUpdate: true,
    notes: "新增工作浏览器",
    publishedAt: "2026-12-02T12:00:00.000Z",
    downloadUrl: "https://example.com/CreaOne-0.2.0.exe",
    feedUrl: "https://example.com/latest.json",
    checkedAt: "2026-12-02T12:01:00.000Z"
  };

  assert.equal(shouldShowUpdateBanner(null, false), false);
  assert.equal(shouldShowUpdateBanner({ ...withUpdate, hasUpdate: false }, false), false);
  assert.equal(shouldShowUpdateBanner(withUpdate, false), true);
  assert.equal(shouldShowUpdateBanner(withUpdate, true), false);

  assert.equal(formatVersionTag("0.2.0"), "v0.2.0");
  assert.equal(formatVersionTag("V0.2.0"), "v0.2.0");
  assert.equal(formatVersionTag(""), "v0.1.0");

  assert.equal(formatPlatformLabel("win32"), "Windows (win32)");
  assert.equal(formatPlatformLabel("darwin"), "macOS (darwin)");
  assert.equal(formatPlatformLabel("linux"), "Linux (linux)");
});

test("ISS-001: normalizeUpdateFeedPatch 自动补全协议并回传规范化 URL，拒绝危险协议", () => {
  assert.deepEqual(
    normalizeUpdateFeedPatch({
      feedUrl: "github.com/fengcheng01/creaone/releases/latest/download/latest.json",
      autoCheckOnStartup: true
    }),
    {
      ok: true,
      patch: {
        feedUrl: "https://github.com/fengcheng01/creaone/releases/latest/download/latest.json",
        autoCheckOnStartup: true
      }
    }
  );
  assert.deepEqual(
    normalizeUpdateFeedPatch({ feedUrl: "127.0.0.1:8080/latest.json" }),
    {
      ok: true,
      patch: { feedUrl: "http://127.0.0.1:8080/latest.json" }
    }
  );
  assert.deepEqual(
    normalizeUpdateFeedPatch({ autoCheckOnStartup: false }),
    {
      ok: true,
      patch: { autoCheckOnStartup: false }
    }
  );
  assert.equal(normalizeUpdateFeedPatch({ feedUrl: "file:///C:/latest.json" }).ok, false);
  assert.equal(normalizeUpdateFeedPatch({ feedUrl: "javascript:alert(1)" }).ok, false);
});

test("formatReleaseNotes 只输出可读的更新日志条目，不再返回外部链接", () => {
  const auto = formatReleaseNotes("**Full Changelog**: https://github.com/fengcheng01/creaone/compare/v1.1.0...v1.1.1");
  assert.deepEqual(auto, { items: [] });

  const listed = formatReleaseNotes([
    "## 本次更新",
    "- **修复** 检查更新失败的问题",
    "- 新增 `formatReleaseNotes` 工具",
    "**Full Changelog**: https://github.com/fengcheng01/creaone/compare/v1.1.0...v1.1.1"
  ].join("\n"));
  assert.deepEqual(listed, { items: ["本次更新", "修复 检查更新失败的问题", "新增 formatReleaseNotes 工具"] });

  const markdownLink = formatReleaseNotes("[查看完整变更](https://example.test/changelog)");
  assert.deepEqual(markdownLink, { items: ["查看完整变更"] });
  assert.deepEqual(formatReleaseNotes("https://example.test/changelog"), { items: [] });

  assert.deepEqual(formatReleaseNotes(""), { items: [] });
  assert.deepEqual(formatReleaseNotes(null), { items: [] });
});

test("formatAssetPlatformLabel 准确区分 darwin-arm64、darwin-x64 与 win32 下载项", () => {
  assert.equal(formatAssetPlatformLabel("darwin-arm64"), "macOS 安装包（Apple 芯片 arm64）");
  assert.equal(formatAssetPlatformLabel("darwin-x64"), "macOS 安装包（Intel 芯片 x64）");
  assert.equal(formatAssetPlatformLabel("darwin"), "macOS 安装包");
  assert.equal(formatAssetPlatformLabel("win32"), "Windows 安装包（x64）");
});

test("桌面更新页只提供当前平台下载更新，不平铺全部平台安装包", () => {
  const source = readFileSync(
    new URL("../src/components/settings/AboutUpdateTab.tsx", import.meta.url),
    "utf8"
  );
  assert.doesNotMatch(source, /全部安装包/u);
  assert.doesNotMatch(source, /downloadEntries/u);
  assert.doesNotMatch(source, /查看完整变更记录|about-release-link|releaseNotes\.link/u);
  assert.match(source, /下载更新/u);
  assert.match(source, /updateCheckResult\?\.download\b/u);
});

test("macOS 版本不兼容时更新页显示原因并隐藏安装入口", () => {
  const source = readFileSync(
    new URL("../src/components/settings/AboutUpdateTab.tsx", import.meta.url),
    "utf8"
  );
  assert.match(source, /需要更高版本的 macOS/u);
  assert.match(source, /updateCheckResult\?\.updateBlockedReason/u);
  assert.match(source, /\{!updateBlockedReason &&/u);
});

test("resolveSceneMeta 支持内置场景解析、动态自定义场景命中及未知 ID 安全兜底", () => {
  const customScenes = [
    {
      id: "perf-audit",
      label: "性能巡检",
      shortLabel: "性能",
      description: "压测与火焰图分析",
      toolsBadge: "按需挂载: 压测脚本",
      instruction: "检查耗时热点",
      defaultRightTab: "table",
      isBuiltin: false,
      updatedAt: ""
    }
  ];
  assert.equal(resolveSceneMeta("coding", customScenes).defaultRightTab, "diff");
  assert.equal(resolveSceneMeta("perf-audit", customScenes).label, "性能巡检");
  assert.equal(resolveSceneMeta("perf-audit", customScenes).defaultRightTab, "table");
  const fallback = resolveSceneMeta("unknown-custom", customScenes);
  assert.equal(fallback.id, "unknown-custom");
  assert.equal(fallback.defaultRightTab, "diff");
});

test("openExternalSafe 仅允许 http/https 协议并优先通过宿主桥打开", async () => {
  const openedUrls = [];
  const mockHost = {
    async openExternal(url) {
      openedUrls.push(url);
      return { opened: true };
    }
  };

  const blocked = await openExternalSafe("file:///C:/test.exe", mockHost);
  assert.equal(blocked.ok, false);
  assert.equal(openedUrls.length, 0);

  const allowed = await openExternalSafe("https://github.com/fengcheng01/creaone/releases", mockHost);
  assert.equal(allowed.ok, true);
  assert.deepEqual(openedUrls, ["https://github.com/fengcheng01/creaone/releases"]);
});

test("formatUpdateProgress 在总长度未知时只报到已下载量", () => {
  assert.deepEqual(formatUpdateProgress(0, null), { percent: null, text: "已下载 0 KB" });
  assert.deepEqual(formatUpdateProgress(1024 * 1024, 0), { percent: null, text: "已下载 1.0 MB" });
  assert.deepEqual(formatUpdateProgress(512, 2048), { percent: 25, text: "1 KB / 2 KB" });
  // 服务端返回的 Content-Length 与实际字节数不一致时，百分比不越界。
  assert.deepEqual(formatUpdateProgress(4096, 2048).percent, 100);
  assert.deepEqual(formatUpdateProgress(-1, 2048).percent, 0);
});

test("更新进度文案包含阶段、百分比、速率与剩余时间", () => {
  assert.equal(formatUpdateSpeed(0), "");
  assert.equal(formatUpdateSpeed(null), "");
  assert.equal(formatUpdateSpeed(2048), "2 KB/s");
  assert.equal(formatUpdateSpeed(2 * 1024 * 1024), "2.0 MB/s");
  assert.equal(formatUpdateEta(0, 10 * 1024 * 1024, 1024 * 1024), "10 秒");
  assert.equal(formatUpdateEta(8 * 1024 * 1024, 10 * 1024 * 1024, 1024 * 1024), "2 秒");
  assert.equal(formatUpdateEta(10 * 1024 * 1024, 10 * 1024 * 1024, 1024 * 1024), "");
  assert.equal(formatUpdateEta(0, null, 1024 * 1024), "");

  assert.equal(
    formatUpdateStageText("downloading", 512, 2048, 1024),
    "正在下载 25%（1 KB / 2 KB） · 1 KB/s · 剩余约 2 秒"
  );
  assert.equal(formatUpdateStageText("downloading", 1024, null, null), "已下载 1 KB");
  assert.equal(formatUpdateStageText("verifying", 0, null), "正在校验安装包完整性…");
  assert.equal(formatUpdateStageText("ready", 0, null), "安装包已下载并校验完成，点击「重启并安装」即可完成升级");
  assert.equal(formatUpdateStageText("preparing", 0, null), "正在准备安装更新，请稍候…");
  assert.equal(formatUpdateStageText("staging", 1024, 2048), "正在解压并准备新版本 50%（1 KB / 2 KB）…");
  assert.equal(formatUpdateStageText("staging", 0, null), "正在解压并准备新版本…");
  assert.equal(
    formatUpdateStageText("restarting", 0, null),
    "正在重启并完成安装，CreaOne 会自动重新打开…"
  );
});

test("设置页与侧栏都展示更新进度步骤和进度条样式", () => {
  const tab = readFileSync(
    new URL("../src/components/settings/AboutUpdateTab.tsx", import.meta.url),
    "utf8"
  );
  assert.match(tab, /about-update-steps/u);
  assert.match(tab, /about-update-progress/u);
  assert.match(tab, /role="progressbar"/u);
  assert.match(tab, /formatUpdateStageText/u);
  assert.match(tab, /重启并安装/u);

  const sidebar = readFileSync(new URL("../src/components/Sidebar.tsx", import.meta.url), "utf8");
  assert.match(sidebar, /update-banner-progress/u);
  assert.match(sidebar, /正在更新/u);
  assert.match(sidebar, /重启并安装 →/u);

  const css = readFileSync(new URL("../src/styles/app.css", import.meta.url), "utf8");
  assert.match(css, /\.about-update-progress\s*\{[^}]*height:\s*8px/su);
  assert.match(css, /\.about-update-progress-fill\s*\{/u);
  assert.match(css, /\.about-update-steps\s*\{/u);
  assert.match(css, /\.update-banner-progress\s*\{/u);
  assert.match(css, /\.update-banner-progress-fill\s*\{/u);
});

test("安装包失效可重新下载、无法自动安装可手动打开，窗口释放后能恢复更新状态", () => {
  const tab = readFileSync(
    new URL("../src/components/settings/AboutUpdateTab.tsx", import.meta.url),
    "utf8"
  );
  assert.match(tab, /requiresManualInstall/u);
  assert.match(tab, /打开安装包/u);
  assert.match(tab, /openUpdatePackage/u);

  const sidebar = readFileSync(new URL("../src/components/Sidebar.tsx", import.meta.url), "utf8");
  assert.match(sidebar, /requiresManualInstall/u);
  assert.match(sidebar, /打开安装包 →/u);

  const workbench = readFileSync(
    new URL("../src/stores/workbench.tsx", import.meta.url),
    "utf8"
  );
  assert.match(workbench, /getUpdateState/u);
  assert.match(workbench, /observeUpdateTask\(host, applyTask\)/u);
  assert.match(workbench, /res\.downloadRequired/u);
  assert.match(workbench, /requiresManualInstall/u);
  assert.match(workbench, /openUpdatePackage/u);
  // 关闭启动自动检查时，恢复的主进程更新任务仍需补查清单以确认安装资格。
  assert.match(workbench, /autoCheckOnStartup/u);
  assert.match(workbench, /restoredUpdateVersion/u);
});

test("macOS 更新就绪回执由渲染层在工作台与运行时都就绪后发出", () => {
  const workbench = readFileSync(
    new URL("../src/stores/workbench.tsx", import.meta.url),
    "utf8"
  );
  // 只有 Runtime 在线且首屏会话/配置加载完成（workbenchReady）后才回执，并且只回执一次。
  assert.match(workbench, /if \(runtimeStatus !== "online" \|\| !workbenchReady\) return;/u);
  assert.match(workbench, /setWorkbenchReady\(false\)/u);
  assert.match(workbench, /setWorkbenchReady\(true\)/u);
  assert.match(workbench, /acknowledgeUpdateReady/u);
  assert.match(workbench, /updateReadyAcknowledgedRef/u);
  // 首屏历史加载失败时不算就绪；空工作区（无会话）直接放行。
  assert.match(workbench, /firstHistoryLoaded = await loadSessionDetail\(firstSession\.id\)/u);
  assert.match(workbench, /if \(firstHistoryLoaded\) setWorkbenchReady\(true\)/u);
  assert.match(workbench, /historyFailed = true/u);
  assert.match(workbench, /return !historyFailed/u);
  // 启动失败后，任一次当前会话历史加载成功（如切换会话）都要补发就绪。
  assert.match(workbench, /historyLoadedCurrent = current\(\)/u);
  assert.match(workbench, /if \(historyLoadedCurrent\) setWorkbenchReady\(true\)/u);

  const main = readFileSync(new URL("../../electron/main.ts", import.meta.url), "utf8");
  // 主进程只响应渲染层回执，不再在 createWorkbenchWindow 后自行写就绪标记。
  assert.match(main, /ipcMain\.handle\('creaone:update-workbench-ready'/u);
  assert.equal((main.match(/acknowledgeMacUpdateReady\(/gu) ?? []).length, 1);

  const preload = readFileSync(new URL("../../electron/preload.cts", import.meta.url), "utf8");
  assert.match(preload, /acknowledgeUpdateReady: \(\) => ipcRenderer\.invoke\('creaone:update-workbench-ready'\)/u);

  const contract = readFileSync(new URL("../../src/shared/contract.ts", import.meta.url), "utf8");
  assert.match(contract, /acknowledgeUpdateReady\?\(\): Promise<boolean>;/u);
});

test("动作回执在面板上区分已发出、未发出与结果未知，不把未知说成失败或成功", () => {
  const at = "2026-12-19T00:00:00.000Z";
  assert.equal(
    browserReceiptText({ state: "dispatched", action: "click", targetName: "提交", at }),
    "点击「提交」：输入已交给页面，效果需要重新观察确认；不要重复提交或发送"
  );
  assert.equal(
    browserReceiptText({ state: "unknown", action: "click", targetName: "提交", error: "页面在动作执行途中跳转或变化，无法确认动作是否完整执行", at }),
    "点击「提交」：可能已经发出但无法确认，不要重复；先重新观察确认结果，无法确认时请人工检查"
      + "（页面在动作执行途中跳转或变化，无法确认动作是否完整执行）"
  );
  assert.equal(
    browserReceiptText({ state: "not_dispatched", action: "reload", error: "stale_observation: 页面观察已过期，动作没有发出，请先重新执行 browser_observe 定位目标", at }),
    "刷新：页面没有收到输入，修正原因并重新观察后可以重试"
      + "（stale_observation: 页面观察已过期，动作没有发出，请先重新执行 browser_observe 定位目标）"
  );
  assert.match(browserReceiptText({ state: "dispatched", action: "press", at }), /^按键：输入已交给页面/u);
  assert.match(browserReceiptText({ state: "dispatched", action: "fill_form", at }), /^批量填表：输入已交给页面/u);
  assert.match(browserReceiptText({ state: "dispatched", action: "some-new-action", at }), /^some-new-action：/u);

  const panel = readFileSync(new URL("../src/components/RightPanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /data-testid="browser-action-receipt"/u);
  assert.match(panel, /className=\{`browser-receipt-box \$\{browserState\.lastAction\.state\}`\}/u);
  const styles = readFileSync(new URL("../src/styles/app.css", import.meta.url), "utf8");
  for (const state of ["dispatched", "not_dispatched", "unknown"]) {
    assert.match(styles, new RegExp(`\\.browser-receipt-box\\.${state} \\{`, "u"));
  }
});

test("主进程任务不依赖清单，只有当前版本可安装", () => {
  const current = { latestVersion: "1.3.5", hasUpdate: true };
  const newer = { latestVersion: "1.3.6", hasUpdate: true };
  for (const result of [current, newer, null]) {
    for (const phase of ["downloading", "verifying", "preparing", "staging", "restarting"]) {
      const task = updateTaskView({ phase, version: "1.3.5" }, result);
      assert.equal(task.busy, true);
      assert.equal(task.ready, false);
    }
    const ready = updateTaskView({ phase: "ready", version: "1.3.5" }, result);
    assert.equal(ready.ready, result === current);
    assert.equal(Boolean(ready.notice), result !== current);
  }
});

test("迟到的主进程快照不会覆盖新任务或复活已取消的任务", async () => {
  for (const next of [null, { taskId: "new", received: 100 }]) {
    const pending = Promise.withResolvers();
    const seen = [];
    let notify;
    let stopped = false;
    const stop = observeUpdateTask({
      getUpdateState: () => pending.promise,
      onUpdateState(callback) {
        notify = callback;
        return () => { stopped = true; };
      }
    }, state => seen.push(state));
    notify(next);
    pending.resolve({ taskId: "old", received: 30 });
    await pending.promise;
    stop();
    notify(null);
    assert.equal(stopped, true);
    assert.deepEqual(seen, [next]);
  }
});

test("一次性异步结果可被 StrictMode 重复订阅且只读取一次", async () => {
  let loads = 0;
  const pending = Promise.withResolvers();
  const loadOnce = createOneTimeLoader(() => {
    loads += 1;
    return pending.promise;
  });
  const first = loadOnce();
  const second = loadOnce();
  pending.resolve({ status: "rolled_back" });
  assert.deepEqual(await Promise.all([first, second]), [
    { status: "rolled_back" },
    { status: "rolled_back" }
  ]);
  assert.equal(loads, 1);
});

test("macOS 自动回滚后在侧栏与更新页提示失败并保留手动安装入口", () => {
  const workbench = readFileSync(
    new URL("../src/stores/workbench.tsx", import.meta.url),
    "utf8"
  );
  const sidebar = readFileSync(new URL("../src/components/Sidebar.tsx", import.meta.url), "utf8");
  const tab = readFileSync(
    new URL("../src/components/settings/AboutUpdateTab.tsx", import.meta.url),
    "utf8"
  );
  assert.match(workbench, /creaoneHost\?\.consumeUpdateRollback/u);
  assert.match(workbench, /createOneTimeLoader\(\(\) => consume\(\)\)/u);
  assert.match(workbench, /更新失败，已恢复旧版/u);
  assert.match(sidebar, /打开安装包 →/u);
  assert.match(sidebar, /const rollbackBanner = updateRollback && !updateRollbackBannerDismissed \? updateRollback : null/u);
  assert.match(sidebar, /const showUpdateBanner = Boolean\(rollbackBanner\)\s*\|\|/u);
  const footer = sidebar.slice(sidebar.indexOf('<div className="sidebar-footer">'));
  assert.equal((footer.match(/\{rollbackBanner\s*\?/gu) ?? []).length, 3);
  assert.doesNotMatch(footer, /\{updateRollback\s*\?/u);
  assert.match(tab, /更新失败，已恢复旧版/u);
  assert.match(tab, /📦 打开安装包/u);
});
