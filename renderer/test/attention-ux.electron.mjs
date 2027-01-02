import { app, BrowserWindow } from "electron";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const home = process.env.ATTENTION_UX_HOME;
app.setPath("userData", join(home, "profile"));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("no-sandbox");

const mockPreload = `
(() => {
  const now = new Date().toISOString();
  const state = {
    failActivity: false,
    failApprovalSubmit: false,
    failApprovalsGet: false,
    approvalPosts: [],
    messagePosts: [],
  };
  const workspaces = [
    { id: "ws-1", name: "creaone-web", kind: "project", rootPath: "/tmp/creaone-web", lastOpenedAt: now },
  ];
  const stats = { messageCount: 2, totalTokens: 1200, lastContextTokens: 1200, inputTokens: 800, outputTokens: 400, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const sessions = [
    { id: "s-a", workspaceId: "ws-1", workspaceName: "creaone-web", workspaceKind: "project", scene: "coding", permissionMode: "standard", title: "修复搜索结果乱序", updatedAt: now, stats, pinned: true },
    { id: "s-b", workspaceId: "ws-1", workspaceName: "creaone-web", workspaceKind: "project", scene: "coding", permissionMode: "standard", title: "导出渠道周报", updatedAt: now, stats },
    { id: "s-c", workspaceId: "ws-1", workspaceName: "creaone-web", workspaceKind: "project", scene: "coding", permissionMode: "standard", title: "同步设计变量", updatedAt: now, stats },
    { id: "s-d", workspaceId: "ws-1", workspaceName: "creaone-web", workspaceKind: "project", scene: "coding", permissionMode: "standard", title: "整理 README", updatedAt: now, stats },
  ];
  const approvalsBySession = {
    "s-a": [
      { approvalId: "appr-a1", sessionId: "s-a", turnId: "turn-a1", callId: "call-a1", toolName: "run_shell", riskLevel: "L2", title: "运行搜索单测", commandOrPath: "npm test", allowSession: true },
      { approvalId: "appr-a2", sessionId: "s-a", turnId: "turn-a1", callId: "call-a2", toolName: "write_file", riskLevel: "L2", title: "修改排序实现", commandOrPath: "src/rank.ts", allowSession: true },
    ],
    "s-b": [
      { approvalId: "appr-b1", sessionId: "s-b", turnId: "turn-b1", callId: "call-b1", toolName: "write_file", riskLevel: "L2", title: "写入周报文件", commandOrPath: "report.xlsx", allowSession: true },
    ],
    "s-c": [
      { approvalId: "appr-c1", sessionId: "s-c", turnId: "turn-c1", callId: "call-c1", toolName: "run_shell", riskLevel: "L2", title: "同步变量脚本", commandOrPath: "pnpm tokens", allowSession: true },
    ],
  };
  const historyFor = sid => {
    if (sid === "s-a") {
      return [
        { id: "ev-u-a", sessionId: sid, seq: 1, role: "user", type: "user_message", payload: { content: "帮我修排序" }, createdAt: now },
        { id: "ev-t-a", sessionId: sid, seq: 2, role: "assistant", type: "turn_started", payload: { turnId: "turn-a1", modelId: "model-1", scene: "coding" }, createdAt: now },
        { id: "ev-m-a", sessionId: sid, seq: 3, role: "assistant", type: "assistant_message", payload: { turnId: "turn-a1", content: "已修改主目录，同时保留隔离分支结果。" }, createdAt: now },
      ];
    }
    return [
      { id: "ev-t-" + sid, sessionId: sid, seq: 1, role: "assistant", type: "turn_started", payload: { turnId: "turn-" + sid, modelId: "model-1" }, createdAt: now },
      { id: "ev-m-" + sid, sessionId: sid, seq: 2, role: "assistant", type: "assistant_message", payload: { turnId: "turn-" + sid, content: "等待确认操作。" }, createdAt: now },
    ];
  };
  const snapshotsFor = sid => sid === "s-a" ? [
    { id: "snap-a", sessionId: sid, turnId: "turn-a1", filePath: "src/main.ts", isNew: false, additions: 4, deletions: 2, diffText: "+main", reverted: false, createdAt: now },
  ] : [];
  const tasksFor = sid => sid === "s-a" ? [
    {
      id: "task-wt-1", sessionId: sid, parentTurnId: "turn-a1", role: "前端实现", status: "completed",
      workerHarness: "creaone-native", worktreeBranch: "worktree/wt-1", createdAt: now, finishedAt: now,
      files: [{ filePath: "src/wt-only.ts", isNew: true, additions: 12, deletions: 0, diffText: "+worktree" }],
    },
    {
      id: "task-wt-2", sessionId: sid, parentTurnId: "turn-a1", role: "测试实现", status: "completed",
      workerHarness: "creaone-native", worktreeBranch: "worktree/wt-2", createdAt: now, finishedAt: now,
      files: [{ filePath: "src/other-wt.ts", isNew: true, additions: 8, deletions: 0, diffText: "+other" }],
    },
  ] : [];
  const activityRows = () => sessions.filter(s => approvalsBySession[s.id]).map(s => ({
    sessionId: s.id,
    status: "pending",
    approvalIds: approvalsBySession[s.id].map(a => a.approvalId),
    approvalTargets: s.id === "s-b"
      ? [
          { approvalId: "appr-b1", sessionId: "s-b", label: "写入周报文件" },
          { approvalId: "appr-dag-1", sessionId: "s-b", label: "人工复核节点", dagRunId: "dag-run-9", dagNodeId: "node-review" },
        ]
      : approvalsBySession[s.id].map(a => ({ approvalId: a.approvalId, sessionId: s.id, label: a.title })),
    queueCount: 0, recoveryCount: 0, updatedAt: now,
  })).concat({
    sessionId: "s-d", status: "failed", approvalIds: [], queueCount: 0, recoveryCount: 0, updatedAt: now,
  });
  const ok = data => new Response(JSON.stringify({ code: 0, data }), { status: 200, headers: { "Content-Type": "application/json" } });
  const fail = message => new Response(JSON.stringify({ code: 50001, message }), { status: 500, headers: { "Content-Type": "application/json" } });

  window.__uxControl = {
    ready: false,
    state,
    set(patch) { Object.assign(state, patch); },
  };

  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== "creaone-ux-mock.test") return nativeFetch(input, init);
    const path = url.pathname.replace(/^\\/api\\/v1/, "");
    const method = (init.method || "GET").toUpperCase();

    if (method === "POST" && path.startsWith("/approvals/")) {
      state.approvalPosts.push({ path, body: init.body });
      if (state.failApprovalSubmit) return fail("模拟审批提交结果未知");
      const id = path.split("/")[2];
      for (const list of Object.values(approvalsBySession)) {
        const idx = list.findIndex(item => item.approvalId === id);
        if (idx >= 0) list.splice(idx, 1);
      }
      return ok({ approvalId: id, decision: "allow_once" });
    }
    if (path === "/health") return ok({ ok: true, status: "ok", version: "2.0.0", uptimeSec: 10 });
    if (path === "/workspaces") return ok(workspaces);
    if (path === "/sessions" && method === "GET") return ok(sessions);
    if (path === "/activity" || path === "/activity?metrics=1") {
      if (state.failActivity) return fail("模拟活动接口离线");
      return ok(activityRows());
    }
    if (path === "/activity/history") return ok({
      range: "7d", query: "", status: "all", issue: "all", from: "2020-01-01T00:00:00Z", generatedAt: now,
      summary: { total: 1, completed: 1, calls: 1, tokens: 20, medianMs: 50, successRate: 100 },
      counts: { all: 1, completed: 1, failed: 0, interrupted: 0, cancelled: 0 }, trend: [],
      records: [{ id: "s-a:old", sessionId: "s-a", turnId: "old", sessionTitle: "历史任务",
        promptExcerpt: "需求摘要", workspaceName: "creaone-web", updatedAt: now, status: "completed" }],
    });
    if (path === "/sessions/s-a/source-turn" && url.searchParams.get("turnId") === "old") {
      return ok([{ sessionId: "s-a", type: "user_message", payload: { turnId: "old", content: "完整需求正文" } }]);
    }
    if (path === "/scenes") return ok([
      { id: "coding", label: "编程", defaultRightTab: "diff" },
      { id: "office", label: "办公", defaultRightTab: "table" },
    ]);
    if (path.startsWith("/sessions/")) {
      const parts = path.split("/");
      const sid = parts[2];
      const sub = parts[3];
      if (sub === "approvals") {
        if (state.failApprovalsGet) return fail("模拟审批查询失败");
        return ok(approvalsBySession[sid] || []);
      }
      if (sub === "history") return ok({ events: historyFor(sid), before: null, context: [], usage: [] });
      if (sub === "snapshots") return ok(snapshotsFor(sid));
      if (sub === "checkpoints") return ok([]);
      if (sub === "tasks") return ok(tasksFor(sid));
      if (sub === "workflows") return ok([]);
      if (sub === "queue") return ok({ sessionId: sid, items: [], paused: false, revision: 1 });
      if (sub === "turn-input") return ok(null);
      if (sub === "browser") return ok({ mode: "work", supported: false });
      if (sub === "desktop") return ok({ enabled: false });
      if (sub === "usage") return ok([]);
      if (sub === "events") return ok([]);
      if (sub === "stream") return new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
      if (sub === "messages" && method === "POST") {
        state.messagePosts.push(JSON.parse(String(init.body || "{}")));
        return ok({ sessionId: sid, turnId: "turn-new", accepted: true });
      }
      if (sub === "guidance" && method === "POST") return ok({ accepted: false });
      if (!sub) return ok(sessions.find(s => s.id === sid) || sessions[0]);
    }
    if (path.startsWith("/models")) return ok([]);
    if (path === "/agent-model-connections") return ok([]);
    if (path === "/orchestration/graphs") return ok({ graphs: [], items: [] });
    if (path === "/app/currency/config") return ok({
      config: { displayCurrency: "USD", exchangeRateMode: "auto", manualUsdToCnyRate: null },
      exchangeRateStatus: { mode: "auto", source: "unavailable", updatedAt: null, effectiveDate: null, stale: false, unavailable: true, rates: [] },
    });
    if (path === "/extensions") return ok({ plugins: [], skills: [] });
    if (path === "/harnesses") return ok([]);
    if (path.startsWith("/app/storage")) return new Response("storage unavailable", { status: 503 });
    if (path === "/computer-use") return ok({ config: { enabled: false }, host: { available: false, permissions: {} }, grants: [] });
    if (path === "/bots") return ok([]);
    if (path.startsWith("/mcp/stream")) return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
    return ok([]);
  };
})();
`;

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1440,
    height: 900,
    webPreferences: { backgroundThrottling: false, contextIsolation: false, nodeIntegration: false },
  });
  await win.loadFile(join(home, "index.html"));
  await win.webContents.executeJavaScript(mockPreload);
  await win.webContents.executeJavaScript(`
    const script = document.createElement('script');
    script.type = 'module';
    script.src = './bundle.js';
    script.onload = () => { window.__uxControl.ready = true; };
    document.body.appendChild(script);
  `);
  try {
    const result = await win.webContents.executeJavaScript(`(async () => {
      while (!window.runAttentionUxScenarios || !window.__uxControl?.ready) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      return window.runAttentionUxScenarios();
    })()`);
    writeFileSync(join(home, "result.json"), JSON.stringify(result));
    console.log("ATTENTION_UX_PASSED", result.checks.length);
    app.quit();
  } catch (error) {
    console.error("ATTENTION_UX_FAILED", error?.stack || String(error));
    app.exit(1);
  }
}).catch(error => {
  console.error(error);
  app.exit(1);
});
