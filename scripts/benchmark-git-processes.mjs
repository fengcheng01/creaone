import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const options = parseArgs(process.argv.slice(2));
const targetRoot = resolve(options.appRoot);
const load = path => import(pathToFileURL(join(targetRoot, path)).href);
const realGit = findExecutable("git");
if (!realGit) throw new Error("未找到真实 Git 可执行文件");

const fixture = realpathSync.native(mkdtempSync(join(tmpdir(), "creaone-git-benchmark-")));
const home = join(fixture, "data");
const repo = join(fixture, "repo");
const wrapperDir = join(fixture, "bin");
const log = join(fixture, "git.log");
mkdirSync(repo);
mkdirSync(wrapperDir);
writeFileSync(join(repo, "a.txt"), "基线\n");
git(repo, ["init", "-q"]);
git(repo, ["add", "."]);
git(repo, ["-c", "user.name=CreaOne", "-c", "user.email=benchmark@creaone.local",
  "-c", "commit.gpgSign=false", "commit", "-q", "-m", "基线"]);
const wrapper = join(wrapperDir, "git");
writeFileSync(wrapper, `#!/bin/sh
printf '%s\\n' "$*" >> "$CREAONE_GIT_BENCHMARK_LOG"
exec ${shellQuote(realGit)} "$@"
`);
chmodSync(wrapper, 0o755);
writeFileSync(log, "");
const originalPath = process.env.PATH ?? "";
process.env.CREAONE_GIT_BENCHMARK_LOG = log;
process.env.PATH = wrapperDir + delimiter + originalPath;
const { createKeychain } = await load("electron/keychain.ts");
const { startRuntime } = await load("src/runtime/server.ts");

const calls = [];
const fake = {
  id: "codex",
  name: "Benchmark Codex",
  kind: "builtin",
  capabilities: {
    canBeMaster: true,
    canInjectMcp: false,
    supportsResume: true,
    supportsApprovals: true,
    supportsStreaming: true,
    supportsOfficeAndBrowser: false,
    supportsSteering: false
  },
  async probe() {
    return {
      id: "codex",
      name: "Benchmark Codex",
      kind: "builtin",
      available: true,
      authenticated: true,
      version: "benchmark",
      executablePath: process.execPath,
      configuredPath: process.execPath,
      defaultModel: "benchmark",
      models: [{ id: "benchmark", label: "Benchmark" }],
      capabilities: this.capabilities,
      checkedAt: new Date().toISOString()
    };
  },
  async run(request, callbacks) {
    calls.push(request.sessionId);
    writeFileSync(join(request.cwd, "a.txt"), "修改 " + request.sessionId + "\n");
    callbacks.bind("benchmark-" + request.sessionId);
    callbacks.delivered?.();
    callbacks.usage({ inputTokens: 10, outputTokens: 2, contextTokens: 12, contextWindow: 10_000 });
    callbacks.emit("text_delta", { delta: "完成" });
  }
};

let runtime;
let exitCode = 0;
try {
  runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [fake] });
  const api = async (path, method = "GET", body) => {
    const response = await fetch(runtime.config.baseUrl + path, {
      method,
      headers: { Authorization: "Bearer " + runtime.config.token, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000)
    });
    const result = await response.json();
    if (result.code !== 0) throw new Error(method + " " + path + ": " + result.message);
    return result.data;
  };
  await api("/harnesses/codex/config", "PATCH", { executablePath: process.execPath });
  const workspace = await api("/workspaces", "POST", {
    name: "Git 计数", kind: "coding", rootPath: repo
  });
  const sessionIds = [];
  for (let index = 0; index < options.samples; index++) {
    const session = await api("/sessions", "POST", { workspaceId: workspace.id });
    sessionIds.push(session.id);
  }
  const sessionPath = id => "/sessions/" + id;
  const waitTerminal = async (sessionId, turnId) => {
    for (let attempt = 0; attempt < 500; attempt++) {
      const page = await api(sessionPath(sessionId) + "/history?compact=1");
      if (page.events.some(event => event.payload.turnId === turnId &&
          ["turn_completed", "turn_error"].includes(event.type))) return;
      await new Promise(resolveWait => setTimeout(resolveWait, 20));
    }
    throw new Error("轮次未结束");
  };

  const send = [];
  const diffs = [];
  for (const sessionId of sessionIds) {
    writeFileSync(log, "");
    const startedAt = performance.now();
    const accepted = await api(sessionPath(sessionId) + "/messages", "POST", {
      harnessId: "codex", content: "检查 Git 调用"
    });
    const acceptedAt = performance.now();
    const acceptedCalls = readCalls();
    await waitTerminal(sessionId, accepted.turnId);
    const completedAt = performance.now();
    const counted = readCalls();
    send.push({
      acceptedMs: round(acceptedAt - startedAt),
      completedMs: round(completedAt - startedAt),
      acceptedCount: acceptedCalls.length,
      acceptedGroups: groupCalls(acceptedCalls),
      count: counted.length,
      groups: groupCalls(counted)
    });

    const versions = await api(sessionPath(sessionId) + "/versions?path=a.txt");
    const gitVersion = versions.items.find(item => item.version?.startsWith("after:"));
    if (!gitVersion) throw new Error("未生成 Git 文件版本");
    writeFileSync(log, "");
    const diffStarted = performance.now();
    await api(sessionPath(sessionId) + "/versions?path=a.txt");
    await api(sessionPath(sessionId) + "/versions/compare", "POST", {
      path: "a.txt", version: gitVersion.version
    });
    const countedDiff = readCalls();
    diffs.push({
      ms: round(performance.now() - diffStarted),
      count: countedDiff.length,
      groups: groupCalls(countedDiff)
    });
  }

  const switches = [];
  const first = sessionIds[0];
  const second = sessionIds[1];
  for (let index = 0; index < options.samples; index++) {
    const target = index % 2 ? first : second;
    writeFileSync(log, "");
    const startedAt = performance.now();
    await Promise.all([
      api(sessionPath(target) + "/history?compact=1"),
      api(sessionPath(target) + "/snapshots?view=compact"),
      api(sessionPath(target) + "/checkpoints?view=compact"),
      api(sessionPath(target) + "/tasks?view=compact"),
      api(sessionPath(target) + "/workflows"),
      api(sessionPath(target) + "/browser"),
      api(sessionPath(target) + "/approvals")
    ]);
    const counted = readCalls();
    switches.push({
      ms: round(performance.now() - startedAt),
      count: counted.length,
      groups: groupCalls(counted)
    });
  }

  const result = {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    host: `${cpus()[0]?.model ?? "unknown"}; ${cpus().length} logical CPUs`,
    appRoot: targetRoot,
    commit: git(targetRoot, ["rev-parse", "HEAD"]),
    samples: options.samples,
    send,
    switch: switches,
    diff: diffs,
    totalGitProcesses: {
      sendMedian: median(send.map(item => item.count)),
      switchMedian: median(switches.map(item => item.count)),
      diffMedian: median(diffs.map(item => item.count))
    }
  };
  const output = JSON.stringify(result, null, 2) + "\n";
  if (options.output) writeFileSync(resolve(options.output), output);
  process.stdout.write(output);
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  process.env.PATH = originalPath;
  await runtime?.close();
  rmSync(fixture, { recursive: true, force: true });
}
process.exit(exitCode);

function parseArgs(argv) {
  const result = { appRoot: resolve("."), samples: 5, output: null };
  for (let index = 0; index < argv.length; index++) {
    const match = argv[index].match(/^--([a-z-]+)(?:=(.*))?$/u);
    if (!match) throw new Error("无法识别参数：" + argv[index]);
    const value = match[2] ?? argv[++index];
    if (value === undefined) throw new Error("参数缺少值：--" + match[1]);
    if (match[1] === "samples") result.samples = Number(value);
    else if (match[1] === "app-root") result.appRoot = resolve(value);
    else if (match[1] === "output") result.output = resolve(value);
    else throw new Error("未知参数：--" + match[1]);
  }
  if (!Number.isFinite(result.samples) || result.samples < 1) throw new Error("samples 必须为正数");
  result.samples = Math.floor(result.samples);
  return result;
}

function findExecutable(name) {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try {
      execFileSync(candidate, ["--version"], { stdio: "ignore", timeout: 2_000 });
      return candidate;
    } catch {
      // 继续查找可执行文件。
    }
  }
  return null;
}

function git(cwd, args) {
  return execFileSync(realGit, ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

function shellQuote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function readCalls() {
  return readFileSync(log, "utf8").split(/\r?\n/u).filter(Boolean);
}

function groupCalls(list) {
  const counts = {};
  for (const line of list) {
    const name = ["rev-parse", "write-tree", "read-tree", "diff", "status", "add", "ls-tree",
      "cat-file", "hash-object", "update-index", "worktree", "update-ref", "branch"]
      .find(command => line.includes(command)) ?? "other";
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function round(value) {
  return +value.toFixed(2);
}
