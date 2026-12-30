/**
 * 覆盖思考过程中 MCP 与 Skill 透出链路的准确性回归测试：
 * 1. 结构化 `step.mcp` 优先展示（内置自定义 UUID MCP 显示真实名称、Host Bridge 共享 MCP）；
 * 2. 无 `step.mcp` 的旧历史兜底兼容 Codex `mcp_tool`、Host Bridge 转发调用，并过滤内部编排工具；
 * 3. 不同 ID 的同名 CreaOne Skill 绝不合并并自动补短 ID 区分，且与外部引擎 Skill 隔离；
 * 4. 准确区分 Skill 的 `prepared` / `delivered` / `invoked` 状态文案；
 * 5. 长历史 `deferredCapabilities` 收起态即完整、展开分页计数恒定不跳变；
 * 6. 静态校验 `TurnActivity.tsx` 消费完整延后摘要并提供“已加载部分”兜底标示。
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  describeMcpCapabilitySource,
  describeSkillCapabilityOrigin,
  mergeLoadedSkills,
  parseMcpToolCall,
  parseSkillToolCall,
  resolveLiveActivityPreview,
  resolveStepCapability,
  summarizeTurnCapabilities
} from "../src/utils/turnCapabilities.ts";
import { projectEventsToChatEntries } from "../src/utils/harness.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

test("parseMcpToolCall 识别常规 MCP、Codex mcp_tool 与 Host Bridge 共享 MCP，过滤内部编排工具", () => {
  assert.deepEqual(parseMcpToolCall("mcp__idea__get_selected_text"), {
    source: "external",
    server: "idea",
    tool: "get_selected_text"
  });
  assert.deepEqual(parseMcpToolCall("mcp__my_custom-mcp__query_sql"), {
    source: "external",
    server: "my_custom-mcp",
    tool: "query_sql"
  });
  // Codex mcp_tool / mcpToolCall 常规外部 MCP
  assert.deepEqual(
    parseMcpToolCall("mcp_tool", { type: "mcpToolCall", server: "github", tool: "search_issues" }),
    { source: "external", server: "github", tool: "search_issues" }
  );
  // Codex 经 Host Bridge 调用的共享 MCP 必须保留而非误杀
  assert.deepEqual(
    parseMcpToolCall("mcp_tool", { type: "mcpToolCall", server: "creaone-orchestrator", tool: "mcp__idea__get_outline" }),
    { source: "bridge", server: "idea", tool: "get_outline" }
  );
  // Claude Code 经 Host Bridge 调用的共享 MCP（12 位哈希回退显示“共享 MCP”）
  assert.deepEqual(
    parseMcpToolCall("mcp__creaone-orchestrator__mcp__a1b2c3d4e5f6__query_sql"),
    { source: "bridge", server: "共享 MCP", tool: "query_sql" }
  );
  // OMP / ACP 扁平化共享 MCP 与裸桥接工具名（绝不把 12 位哈希当服务名）
  assert.deepEqual(
    parseMcpToolCall("mcp__creaone_orchestrator_mcp_a1b2c3d4e5f6_query_tickets"),
    { source: "bridge", server: "共享 MCP", tool: "query_tickets" }
  );
  assert.deepEqual(
    parseMcpToolCall("creaone-orchestrator_mcp_a1b2c3d4e5f6_query_tickets"),
    { source: "bridge", server: "共享 MCP", tool: "query_tickets" }
  );
  assert.deepEqual(
    parseMcpToolCall("mcp__a1b2c3d4e5f6__query_tickets"),
    { source: "bridge", server: "共享 MCP", tool: "query_tickets" }
  );
  assert.deepEqual(
    parseMcpToolCall("mcp_a1b2c3d4e5f6_query_tickets"),
    { source: "bridge", server: "共享 MCP", tool: "query_tickets" }
  );
  assert.deepEqual(
    parseMcpToolCall("search_issues", { serverName: "linear" }),
    { source: "external", server: "linear", tool: "search_issues" }
  );
  // 内部编排桥接工具（含扁平化命名）仍必须过滤
  assert.equal(parseMcpToolCall("mcp__creaone-orchestrator__dispatch_worker"), null);
  assert.equal(parseMcpToolCall("mcp__creaone_orchestrator_mcp_a1b2c3d4e5f6__read_session_history"), null);
  assert.equal(parseMcpToolCall("mcp__creaone_orchestrator_dispatch_task"), null);
  assert.equal(parseMcpToolCall("creaone-orchestrator_read_session_history"), null);
  assert.equal(
    parseMcpToolCall("mcp_tool", { type: "mcpToolCall", server: "creaone-orchestrator", tool: "dispatch_task" }),
    null
  );
  assert.equal(parseMcpToolCall("read_file"), null);
});

test("resolveStepCapability 优先使用后端结构化 mcp 元数据（内置 UUID MCP 显示真实服务名）", () => {
  const customUuidStep = {
    callId: "c-uuid",
    toolName: "mcp__550e8400-e29b-41d4-a716-446655440000__query_orders",
    args: {},
    riskLevel: "L1",
    status: "done",
    mcp: {
      source: "native",
      serverId: "550e8400-e29b-41d4-a716-446655440000",
      serverName: "订单数据库 MCP",
      toolName: "query_orders"
    }
  };
  assert.deepEqual(resolveStepCapability(customUuidStep), {
    kind: "mcp",
    source: "native",
    serverId: "550e8400-e29b-41d4-a716-446655440000",
    server: "订单数据库 MCP",
    tool: "query_orders",
    badge: "MCP · 订单数据库 MCP"
  });
  assert.equal(describeMcpCapabilitySource("native"), "CreaOne 内置 MCP");
  assert.equal(describeMcpCapabilitySource("bridge"), "CreaOne 共享 MCP · Host Bridge");
  assert.equal(describeMcpCapabilitySource("external"), "外部 MCP");
  assert.equal(describeMcpCapabilitySource("computer_use"), "CreaOne 电脑操作");
  assert.equal(describeMcpCapabilitySource("work_browser"), "CreaOne 工作浏览器");

  const desktopStep = {
    callId: "d1",
    toolName: "mcp__creaone-orchestrator__desktop_observe",
    args: {},
    riskLevel: "L1",
    status: "done",
    mcp: { source: "computer_use", serverId: "creaone-computer-use", serverName: "CreaOne 电脑操作", toolName: "desktop_observe" }
  };
  assert.equal(resolveStepCapability(desktopStep)?.kind, "computer_use");
  assert.equal(resolveStepCapability(desktopStep)?.badge, "CreaOne 电脑操作");

  const browserStep = {
    callId: "b1",
    toolName: "browser_open",
    args: {},
    riskLevel: "L2",
    status: "done",
    mcp: { source: "work_browser", serverId: "creaone-work-browser", serverName: "CreaOne 工作浏览器", toolName: "browser_open" }
  };
  assert.equal(resolveStepCapability(browserStep)?.kind, "work_browser");
  assert.equal(resolveStepCapability(browserStep)?.badge, "CreaOne 工作浏览器");

  // 同轮存在真实 desktop_* / browser_* 步骤时，不重复统计对应的宿主 trace。
  const deduped = summarizeTurnCapabilities([
    desktopStep,
    { callId: "creaone-computer-use:1", toolName: "creaone_computer_use_trace", args: {}, riskLevel: "L1", status: "done", summary: "desktop_observe · 执行成功" },
    browserStep,
    { callId: "creaone-work-browser:1", toolName: "creaone_work_browser_trace", args: {}, riskLevel: "L1", status: "done", summary: "browser_open · 执行成功" }
  ], []);
  assert.equal(deduped.mcps.find(item => item.kind === "computer_use")?.totalCount, 1);
  assert.equal(deduped.mcps.find(item => item.kind === "work_browser")?.totalCount, 1);
});

test("parseSkillToolCall 准确提取外部引擎 Skill 调用名称并排除 CreaOne 托管 load_skill", () => {
  assert.deepEqual(parseSkillToolCall("Skill", { skill: "idea-code-review" }), {
    name: "idea-code-review"
  });
  assert.deepEqual(parseSkillToolCall("use_skill", { name: "java-trace" }), {
    name: "java-trace"
  });
  assert.equal(parseSkillToolCall("load_skill", { name: "ui-design-craft" }), null);
  assert.equal(parseSkillToolCall("mcp__creaone-orchestrator__load_skill", { skill: "ui-design-craft" }), null);
  assert.deepEqual(parseSkillToolCall("Skill", {}), { name: "技能调用" });
  assert.equal(parseSkillToolCall("search_text", { name: "foo" }), null);
});

test("resolveLiveActivityPreview 优先透出 MCP 与 Skill 具体动作而非笼统的“工具执行完成”", () => {
  const runningMcp = {
    callId: "c1",
    toolName: "mcp__idea__get_symbol_references",
    args: { path: "OrderService.java" },
    riskLevel: "L1",
    status: "running"
  };
  assert.deepEqual(
    resolveLiveActivityPreview([runningMcp], [], "旧思考", ""),
    {
      badgeKind: "mcp",
      badgeLabel: "外部 MCP · idea",
      text: "get_symbol_references · path: OrderService.java"
    }
  );

  const doneMcp = {
    callId: "c2",
    toolName: "mcp_tool",
    args: { type: "mcpToolCall", server: "creaone-orchestrator", tool: "mcp__idea__get_selected_text" },
    mcp: { source: "bridge", serverId: "srv-idea", serverName: "IDEA 助手", toolName: "get_selected_text" },
    riskLevel: "L1",
    status: "done",
    summary: "工具执行完成"
  };
  assert.deepEqual(
    resolveLiveActivityPreview([doneMcp], [{ callId: "c2", result: true, text: 0, reasoning: 0 }], "", ""),
    {
      badgeKind: "mcp",
      badgeLabel: "MCP · IDEA 助手",
      text: "get_selected_text"
    }
  );

  const doneSkill = {
    callId: "c3",
    toolName: "Skill",
    args: { skill: "idea-code-review" },
    riskLevel: "L1",
    status: "done",
    summary: "工具执行完成"
  };
  assert.deepEqual(
    resolveLiveActivityPreview([doneSkill], [{ callId: "c3", result: true, text: 0, reasoning: 0 }], "", ""),
    {
      badgeKind: "skill",
      badgeLabel: "Skill",
      text: "idea-code-review"
    }
  );
  assert.equal(resolveStepCapability(doneMcp)?.kind, "mcp");
  assert.equal(resolveStepCapability(doneSkill)?.kind, "skill");
});

test("summarizeTurnCapabilities 不合并不同 ID 的同名 Skill，并隔离 CreaOne 与外部引擎来源", () => {
  assert.deepEqual(summarizeTurnCapabilities([], []), { mcps: [], skills: [], hasAny: false });

  const loaded = [
    { id: "skill-alpha", name: "代码审查", trigger: "explicit", status: "delivered" },
    { id: "skill-beta", name: "代码审查", trigger: "always", status: "prepared" }
  ];
  const steps = [
    { callId: "sk-eng", toolName: "Skill", args: { skill: "代码审查" }, riskLevel: "L1", status: "done" }
  ];
  const summary = summarizeTurnCapabilities(steps, loaded);
  assert.equal(summary.skills.length, 3);
  const creaoneSkills = summary.skills.filter((s) => s.origin === "creaone");
  const engineSkills = summary.skills.filter((s) => s.origin === "engine");
  assert.equal(creaoneSkills.length, 2);
  assert.equal(engineSkills.length, 1);
  assert.ok(creaoneSkills[0].disambiguator);
  assert.ok(creaoneSkills[1].disambiguator);
  assert.notEqual(creaoneSkills[0].disambiguator, creaoneSkills[1].disambiguator);
  assert.match(describeSkillCapabilityOrigin(creaoneSkills[0]), /显式挂载.*已送达本轮请求/u);
  assert.match(describeSkillCapabilityOrigin(creaoneSkills[1]), /常驻加载.*已准备正文/u);
  assert.match(describeSkillCapabilityOrigin(engineSkills[0]), /外部引擎.*调用/u);

  const merged = mergeLoadedSkills(
    [{ id: "skill-beta", name: "代码审查", trigger: "always", status: "prepared" }],
    [{ id: "skill-beta", name: "代码审查", trigger: "always", status: "delivered" }]
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].status, "delivered");
});

test("summarizeTurnCapabilities 在长历史延后轮次下收起态完整且展开分页不重复累加", () => {
  const deferredCapabilities = {
    mcps: [
      {
        serverId: "srv-1",
        serverName: "订单数据库 MCP",
        source: "native",
        totalCount: 5,
        tools: [{ name: "query_orders", count: 5 }]
      }
    ],
    engineSkills: [{ name: "sql-audit", count: 2 }]
  };

  // 收起态：无已加载步骤
  const collapsed = summarizeTurnCapabilities([], [], deferredCapabilities);
  assert.equal(collapsed.hasAny, true);
  assert.equal(collapsed.mcps[0].totalCount, 5);
  assert.equal(collapsed.mcps[0].active, false);
  assert.equal(collapsed.skills[0].count, 2);

  // 展开分页：仅加载了其中 1 条工具与 1 条 Skill，总量必须仍为 5 和 2，不翻倍也不跳变
  const partialSteps = [
    {
      callId: "p1",
      toolName: "mcp__srv-1__query_orders",
      args: {},
      riskLevel: "L1",
      status: "running",
      mcp: { source: "native", serverId: "srv-1", serverName: "订单数据库 MCP", toolName: "query_orders" }
    },
    { callId: "p2", toolName: "Skill", args: { skill: "sql-audit" }, riskLevel: "L1", status: "done" }
  ];
  const expanded = summarizeTurnCapabilities(partialSteps, [], deferredCapabilities);
  assert.equal(expanded.mcps[0].totalCount, 5);
  assert.equal(expanded.mcps[0].active, true);
  assert.equal(expanded.skills[0].count, 2);
});

test("summarizeTurnCapabilities 在运行中延后轮次按 coveredCallIds 增量合并新调用，完成后统计固定", () => {
  const deferredCapabilities = {
    mcps: [
      {
        serverId: "srv-a",
        serverName: "服务 A",
        source: "native",
        totalCount: 2,
        tools: [{ name: "query_a", count: 2 }]
      }
    ],
    engineSkills: [],
    coveredCallIds: ["c1", "c2"]
  };

  // 快照内旧调用 c1 不得重复计数；快照后新增服务 A 的 c3、新服务 B 的 c4、新外部 Skill 的 c5 均应被合并。
  const steps = [
    {
      callId: "c1",
      toolName: "mcp__srv-a__query_a",
      args: {},
      riskLevel: "L1",
      status: "done",
      mcp: { source: "native", serverId: "srv-a", serverName: "服务 A", toolName: "query_a" }
    },
    {
      callId: "c3",
      toolName: "mcp__srv-a__query_a",
      args: {},
      riskLevel: "L1",
      status: "running",
      mcp: { source: "native", serverId: "srv-a", serverName: "服务 A", toolName: "query_a" }
    },
    {
      callId: "c4",
      toolName: "mcp__srv-b__list_b",
      args: {},
      riskLevel: "L1",
      status: "done",
      mcp: { source: "bridge", serverId: "srv-b", serverName: "服务 B", toolName: "list_b" }
    },
    {
      callId: "c5",
      toolName: "Skill",
      args: { skill: "live-check" },
      riskLevel: "L1",
      status: "done"
    }
  ];

  const liveSummary = summarizeTurnCapabilities(steps, [], deferredCapabilities, { live: true });
  assert.equal(liveSummary.mcps.length, 2);
  const srvA = liveSummary.mcps.find(m => m.serverId === "srv-a");
  const srvB = liveSummary.mcps.find(m => m.serverId === "srv-b");
  assert.equal(srvA?.totalCount, 3);
  assert.equal(srvA?.active, true);
  assert.equal(srvB?.totalCount, 1);
  assert.equal(liveSummary.skills.length, 1);
  assert.equal(liveSummary.skills[0].name, "live-check");

  // 轮次结束后保持相同结果，不丢不重
  const settledSummary = summarizeTurnCapabilities(
    steps.map(s => ({ ...s, status: "done" })),
    [],
    deferredCapabilities,
    { live: false }
  );
  assert.equal(settledSummary.mcps.find(m => m.serverId === "srv-a")?.totalCount, 3);
  assert.equal(settledSummary.mcps.find(m => m.serverId === "srv-a")?.active, false);
  assert.equal(settledSummary.mcps.find(m => m.serverId === "srv-b")?.totalCount, 1);
});

test("projectEventsToChatEntries 回放结构化 mcp 与 skills_loaded 状态字段", () => {
  const events = [
    {
      id: "ev-1",
      sessionId: "s1",
      seq: 1,
      role: "system",
      type: "turn_started",
      payload: { sessionId: "s1", turnId: "t1", scene: "coding", modelId: "m1", harnessId: "claude-code" },
      createdAt: "2026-12-24T07:00:00Z"
    },
    {
      id: "ev-2",
      sessionId: "s1",
      seq: 2,
      role: "system",
      type: "skills_loaded",
      payload: {
        sessionId: "s1",
        turnId: "t1",
        skills: [
          { id: "sk-a", name: "java-logic-trace", trigger: "matched", status: "delivered" },
          { id: "sk-bad", name: "invalid", trigger: "unknown" }
        ]
      },
      createdAt: "2026-12-24T07:00:01Z"
    },
    {
      id: "ev-3",
      sessionId: "s1",
      seq: 3,
      role: "tool",
      type: "tool_call",
      payload: {
        sessionId: "s1",
        turnId: "t1",
        callId: "c-mcp",
        toolName: "mcp_tool",
        args: { type: "mcpToolCall", server: "creaone-orchestrator", tool: "mcp__abc__query" },
        riskLevel: "L1",
        mcp: { source: "bridge", serverId: "srv-db", serverName: "核心库", toolName: "query" }
      },
      createdAt: "2026-12-24T07:00:02Z"
    }
  ];
  const entries = projectEventsToChatEntries(events);
  const assistant = entries.find((e) => e.role === "assistant" && e.turnId === "t1");
  assert.ok(assistant);
  assert.deepEqual(assistant.loadedSkills, [
    { id: "sk-a", name: "java-logic-trace", trigger: "matched", status: "delivered" }
  ]);
  assert.deepEqual(assistant.toolCalls[0].mcp, {
    source: "bridge",
    serverId: "srv-db",
    serverName: "核心库",
    toolName: "query"
  });
});

test("TurnActivity 接入后端完整延后能力摘要并提供“已加载部分”兜底标示", () => {
  const source = readFileSync(join(repoRoot, "renderer/src/components/chat/TurnActivity.tsx"), "utf8");
  assert.match(source, /deferredActivity\?\.capabilities/u);
  assert.match(source, /已加载部分/u);
  assert.match(source, /turn-cap-id/u);
});

test("技能复用与本轮实际送达分开显示，后续真实调用可升级状态", () => {
  const reused = { id: "sk", name: "检查", trigger: "always", status: "reused" };
  const summary = summarizeTurnCapabilities([], [reused]);
  assert.match(describeSkillCapabilityOrigin(summary.skills[0]), /复用当前会话/u);
  assert.equal(mergeLoadedSkills([reused], [{ ...reused, status: "delivered" }])[0].status, "delivered");
});
