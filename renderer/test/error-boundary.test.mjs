import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");

test("错误边界提供局部重试与根层重新加载，且不重启 Agent 或重放队列", () => {
  const boundary = read("src/components/ErrorBoundary.tsx");
  assert.match(boundary, /getDerivedStateFromError/u);
  assert.match(boundary, /componentDidCatch/u);
  assert.match(boundary, /setState\(\{ error: null \}\)/u);
  assert.match(boundary, /window\.location\.reload\(\)/u);
  assert.match(boundary, /重新加载界面/u);
  // 重试只重置边界并重新读取既有状态，不得触发 Agent 重启、队列重放或清空草稿。
  assert.doesNotMatch(boundary, /restartAgent|replayQueue|clearDrafts|clearAllDrafts/u);
});

test("工作台各区块与懒加载均由局部边界隔离，根层有兜底", () => {
  const app = read("src/App.tsx");
  const main = read("src/main.tsx");
  assert.match(main, /<ErrorBoundary root[\s\S]*?<App \/>/u);
  for (const scope of ["编排画布", "会话侧栏", "对话", "右侧面板", "设置"]) {
    assert.match(app, new RegExp(`<ErrorBoundary scope="${scope}"`, "u"));
  }
  // 懒加载必须包在边界内部，导入失败也能走兜底。
  assert.match(app, /<ErrorBoundary scope="编排画布">\s*<Suspense/u);
  assert.match(app, /<ErrorBoundary scope="设置">\s*<Suspense/u);
});

test("保留 Electron 原有进程崩溃处理", () => {
  const electron = read("../electron/main.ts");
  assert.match(electron, /render-process-gone/u);
  assert.match(electron, /unresponsive/u);
});

test("完整访问默认值的设置说明与产品文档口径一致", () => {
  const settings = read("src/components/settings/ModelsSecurityTab.tsx");
  assert.match(settings, /mode === "full" && currentDefaultPermission !== "full"/u);
  assert.match(settings, /已存在的会话保持各自当前权限/u);

  const readme = read("../README.md");
  const quickstart = read("../docs/QUICKSTART.md");
  const design = read("../docs/DESIGN.md");
  for (const doc of [readme, quickstart, design]) {
    assert.doesNotMatch(doc, /完整访问[^\n]*不能设为默认值/u);
  }
  assert.match(readme, /出厂默认是「标准审批」/u);
  assert.match(quickstart, /出厂默认是「标准审批」/u);
  assert.match(design, /完整访问[\s\S]*?可显式设为新会话默认|显式设为新会话默认/u);
});
