import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const options = parseArgs(process.argv.slice(2));
const targetRoot = resolve(options.appRoot);
const load = path => import(pathToFileURL(join(targetRoot, path)).href);
const { Store } = await load("src/storage/db.ts");
const { DatabaseJobs } = await load("src/storage/database-jobs.ts");
const home = mkdtempSync(join(tmpdir(), "creaone-resource-release-"));
const mib = value => +(value / 1024 / 1024).toFixed(1);
const snapshot = () => {
  const memory = process.memoryUsage();
  return {
    rssMiB: mib(memory.rss),
    heapUsedMiB: mib(memory.heapUsed),
    externalMiB: mib(memory.external)
  };
};
const sleep = ms => new Promise(resolveSleep => setTimeout(resolveSleep, ms));

function seed() {
  const db = new Store(home);
  try {
    const { id } = db.createSession({ workspaceId: "personal" });
    const rows = [];
    for (let index = 0; index < options.diffs; index++) {
      const idValue = "large-" + index;
      const lines = Array.from({ length: Math.ceil(options.mib * 1024 * 1024 / 48) }, (_, line) =>
        `+${String(line).padStart(8, "0")} diff-${index}-${(((line + index * 1000003) * 2654435761) >>> 0).toString(36)}`);
      const diffText = lines.join("\n") + "\n";
      db.run(`INSERT INTO file_snapshots SELECT ?,?,'t','file.ts',1,'','hash',NULL,NULL,
        ${lines.length},0,?,0,?,NULL`, idValue, id, diffText, new Date().toISOString());
      rows.push({ id: idValue, path: "file.ts" });
    }
    return { sessionId: id, rows, bytes: db.get("SELECT sum(octet_length(diff_text)) AS n FROM file_snapshots").n };
  } finally {
    db.close();
  }
}

const fixture = seed();
const jobs = new DatabaseJobs(home);
const cycles = [];
let exitCode = 0;
try {
  for (let cycle = 0; cycle < options.cycles; cycle++) {
    const before = snapshot();
    const openedAt = performance.now();
    for (const row of fixture.rows) {
      await jobs.run({
        type: "page",
        sessionId: fixture.sessionId,
        kind: "diff",
        id: row.id,
        query: "page=0&source=file_snapshot&path=" + encodeURIComponent(row.path)
      });
    }
    const opened = {
      ...snapshot(),
      elapsedMs: +(performance.now() - openedAt).toFixed(1)
    };
    await sleep(options.waitSeconds * 1000);
    const afterIdle = snapshot();
    let cache;
    const db = new Store(home, true);
    try {
      cache = db.get("SELECT count(*) AS entries,coalesce(sum(bytes),0) AS bytes FROM artifact_cache");
    } finally {
      db.close();
    }
    cycles.push({
      before,
      opened,
      afterIdle,
      cacheEntries: cache.entries,
      cacheMiB: mib(cache.bytes)
    });
  }
  const report = {
    generatedAt: new Date().toISOString(),
    environment: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      appRoot: targetRoot,
      diffs: options.diffs,
      diffMiBEach: options.mib,
      totalDiffMiB: mib(fixture.bytes),
      waitSeconds: options.waitSeconds,
      cycles: options.cycles
    },
    cycles,
    limitations: [
      "这是 Node 源码运行的存储与数据库工作线程测量，不是 Electron 渲染器实际打开/关闭 Diff 的完整路径。",
      "RSS 包含主线程与工作线程，操作系统不一定立即归还空闲页；同时记录 heapUsed 与 external 供判断。",
      "未在 Windows 安装包或网络文件系统上测量。"
    ]
  };
  const output = JSON.stringify(report, null, 2) + "\n";
  if (options.output) writeFileSync(options.output, output);
  process.stdout.write(output);
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  await jobs.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
process.exit(exitCode);

function parseArgs(argv) {
  const result = { appRoot: resolve("."), diffs: 12, mib: 4, waitSeconds: 60, cycles: 2, output: null };
  for (let index = 0; index < argv.length; index++) {
    const match = argv[index].match(/^--([a-z-]+)(?:=(.*))?$/u);
    if (!match) throw new Error("无法识别参数：" + argv[index]);
    const value = match[2] ?? argv[++index];
    if (value === undefined) throw new Error("参数缺少值：--" + match[1]);
    const numeric = ["diffs", "mib", "wait-seconds", "cycles"];
    if (match[1] === "app-root") result.appRoot = resolve(value);
    else if (match[1] === "output") result.output = resolve(value);
    else if (numeric.includes(match[1])) result[camel(match[1])] = Number(value);
    else throw new Error("未知参数：--" + match[1]);
  }
  for (const name of ["diffs", "mib", "waitSeconds", "cycles"]) {
    if (!Number.isFinite(result[name]) || result[name] < 1) throw new Error(name + " 必须为正数");
    result[name] = Math.floor(result[name]);
  }
  return result;
}

function camel(value) {
  return value.replace(/-([a-z])/gu, (_match, letter) => letter.toUpperCase());
}
