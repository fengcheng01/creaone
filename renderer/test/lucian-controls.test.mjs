import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");

test("Lucian 开关保留许可证并暴露 switch 语义", () => {
  const source = read("../src/components/ui/Switch.tsx");
  assert.match(source, /^\/\/ Lucian UX\/UI Prompt #433 · MIT License/);
  assert.match(source, /role="switch"/);
  assert.match(source, /aria-checked=\{checked\}/);
  assert.match(source, /aria-label=\{label\}/);
});

test("设置页统一使用可访问的开关组件", () => {
  const dir = new URL("../src/components/settings/", import.meta.url);
  for (const name of readdirSync(dir).filter(file => file.endsWith(".tsx"))) {
    const source = readFileSync(new URL(name, dir), "utf8");
    assert.doesNotMatch(source, /className=\{`switch /, name);
  }
  const mcp = read("../src/components/settings/McpServersTab.tsx");
  const plugins = read("../src/components/settings/PluginsSkillsTab.tsx");
  const orchestration = read("../src/components/settings/OrchestrationTab.tsx");
  assert.match(mcp, /<Switch[\s\S]*?label=\{`切换 MCP 服务/);
  assert.match(plugins, /<Switch[\s\S]*?label=\{`切换插件/);
  assert.match(plugins, /<Switch[\s\S]*?label=\{`切换 Skill/);
  assert.match(orchestration, /label="规划完成后等待人工确认门禁"/);
});

test("Lucian Toast 保留可关闭、可暂停和滑动关闭交互", () => {
  const source = read("../src/components/ToastContainer.tsx");
  assert.match(source, /^\/\/ Lucian UX\/UI Prompt #435 · MIT License/);
  assert.match(source, /role=\{toast\.kind === "error" \? "alert" : "status"\}/);
  assert.match(source, /aria-label="关闭通知"/);
  assert.match(source, /onPointerEnter=\{openStack\}/);
  assert.match(source, /onPointerLeave=\{scheduleClose\}/);
  assert.match(source, /onPointerMove=\{handlePointerMove\}/);
  assert.match(source, /animationPlayState|is-paused/);
});

test("Toast 计时由展示层管理，工作台提供显式关闭与上限控制", () => {
  const store = read("../src/stores/workbench.tsx");
  const types = read("../src/stores/workbenchTypes.ts");
  assert.match(types, /dismissToast: \(id: string\) => void/);
  assert.match(store, /\.slice\(-3\)/);
  assert.doesNotMatch(store, /setTimeout\(\(\) => \{\s*setToasts/);
});
