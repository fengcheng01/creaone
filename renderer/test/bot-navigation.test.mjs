import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import electron from "electron";
import { build } from "esbuild";
import { createKeychain } from "../../electron/keychain.ts";
import { startRuntime } from "../../src/runtime/server.ts";
import { Store } from "../../src/storage/db.ts";
import { ProjectControlRepository } from "../../src/storage/project-control-repository.ts";

const here = name => fileURLToPath(new URL(name, import.meta.url));

test("真实工作台：Bot 主对话、新建、历史、跨 Bot、重启、执行定位和失败保护", async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "creaone-bot-nav-")));
  let runtime;
  t.after(async () => {
    await runtime?.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const store = new Store(home);
  let fixture;
  try {
    store.patchUpdateConfig({ autoCheckOnStartup: false });
    const repo = new ProjectControlRepository(store);
    const workspaceId = store.createWorkspace({ name: "导航项目", kind: "coding", rootPath: home }).id;
    const plain = store.createSession({ workspaceId, title: "普通项目对话", permissionMode: "standard" });
    const a = repo.createBot("bot-a", { name: "审查员", workspaceId, allowedHarnesses: ["creaone-native"], permissionCap: "read_only" });
    const b = repo.createBot("bot-b", { name: "执行员", workspaceId, permissionCap: "standard" });
    const run = store.createSession({ workspaceId, title: "后台执行" });
    repo.bindBotSession({ botId: a.id, sessionId: run.id, kind: "run", workspaceId,
      profileRevision: a.revision, createdAt: run.updatedAt });
    store.updateSession(run.id, { pinned: true });
    store.run(`INSERT INTO execution_runs(id, bot_id, trigger, job_kind, idempotency_key, workspace_id,
      session_id, status, created_at, updated_at) VALUES('run-1234', ?, 'scheduled', 'general', 'scheduled-test',
      ?, ?, 'succeeded', ?, ?)`, a.id, workspaceId, run.id, run.updatedAt, run.updatedAt);
    fixture = { a, b, plain, runId: run.id };
  } finally {
    store.close();
  }
  await build({
    entryPoints: [here("bot-navigation.jsx")], bundle: true, jsx: "automatic", platform: "browser",
    outfile: join(home, "navigation.js"), define: { "import.meta.env": "{}", "process.env.NODE_ENV": '"production"' },
    loader: { ".css": "empty", ".png": "dataurl" },
    plugins: [{
      name: "unused-preview-workers",
      setup(builder) {
        builder.onResolve({ filter: /\?(url|worker)$/ }, args => ({ path: args.path, namespace: "preview" }));
        builder.onLoad({ filter: /.*/, namespace: "preview" }, () => ({ contents: 'export default ""' }));
      },
    }],
  });
  writeFileSync(join(home, "index.html"), '<div id="root"></div><script src="navigation.js"></script>');
  const headless = process.platform === "linux" && !process.env.DISPLAY;
  const args = [here("bot-navigation.electron.mjs")];
  const electronArgs = [...(process.platform === "linux" ? ["--no-sandbox"] : []), ...args];
  async function launch(restoreId) {
    runtime = await startRuntime({ home, host: createKeychain(), externalHarnesses: [], islandBridgePath: null });
    const input = JSON.stringify({ ...fixture, config: runtime.config, restoreId });
    const { stdout } = await promisify(execFile)(headless ? "xvfb-run" : electron,
      headless ? ["-a", electron, ...electronArgs] : electronArgs, {
        timeout: 60000, env: { ...process.env, BOT_NAV_FIXTURE: input, BOT_NAV_HOME: home },
      });
    await runtime.close();
    runtime = undefined;
    const result = stdout.match(/BOT_NAV_PASSED (\S+)/);
    assert.ok(result, stdout);
    return result[1];
  }
  const lastId = await launch();
  assert.notEqual(lastId, fixture.plain.id);
  assert.equal(await launch(lastId), fixture.plain.id);
});
