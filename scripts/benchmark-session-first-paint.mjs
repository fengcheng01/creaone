import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { cpus, tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, ipcMain } from "electron";

const options = parseArgs(process.argv.slice(2));
const targetRoot = resolve(options.appRoot);
const loadBuilt = path => import(pathToFileURL(join(targetRoot, "electron/dist", path)).href);
const { createKeychain } = await loadBuilt("electron/keychain.js");
const { Store } = await loadBuilt("src/storage/db.js");
const { startRuntime } = await loadBuilt("src/runtime/server.js");

const home = mkdtempSync(join(tmpdir(), "creaone-first-paint-"));
app.setPath("userData", join(home, "electron"));
app.setPath("sessionData", join(home, "electron"));
app.on("window-all-closed", () => {});

const sleep = (ms, signal) => new Promise((resolveSleep, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const timer = setTimeout(done, ms);
  function done() {
    signal?.removeEventListener("abort", abort);
    resolveSleep();
  }
  function abort() {
    clearTimeout(timer);
    reject(signal.reason);
  }
  signal?.addEventListener("abort", abort, { once: true });
});

function percentile(values, ratio) {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)];
}

function latencySummary(values) {
  return {
    samples: values.length,
    p50Ms: percentile(values, 0.5),
    p95Ms: percentile(values, 0.95),
    minMs: Math.min(...values),
    maxMs: Math.max(...values)
  };
}

function summarizeElectronMetrics(metrics) {
  const rows = metrics.map(metric => ({
    pid: metric.pid,
    type: metric.type,
    workingSetMiB: +((Number(metric.memory?.workingSetSize) || 0) / 1024).toFixed(1),
    cpuPercent: +(Number(metric.cpu?.percentCPUUsage) || 0).toFixed(1)
  }));
  return {
    processes: rows.length,
    totalWorkingSetMiB: +rows.reduce((sum, row) => sum + row.workingSetMiB, 0).toFixed(1),
    rows
  };
}

function parseArgs(argv) {
  const options = {
    appRoot: resolve("."),
    rounds: 400,
    samples: 7,
    cachedSamples: 7,
    raceSamples: 5,
    panelDelayMs: 0,
    traySeconds: 300,
    chunks: 200,
    chunkIntervalMs: 20,
    fixtureDir: null,
    output: null
  };
  for (let index = 0; index < argv.length; index++) {
    const match = argv[index].match(/^--([a-z-]+)(?:=(.*))?$/u);
    if (!match) throw new Error("无法识别参数：" + argv[index]);
    const [, key, inline] = match;
    const value = inline ?? argv[++index];
    if (value === undefined) throw new Error("参数缺少值：--" + key);
    if (key === "app-root") options.appRoot = resolve(value);
    else if (key === "rounds") options.rounds = Number(value);
    else if (key === "samples") options.samples = Number(value);
    else if (key === "cached-samples") options.cachedSamples = Number(value);
    else if (key === "race-samples") options.raceSamples = Number(value);
    else if (key === "panel-delay-ms") options.panelDelayMs = Number(value);
    else if (key === "tray-seconds") options.traySeconds = Number(value);
    else if (key === "chunks") options.chunks = Number(value);
    else if (key === "chunk-interval-ms") options.chunkIntervalMs = Number(value);
    else if (key === "fixture-dir") options.fixtureDir = resolve(value);
    else if (key === "output") options.output = resolve(value);
    else throw new Error("未知参数：--" + key);
  }
  for (const key of ["rounds", "samples", "cachedSamples", "raceSamples", "panelDelayMs",
    "traySeconds", "chunks", "chunkIntervalMs"]) {
    if (!Number.isFinite(options[key]) || options[key] < 0) {
      throw new Error(key + " 必须是非负数");
    }
  }
  options.rounds = Math.max(25, Math.floor(options.rounds));
  options.samples = Math.max(1, Math.floor(options.samples));
  options.cachedSamples = Math.max(1, Math.floor(options.cachedSamples));
  options.raceSamples = Math.max(1, Math.floor(options.raceSamples));
  return options;
}

function writeFixtureSnapshot(directory, manifest) {
  mkdirSync(directory, { recursive: true });
  for (const name of readdirSync(home)) {
    if (name.startsWith("creaone.sqlite")) {
      copyFileSync(join(home, name), join(directory, name));
    }
  }
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
}

function readFixtureSnapshot(directory) {
  const manifestPath = join(directory, "manifest.json");
  const databasePath = join(directory, "creaone.sqlite");
  if (!existsSync(manifestPath) || !existsSync(databasePath)) return null;
  for (const name of readdirSync(directory)) {
    if (name.startsWith("creaone.sqlite")) {
      copyFileSync(join(directory, name), join(home, name));
    }
  }
  return JSON.parse(readFileSync(manifestPath, "utf8"));
}

function fixtureDigest() {
  const hash = createHash("sha256");
  for (const name of readdirSync(home).filter(item => item.startsWith("creaone.sqlite")).sort()) {
    hash.update(name);
    hash.update("\0");
    hash.update(readFileSync(join(home, name)));
    hash.update("\0");
  }
  return hash.digest("hex");
}

function gitValue(root, args) {
  try {
    return execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
  } catch {
    return null;
  }
}

function appendRound(db, sessionId, number, prefix) {
  const turnId = `${sessionId}-${number}`;
  db.append(sessionId, "user", "user_message", {
    turnId,
    content: `${prefix} 用户输入 ${number}：检查长会话的滚动、加载与消息边界。`
  });
  db.append(sessionId, "system", "turn_started", {
    turnId,
    scene: "coding",
    harnessId: "creaone-native",
    modelId: "benchmark"
  });
  db.append(sessionId, "assistant", "assistant_message", {
    turnId,
    content: `**${prefix}-${number}**\n\n- 核对首屏与分页边界。\n- 保留阅读位置。`
  });
  db.append(sessionId, "system", "turn_completed", { turnId, finishReason: "stop" });
}

function seed() {
  const db = new Store(home);
  const workspaceId = db.workspaces()[0].id;
  try {
    return db.transaction(() => {
      const create = (title, rounds, prefix) => {
        const { id } = db.createSession({ workspaceId, title });
        for (let number = 1; number <= rounds; number++) appendRound(db, id, number, prefix);
        return {
          id,
          title,
          marker: `${prefix}-${rounds}`
        };
      };
      const warm = create("基准预热", 5, "WARM");
      const cold = Array.from({ length: options.samples }, (_, index) =>
        create(`基准长会话-${index}`, options.rounds, `COLD-${index}`));
      const cached = create("基准缓存返回", options.rounds, "CACHED-RETURN");
      const races = Array.from({ length: options.raceSamples }, (_, index) => ({
        a: create(`基准竞态-A-${index}`, 40, `RACE-A-${index}`),
        b: create(`基准竞态-B-${index}`, 40, `RACE-B-${index}`)
      }));
      const approvalGate = create("基准审批门禁", 5, "APPROVAL-GATE");
      const scroll = create("基准滚动锚点", 80, "SCROLL-ANCHOR");
      const parallel = Array.from({ length: 4 }, (_, index) =>
        db.createSession({ workspaceId, title: `基准并行-Agent-${index}` }).id);
      db.patchUpdateConfig({ autoCheckOnStartup: false });
      db.saveHarnessConfig("benchmark-agent", { executablePath: process.execPath });
      return { warm, cold, cached, races, approvalGate, scroll, parallel };
    });
  } finally {
    db.close();
  }
}

function createStreamingHarness() {
  const runs = [];
  const activePids = new Set();
  const adapter = {
    id: "benchmark-agent",
    name: "Benchmark Agent",
    capabilities: {
      canBeMaster: true,
      canInjectMcp: false,
      supportsResume: false,
      supportsApprovals: false,
      supportsStreaming: true,
      supportsOfficeAndBrowser: false,
      supportsSteering: false
    },
    async probe() {
      return {
        id: "benchmark-agent",
        name: "Benchmark Agent",
        available: true,
        authenticated: true,
        version: "benchmark",
        executablePath: null,
        configuredPath: "",
        defaultModel: "benchmark",
        reason: null,
        models: [{ id: "benchmark", label: "benchmark", isDefault: true }],
        capabilities: this.capabilities,
        checkedAt: new Date().toISOString()
      };
    },
    run(request, callbacks) {
      const source = `
        const count = ${JSON.stringify(options.chunks)};
        const interval = ${JSON.stringify(options.chunkIntervalMs)};
        const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
        (async () => {
          for (let index = 0; index < count; index++) {
            await wait(interval);
            process.stdout.write("PARALLEL-STREAM " + index + "\\n");
          }
        })().catch(error => { console.error(error); process.exitCode = 1; });
      `;
      const run = new Promise((resolveRun, rejectRun) => {
        const child = spawn(process.execPath, ["-e", source], {
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }
        });
        if (child.pid) activePids.add(child.pid);
        let buffer = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", chunk => { stderr += chunk; });
        child.stdout.on("data", chunk => {
          buffer += chunk;
          const lines = buffer.split(/\r?\n/u);
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (line) callbacks.emit("text_delta", { delta: line + "。" });
          }
        });
        const abort = () => child.kill("SIGTERM");
        request.signal.addEventListener("abort", abort, { once: true });
        child.once("error", error => {
          request.signal.removeEventListener("abort", abort);
          if (child.pid) activePids.delete(child.pid);
          rejectRun(error);
        });
        child.once("exit", code => {
          request.signal.removeEventListener("abort", abort);
          if (child.pid) activePids.delete(child.pid);
          if (code !== 0) {
            rejectRun(new Error("模拟外部 Agent 退出失败：" + (stderr || code)));
            return;
          }
          for (const line of buffer.split(/\r?\n/u)) {
            if (line) callbacks.emit("text_delta", { delta: line + "。" });
          }
          resolveRun();
        });
        callbacks.delivered?.();
        callbacks.usage({
          inputTokens: 120,
          outputTokens: options.chunks,
          contextTokens: 120,
          contextWindow: 128_000
        });
      });
      runs.push(run);
      return run;
    },
    async close() {
      await Promise.allSettled(runs);
    }
  };
  return {
    adapter,
    async waitAll() {
      await Promise.allSettled(runs);
    },
    pids: () => [...activePids]
  };
}

function sampleExternalProcesses(pids) {
  if (!pids.length) return [];
  try {
    const output = execFileSync("ps", ["-o", "pid=,rss=,pcpu=", "-p", pids.join(",")], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    });
    return output.split(/\r?\n/u).flatMap(line => {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)$/u);
      if (!match) return [];
      return [{
        pid: Number(match[1]),
        workingSetMiB: +(Number(match[2]) / 1024).toFixed(1),
        cpuPercent: Number(match[3])
      }];
    });
  } catch {
    return [];
  }
}

function createSampler(webContents, externalPids = () => []) {
  const samples = [];
  const externalSamples = [];
  const started = process.hrtime.bigint();
  const cpuStart = process.cpuUsage();
  const record = () => {
    samples.push({
      metrics: app.getAppMetrics(),
      timestamp: Date.now()
    });
    const processes = sampleExternalProcesses(externalPids());
    if (processes.length) externalSamples.push(processes);
  };
  record();
  const timer = setInterval(record, 250);
  return () => {
    clearInterval(timer);
    record();
    const elapsedUs = Number(process.hrtime.bigint() - started) / 1000;
    const cpu = process.cpuUsage(cpuStart);
    const main = samples.flatMap(sample => sample.metrics).filter(metric =>
      metric.pid === process.pid || metric.type === "Browser");
    const renderer = samples.flatMap(sample => sample.metrics).filter(metric => metric.type === "Tab");
    const maxMemoryMiB = rows => rows.length
      ? +(Math.max(...rows.map(row => Number(row.memory?.workingSetSize) || 0)) / 1024).toFixed(1)
      : null;
    const averageCpu = rows => rows.length
      ? +(rows.reduce((sum, row) => sum + (Number(row.cpu?.percentCPUUsage) || 0), 0) / rows.length).toFixed(1)
      : null;
    const externalByPid = new Map();
    for (const processes of externalSamples) {
      for (const processSample of processes) {
        const rows = externalByPid.get(processSample.pid) ?? [];
        rows.push(processSample);
        externalByPid.set(processSample.pid, rows);
      }
    }
    const externalProcesses = [...externalByPid].map(([pid, rows]) => ({
      pid,
      samples: rows.length,
      averageCpuPercent: +(rows.reduce((sum, row) => sum + row.cpuPercent, 0) / rows.length).toFixed(1),
      peakWorkingSetMiB: +Math.max(...rows.map(row => row.workingSetMiB)).toFixed(1)
    })).sort((left, right) => left.pid - right.pid);
    return {
      durationMs: +(elapsedUs / 1000).toFixed(1),
      main: {
        cpuMs: +((cpu.user + cpu.system) / 1000).toFixed(1),
        averageElectronCpuPercent: averageCpu(main),
        peakWorkingSetMiB: maxMemoryMiB(main)
      },
      renderer: {
        processId: webContents ? webContents.getOSProcessId?.() ?? null : null,
        averageElectronCpuPercent: averageCpu(renderer),
        peakWorkingSetMiB: maxMemoryMiB(renderer)
      },
      externalCli: externalProcesses.length
        ? {
            measured: true,
            kind: "benchmark-only Node 子进程",
            processes: externalProcesses,
            peakTotalWorkingSetMiB: +externalProcesses
              .reduce((sum, processMetric) => sum + processMetric.peakWorkingSetMiB, 0).toFixed(1)
          }
        : {
            measured: false,
            reason: "该场景没有启动外部子进程。"
          }
    };
  };
}

async function measured(webContents, work) {
  const stop = createSampler(webContents, () => fake?.pids() ?? []);
  try {
    const value = await work();
    return { ...value, resources: stop() };
  } catch (error) {
    stop();
    throw error;
  }
}

function pageFunctions() {
  const clickAndWait = async (title, marker) => {
    const frame = () => new Promise(resolveFrame => requestAnimationFrame(resolveFrame));
    const findTitle = () => [...document.querySelectorAll(".session-title")]
      .find(node => node.textContent?.trim() === title);
    const wait = async check => {
      const started = performance.now();
      while (!check()) {
        if (performance.now() - started > 30_000) {
          throw new Error("界面未就绪：" + title + " / " + marker);
        }
        await frame();
      }
    };
    await wait(findTitle);
    const started = performance.now();
    findTitle().click();
    await wait(() => {
      const scroller = document.querySelector(".chat-scroll");
      return !document.querySelector(".chat-skeleton")
        && scroller?.textContent?.includes(marker);
    });
    await frame();
    await frame();
    return +(performance.now() - started).toFixed(1);
  };

  const quickSwitch = async (aTitle, bTitle, aMarker, bMarker) => {
    const frame = () => new Promise(resolveFrame => requestAnimationFrame(resolveFrame));
    const findTitle = title => [...document.querySelectorAll(".session-title")]
      .find(node => node.textContent?.trim() === title);
    const wait = async check => {
      const started = performance.now();
      while (!check()) {
        if (performance.now() - started > 10_000) throw new Error("快速切换超时");
        await frame();
      }
    };
    await wait(() => findTitle(aTitle) && findTitle(bTitle));
    const started = performance.now();
    findTitle(aTitle).click();
    await frame();
    findTitle(bTitle).click();
    await frame();
    findTitle(aTitle).click();
    await wait(() => {
      const text = document.querySelector(".chat-scroll")?.textContent ?? "";
      return !document.querySelector(".chat-skeleton") && text.includes(aMarker);
    });
    const visibleMs = +(performance.now() - started).toFixed(1);
    await new Promise(resolveWait => setTimeout(resolveWait, 550));
    const text = document.querySelector(".chat-scroll")?.textContent ?? "";
    return {
      visibleMs,
      finalMarker: text.includes(aMarker),
      staleOtherSession: text.includes(bMarker)
    };
  };

  const measureFrames = async durationMs => {
    const intervals = [];
    let previous = await new Promise(resolveFrame => requestAnimationFrame(resolveFrame));
    const started = performance.now();
    while (performance.now() - started < durationMs) {
      const current = await new Promise(resolveFrame => requestAnimationFrame(resolveFrame));
      intervals.push(current - previous);
      previous = current;
    }
    const sorted = [...intervals].sort((left, right) => left - right);
    return {
      frames: intervals.length,
      p95FrameMs: +sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)].toFixed(1),
      maxFrameMs: +Math.max(...intervals).toFixed(1)
    };
  };

  const probeApprovalGate = async (title, marker) => {
    const frame = () => new Promise(resolveFrame => requestAnimationFrame(resolveFrame));
    const findTitle = () => [...document.querySelectorAll(".session-title")]
      .find(node => node.textContent?.trim() === title);
    const wait = async check => {
      const started = performance.now();
      while (!check()) {
        if (performance.now() - started > 10_000) throw new Error("审批门禁场景超时");
        await frame();
      }
    };
    await wait(findTitle);
    const started = performance.now();
    findTitle().click();
    let messagesVisibleAtMs = null;
    let sawApprovalPending = false;
    let duringApproval = null;
    while (performance.now() - started < 10_000) {
      await frame();
      const scroller = document.querySelector(".chat-scroll");
      const pending = document.querySelector(".approval-sync-state")?.textContent?.trim() ?? null;
      if (pending) sawApprovalPending = true;
      const messagesVisible = !document.querySelector(".chat-skeleton")
        && Boolean(scroller?.textContent?.includes(marker));
      if (messagesVisible && messagesVisibleAtMs === null) {
        messagesVisibleAtMs = +(performance.now() - started).toFixed(1);
        const textarea = document.querySelector('textarea[aria-label="任务指令"]');
        const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
        if (textarea) {
          setValue.call(textarea, "审批确认前不得发送");
          textarea.dispatchEvent(new Event("input", { bubbles: true }));
        }
        await frame();
        const send = document.querySelector(".send-btn");
        duringApproval = {
          approvalPending: Boolean(document.querySelector(".approval-sync-state")),
          sendDisabled: Boolean(send?.disabled),
          composerValue: textarea?.value ?? ""
        };
      }
      if (messagesVisible && duringApproval && !pending) {
        const send = document.querySelector(".send-btn");
        if (send && !send.disabled) {
          const textarea = document.querySelector('textarea[aria-label="任务指令"]');
          const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
          if (textarea) {
            setValue.call(textarea, "");
            textarea.dispatchEvent(new Event("input", { bubbles: true }));
          }
          return {
            messagesVisibleAtMs,
            sawApprovalPending,
            duringApproval,
            sendEnabledAfterApproval: true
          };
        }
      }
    }
    return { messagesVisibleAtMs, sawApprovalPending, duringApproval, sendEnabledAfterApproval: false };
  };

  const setChatScroll = mode => {
    const scroller = document.querySelector(".chat-scroll");
    if (!scroller) return null;
    scroller.scrollTop = mode === "bottom" ? scroller.scrollHeight : 0;
    scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    return {
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight
    };
  };

  const readChatScroll = () => {
    const scroller = document.querySelector(".chat-scroll");
    if (!scroller) return null;
    return {
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
      bottomGap: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight
    };
  };

  return {
    clickAndWait,
    quickSwitch,
    measureFrames,
    probeApprovalGate,
    setChatScroll,
    readChatScroll
  };
}

let runtime;
let win;
let fake;
void app.whenReady().then(async () => {
  const restoredFixture = options.fixtureDir
    ? readFixtureSnapshot(options.fixtureDir)
    : null;
  const fixture = restoredFixture ?? seed();
  if (options.fixtureDir && !restoredFixture) {
    writeFixtureSnapshot(options.fixtureDir, fixture);
  }
  const databaseFixtureDigest = fixtureDigest();
  fake = createStreamingHarness();
  runtime = await startRuntime({
    host: createKeychain(),
    home,
    externalHarnesses: [fake.adapter],
    islandBridgePath: null
  });
  ipcMain.handle("creaone:runtime", () => runtime.config);
  ipcMain.handle("creaone:platform", () => ({
    platform: process.platform,
    version: app.getVersion()
  }));
  ipcMain.handle("creaone:update-workbench-ready", () => false);
  ipcMain.handle("creaone:approval-notifications", () => true);
  ipcMain.handle("creaone:task-notifications", () => true);
  ipcMain.handle("creaone:notification-status", () => ({ supported: false }));

  win = new BrowserWindow({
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
  let raceDelays = new Map();
  const historyCounts = new Map();

  if (options.panelDelayMs > 0 || options.raceSamples > 0) {
    web.debugger.attach();
    web.debugger.on("message", (_event, method, params) => {
      if (method !== "Fetch.requestPaused") return;
      const requestId = params.requestId;
      let delay = 0;
      try {
        const url = new URL(params.request.url);
        const history = url.pathname.match(/\/sessions\/([^/]+)\/history$/u);
        if (history && raceDelays.has(history[1])) {
          const sid = history[1];
          const count = historyCounts.get(sid) ?? 0;
          historyCounts.set(sid, count + 1);
          const schedule = raceDelays.get(sid);
          delay = schedule[Math.min(count, schedule.length - 1)] ?? 0;
        } else if (!history && /\/(snapshots|checkpoints|tasks|workflows|browser|approvals)$/u.test(url.pathname)) {
          delay = options.panelDelayMs;
        }
      } catch {
        // 非 URL 请求直接放行。
      }
      const continueRequest = () => web.debugger.sendCommand("Fetch.continueRequest", { requestId }).catch(() => {});
      if (delay > 0) setTimeout(continueRequest, delay);
      else void continueRequest();
    });
    await web.debugger.sendCommand("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  }

  await win.loadFile(join(targetRoot, "renderer/dist/index.html"));
  const functions = pageFunctions();
  const clickAndWait = (title, marker) =>
    web.executeJavaScript(`(${functions.clickAndWait.toString()})(${JSON.stringify(title)}, ${JSON.stringify(marker)})`);
  const probeApprovalGate = (title, marker) =>
    web.executeJavaScript(
      `(${functions.probeApprovalGate.toString()})(${JSON.stringify(title)}, ${JSON.stringify(marker)})`
    );
  const setChatScroll = mode =>
    web.executeJavaScript(`(${functions.setChatScroll.toString()})(${JSON.stringify(mode)})`);
  const readChatScroll = () =>
    web.executeJavaScript(`(${functions.readChatScroll.toString()})()`);
  const postMessage = (sessionId, content, harnessId) => fetch(
    `${runtime.config.baseUrl}/sessions/${encodeURIComponent(sessionId)}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + runtime.config.token,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        content,
        ...(harnessId ? { harnessId } : {}),
        permissionMode: "standard"
      })
    }
  ).then(async response => {
    assert.ok(response.ok, "无法启动模拟 Agent：" + response.status + " " + await response.text());
  });
  const warm = await clickAndWait(fixture.warm.title, fixture.warm.marker);

  const cold = await measured(web, async () => {
    const values = [];
    for (const session of fixture.cold) {
      values.push(await clickAndWait(session.title, session.marker));
    }
    return { latency: latencySummary(values), values, warmMs: warm };
  });

  const cachedReturn = await measured(web, async () => {
    await clickAndWait(fixture.cached.title, fixture.cached.marker);
    const values = [];
    for (let index = 0; index < options.cachedSamples; index++) {
      await clickAndWait(fixture.warm.title, fixture.warm.marker);
      values.push(await clickAndWait(fixture.cached.title, fixture.cached.marker));
    }
    return { latency: latencySummary(values), values };
  });

  const approvalGate = await measured(web, async () => ({
    panelDelayMs: options.panelDelayMs,
    ...await probeApprovalGate(fixture.approvalGate.title, fixture.approvalGate.marker)
  }));

  const quickSwitch = await measured(web, async () => {
    const values = [];
    for (const pair of fixture.races) {
      raceDelays = new Map([
        [pair.a.id, [15, 25]],
        [pair.b.id, [350]]
      ]);
      historyCounts.clear();
      const result = await web.executeJavaScript(
        `(${functions.quickSwitch.toString()})(${JSON.stringify(pair.a.title)}, ${JSON.stringify(pair.b.title)}, ` +
        `${JSON.stringify(pair.a.marker)}, ${JSON.stringify(pair.b.marker)})`
      );
      assert.equal(result.finalMarker, true, "快速切换后应显示最终会话 A");
      assert.equal(result.staleOtherSession, false, "迟到的 B 响应不应覆盖当前 A");
      values.push(result.visibleMs);
    }
    raceDelays = new Map();
    historyCounts.clear();
    return { latency: latencySummary(values), values, staleOverwrite: 0 };
  });

  const scrollReading = await measured(web, async () => {
    await clickAndWait(fixture.scroll.title, fixture.scroll.marker);
    const beforeReading = await setChatScroll("top");
    await postMessage(fixture.scroll.id, "SCROLL-ANCHOR-STREAM", "benchmark-agent");
    await sleep(Math.max(600, options.chunkIntervalMs * 30));
    const whileReadingOldMessages = await readChatScroll();
    const beforeFollow = await setChatScroll("bottom");
    await sleep(Math.max(600, options.chunkIntervalMs * 30));
    const whileFollowingAtBottom = await readChatScroll();
    await fake.waitAll();
    return {
      beforeReading,
      whileReadingOldMessages,
      beforeFollow,
      whileFollowingAtBottom,
      oldMessageDriftPx: beforeReading && whileReadingOldMessages
        ? +(whileReadingOldMessages.scrollTop - beforeReading.scrollTop).toFixed(1)
        : null,
      stayedNearBottom: whileFollowingAtBottom
        ? whileFollowingAtBottom.bottomGap < 120
        : false
    };
  });

  const parallel = await measured(web, async () => {
    const headers = {
      Authorization: "Bearer " + runtime.config.token,
      "Content-Type": "application/json"
    };
    const started = Date.now();
    await Promise.all(fixture.parallel.map((sessionId, index) => fetch(
      `${runtime.config.baseUrl}/sessions/${encodeURIComponent(sessionId)}/messages`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          content: `PARALLEL-${index}`,
          harnessId: "benchmark-agent",
          permissionMode: "standard"
        })
      }
    ).then(async response => {
      assert.ok(response.ok, "无法启动模拟并行 Agent：" + response.status + " " + await response.text());
    })));
    const firstTitle = "基准并行-Agent-0";
    await clickAndWait(firstTitle, "PARALLEL-0");
    const frames = await web.executeJavaScript(
      `(${functions.measureFrames.toString()})(1500)`
    );
    await fake.waitAll();
    return {
      simulatedAgents: fixture.parallel.length,
      streamedChunks: fixture.parallel.length * options.chunks,
      elapsedMs: Date.now() - started,
      rendererFrames: frames
    };
  });

  let tray = null;
  if (options.traySeconds > 0) {
    const before = summarizeElectronMetrics(app.getAppMetrics());
    win.hide();
    tray = await measured(web, async () => {
      await sleep(options.traySeconds * 1000);
      return {
        seconds: options.traySeconds,
        simulated: true,
        hidden: !win.isVisible(),
        before,
        after: summarizeElectronMetrics(app.getAppMetrics())
      };
    });
    win.show();
  }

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
      targetRoot,
      targetSha: gitValue(targetRoot, ["rev-parse", "HEAD"]),
      targetDirty: Boolean(gitValue(targetRoot, ["status", "--porcelain"])),
      mode: "macOS 源码构建 + 隔离临时数据库 + 模拟数据",
      windowsInstaller: false,
      panelDelayMs: options.panelDelayMs,
      longSessionRounds: options.rounds,
      samples: options.samples,
      cachedSamples: options.cachedSamples,
      raceSamples: options.raceSamples,
      streamedChunksPerAgent: options.chunks,
      chunkIntervalMs: options.chunkIntervalMs,
      traySeconds: options.traySeconds,
      fixtureDigest: databaseFixtureDigest
    },
    scenarios: {
      coldOpen: cold,
      cachedReturn,
      approvalGate,
      quickSwitch,
      scrollReading,
      parallelOutput: parallel,
      trayHidden: tray
    },
    limitations: [
      "未在 Windows 安装包上运行，也未验证 Windows 原生通知或托盘行为。",
      "并行输出使用 benchmark-only Node 子进程模拟外部 Agent，不是 Claude Code/Codex/Pi/OMP 等真实 CLI。",
      "托盘隐藏以 BrowserWindow.hide() 模拟，未触发完整 Electron 托盘菜单与系统回收路径。",
      "这是首屏与基础资源基准，不代表编排端到端耗时、审批等待、模型生成或工具执行性能。"
    ]
  };
  const serialized = JSON.stringify(report, null, 2);
  if (options.output) writeFileSync(options.output, serialized + "\n");
  console.log(serialized);
  win.destroy();
}).then(() => 0, error => {
  console.error(error);
  return 1;
}).then(async code => {
  win?.destroy();
  await runtime?.close();
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    console.error(error);
    code = 1;
  }
  app.exit(code);
});
