/**
 * 设置中心 Tab 3：标准 MCP 客户端管理面板
 * 支持 stdio / Streamable HTTP / SSE 外部 MCP 服务配置、风险策略、启停开关、测试连接与远端工具展示
 */

import { Plug } from "lucide-react";
import { Select } from "../ui/Select";
import React, { useEffect, useRef, useState } from "react";
import type {
  McpServer,
  McpTransport,
  RiskLevel,
  TeamBundleSyncResult
} from "../../types/contract";
import { apiClient } from "../../api/client";
import { useWorkbench } from "../../stores/workbench";
import { useUnsavedChangesGuard } from "../../hooks/useUnsavedChangesGuard";
import { Switch } from "../ui/Switch";
import { IdeaMcpCard } from "./IdeaMcpCard";
import { ConfirmDialog } from "../ConfirmDialog";
import {
  parseArgsText,
  validateMcpServerForm,
  type McpFormErrors,
  type McpFormErrorField
} from "../../utils/mcpForm";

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

export const McpServersTab: React.FC = () => {
  const {
    mcpServers,
    activeHarnessInfo,
    selectedHarnessModelSource,
    syncMcpServersList,
    upsertMcpServer,
    toggleMcpServer,
    deleteMcpServer,
    testMcpServer,
    teamBundleConfig,
    refreshTeamBundleConfig,
    syncTeamBundle,
    pushToast
  } = useWorkbench();
  const [ideaRefreshVersion, setIdeaRefreshVersion] = useState(0);

  useEffect(() => {
    let timer: number | undefined;
    const refresh = () => {
      if (timer !== undefined) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        void syncMcpServersList();
        // 内置桥接发现完成也会推送同一条 MCP 更新事件，让状态卡片无需手动重扫。
        setIdeaRefreshVersion(version => version + 1);
      }, 80);
    };
    // 设置可在尚无会话时打开，断线重连后也需要补齐最新状态。
    void syncMcpServersList();
    const unsubscribe = apiClient.subscribeSessionStream(null, { onOpen: refresh, onMcpServersUpdated: refresh });
    return () => {
      window.clearTimeout(timer);
      unsubscribe();
    };
  }, [syncMcpServersList]);

  // 团队配置包（导入 / URL 订阅）状态
  const bundleFileRef = useRef<HTMLInputElement | null>(null);
  const [bundleUrl, setBundleUrl] = useState(teamBundleConfig?.subscriptionUrl ?? "");
  const [pasteJsonOpen, setPasteJsonOpen] = useState(false);
  const [pasteJsonText, setPasteJsonText] = useState("");
  const [syncingBundle, setSyncingBundle] = useState(false);
  const [lastSyncResult, setLastSyncResult] = useState<TeamBundleSyncResult | null>(null);

  useEffect(() => {
    void refreshTeamBundleConfig();
  }, [refreshTeamBundleConfig]);

  useEffect(() => {
    if (teamBundleConfig?.subscriptionUrl !== undefined) {
      setBundleUrl(teamBundleConfig.subscriptionUrl);
    }
  }, [teamBundleConfig?.subscriptionUrl]);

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
  const [formErrors, setFormErrors] = useState<McpFormErrors>({});
  const [savedNotice, setSavedNotice] = useState("");
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const commandInputRef = useRef<HTMLInputElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const formErrorRef = useRef<HTMLDivElement | null>(null);
  const formBaselineRef = useRef({
    name: "", transport: "stdio" as McpTransport, command: "", argsText: "", envText: "",
    url: "", headersText: "", riskLevel: "L3" as RiskLevel, enabled: true,
  });
  const formDirty = formOpen && (
    name !== formBaselineRef.current.name ||
    transport !== formBaselineRef.current.transport ||
    command !== formBaselineRef.current.command ||
    argsText !== formBaselineRef.current.argsText ||
    envText !== formBaselineRef.current.envText ||
    url !== formBaselineRef.current.url ||
    headersText !== formBaselineRef.current.headersText ||
    riskLevel !== formBaselineRef.current.riskLevel ||
    enabled !== formBaselineRef.current.enabled
  );
  const confirmLeave = useUnsavedChangesGuard(formDirty, "MCP 服务配置", "settings");
  useUnsavedChangesGuard(
    bundleUrl !== (teamBundleConfig?.subscriptionUrl ?? "") || Boolean(pasteJsonText.trim()),
    "MCP 配置包草稿",
    "settings",
  );

  // 测试与工具列表折叠状态
  const [testingId, setTestingId] = useState<string | null>(null);
  const [pendingDeleteMcpId, setPendingDeleteMcpId] = useState<string | null>(null);
  const [expandedToolsMap, setExpandedToolsMap] = useState<Record<string, boolean>>({});

  const clearFormError = (field: McpFormErrorField) => {
    setFormErrors(previous => {
      if (!previous[field] && !previous.form) return previous;
      const next = { ...previous };
      delete next[field];
      delete next.form;
      return next;
    });
  };

  const openNewForm = () => {
    const baseline = {
      name: "", transport: "stdio" as McpTransport, command: "", argsText: "", envText: "",
      url: "", headersText: "", riskLevel: "L3" as RiskLevel, enabled: true,
    };
    formBaselineRef.current = baseline;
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
    setFormErrors({});
    setSavedNotice("");
    setFormOpen(true);
  };

  const openEditForm = (srv: McpServer) => {
    const nextArgsText = srv.args?.length === 1 && /\s/u.test(srv.args[0]) ? `"${srv.args[0]}"` : (srv.args ?? []).join("\n");
    formBaselineRef.current = {
      name: srv.name, transport: srv.transport, command: srv.command ?? "", argsText: nextArgsText,
      envText: "", url: srv.url ?? "", headersText: "", riskLevel: srv.riskLevel, enabled: srv.enabled,
    };
    setEditingId(srv.id);
    setName(srv.name);
    setTransport(srv.transport);
    setCommand(srv.command ?? "");
    setArgsText(nextArgsText);
    setEnvText("");
    setUrl(srv.url ?? "");
    setHeadersText("");
    setRiskLevel(srv.riskLevel);
    setEnabled(srv.enabled);
    setFormErrors({});
    setSavedNotice("");
    setFormOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavedNotice("");
    const trimmedName = name.trim();
    const nextErrors = validateMcpServerForm({ name, transport, command, url });
    if (Object.keys(nextErrors).length > 0) {
      setFormErrors(nextErrors);
      requestAnimationFrame(() => {
        if (nextErrors.name) nameInputRef.current?.focus();
        else if (nextErrors.command) commandInputRef.current?.focus();
        else if (nextErrors.url) urlInputRef.current?.focus();
      });
      return;
    }

    setFormErrors({});
    setSaving(true);
    try {
      const result = await upsertMcpServer({
        id: editingId,
        name: trimmedName,
        transport,
        command: transport === "stdio" ? command.trim().replace(/^"(.+)"$/u, "$1") : undefined,
        args: transport === "stdio" ? parseArgsText(argsText) : undefined,
        env: transport === "stdio" ? parseKeyValueLines(envText, "=") : undefined,
        url: transport !== "stdio" ? url.trim() : undefined,
        headers: transport !== "stdio" ? parseKeyValueLines(headersText, ":") : undefined,
        riskLevel,
        enabled
      }, { silent: true });
      if (result.ok) {
        setSavedNotice(`已保存 MCP 服务「${trimmedName}」`);
        setFormOpen(false);
      } else {
        setFormErrors({ form: result.error || "保存 MCP 服务失败" });
        requestAnimationFrame(() => formErrorRef.current?.focus());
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

  /** 通过 URL 订阅立即同步团队配置包 */
  const handleSyncBundleUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = bundleUrl.trim();
    if (!/^https?:\/\/.+/i.test(trimmed)) {
      pushToast("请输入合法的 HTTP(S) 团队配置包订阅 URL", "error");
      return;
    }
    setSyncingBundle(true);
    try {
      const res = await syncTeamBundle({ url: trimmed });
      if (res) setLastSyncResult(res);
    } finally {
      setSyncingBundle(false);
    }
  };

  /** 导入本地 creaone-team-bundle.json 文件 */
  const handleImportBundleFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const text = await file.text();
      JSON.parse(text);
      setSyncingBundle(true);
      const res = await syncTeamBundle({ bundleJson: text });
      if (res) setLastSyncResult(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "读取或解析 JSON 文件失败";
      pushToast(`团队配置包格式无效：${msg}`, "error");
    } finally {
      setSyncingBundle(false);
    }
  };

  /** 导入粘贴的 JSON 文本 */
  const handleImportBundleText = async () => {
    const trimmed = pasteJsonText.trim();
    if (!trimmed) {
      pushToast("请先粘贴团队配置包 JSON 内容", "error");
      return;
    }
    try {
      JSON.parse(trimmed);
    } catch {
      pushToast("JSON 格式不正确，请检查后再导入", "error");
      return;
    }
    setSyncingBundle(true);
    try {
      const res = await syncTeamBundle({ bundleJson: trimmed });
      if (res) {
        setLastSyncResult(res);
        setPasteJsonOpen(false);
        setPasteJsonText("");
      }
    } finally {
      setSyncingBundle(false);
    }
  };

  // 内置 IDEA 服务使用专用卡片管理；保留在 MCP 列表里会导致重复开关和误删。
  const visibleMcpServers = mcpServers.filter((srv) => srv.id !== "builtin-idea");
  const pendingDeleteMcp = pendingDeleteMcpId
    ? visibleMcpServers.find(server => server.id === pendingDeleteMcpId)
    : undefined;

  return (
    <>
      <IdeaMcpCard
        onConfigurationChanged={syncMcpServersList}
        refreshVersion={ideaRefreshVersion}
      />

      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <span style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-muted)" }}>
          支持标准 <code>stdio</code> / <code>Streamable HTTP</code> / <code>SSE</code> MCP 服务；启用后工具将以 <code>mcp__*</code> 挂载并受风险策略管控
        </span>
        <button type="button" className="btn btn-accent" onClick={openNewForm}>
          + 添加 MCP 服务
        </button>
      </div>

      <div className="skill-path-line" role="status">
        {activeHarnessInfo.name} · {activeHarnessInfo.id !== "creaone-native" && !activeHarnessInfo.available
          ? "引擎不可用，无法验证 MCP 共享"
          : !activeHarnessInfo.capabilities.canInjectMcp ? "暂不支持 CreaOne MCP 共享"
          : activeHarnessInfo.id !== "creaone-native" && !activeHarnessInfo.authenticated && selectedHarnessModelSource !== "creaone"
            ? "支持 MCP 接入，需先确认模型凭据或登录状态" : "支持 CreaOne MCP 共享"}
      </div>
      {savedNotice && <div className="mcp-inline-notice" role="status">
        <span>{savedNotice}</span>
        <button
          type="button"
          aria-label="关闭保存提示"
          onClick={() => setSavedNotice("")}
        >关闭</button>
      </div>}

      {formOpen && (
        <form className="ext-card" noValidate onSubmit={handleSave} style={{ borderColor: "var(--accent)" }}>
          <div className="ext-top">
            <strong>{editingId ? "编辑 MCP 服务" : "新增 MCP 服务"}</strong>
            <button
              type="button"
              className="icon-btn"
              onClick={() => void confirmLeave().then(confirmed => {
                if (!confirmed) return;
                setFormOpen(false);
                setFormErrors({});
              })}
            >
              取消
            </button>
          </div>

          {formErrors.form && <div
            ref={formErrorRef}
            id="mcp-form-error"
            className="mcp-inline-error"
            role="alert"
            tabIndex={-1}
          >
            <span>{formErrors.form}</span>
            <button
              type="button"
              aria-label="关闭错误提示"
              onClick={() => clearFormError("form")}
            >关闭</button>
          </div>}

          <div className="form-grid">
            <div style={{ display: "grid", gridTemplateColumns: "1fr 160px 150px", gap: 8 }}>
              <label className="form-field">
                <span className="form-label">服务名称</span>
                <input
                  ref={nameInputRef}
                  className="form-input"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    clearFormError("name");
                  }}
                  placeholder="例如：filesystem / github"
                  aria-required="true"
                  aria-invalid={Boolean(formErrors.name)}
                  aria-describedby={formErrors.name ? "mcp-name-error" : undefined}
                />
                {formErrors.name && <span
                  id="mcp-name-error"
                  className="form-field-error"
                  role="alert"
                >{formErrors.name}</span>}
              </label>

              <label className="form-field">
                <span className="form-label">传输类型</span>
                <Select
                  className="form-select"
                  value={transport}
                  onChange={(e) => {
                    setTransport(e.target.value as McpTransport);
                    clearFormError("command");
                    clearFormError("url");
                  }}
                >
                  <Select.Option value="stdio">stdio</Select.Option>
                  <Select.Option value="streamable-http">streamable-http</Select.Option>
                  <Select.Option value="sse">sse</Select.Option>
                </Select>
              </label>

              <label className="form-field">
                <span className="form-label">风险审批策略</span>
                <Select
                  className="form-select"
                  value={riskLevel}
                  onChange={(e) => setRiskLevel(e.target.value as RiskLevel)}
                >
                  <Select.Option value="L1">L1 只读放行</Select.Option>
                  <Select.Option value="L2">L2 写审批</Select.Option>
                  <Select.Option value="L3">L3 每次确认</Select.Option>
                </Select>
              </label>
            </div>

            {transport === "stdio" ? (
              <>
                <label className="form-field">
                  <span className="form-label">启动命令 (command)</span>
                  <input
                    ref={commandInputRef}
                    className="form-input"
                    value={command}
                    onChange={(e) => {
                      setCommand(e.target.value);
                      clearFormError("command");
                    }}
                    placeholder="例如：npx 或 node 或 uvx"
                    aria-required="true"
                    aria-invalid={Boolean(formErrors.command)}
                    aria-describedby={formErrors.command ? "mcp-command-error" : undefined}
                  />
                  {formErrors.command && <span
                    id="mcp-command-error"
                    className="form-field-error"
                    role="alert"
                  >{formErrors.command}</span>}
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
                    ref={urlInputRef}
                    className="form-input"
                    value={url}
                    onChange={(e) => {
                      setUrl(e.target.value);
                      clearFormError("url");
                    }}
                    placeholder="http://127.0.0.1:8080/mcp"
                    aria-required="true"
                    aria-invalid={Boolean(formErrors.url)}
                    aria-describedby={formErrors.url ? "mcp-url-error" : undefined}
                  />
                  {formErrors.url && <span
                    id="mcp-url-error"
                    className="form-field-error"
                    role="alert"
                  >{formErrors.url}</span>}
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

            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: "var(--ui-font-sm)", cursor: "pointer" }}>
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

      {visibleMcpServers.length === 0 ? (
        <div className="phase-placeholder">
          <strong style={{ color: "var(--text-primary)" }}>尚未配置外部 MCP 服务</strong>
          <span>
            点击右上角「+ 添加 MCP 服务」即可接入标准 MCP 服务器（支持本地 <code>stdio</code> 进程、
            <code>Streamable HTTP</code> 与 <code>SSE</code>），启用后自动发现工具。
          </span>
        </div>
      ) : (
        visibleMcpServers.map((srv) => {
          const toolsOpen = Boolean(expandedToolsMap[srv.id]);
          const statusClass =
            srv.status === "connected" ? "ok" : srv.status === "error" ? "no" : "";
          const statusText = !srv.enabled ? "未启用"
            : srv.status === "connected" ? "已连接"
            : srv.status === "error" ? "连接失败"
            : srv.status === "stale" ? "工具缓存待刷新"
            : srv.status === "connecting" ? "连接中" : "等待连接";

          return (
            <div key={srv.id} className={`ext-card ${srv.status === "error" ? "error" : ""}`}>
              <div className="ext-top">
                <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap", minWidth: 0 }}>
                  <strong><Plug size={15} aria-hidden="true" /> {srv.name}</strong>
                  <span className="source-tag">{TRANSPORT_LABELS[srv.transport] ?? srv.transport}</span>
                  <span className={`risk-pill ${statusClass}`}>{statusText}</span>
                  <span className={`source-tag ${srv.riskLevel === "L1" ? "builtin" : srv.riskLevel === "L2" ? "team" : "local"}`}>
                    {RISK_LABELS[srv.riskLevel]}
                  </span>
                </div>

                <Switch
                  checked={srv.enabled}
                  label={`切换 MCP 服务 ${srv.name}`}
                  onClick={() => void toggleMcpServer(srv.id, !srv.enabled)}
                />
              </div>

              <div className="skill-path-line">
                {srv.transport === "stdio"
                  ? `命令：${srv.command || ""}${srv.args?.length ? ` ${srv.args.join(" ")}` : ""}`
                  : `地址：${srv.url || ""}`}
              </div>

              <div className="skill-path-line">
                作用范围：全局 · 新建与后续会话；支持共享的 Agent 引擎按当前能力复用
                {" · "}来源：{srv.pluginId ? "随插件安装" : "手动配置"}
              </div>

              <div className="skill-path-line">
                {srv.status !== "connected" && srv.lastSuccessAt ? "缓存" : "发现"} {srv.tools.length} 个工具 · 最近成功刷新 {srv.lastSuccessAt
                  ? new Date(srv.lastSuccessAt).toLocaleString("zh-CN") : "暂无记录"}
              </div>

              {srv.lastError && (
                <div
                  style={{
                    fontSize: "var(--ui-font-detail)",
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
                  style={{ padding: "4px 10px", fontSize: "var(--ui-font-detail)" }}
                  disabled={testingId === srv.id}
                  onClick={() => void handleTest(srv)}
                >
                  {testingId === srv.id ? "测试连接中…" : "测试并拉取工具"}
                </button>
                <button
                  type="button"
                  className="btn btn-subtle"
                  style={{ padding: "4px 10px", fontSize: "var(--ui-font-detail)" }}
                  onClick={() => openEditForm(srv)}
                >
                  编辑
                </button>
                <button
                  type="button"
                  className="btn btn-subtle"
                  style={{ padding: "4px 10px", fontSize: "var(--ui-font-detail)" }}
                  onClick={() => toggleToolsExpanded(srv.id)}
                >
                  工具列表 ({srv.tools.length}) {toolsOpen ? "▾" : "▸"}
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  style={{ padding: "4px 10px", fontSize: "var(--ui-font-detail)", marginLeft: "auto" }}
                  onClick={() => setPendingDeleteMcpId(srv.id)}
                >
                  删除
                </button>
              </div>

              {toolsOpen && (
                <div className="mcp-tools-list">
                  {srv.tools.length === 0 ? (
                    <div style={{ fontSize: "var(--ui-font-detail)", color: "var(--text-muted)" }}>
                      暂无工具。启用服务后将自动刷新。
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

      {/* 团队配置包（导入 / URL 订阅）交互区 */}
      <input
        ref={bundleFileRef}
        type="file"
        accept=".json,application/json"
        style={{ display: "none" }}
        onChange={(e) => {
          const picked = e.target.files?.[0];
          void handleImportBundleFile(picked);
          e.target.value = "";
        }}
      />

      <div className="ext-card team-bundle-card" style={{ marginTop: 6 }}>
        <div className="ext-top">
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong>团队配置包（导入 / URL 订阅）</strong>
            {teamBundleConfig?.teamName && (
              <span className="source-tag team">{teamBundleConfig.teamName}</span>
            )}
          </div>
          <span style={{ fontSize: "var(--ui-font-xs)", fontFamily: "var(--font-mono)", color: "var(--text-muted)" }}>
            {teamBundleConfig?.lastSyncedAt
              ? `上次同步：${new Date(teamBundleConfig.lastSyncedAt).toLocaleString("zh-CN")}`
              : "尚未同步"}
          </span>
        </div>

        <div className="team-bundle-safe-note">
          增量合并团队下发的模型预设、插件元数据、Skills 与 MCP 模板，
          <strong>绝不会覆盖您本地已保存的 API Key</strong>。
        </div>

        <form onSubmit={handleSyncBundleUrl} className="team-bundle-url-row">
          <input
            type="url"
            className="form-input"
            style={{ flex: 1 }}
            value={bundleUrl}
            onChange={(e) => setBundleUrl(e.target.value)}
            placeholder="输入团队订阅 JSON URL（如 https://team.example.com/creaone-team-bundle.json）"
          />
          <button type="submit" className="btn btn-accent" disabled={syncingBundle}>
            {syncingBundle ? "同步中…" : "↻ 立即同步"}
          </button>
        </form>

        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            className="btn btn-subtle"
            disabled={syncingBundle}
            onClick={() => bundleFileRef.current?.click()}
          >
            选择 creaone-team-bundle.json 导入
          </button>
          <button
            type="button"
            className="btn btn-subtle"
            onClick={() => setPasteJsonOpen((v) => !v)}
          >
            {pasteJsonOpen ? "收起 JSON 粘贴框" : "粘贴 JSON 导入"}
          </button>
        </div>

        {pasteJsonOpen && (
          <div className="form-grid" style={{ marginTop: 4 }}>
            <textarea
              className="form-textarea"
              style={{ minHeight: 96 }}
              value={pasteJsonText}
              onChange={(e) => setPasteJsonText(e.target.value)}
              placeholder='{"teamName": "示例研发团队", "modelPresets": [...], "skills": [...], "mcpTemplates": [...]}'
            />
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button
                type="button"
                className="btn btn-accent"
                disabled={syncingBundle}
                onClick={() => void handleImportBundleText()}
              >
                {syncingBundle ? "导入中…" : "确认导入 JSON"}
              </button>
            </div>
          </div>
        )}

        {lastSyncResult && (
          <div className="team-bundle-result">
            <strong>✓ 已同步团队配置包「{lastSyncResult.teamName}」</strong>
            <span>
              模型预设 +{lastSyncResult.modelsMerged} · 插件 +{lastSyncResult.pluginsMerged} · Skills +
              {lastSyncResult.skillsMerged} · MCP +{lastSyncResult.mcpsMerged}
            </span>
          </div>
        )}
      </div>
      {pendingDeleteMcp && <ConfirmDialog
        tone="danger"
        title={`删除 MCP 服务「${pendingDeleteMcp.name}」？`}
        description="删除会移除这份连接配置、工具缓存与共享设置，当前及后续会话不再使用这些工具。已有对话记录不会被删除。"
        detail={<div className="extension-impact-confirm">
          <p>连接：{TRANSPORT_LABELS[pendingDeleteMcp.transport]} · {pendingDeleteMcp.enabled ? "当前启用" : "当前停用"}</p>
          <p>作用范围：全局；支持共享的 Agent 引擎按当前能力复用。</p>
          <p>将移除 {pendingDeleteMcp.tools.length} 个已发现工具{pendingDeleteMcp.pluginId ? "，来源为随插件安装。" : "，来源为手动配置。"}</p>
          {pendingDeleteMcp.tools.length > 0 && <p className="mcp-delete-tool-names">
            {pendingDeleteMcp.tools.slice(0, 12).map(tool => tool.name).join("、")}
            {pendingDeleteMcp.tools.length > 12 ? ` 等 ${pendingDeleteMcp.tools.length} 个` : ""}
          </p>}
        </div>}
        confirmLabel={testingId === `delete:${pendingDeleteMcp.id}` ? "删除中…" : "确认删除"}
        busy={testingId === `delete:${pendingDeleteMcp.id}`}
        onConfirm={() => {
          const id = pendingDeleteMcp.id;
          setTestingId(`delete:${id}`);
          void deleteMcpServer(id).finally(() => {
            setTestingId(null);
            setPendingDeleteMcpId(null);
          });
        }}
        onCancel={() => setPendingDeleteMcpId(null)}
      />}
    </>
  );
};
