import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  fallbackGuidance,
  hasMissingRequiredPlugin,
  ideaAppearance,
  pluginKind,
} from "../src/utils/ideaMcp.ts";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");

test("IDEA 连接默认关闭，单独检测到控制台插件不会显示可用", () => {
  const closed = ideaAppearance({ enabled: false, status: "disabled", installations: [] });
  assert.equal(closed.label, "已关闭");
  assert.equal(closed.tone, "muted");
  assert.match(closed.detail, /不会扫描 IDEA、连接插件或启动桥接/);

  const consoleOnly = ideaAppearance({
    enabled: true,
    status: "needs_setup",
    nativeSelection: false,
    console: true,
    installations: [{
      id: "idea-2026.3",
      name: "IDEA",
      version: "2026.3",
      mcpPlugin: { installed: false, compatible: true, kind: "builtin-only" },
      consolePlugin: { installed: true, compatible: true },
    }],
  });
  assert.equal(consoleOnly.label, "插件尚未就绪");
  assert.equal(consoleOnly.tone, "warn");
  assert.match(consoleOnly.detail, /自行安装/);

  const limited = ideaAppearance({
    enabled: true,
    status: "limited",
    nativeSelection: false,
    console: true,
    installations: [],
  });
  assert.equal(limited.label, "部分可用");
  assert.match(limited.detail, /当前端点没有原生选区工具/);
  assert.doesNotMatch(limited.detail, /只能读取运行控制台|仅控制台/);

  const waiting = ideaAppearance({
    enabled: true,
    status: "waiting_for_ide",
    nativeSelection: false,
    console: true,
    installations: [],
  });
  assert.equal(waiting.label, "等待 IDEA");
  assert.equal(ideaAppearance({ enabled: true, status: "scanning", installations: [] }).label, "正在扫描 IDEA");

  const ready = ideaAppearance({
    enabled: true,
    status: "ready",
    nativeSelection: true,
    installations: [],
  });
  assert.equal(ready.label, "已连接");
  assert.equal(ready.tone, "ok");

  const connectedDespiteOtherMissing = ideaAppearance({
    enabled: true,
    status: "ready",
    nativeSelection: true,
    installations: [
      { id: "idea-2024.3", name: "IDEA", version: "2024.3", mcpPlugin: { installed: true, compatible: true, kind: "original" } },
      { id: "idea-2026.3", name: "IDEA", version: "2026.3", mcpPlugin: { installed: false, compatible: true, kind: "builtin-only" } },
    ],
  });
  assert.equal(connectedDespiteOtherMissing.label, "已连接");
});

test("缺少插件只提示用户自行准备，不把不兼容版本或已有插件当作待安装", () => {
  const missing = {
    enabled: true,
    status: "needs_setup",
    installations: [{
      id: "idea-2026.3",
      name: "IntelliJ IDEA",
      version: "2026.3",
      mcpPlugin: { installed: false, compatible: true, kind: "none" },
    }],
  };
  assert.equal(hasMissingRequiredPlugin(missing), true);
  const status = ideaAppearance(missing);
  assert.equal(status.label, "插件尚未就绪");
  assert.match(status.detail, /自行安装/);
  assert.match(status.detail, /不携带、不下载、不代为安装/);
  assert.doesNotMatch(status.detail, /确认后安装|安装并配置/);

  assert.equal(hasMissingRequiredPlugin({
    enabled: true,
    status: "needs_setup",
    installations: [{
      id: "idea-2024.1",
      name: "IntelliJ IDEA",
      version: "2024.1",
      mcpPlugin: { installed: false, compatible: false, kind: "none" },
    }],
  }), false);
  assert.equal(hasMissingRequiredPlugin({
    enabled: true,
    status: "waiting_for_ide",
    installations: [{
      id: "idea-2024.3",
      name: "IntelliJ IDEA",
      version: "2024.3",
      mcpPlugin: { installed: true, compatible: true, kind: "original" },
      consolePlugin: { installed: false, compatible: true },
    }],
  }), false);
  assert.equal(hasMissingRequiredPlugin({
    enabled: true,
    status: "waiting_for_ide",
    installations: [
      { id: "idea-2024.3", name: "IDEA", version: "2024.3", mcpPlugin: { installed: true, compatible: true, kind: "original" } },
      { id: "idea-2026.3", name: "IDEA", version: "2026.3", mcpPlugin: { installed: false, compatible: true, kind: "builtin-only" } },
    ],
  }), false);
  assert.equal(ideaAppearance({
    enabled: true,
    status: "needs_setup",
    nativeSelection: false,
    console: true,
    installations: [
      { id: "idea-2026.3", name: "IDEA", version: "2026.3", mcpPlugin: { installed: false, compatible: true, kind: "builtin-only" } },
    ],
  }).label, "插件尚未就绪");
  assert.equal(pluginKind({
    id: "idea",
    name: "IDEA",
    version: "2024.3",
    mcpPlugin: { installed: true, kind: "original" },
  }), "旧版官方插件");
});

test("不同 IDEA 版本显示各自的 MCP 设置入口，并明确插件由用户准备", () => {
  const installation = (version, installed = false) => ({
    id: version,
    name: "IDEA",
    version,
    mcpPlugin: { installed, compatible: true, kind: installed ? "original" : "none" },
  });
  const old = fallbackGuidance(installation("2024.3"));
  assert.match(old, /Settings → Plugins/);
  assert.match(old, /自行安装/);
  assert.match(old, /不携带、不下载、不代为安装/);

  const builtinEra = fallbackGuidance(installation("2025.2"));
  assert.match(builtinEra, /Settings → Tools → MCP Server/);
  assert.match(builtinEra, /自行在 IDEA 中安装/);
  assert.match(fallbackGuidance(installation("2025.3")), /Settings → Tools → MCP Server/);

  const newest = fallbackGuidance(installation("2026.3"));
  assert.match(newest, /Settings → AI → MCP Server/);
  assert.match(newest, /不代为安装插件/);
  assert.match(fallbackGuidance(installation("2026.3", true)), /确认已安装的插件服务已启用/);
  assert.doesNotMatch(fallbackGuidance(installation("2026.3", true)), /请先自行在 IDEA 中安装/);
});

test("卡片提供人工前置说明、首次读取重试、手动配置保留提示和会话内验证指引", () => {
  const card = read("../src/components/settings/IdeaMcpCard.tsx");
  assert.match(card, /CreaOne 不携带、不下载、不代为安装任何 IDEA 插件 JAR/);
  assert.match(card, /开启后只会扫描并连接你已经在 IDEA 中自行安装和启用的插件/);
  assert.match(card, /已保留你现有的 IDEA MCP 配置与启用状态/);
  assert.match(card, /disabled=\{busy === "load"\} onClick=\{\(\) => void refresh\(\)\}/);
  assert.match(card, /在对应项目工作区中打开 Agent 会话/);
  assert.match(card, /设置页没有与会话关联的完整项目根路径，因此不提供直接读取选区的入口/);
  assert.match(card, /标题无法验证完整路径时会拒绝执行/);
  assert.match(card, /只有同时发现可严格绑定的兼容 MCP 端点时，内置连接器才会提供控制台工具/);
  assert.doesNotMatch(card, /测试选区|verifyIdeaSelection|IdeaSelectionVerification/);
  assert.match(card, /\{item\.guidance \|\| fallbackGuidance\(item\)\}/);
});

test("渲染端不保留安装操作、设置页选区测试、安装状态或托管字段，也不直接访问本机插件目录", () => {
  const card = read("../src/components/settings/IdeaMcpCard.tsx");
  const client = read("../src/api/client.ts");
  const contract = read("../src/types/contract.ts");
  assert.doesNotMatch(card, /installIdeaIntegration|安装并配置|正在安装|由 CreaOne 管理/);
  assert.doesNotMatch(card, /node:fs|APPDATA|IntelliJIdea|\/idea-mcp/);
  assert.doesNotMatch(client, /installIdeaIntegration|\/idea\/install|verifyIdeaSelection|\/idea\/verify-selection/);
  assert.doesNotMatch(contract, /IdeaSelectionVerification|restart_required|managed\??:/);
  assert.match(card, /apiClient\.getIdeaIntegration\(\)/);
  assert.match(card, /apiClient\.scanIdeaIntegration/);
  for (const action of ["enableIdeaIntegration", "disableIdeaIntegration", "scanIdeaIntegration"]) {
    assert.match(card, new RegExp(`\\(\\) => apiClient\\.${action}\\(\\)`));
  }
});
