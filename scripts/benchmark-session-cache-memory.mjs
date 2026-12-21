import { mkdtempSync, rmSync } from "node:fs";
import { cpus, tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { app, BrowserWindow, ipcMain } from "electron";

const options = parseArgs(process.argv.slice(2));
const targetRoot = resolve(options.appRoot);
const loadBuilt = path => import(pathToFileURL(join(targetRoot, "electron/dist", path)).href);
const { createKeychain } = await loadBuilt("electron/keychain.js");
const { Store } = await loadBuilt("src/storage/db.js");
const { startRuntime } = await loadBuilt("src/runtime/server.js");
const home = mkdtempSync(join(tmpdir(), "creaone-session-cache-"));
const sleep = ms => new Promise(resolveSleep => setTimeout(resolveSleep, ms));
const mib = value => +(value / 1024 / 1024).toFixed(1);
app.setPath("userData", join(home, "electron"));
app.setPath("sessionData", join(home, "electron"));
app.on("window-all-closed", () => {});

function appendRound(db, sessionId, number, marker) {
  const turnId = sessionId + "-" + number;
  const padding = "核对长会话缓存、滚动位置与历史分页边界。".repeat(32);
  db.append(sessionId, "user", "user_message", {
    turnId,
    content: `${marker} 第 ${number} 轮用户输入。${padding}`
  });
  db.append(sessionId, "system", "turn_started", {
    turnId,
    scene: "coding",
    harnessId: "creaone-native",
    modelId: "benchmark"
  });
  db.append(sessionId, "assistant", "assistant_message", {
    turnId,
    content: `**${marker}-${number}**\n\n- ${padding}\n- 最后标记 ${number === markerRounds ? marker : ""}`
  });
  db.append(sessionId, "system", "turn_completed", { turnId, finishReason: "stop" });
}

let markerRounds = options.rounds;
function seed() {
  const db = new Store(home);
  try {
    const workspaceId = db.workspaces()[0].id;
    return db.transaction(() => {
      const sessions = Array.from({ length: options.sessions }, (_, index) => {
        const marker = "CACHE-" + index;
        const { id } = db.createSession({ workspaceId, title: `缓存会话-${index}` });
        for (let round = 1; round <= options.rounds; round++) appendRound(db, id, round, marker);
        return { id, title: `缓存会话-${index}`, marker: marker + "-" + options.rounds };
      });
      const diffMarker = "DIFF-LARGE";
      const diff = db.createSession({ workspaceId, title: "大 Diff 会话" });
      db.append(diff.id, "user", "user_message", { turnId: "diff-turn", content: "打开大 Diff" });
      db.append(diff.id, "assistant", "assistant_message", { turnId: "diff-turn", content: diffMarker });
      const lines = Array.from({ length: Math.ceil(options.diffMib * 1024 * 1024 / 56) }, (_, line) =>
        `+${String(line).padStart(8, "0")} large-${(((line + 17) * 2654435761) >>> 0).toString(36)}`);
      db.run(`INSERT INTO file_snapshots SELECT ?,?,'diff-turn','large.ts',1,'','hash',NULL,NULL,
        ${lines.length},0,?,0,?,NULL`, "large-diff", diff.id, lines.join("\n") + "\n", new Date().toISOString());
      return {
        sessions,
        diff: { id: diff.id, title: "大 Diff 会话", marker: diffMarker }
      };
    });
  } finally {
    db.close();
  }
}

async function tabMetrics(webContents) {
  const pid = webContents.getOSProcessId();
  try {
    const [rss, cpu] = execFileSync("ps", ["-o", "rss=,pcpu=", "-p", String(pid)], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]
    }).trim().split(/\s+/u);
    return { residentMiB: mib(Number(rss) * 1024), cpuPercent: Number(cpu) };
  } catch {
    return { residentMiB: null, cpuPercent: null };
  }
}

async function rendererHeap(webContents) {
  const { metrics } = await webContents.debugger.sendCommand("Performance.getMetrics");
  const value = name => Number(metrics.find(metric => metric.name === name)?.value ?? 0);
  return {
    usedMiB: mib(value("JSHeapUsedSize")),
    totalMiB: mib(value("JSHeapTotalSize"))
  };
}

async function readySession(webContents, title, marker) {
  const script = async (wantedTitle, wantedMarker) => {
    const frame = () => new Promise(resolveFrame => requestAnimationFrame(resolveFrame));
    const find = () => [...document.querySelectorAll(".session-title")]
      .find(node => node.textContent?.trim() === wantedTitle);
    const started = performance.now();
    while (!find()) {
      if (performance.now() - started > 20_000) throw new Error("会话列表未就绪");
      await frame();
    }
    find().click();
    while (true) {
      const text = document.querySelector(".chat-scroll")?.textContent ?? "";
      if (!document.querySelector(".chat-skeleton") && text.includes(wantedMarker)) return true;
      if (performance.now() - started > 20_000) throw new Error("会话消息未就绪：" + wantedTitle);
      await frame();
    }
  };
  await webContents.executeJavaScript(`(${script.toString()})(${JSON.stringify(title)}, ${JSON.stringify(marker)})`);
}

async function toggleLargeDiff(webContents, title, marker, open) {
  const script = async (wantedTitle, wantedMarker, shouldOpen) => {
    const frame = () => new Promise(resolveFrame => requestAnimationFrame(resolveFrame));
    const wait = async (check, message) => {
      const started = performance.now();
      while (!check()) {
        if (performance.now() - started > 30_000) throw new Error(message);
        await frame();
      }
    };
    const findTitle = () => [...document.querySelectorAll(".session-title")]
      .find(node => node.textContent?.trim() === wantedTitle);
    await wait(() => findTitle(), "大 Diff 会话列表未就绪");
    findTitle().click();
    await wait(() => document.querySelector(".chat-scroll")?.textContent?.includes(wantedMarker),
      "大 Diff 会话消息未就绪");
    const panelButton = document.querySelector('button[aria-label="切换工作面板"]');
    if (panelButton?.getAttribute("aria-expanded") === "false") {
      panelButton.click();
      await frame();
    }
    const tab = [...document.querySelectorAll("button")]
      .find(node => node.textContent?.trim().startsWith("变更"));
    if (tab) {
      tab.click();
      await frame();
    }
    await wait(() => document.querySelector(".diff-file-row"),
      "未找到 Diff 文件行：" + [...document.querySelectorAll("button")]
        .map(node => node.textContent?.trim()).filter(Boolean).slice(0, 30).join(" | "));
    if (shouldOpen) {
      document.querySelector(".diff-file-row").click();
      await wait(() => document.querySelectorAll(".diff-code-inline .diff-line").length > 0,
        "大 Diff 未展开");
    } else {
      const active = document.querySelector(".diff-file-row.active");
      if (active) active.click();
      await wait(() => !document.querySelector(".diff-code-inline"), "大 Diff 未关闭");
    }
    return {
      rows: document.querySelectorAll(".diff-file-row").length,
      lines: document.querySelectorAll(".diff-code-inline .diff-line").length
    };
  };
  return await webContents.executeJavaScript(
    `(${script.toString()})(${JSON.stringify(title)}, ${JSON.stringify(marker)}, ${JSON.stringify(open)})`
  );
}

void app.whenReady().then(async () => {
  const fixture = seed();
  const sessions = fixture.sessions;
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [], islandBridgePath: null });
  ipcMain.handle("creaone:runtime", () => runtime.config);
  ipcMain.handle("creaone:platform", () => ({ platform: process.platform, version: app.getVersion() }));
  ipcMain.handle("creaone:update-workbench-ready", () => false);
  ipcMain.handle("creaone:approval-notifications", () => false);
  ipcMain.handle("creaone:task-notifications", () => false);
  ipcMain.handle("creaone:notification-status", () => ({ supported: false }));
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    show: true,
    useContentSize: true,
    webPreferences: {
      preload: join(targetRoot, "electron/dist/electron/preload.cjs"),
      backgroundThrottling: false,
      contextIsolation: true,
      sandbox: true
    }
  });
  const web = win.webContents;
  await win.loadFile(join(targetRoot, "renderer/dist/index.html"));
  web.debugger.attach("1.3");
  await web.debugger.sendCommand("Performance.enable");
  const cycles = [];
  let exitCode = 0;
  try {
    for (let cycle = 1; cycle <= options.cycles; cycle++) {
      const before = { tab: await tabMetrics(web), renderer: await rendererHeap(web) };
      const started = performance.now();
      for (const session of sessions) await readySession(web, session.title, session.marker);
      cycles.push({
        cycle,
        elapsedMs: +(performance.now() - started).toFixed(1),
        before,
        after: { tab: await tabMetrics(web), renderer: await rendererHeap(web) }
      });
    }
    const largeDiff = {
      before: { tab: await tabMetrics(web), renderer: await rendererHeap(web) },
      opened: null,
      closed: null
    };
    largeDiff.opened = {
      state: await toggleLargeDiff(web, fixture.diff.title, fixture.diff.marker, true),
      tab: await tabMetrics(web),
      renderer: await rendererHeap(web)
    };
    await toggleLargeDiff(web, fixture.diff.title, fixture.diff.marker, false);
    await sleep(500);
    largeDiff.closed = { tab: await tabMetrics(web), renderer: await rendererHeap(web) };
    const idleStarted = performance.now();
    await sleep(options.idleSeconds * 1000);
    const idle = {
      seconds: +((performance.now() - idleStarted) / 1000).toFixed(1),
      tab: await tabMetrics(web),
      renderer: await rendererHeap(web)
    };
    const report = {
      generatedAt: new Date().toISOString(),
      environment: {
        platform: process.platform,
        arch: process.arch,
        electron: process.versions.electron,
        node: process.versions.node,
        cpuModel: cpus()[0]?.model ?? null,
        logicalCpus: cpus().length,
        totalMemoryGiB: +(totalmem() / 1024 ** 3).toFixed(1),
        appRoot: targetRoot,
        sessions: options.sessions,
        roundsPerSession: options.rounds,
        diffMiB: options.diffMib,
        cycles: options.cycles,
        idleSeconds: options.idleSeconds
      },
      cycles,
      largeDiff,
      idle,
      limitations: [
        "这是 macOS Electron 源码构建和合成历史数据；未使用真实 Agent 对话。",
        "renderer.usedJSHeapSize 来自 Chromium performance.memory，不是强制 GC 后的精确存活对象。",
        "未在 Windows 安装包、不同 DPI 或系统内存压力下测量。"
      ]
    };
    const output = JSON.stringify(report, null, 2) + "\n";
    if (options.output) {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(options.output, output);
    }
    process.stdout.write(output);
  } catch (error) {
    console.error(error);
    exitCode = 1;
  } finally {
    await runtime.close();
    win.destroy();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  app.exit(exitCode);
});

function parseArgs(argv) {
  const result = {
    appRoot: resolve("."), sessions: 20, rounds: 500, diffMib: 8, cycles: 5, idleSeconds: 60, output: null
  };
  for (let index = 0; index < argv.length; index++) {
    const match = argv[index].match(/^--([a-z-]+)(?:=(.*))?$/u);
    if (!match) throw new Error("无法识别参数：" + argv[index]);
    const value = match[2] ?? argv[++index];
    if (value === undefined) throw new Error("参数缺少值：--" + match[1]);
    if (match[1] === "app-root") result.appRoot = resolve(value);
    else if (match[1] === "output") result.output = resolve(value);
    else if (["sessions", "rounds", "diff-mib", "cycles", "idle-seconds"].includes(match[1])) {
      result[match[1].replace(/-([a-z])/gu, (_all, letter) => letter.toUpperCase())] = Number(value);
    } else throw new Error("未知参数：--" + match[1]);
  }
  for (const name of ["sessions", "rounds", "diffMib", "cycles", "idleSeconds"]) {
    if (!Number.isFinite(result[name]) || result[name] < 1) throw new Error(name + " 必须为正数");
    result[name] = Math.floor(result[name]);
  }
  return result;
}
