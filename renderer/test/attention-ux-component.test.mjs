import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const here = name => fileURLToPath(new URL(name, import.meta.url));

function resolveElectron() {
  try {
    const candidate = require("electron");
    if (typeof candidate === "string" && existsSync(candidate)) return candidate;
  } catch {
    // renderer 独立安装依赖时可能没有根目录 electron。
  }
  try {
    const candidate = require(join("..", "..", "node_modules", "electron"));
    if (typeof candidate === "string" && existsSync(candidate)) return candidate;
  } catch {
    // 忽略，交给 skip。
  }
  return null;
}

test("真实组件交互回归：审批未知门禁、仅草稿、未同步列表保留、返回收敛、多目标定位与 Worktree 证据", async t => {
  const electronBinary = resolveElectron();
  if (!electronBinary) {
    t.skip("当前环境未安装 Electron，跳过真实浏览器组件回归");
    return;
  }
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "creaone-attention-ux-")));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  await build({
    entryPoints: [here("attention-ux-harness.jsx")],
    bundle: true,
    jsx: "automatic",
    platform: "browser",
    format: "esm",
    outfile: join(home, "bundle.js"),
    define: { "import.meta.env": "{}", "process.env.NODE_ENV": '"production"' },
    loader: { ".css": "empty", ".png": "dataurl", ".woff": "dataurl", ".woff2": "dataurl" },
    plugins: [{
      name: "attention-ux-assets",
      setup(builder) {
        builder.onResolve({ filter: /\?(url|worker|raw)$/ }, args => ({ path: args.path, namespace: "ux-mock-asset" }));
        builder.onLoad({ filter: /.*/, namespace: "ux-mock-asset" }, () => ({ contents: 'export default ""' }));
      },
    }],
  });
  writeFileSync(join(home, "index.html"), '<!doctype html><html><body><div id="root"></div></body></html>');

  const electronArgs = [
    ...(process.platform === "linux" ? ["--no-sandbox"] : []),
    here("attention-ux.electron.mjs"),
  ];
  const command = process.platform === "linux" && !process.env.DISPLAY ? "xvfb-run" : electronBinary;
  const args = command === "xvfb-run" ? ["-a", electronBinary, ...electronArgs] : electronArgs;
  try {
    const { stdout, stderr } = await promisify(execFile)(command, args, {
      timeout: 120000,
      env: { ...process.env, ATTENTION_UX_HOME: home },
      maxBuffer: 8 * 1024 * 1024,
    });
    assert.match(stdout, /ATTENTION_UX_PASSED \d+/, `${stdout}\n${stderr}`);
  } catch (error) {
    const details = [error?.stdout, error?.stderr, error?.message].filter(Boolean).join("\n");
    assert.fail(`真实组件回归失败：\n${details}`);
  }
});
