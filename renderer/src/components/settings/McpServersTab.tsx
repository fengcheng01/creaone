/**
 * 设置中心 Tab 3：标准 MCP 客户端管理面板
 * 支持 stdio / Streamable HTTP / SSE 外部 MCP 服务配置、风险策略、启停开关、测试连接与远端工具展示
 */

import React, { useState } from "react";
import type {
  McpServer,
  McpTransport,
  RiskLevel
} from "../../types/contract";
import { useWorkbench } from "../../stores/workbench";

const TRANSPORT_LABELS: Record<McpTransport, string> = {
  stdio: "stdio 本地进程",
  "streamable-http": "Streamable HTTP",
  sse: "SSE 流式"
};

const RISK_LABELS: Record<RiskLevel, string> = {
  L1: "L1 只读放行",
  L2: "L2 写审批",
  L3: "L3 每次确认"
};

/** 解析启动参数文本为 string[]（含换行按行拆，单行按空白拆） */
function parseArgsText(raw: string): string[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.includes("\n")
    ? trimmed.split(/\r?\n/)
    : trimmed.split(/\s+/);
  const cleaned = parts.map((s) => s.trim()).filter(Boolean);
  return cleaned.length > 0 ? cleaned : undefined;
}

/** 解析 KEY=VALUE 或 Header: Value 键值对文本 */
function parseKeyValueLines(raw: string, separator: "=" | ":"): Record<string, string> | undefined {
  const result: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(separator);
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const val = trimmed.slice(idx + 1).trim();
    if (key) {
      result[key] = val;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** 格式化键值对对象为多行文本 */
function formatKeyValueLines(record: Record<string, string> | undefined, separator: "=" | ": "): string {
  if (!record) return "";
  return Object.entries(record)
    .map(([k, v]) => `${k}${separator}${v}`)
    .join("\n");
}

export const McpServersTab: React.FC = () => {
  const {
    mcpServers,
    upsertMcpServer,
    toggleMcpServer,
    deleteMcpServer,
    testMcpServer,
    pushToast
  } = useWorkbench();

  // 新增 / 编辑表单状态
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | undefined>(undefined);
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<McpTransport>("stdio");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [envText, setEnvText] = useState("");
  const [url, setUrl] = useState("");
  const [headersText, setHeadersText] = useState("");
  const [riskLevel, setRiskLevel] = useState<RiskLevel>("L3");
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);

  // 测试与工具列表折叠状态
  const [testingId, setTestingId] = useState<string | null>(null);
  const [expandedToolsMap, setExpandedToolsMap] = useState<Record<string, boolean>>({});

  const openNewForm = () => {
    setEditingId(undefined);
    setName("");
    setTransport("stdio");
    setCommand("");
    setArgsText("");
    setEnvText("");
    setUrl("");
    setHeadersText("");
    setRiskLevel("L3");
    setEnabled(true);
    setFormOpen(true);
  };

  const openEditForm = (srv: McpServer) => {
    setEditingId(srv.id);
    setName(srv.name);
    setTransport(srv.transport);
    setCommand(srv.command ?? "");
    setArgsText((srv.args ?? []).join("\n"));
    setEnvText(formatKeyValueLines(srv.env, "="));
    setUrl(srv.url ?? "");
    setHeadersText(formatKeyValueLines(srv.headers, ": "));
    setRiskLevel(srv.riskLevel);
    setEnabled(srv.enabled);
    setFormOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      pushToast("请填写 MCP 服务名称", "error");
      return;
    }

    if (transport === "stdio") {
      if (!command.trim()) {
        pushToast("stdio 模式必须填写启动命令（例如 npx、node、uvx）", "error");
        return;
      }
    } else {
      const trimmedUrl = url.trim();
      if (!/^https?:\/\/.+/i.test(trimmedUrl)) {
        pushToast("请填写合法的 HTTP(S) 服务地址", "error");
        return;
      }
    }

    setSaving(true);
    try {
      const ok = await upsertMcpServer({
        id: editingId,
        name: trimmedName,
        transport,
        command: transport === "stdio" ? command.trim() : undefined,
        args: transport === "stdio" ? parseArgsText(argsText) : undefined,
        env: transport === "stdio" ? parseKeyValueLines(envText, "=") : undefined,
        url: transport !== "stdio" ? url.trim() : undefined,
        headers: transport !== "stdio" ? parseKeyValueLines(headersText, ":") : undefined,
        riskLevel,
        enabled
      });
      if (ok) {
        setFormOpen(false);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (srv: McpServer) => {
    setTestingId(srv.id);
    try {
      const res = await testMcpServer(srv.id);
      if (res?.ok) {
        setExpandedToolsMap((prev) => ({ ...prev, [srv.id]: true }));
      }
    } finally {
      setTestingId(null);
    }
  };

  const toggleToolsExpanded = (id: string) => {
    setExpandedToolsMap((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
          支持标准 <code>stdio</code> / <code>Streamable HTTP</code> / <code>SSE</code> MCP 服务；启用后工具将以 <code>mcp__*</code> 挂载并受风险策略管控
        </span>
        <button type="button" className="btn btn-accent" onClick={openNewForm}>
          + 添加 MCP 服务
        </button>
      </div>

      {formOpen && (
        <form className="ext-card" onSubmit={handleSave} style={{ borderColor: "var(--accent)" }}>
          <div className="ext-top">
            <strong>{editingId ? "编辑 MCP 服务" : "新增 MCP 服务"}</strong>
            <button type="button" className="icon-btn" onClick={() => setFormOpen(false)}>
              取消
            </button>
          </div>

          <div className="form-grid">
            <div style={{ display: "grid", gridTemplateColumns: "1fr 160px 150px", gap: 8 }}>
              <label className="form-field">
                <span className="form-label">服务名称</span>
                <input
                  className="form-input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如：filesystem / github"
                  required
                />
              </label>

              <label className="form-field">
                <span className="form-label">传输类型</span>
                <select
                  className="form-select"
                  value={transport}
                  onChange={(e) => setTransport(e.target.value as McpTransport)}
                >
                  <option value="stdio">stdio</option>
                  <option value="streamable-http">streamable-http</option>
                  <option value="sse">sse</option>
                </select>
              </label>

              <label className="form-field">
                <span className="form-label">风险审批策略</span>
                <select
                  className="form-select"
                  value={riskLevel}
                  onChange={(e) => setRiskLevel(e.target.value as RiskLevel)}
                >
                  <option value="L1">L1 只读放行</option>
                  <option value="L2">L2 写审批</option>
                  <option value="L3">L3 每次确认</option>
                </select>
              </label>
            </div>

            {transport === "stdio" ? (
              <>
                <label className="form-field">
                  <span className="form-label">启动命令 (command)</span>
                  <input
                    className="form-input"
                    value={command}
                    onChange={(e) => setCommand(e.target.value)}
                    placeholder="例如：npx 或 node 或 uvx"
                    required
                  />
                </label>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                  <label className="form-field">
                    <span className="form-label">命令参数（每行一个，或单行空格分隔）</span>
                    <textarea
                      className="form-textarea"
                      style={{ minHeight: 68 }}
                      value={argsText}
                      onChange={(e) => setArgsText(e.target.value)}
                      placeholder={"-y\n@modelcontextprotocol/server-filesystem\nD:\\workspace"}
                    />
                  </label>
                  <label className="form-field">
                    <span className="form-label">环境变量（可选，每行 KEY=VALUE）</span>
                    <textarea
                      className="form-textarea"
                      style={{ minHeight: 68 }}
                      value={envText}
                      onChange={(e) => setEnvText(e.target.value)}
                      placeholder={"NODE_ENV=production\nAPI_TOKEN=xxx"}
                    />
                  </label>
                </div>
              </>
            ) : (
              <>
                <label className="form-field">
                  <span className="form-label">MCP 服务端点 URL</span>
                  <input
                    className="form-input"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    placeholder="http://127.0.0.1:8080/mcp"
                    required
                  />
                </label>
                <label className="form-field">
                  <span className="form-label">自定义请求头（可选，每行 Header-Name: Value）</span>
                  <textarea
                    className="form-textarea"
                    style={{ minHeight: 64 }}
                    value={headersText}
                    onChange={(e) => setHeadersText(e.target.value)}
                    placeholder={"Authorization: Bearer your-token\nX-Custom-Header: value"}
                  />
                </label>
              </>
            )}

            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
              />
              <span>保存后立即启用此 MCP 服务</span>
            </label>
          </div>

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <button type="submit" className="btn btn-accent" disabled={saving}>
              {saving ? "保存中…" : "保存 MCP 服务"}
            </button>
          </div>
        </form>
      )}

      {mcpServers.length === 0 ? (
        <div className="phase-placeholder">
          <strong style={{ color: "var(--text-primary)" }}>尚未配置外部 MCP 服务</strong>
          <span>
            点击右上角「+ 添加 MCP 服务」即可接入标准 MCP 服务器（支持本地 <code>stdio</code> 进程、
            <code>Streamable HTTP</code> 与 <code>SSE</code>），测试通过后可直接在对话中调用远端工具。
          </span>
        </div>
      ) : (
        mcpServers.map((srv) => {
          const toolsOpen = Boolean(expandedToolsMap[srv.id]);
          const statusClass =
            srv.status === "connected" ? "ok" : srv.status === "error" ? "no" : "";
          const statusText =
            srv.status === "connected"
              ? "● 已连接"
              : srv.status === "error"
                ? "✕ 连接异常"
                : srv.enabled
                  ? "○ 待连接"
                  : "○ 未启用";

          return (
            <div key={srv.id} className={`ext-card ${srv.status === "error" ? "error" : ""}`}>
              <div className="ext-top">
                <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap", minWidth: 0 }}>
                  <strong>🔌 {srv.name}</strong>
                  <span className="source-tag">{TRANSPORT_LABELS[srv.transport] ?? srv.transport}</span>
                  <span className={`risk-pill ${statusClass}`}>{statusText}</span>
                  <span className={`source-tag ${srv.riskLevel === "L1" ? "builtin" : srv.riskLevel === "L2" ? "team" : "local"}`}>
                    {RISK_LABELS[srv.riskLevel]}
                  </span>
                </div>

                <button
                  type="button"
                  className={`switch ${srv.enabled ? "on" : ""}`}
                  aria-label={`切换 MCP 服务 ${srv.name}`}
                  onClick={() => void toggleMcpServer(srv.id, !srv.enabled)}
                />
              </div>

              <div className="skill-path-line">
                {srv.transport === "stdio"
                  ? `命令：${srv.command || ""}${srv.args?.length ? ` ${srv.args.join(" ")}` : ""}`
                  : `地址：${srv.url || ""}`}
              </div>

              {srv.lastError && (
                <div
                  style={{
                    fontSize: 11.5,
                    padding: "6px 8px",
                    borderRadius: "var(--radius-sm)",
                    background: "var(--red-soft)",
                    color: "var(--red)"
                  }}
                >
                  最近错误：{srv.lastError}
                </div>
              )}

              <div style={{ display: "flex", gap: 8, marginTop: 2, flexWrap: "wrap", alignItems: "center" }}>
                <button
                  type="button"
                  className="btn btn-subtle"
                  style={{ padding: "4px 10px", fontSize: 11.5 }}
                  disabled={testingId === srv.id}
                  onClick={() => void handleTest(srv)}
                >
                  {testingId === srv.id ? "测试连接中…" : "⚡ 测试并拉取工具"}
                </button>
                <button
                  type="button"
                  className="btn btn-subtle"
                  style={{ padding: "4px 10px", fontSize: 11.5 }}
                  onClick={() => openEditForm(srv)}
                >
                  编辑
                </button>
                <button
                  type="button"
                  className="btn btn-subtle"
                  style={{ padding: "4px 10px", fontSize: 11.5 }}
                  onClick={() => toggleToolsExpanded(srv.id)}
                >
                  发现的工具 ({srv.tools.length}) {toolsOpen ? "▾" : "▸"}
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  style={{ padding: "4px 10px", fontSize: 11.5, marginLeft: "auto" }}
                  onClick={() => void deleteMcpServer(srv.id)}
                >
                  删除
                </button>
              </div>

              {toolsOpen && (
                <div className="mcp-tools-list">
                  {srv.tools.length === 0 ? (
                    <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                      暂未拉取到远端工具，请点击「⚡ 测试并拉取工具」完成握手。
                    </div>
                  ) : (
                    srv.tools.map((tool) => (
                      <div key={tool.name} className="mcp-tool-item">
                        <code className="mcp-tool-name">{tool.name}</code>
                        <span className="mcp-tool-desc">
                          {tool.description || "（无工具描述）"}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          );
        })
      )}
    </>
  );
};
