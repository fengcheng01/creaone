/**
 * 设置中心「Agent 引擎」Tab
 * 展示 CreaOne 内置、Claude Code、Codex、Pi Agent、内置 ACP（DeepSeek Harness / OpenCode / Antigravity / Qoder）与自定义本地 ACP 引擎的探测状态、版本号、认证状态与能力标签，
 * 支持内置 ACP 预设一键填表、新增/编辑/环境变量脱敏与增量更新、重新探测及二次确认删除自定义引擎。
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import type { AcpHarnessPreset, HarnessId, HarnessInfo, HarnessUpgradeInfo } from "../../types/contract";
import {
  DEFAULT_ACP_PRESETS,
  formatHarnessArgsInput,
  harnessServerBaseline,
  resolveHarnessDisplayMeta,
  summarizeHarnessProbe,
  syncHarnessDrafts,
  type HarnessDraftFields,
  type HarnessDraftState
} from "../../utils/harness";
import { formatContextWindowTag } from "../../utils/telemetry";
import { useWorkbench } from "../../stores/workbench";
import { AgentModelSharing } from "./AgentModelSharing";

interface NewAcpFormState {
  presetId: AcpHarnessPreset["id"] | "";
  id: string;
  name: string;
  command: string;
  argsText: string;
  defaultModel: string;
  envText: string;
}

const ACP_ID_PATTERN = /^acp-[a-z0-9][a-z0-9-]{1,40}$/;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** 支持一键安装的外部引擎（与后端 install.ts 白名单保持一致） */
const INSTALLABLE_HARNESS_IDS = new Set(["claude-code", "codex", "pi", "deepseek-harness", "opencode", "mimo-code", "qoder", "qoder-cn", "zcode"]);

/** 将参数输入文本解析为字符串数组（含换行按行拆分，单行按空白拆分） */
function parseArgsInput(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const parts = trimmed.includes("\n") ? trimmed.split(/\r?\n/) : trimmed.split(/\s+/);
  return parts.map((item) => item.trim()).filter(Boolean);
}

/** 将参数数组格式化为可编辑文本 */
const formatArgsInput = formatHarnessArgsInput;

/** 解析 KEY=VALUE 多行文本（allowEmptyValue 为 true 时允许 KEY= 空值用于删除环境变量） */
function parseEnvLines(
  raw: string,
  allowEmptyValue: boolean
): { env?: Record<string, string>; invalidLine?: string } {
  const result: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) {
      return { invalidLine: trimmed };
    }
    const key = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim();
    if (!ENV_KEY_PATTERN.test(key)) {
      return { invalidLine: trimmed };
    }
    if (!allowEmptyValue && !value) {
      return { invalidLine: trimmed };
    }
    result[key] = value;
  }
  return Object.keys(result).length > 0 ? { env: result } : {};
}

/** 根据预设生成新建表单初始状态 */
function buildNewAcpFormFromPreset(preset?: AcpHarnessPreset): NewAcpFormState {
  if (!preset) {
    return {
      presetId: "",
      id: "",
      name: "",
      command: "",
      argsText: "",
      defaultModel: "",
      envText: ""
    };
  }
  return {
    presetId: preset.id,
    id: "",
    name: preset.name,
    command: preset.command,
    argsText: formatArgsInput(preset.args),
    defaultModel: preset.defaultModel ?? "",
    envText: ""
  };
}

export const HarnessesTab: React.FC = () => {
  const {
    harnesses,
    acpPresets,
    activeHarness,
    probingHarnessId,
    switchingHarness,
    isStreaming,
    refreshHarnesses,
    refreshAcpPresets,
    probeHarness,
    checkHarnessUpdates,
    installHarness,
    updateHarnessConfig,
    createAcpHarness,
    deleteAcpHarness,
    switchSessionHarness,
    pushToast
  } = useWorkbench();

  const [drafts, setDrafts] = useState<Record<string, HarnessDraftState>>({});
  const draftBaselinesRef = useRef<Record<string, HarnessDraftFields>>({});
  const [savingId, setSavingId] = useState<HarnessId | null>(null);
  const [probingAll, setProbingAll] = useState(false);
  const [probeSummary, setProbeSummary] = useState<{
    ready: string[];
    issues: Array<{ id: HarnessId; name: string; reason: string }>;
  } | null>(null);

  // Agent 引擎版本更新探测结果（id -> 更新信息）与进行中状态
  const [harnessUpdates, setHarnessUpdates] = useState<Record<string, HarnessUpgradeInfo>>({});
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [openCards, setOpenCards] = useState<Record<string, boolean>>({});
  // 正在一键安装的引擎 id
  const [installingId, setInstallingId] = useState<HarnessId | null>(null);

  // 新增自定义 ACP 引擎折叠表单状态
  const [addFormOpen, setAddFormOpen] = useState(false);
  const [creatingAcp, setCreatingAcp] = useState(false);
  const [newAcpForm, setNewAcpForm] = useState<NewAcpFormState>(() =>
    buildNewAcpFormFromPreset(DEFAULT_ACP_PRESETS[0])
  );

  // 删除二次确认与执行中状态
  const [confirmDeleteId, setConfirmDeleteId] = useState<HarnessId | null>(null);
  const [deletingId, setDeletingId] = useState<HarnessId | null>(null);

  const presetOptions = useMemo(
    () => (acpPresets.length > 0 ? acpPresets : DEFAULT_ACP_PRESETS),
    [acpPresets]
  );

  /** 打开设置页时自动拉取最新引擎状态与预设模板 */
  useEffect(() => {
    void Promise.all([refreshHarnesses(), refreshAcpPresets()]);
  }, [refreshHarnesses, refreshAcpPresets]);

  /** 同步服务端最新配置到本地表单草稿（按基线对比保留所有未保存字段与环境变量增量输入） */
  useEffect(() => {
    setDrafts((prev) => {
      const { drafts: next, baselines } = syncHarnessDrafts(harnesses, prev, draftBaselinesRef.current);
      draftBaselinesRef.current = baselines;
      return next;
    });
  }, [harnesses]);

  const handleToggleAddForm = () => {
    setAddFormOpen((prev) => {
      const next = !prev;
      if (next) {
        void refreshAcpPresets();
        const defaultPreset = presetOptions[0];
        setNewAcpForm(buildNewAcpFormFromPreset(defaultPreset));
      }
      return next;
    });
  };

  const handleSelectPreset = (preset: AcpHarnessPreset) => {
    setNewAcpForm((prev) => ({
      ...buildNewAcpFormFromPreset(preset),
      envText: prev.envText
    }));
  };

  const handleCreateAcp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creatingAcp) return;

    const trimmedName = newAcpForm.name.trim();
    const trimmedCommand = newAcpForm.command.trim();
    const trimmedId = newAcpForm.id.trim();

    if (!trimmedName) {
      pushToast("请填写 ACP 引擎显示名称", "error");
      return;
    }
    if (!trimmedCommand) {
      pushToast("请填写 ACP 启动命令（例如 gemini、opencode 或可执行文件绝对路径）", "error");
      return;
    }
    if (trimmedId && !ACP_ID_PATTERN.test(trimmedId)) {
      pushToast("自定义引擎 ID 格式非法，需以 acp- 开头且仅含小写字母、数字和连字符", "error");
      return;
    }

    const envParsed = parseEnvLines(newAcpForm.envText, false);
    if (envParsed.invalidLine) {
      pushToast(`环境变量格式错误：「${envParsed.invalidLine}」，请按 KEY=VALUE 填写`, "error");
      return;
    }

    setCreatingAcp(true);
    try {
      const created = await createAcpHarness({
        ...(trimmedId ? { id: trimmedId } : {}),
        name: trimmedName,
        command: trimmedCommand,
        args: parseArgsInput(newAcpForm.argsText),
        ...(envParsed.env ? { env: envParsed.env } : {}),
        ...(newAcpForm.defaultModel.trim() ? { defaultModel: newAcpForm.defaultModel.trim() } : {}),
        ...(newAcpForm.presetId ? { presetId: newAcpForm.presetId } : {})
      });
      if (created) {
        setAddFormOpen(false);
        setNewAcpForm(buildNewAcpFormFromPreset(presetOptions[0]));
      }
    } finally {
      setCreatingAcp(false);
    }
  };

  const handleDraftFieldChange = (
    id: HarnessId,
    field: "name" | "command" | "argsText" | "executablePath" | "defaultModel" | "envText",
    value: string
  ) => {
    setDrafts((prev) => {
      const current = prev[id] ?? {
        name: "",
        command: "",
        argsText: "",
        executablePath: "",
        defaultModel: "",
        envText: "",
        removedEnvKeys: []
      };
      return {
        ...prev,
        [id]: {
          ...current,
          [field]: value
        }
      };
    });
  };

  const handleToggleRemoveEnvKey = (id: HarnessId, envKey: string) => {
    setDrafts((prev) => {
      const current = prev[id];
      if (!current) return prev;
      const exists = current.removedEnvKeys.includes(envKey);
      const nextRemoved = exists
        ? current.removedEnvKeys.filter((k) => k !== envKey)
        : [...current.removedEnvKeys, envKey];
      return {
        ...prev,
        [id]: {
          ...current,
          removedEnvKeys: nextRemoved
        }
      };
    });
  };

  const handleSave = async (h: HarnessInfo) => {
    const isCustomAcp = h.id.startsWith("acp-");
    const draft = drafts[h.id] ?? {
      name: h.name ?? "",
      command: h.command ?? "",
      argsText: formatArgsInput(h.args),
      executablePath: h.configuredPath ?? "",
      defaultModel: h.defaultModel ?? "",
      envText: "",
      removedEnvKeys: []
    };

    if (isCustomAcp) {
      if (!draft.name.trim()) {
        pushToast("ACP 引擎显示名称不能为空", "error");
        return;
      }
      if (!draft.command.trim()) {
        pushToast("ACP 引擎启动命令不能为空", "error");
        return;
      }
    }

    const envParsed = parseEnvLines(draft.envText, true);
    if (isCustomAcp && envParsed.invalidLine) {
      pushToast(`环境变量格式错误：「${envParsed.invalidLine}」，请按 KEY=VALUE 填写`, "error");
      return;
    }

    const mergedEnv: Record<string, string> = {};
    if (isCustomAcp) {
      for (const k of draft.removedEnvKeys) {
        mergedEnv[k] = "";
      }
      if (envParsed.env) {
        Object.assign(mergedEnv, envParsed.env);
      }
    }

    setSavingId(h.id);
    try {
      const updated = await updateHarnessConfig(h.id, {
        ...(h.id !== "creaone-native" ? { executablePath: draft.executablePath.trim() } : {}),
        defaultModel: draft.defaultModel.trim(),
        ...(isCustomAcp
          ? {
              name: draft.name.trim(),
              command: draft.command.trim(),
              args: parseArgsInput(draft.argsText),
              ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {})
            }
          : {})
      });
      if (updated) {
        const savedBase = harnessServerBaseline(updated);
        draftBaselinesRef.current = {
          ...draftBaselinesRef.current,
          [h.id]: savedBase
        };
        setDrafts((prev) => ({
          ...prev,
          [h.id]: {
            ...savedBase,
            envText: "",
            removedEnvKeys: []
          }
        }));
      }
    } finally {
      setSavingId(null);
    }
  };

  const handleConfirmDelete = async (id: HarnessId) => {
    if (deletingId) return;
    setDeletingId(id);
    try {
      const ok = await deleteAcpHarness(id);
      if (ok) {
        setConfirmDeleteId(null);
      }
    } finally {
      setDeletingId(null);
    }
  };

  const handleProbeAll = async () => {
    if (probingAll) return;
    setProbingAll(true);
    try {
      const results: HarnessInfo[] = [];
      for (const h of harnesses) {
        const result = await probeHarness(h.id, { silent: true });
        if (result) results.push(result);
      }
      const summary = summarizeHarnessProbe(harnesses, results);
      const { ready, issues } = summary;
      setProbeSummary(summary);
      if (issues.length === 0) {
        pushToast(`重新检测完成：${ready.length} 个 Agent 引擎均已就绪`);
      } else {
        const named = issues.slice(0, 3).map((item) => item.name).join("、");
        pushToast(`${named}${issues.length > 3 ? ` 等 ${issues.length} 个引擎` : ""} 未就绪，具体原因已列在 Agent 引擎页`, "error");
      }
    } finally {
      setProbingAll(false);
    }
  };

  /** 复制引擎升级命令到剪贴板（失败时以提示形式展示命令） */
  const handleCopyUpgrade = async (command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      pushToast("已复制升级命令");
    } catch {
      pushToast(`升级命令：${command}`, "info");
    }
  };

  /** 检查所有外部引擎的版本更新（联网核对最新版本，仅提示不自动安装） */
  const handleCheckUpdates = async () => {
    if (checkingUpdates) return;
    setCheckingUpdates(true);
    try {
      const list = await checkHarnessUpdates();
      if (list) {
        setHarnessUpdates(Object.fromEntries(list.map((item) => [item.id, item])));
        const upgradable = list.filter((item) => item.hasUpdate).length;
        const unknown = list.filter(item => item.status === "unknown").length;
        pushToast(`检查完成，${upgradable} 个 Agent 有新版本${unknown ? `，${unknown} 个未能确认版本` : ""}`);
      }
    } finally {
      setCheckingUpdates(false);
    }
  };

  /** 一键安装未检测到的外部引擎，安装后自动重新探测 */
  const handleInstall = async (id: HarnessId, upgrade = false): Promise<boolean> => {
    if (installingId) return false;
    setInstallingId(id);
    try {
      const ok = await installHarness(id, upgrade);
      if (ok) setHarnessUpdates(prev => Object.fromEntries(Object.entries(prev).filter(([key]) => key !== id)));
      return ok;
    } finally {
      setInstallingId(null);
    }
  };

  return (
    <>
      <div className="ext-card">
        <div className="ext-top harness-toolbar">
          <div>
            <strong>本机 Agent</strong>
            <div style={{ fontSize: 12, color: "var(--text-secondary)", marginTop: 3, lineHeight: 1.5 }}>
              检查 CLI 版本，展开详情可配置启动路径和默认模型。
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, flexShrink: 0, alignItems: "center", flexWrap: "wrap" }}>
            <button
              type="button"
              className={`btn ${addFormOpen ? "btn-subtle" : "btn-accent"}`}
              onClick={handleToggleAddForm}
            >
              {addFormOpen ? "收起添加表单" : "添加 ACP 引擎"}
            </button>
            <button
              type="button"
              className="btn btn-subtle"
              disabled={checkingUpdates || installingId !== null || probingAll || !!probingHarnessId}
              onClick={() => void handleCheckUpdates()}
            >
              {checkingUpdates ? "检查更新中…" : "检查 Agent 更新"}
            </button>
            <button
              type="button"
              className="btn btn-subtle"
              disabled={checkingUpdates || installingId !== null || probingAll || probingHarnessId !== null}
              onClick={() => void handleProbeAll()}
            >
              {probingAll ? "检测中…" : "重新检测连接"}
            </button>
          </div>
        </div>
        {probeSummary && (
          <div className={`harness-probe-summary ${probeSummary.issues.length > 0 ? "has-issues" : ""}`} role="status">
            <div className="harness-probe-summary-head">
              <strong>重新检测结果</strong>
              <span>
                {probeSummary.ready.length} 个就绪
                {probeSummary.issues.length > 0 ? `，${probeSummary.issues.length} 个需要处理` : ""}
              </span>
            </div>
            {probeSummary.issues.length > 0 && (
              <div className="harness-probe-issues">
                {probeSummary.issues.map((item) => (
                  <div key={item.id}>
                    <strong>{item.name}</strong>
                    <span>{item.reason}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <AgentModelSharing />

      {/* 折叠/展开：添加自定义本地 ACP 引擎表单区 */}
      {addFormOpen && (
        <form className="ext-card acp-create-card anim-in" onSubmit={(e) => void handleCreateAcp(e)}>
          <div className="ext-top">
            <div>
              <strong style={{ fontSize: 13.5 }}>接入自定义本地 ACP 引擎（JSON-RPC 2.0 over stdio）</strong>
              <div style={{ fontSize: 11.5, color: "var(--text-secondary)", marginTop: 2 }}>
                选择内置快捷预设或手动填写任意兼容 Agent Client Protocol 的本地命令行工具。
              </div>
            </div>
            <button
              type="button"
              className="btn btn-subtle"
              style={{ fontSize: 11.5, padding: "4px 9px" }}
              onClick={() => setAddFormOpen(false)}
            >
              ✕ 关闭
            </button>
          </div>

          <div className="acp-preset-grid">
            {presetOptions.map((preset) => {
              const selected = newAcpForm.presetId === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`acp-preset-btn ${selected ? "active" : ""}`}
                  onClick={() => handleSelectPreset(preset)}
                >
                  <div className="acp-preset-title">
                    <span>{preset.name}</span>
                    {selected && <span className="harness-badge tone-acp">已选</span>}
                  </div>
                  <div className="acp-preset-desc">{preset.description}</div>
                  {preset.command && (
                    <code className="acp-preset-cmd">
                      {preset.command} {(preset.args ?? []).join(" ")}
                    </code>
                  )}
                </button>
              );
            })}
          </div>

          <div className="acp-form-grid">
            <div className="form-group">
              <label className="form-label">引擎显示名称 *</label>
              <input
                type="text"
                className="form-input"
                value={newAcpForm.name}
                onChange={(e) => setNewAcpForm((p) => ({ ...p, name: e.target.value }))}
                placeholder="例如 Gemini CLI (ACP)"
              />
            </div>

            <div className="form-group">
              <label className="form-label">引擎 ID（可选，留空自动生成 acp-*）</label>
              <input
                type="text"
                className="form-input"
                value={newAcpForm.id}
                onChange={(e) => setNewAcpForm((p) => ({ ...p, id: e.target.value }))}
                placeholder="例如 acp-gemini-cli"
              />
            </div>

            <div className="form-group">
              <label className="form-label">启动命令 *</label>
              <input
                type="text"
                className="form-input"
                value={newAcpForm.command}
                onChange={(e) => setNewAcpForm((p) => ({ ...p, command: e.target.value }))}
                placeholder="例如 gemini、opencode 或 C:\\path\\to\\agent.exe"
              />
            </div>

            <div className="form-group">
              <label className="form-label">启动参数（空格或逐行拆分）</label>
              <input
                type="text"
                className="form-input"
                value={newAcpForm.argsText}
                onChange={(e) => setNewAcpForm((p) => ({ ...p, argsText: e.target.value }))}
                placeholder="例如 --experimental-acp"
              />
            </div>

            <div className="form-group">
              <label className="form-label">默认模型（可选）</label>
              <input
                type="text"
                className="form-input"
                value={newAcpForm.defaultModel}
                onChange={(e) => setNewAcpForm((p) => ({ ...p, defaultModel: e.target.value }))}
                placeholder="留空则使用 Agent 默认模型"
              />
            </div>

            <div className="form-group" style={{ gridColumn: "1 / -1" }}>
              <label className="form-label">环境变量（可选，每行一条 KEY=VALUE）</label>
              <textarea
                className="form-textarea acp-env-textarea"
                rows={3}
                value={newAcpForm.envText}
                onChange={(e) => setNewAcpForm((p) => ({ ...p, envText: e.target.value }))}
                placeholder={"例如：\nGEMINI_API_KEY=AIza...\nHTTP_PROXY=http://127.0.0.1:7890"}
              />
              <div className="acp-env-hint">
                🔒 环境变量值将通过本机系统钥匙串加密保存，保存后界面仅回显脱敏键名，绝不回传明文密钥。
              </div>
            </div>
          </div>

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <button
              type="button"
              className="btn btn-subtle"
              disabled={creatingAcp}
              onClick={() => setAddFormOpen(false)}
            >
              取消
            </button>
            <button type="submit" className="btn btn-accent" disabled={creatingAcp}>
              {creatingAcp ? "创建并探测中…" : "✓ 创建并立即探测"}
            </button>
          </div>
        </form>
      )}

      {harnesses.map((h) => {
        const meta = resolveHarnessDisplayMeta(h.id, harnesses);
        const isNative = h.id === "creaone-native";
        const isAcpProtocol = h.kind === "acp" || h.id.startsWith("acp-");
        const isCustomAcp = h.id.startsWith("acp-");
        const draft = drafts[h.id] ?? {
          name: h.name ?? "",
          command: h.command ?? "",
          argsText: formatArgsInput(h.args),
          executablePath: h.configuredPath ?? "",
          defaultModel: h.defaultModel ?? "",
          envText: "",
          removedEnvKeys: []
        };
        const isProbing = probingHarnessId === h.id;
        const isSaving = savingId === h.id;
        const isDeleting = deletingId === h.id;
        const isConfirmingDelete = confirmDeleteId === h.id;
        const isCurrent = activeHarness === h.id;
        const expanded = !!openCards[h.id];
        const update = harnessUpdates[h.id]?.currentVersion === h.version ? harnessUpdates[h.id] : undefined;
        // 已连接但写入工具不经过 CreaOne 审批的引擎不标为就绪：原因栏会说明，且不能承担写入型 Worker。
        const bypassesApproval = h.available && h.authenticated && h.capabilities.writesBypassApproval === true;
        const statusTone = !h.available ? "offline" : h.authenticated && !bypassesApproval ? "ready" : "unauth";
        const statusLabel = !h.available
          ? h.executablePath ? "连接异常" : h.id === "zcode" && h.version ? "未安装桥接" : "未检测到"
          : bypassesApproval
            ? "写入未受审批约束"
          : h.authenticated
            ? "已就绪"
            : h.id === "qoder" || h.id === "qoder-cn"
              ? "已安装，未登录"
              : "未认证";

        return (
          <div key={h.id} className={`ext-card harness-card ${isCurrent ? "active-harness" : ""}`}>
            <div className="ext-top">
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span className={`harness-dot ${statusTone}`} />
                  <strong style={{ fontSize: 13.5 }}>{h.name}</strong>
                  {isAcpProtocol && <span className="harness-badge tone-acp">ACP</span>}
                  <span className={`harness-status-pill ${statusTone}`}>{statusLabel}</span>
                  {isCurrent && <span className="source-tag local">当前会话使用中</span>}
                  {h.capabilities.supportsWriteWorker === false && (
                    <span className="source-tag"
                      title="受限预设只约束引擎自带的写入工具，不是沙箱：OMP 读取工作区外的文件不会请求确认。主对话与只读角色不受影响。">
                      暂不承担写入型 Worker
                    </span>
                  )}
                </div>
                {!isNative && (h.version || update || h.id === "zcode") && (
                  <div className="harness-version">
                    <code>{h.version ? `v${h.version.replace(/^v/i, "")}` : h.executablePath ? "版本未知" : "未检测到 CLI"}</code>
                    {update?.hasUpdate && <strong>→ {update.latestVersion}</strong>}
                    {update?.canUpgrade && (
                      <button type="button" className="btn btn-accent"
                        title={update.upgradeCommand ?? undefined}
                        disabled={checkingUpdates || installingId !== null || isProbing || isDeleting || isSaving}
                        onClick={() => void handleInstall(h.id, true)}>
                        {installingId === h.id ? "升级中…" : "一键升级"}
                      </button>
                    )}
                    {update?.status === "latest" && <span>已是最新</span>}
                    {update?.note && update.status !== "missing" && <span>{update.note}</span>}
                    {update?.hasUpdate && update.upgradeCommand && (
                      <button type="button" className="harness-update-cmd" title={update.upgradeCommand}
                        onClick={() => void handleCopyUpgrade(update.upgradeCommand!)}>复制命令</button>
                    )}
                  </div>
                )}
              </div>

              <div style={{ display: "flex", gap: 6, flexShrink: 0, alignItems: "center", flexWrap: "wrap" }}>
                {h.available && h.capabilities.canBeMaster && !isCurrent && (
                  <button
                    type="button"
                    className="btn btn-subtle"
                    style={{ fontSize: 11.5, padding: "4px 9px" }}
                    disabled={isStreaming || switchingHarness || isDeleting}
                    onClick={() => void switchSessionHarness(h.id)}
                  >
                    设为当前引擎
                  </button>
                )}
                {!h.executablePath && INSTALLABLE_HARNESS_IDS.has(h.id) && (
                  <button
                    type="button"
                    className="btn btn-accent"
                    style={{ fontSize: 11.5, padding: "4px 9px" }}
                    title={(h.id === "qoder" || h.id === "qoder-cn") ? "通过 npm 安装对应版本的 Qoder CLI，不会自动切换国际版或中国版" : undefined}
                    disabled={checkingUpdates || installingId !== null || isProbing || isDeleting}
                    onClick={() => void handleInstall(h.id)}
                  >
                    {installingId === h.id ? "安装中…" : h.id === "zcode" ? "安装 ACP 桥接" : "一键安装"}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-subtle"
                  style={{ fontSize: 11.5, padding: "4px 9px" }}
                  disabled={checkingUpdates || installingId !== null || isProbing || probingAll || isDeleting}
                  onClick={() => void probeHarness(h.id)}
                >
                  {isProbing ? "检测中…" : "重新检测"}
                </button>
                <button type="button" className="btn btn-subtle" aria-expanded={expanded}
                  aria-controls={`harness-details-${h.id}`}
                  onClick={() => setOpenCards(prev => ({ ...prev, [h.id]: !expanded }))}>
                  {expanded ? "收起" : "详情"}
                </button>
                {isCustomAcp && (
                  isConfirmingDelete ? (
                    <div className="acp-delete-confirm">
                      <button
                        type="button"
                        className="btn btn-danger"
                        style={{ fontSize: 11.5, padding: "4px 9px" }}
                        disabled={isDeleting}
                        onClick={() => void handleConfirmDelete(h.id)}
                      >
                        {isDeleting ? "删除中…" : "确认删除"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-subtle"
                        style={{ fontSize: 11.5, padding: "4px 9px" }}
                        disabled={isDeleting}
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-danger"
                      style={{ fontSize: 11.5, padding: "4px 9px" }}
                      disabled={isProbing || isSaving || isDeleting}
                      onClick={() => setConfirmDeleteId(h.id)}
                    >
                      删除引擎
                    </button>
                  )
                )}
              </div>
            </div>

            <div id={`harness-details-${h.id}`} className="harness-details" hidden={!expanded}>
              <div className="harness-path">
                <span className={`harness-badge tone-${meta.badgeTone}`}>{h.id}</span>
                {isNative ? (
                  <span>运行模式：CreaOne 内置 AgentLoop（支持全量办公导出、工作浏览器与文件快照）</span>
                ) : isAcpProtocol ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                    <span>
                      启动命令：
                      <code style={{ fontFamily: "var(--font-mono)" }}>
                        {h.command || "-"} {(h.args ?? []).join(" ")}
                      </code>
                    </span>
                    <span>
                      探测路径：
                      <code style={{ fontFamily: "var(--font-mono)" }}>
                        {h.executablePath || "未探测到可执行文件"}
                      </code>
                    </span>
                  </div>
                ) : (
                  <span>
                    探测路径：
                    <code style={{ fontFamily: "var(--font-mono)" }}>
                      {h.executablePath || "未探测到可执行文件"}
                    </code>
                  </span>
                )}
              </div>
              {/* 未就绪、未认证或写入未受审批约束时的原因提示 */}
              {h.reason && (
                <div className={`harness-reason-banner ${statusTone}`}>
                  <span>{!h.available ? "✕" : "⚠"} {h.reason}</span>
                </div>
              )}

              {/* 能力矩阵标签 */}
              <div className="harness-caps-row">
                <span
                  className={`harness-cap-pill ${
                    h.capabilities.canBeMaster && h.capabilities.canInjectMcp ? "on master-orch" : ""
                  }`}
                >
                  {h.capabilities.canBeMaster && h.capabilities.canInjectMcp
                    ? "✓ 支持 Master 编排（MCP 注入）"
                    : "✕ 暂不支持 Master 编排"}
                </span>
                <span className={`harness-cap-pill ${h.capabilities.supportsResume ? "on" : ""}`}>
                  {h.capabilities.supportsResume ? "✓" : "✕"} 会话续接
                </span>
                <span className={`harness-cap-pill ${h.capabilities.supportsApprovals ? "on" : ""}`}>
                  {h.capabilities.supportsApprovals ? "✓" : "✕"} 审批穿透
                </span>
                <span className={`harness-cap-pill ${h.capabilities.supportsStreaming ? "on" : ""}`}>
                  {h.capabilities.supportsStreaming ? "✓" : "✕"} 实时流式
                </span>
                <span className={`harness-cap-pill ${h.capabilities.canInjectMcp ? "on" : ""}`}>
                  {h.capabilities.canInjectMcp ? "✓" : "✕"} MCP 注入
                </span>
                <span className={`harness-cap-pill ${h.capabilities.supportsOfficeAndBrowser ? "on" : ""}`}>
                  {h.capabilities.supportsOfficeAndBrowser ? "✓ CreaOne 办公与工作浏览器" : "未接入办公与工作浏览器工具"}
                </span>
              </div>

              {h.id === "pi" && (
                <p className="form-hint">使用 Pi 的 RPC 模式。可选择 CreaOne 共享模型，或先在终端运行 pi 登录。原生模型填写 provider/model，工具调用由 CreaOne 审批。</p>
              )}

              {/* 外部引擎配置表单 */}
              {!isNative && (
                <div className="harness-form-grid">
                  {isCustomAcp && (
                    <>
                      <div className="form-group">
                        <label className="form-label">引擎显示名称</label>
                        <input
                          type="text"
                          className="form-input"
                          value={draft.name}
                          onChange={(e) => handleDraftFieldChange(h.id, "name", e.target.value)}
                          placeholder="例如 Gemini CLI (ACP)"
                        />
                      </div>

                      <div className="form-group">
                        <label className="form-label">启动命令</label>
                        <input
                          type="text"
                          className="form-input"
                          value={draft.command}
                          onChange={(e) => handleDraftFieldChange(h.id, "command", e.target.value)}
                          placeholder="例如 gemini 或 opencode"
                        />
                      </div>

                      <div className="form-group" style={{ gridColumn: "1 / -1" }}>
                        <label className="form-label">启动参数（空格或逐行拆分）</label>
                        <textarea
                          className="form-textarea acp-args-textarea"
                          rows={2}
                          value={draft.argsText}
                          onChange={(e) => handleDraftFieldChange(h.id, "argsText", e.target.value)}
                          placeholder="例如 --experimental-acp"
                        />
                      </div>
                    </>
                  )}

                  <div className="form-group">
                    <label className="form-label">自定义可执行路径（留空则自动从 PATH / 命令探测）</label>
                    <input
                      type="text"
                      className="form-input"
                      value={draft.executablePath}
                      onChange={(e) => handleDraftFieldChange(h.id, "executablePath", e.target.value)}
                      placeholder={
                        h.id === "pi" ? "例如 /usr/local/bin/pi 或 pi.cmd" :
                        h.id === "omp"
                          ? "例如 C:\\Users\\...\\omp\\omp.exe，或填写 omp 可执行文件绝对路径" :
                        h.id === "claude-code"
                          ? "例如 C:\\Users\\...\\npm\\claude.cmd 或 claude"
                          : h.id === "codex"
                            ? "例如 C:\\Users\\...\\npm\\codex.cmd 或 codex"
                            : h.id === "deepseek-harness"
                              ? "例如 C:\\Users\\...\\npm\\dsh.cmd 或 dsh"
                              : h.id === "opencode"
                                ? "例如 C:\\Users\\...\\npm\\opencode.cmd 或 opencode"
                                : h.id === "antigravity"
                                  ? "例如 C:\\Users\\...\\agy\\bin\\agy.EXE 或 agy"
                                  : h.id === "qoder"
                                    ? "例如 C:\\Users\\...\\npm\\qoder.cmd 或 qoder"
                                    : h.id === "qoder-cn"
                                      ? "例如 C:\\Users\\...\\npm\\qodercn.cmd 或 qodercn"
                                    : "可选：覆盖默认探测到的可执行文件绝对路径"
                      }
                    />
                  </div>

                  <div className="form-group">
                    <label className="form-label">默认模型</label>
                    {h.models.length > 0 ? (
                      <select
                        className="form-select"
                        value={draft.defaultModel}
                        onChange={(e) => handleDraftFieldChange(h.id, "defaultModel", e.target.value)}
                      >
                        <option value="">跟随 CLI 默认配置</option>
                        {h.models.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label || m.id}
                            {typeof m.contextWindow === "number" && m.contextWindow > 0
                              ? ` (${formatContextWindowTag(m.contextWindow)})`
                              : ""}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        type="text"
                        className="form-input"
                        value={draft.defaultModel}
                        onChange={(e) => handleDraftFieldChange(h.id, "defaultModel", e.target.value)}
                        placeholder="留空则使用 CLI 默认模型"
                      />
                    )}
                  </div>

                  {isCustomAcp && (
                    <div className="form-group" style={{ gridColumn: "1 / -1" }}>
                      <label className="form-label">环境变量（密钥加密存储，仅脱敏展示已配置键名）</label>
                      <div className="acp-env-keys-bar">
                        {(h.envKeys ?? []).length > 0 ? (
                          (h.envKeys ?? []).map((envKey) => {
                            const markedRemove = draft.removedEnvKeys.includes(envKey);
                            return (
                              <span
                                key={envKey}
                                className={`acp-env-key-chip ${markedRemove ? "marked-remove" : ""}`}
                              >
                                <code>{envKey}=••••••</code>
                                <button
                                  type="button"
                                  className="acp-env-key-remove"
                                  title={markedRemove ? "撤销移除" : "保存时删除该环境变量"}
                                  onClick={() => handleToggleRemoveEnvKey(h.id, envKey)}
                                >
                                  {markedRemove ? "撤销" : "✕"}
                                </button>
                              </span>
                            );
                          })
                        ) : (
                          <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                            暂未配置自定义环境变量
                          </span>
                        )}
                      </div>
                      <textarea
                        className="form-textarea acp-env-textarea"
                        rows={2}
                        value={draft.envText}
                        onChange={(e) => handleDraftFieldChange(h.id, "envText", e.target.value)}
                        placeholder="增量更新：每行一条 KEY=VALUE 新增或覆盖；留空值如 KEY= 表示删除该环境变量"
                      />
                      <div className="acp-env-hint">
                        🔒 出于安全规范，已保存的密钥值绝不回传明文；若无需修改可留空。
                      </div>
                    </div>
                  )}

                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gridColumn: "1 / -1"
                    }}
                  >
                    <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                      {h.checkedAt
                        ? `上次检测：${new Date(h.checkedAt).toLocaleString("zh-CN")}`
                        : "尚未完成实时检测"}
                    </span>
                    <button
                      type="button"
                      className="btn btn-accent"
                      style={{ padding: "5px 12px", fontSize: 12 }}
                      disabled={isSaving || isDeleting}
                      onClick={() => void handleSave(h)}
                    >
                      {isSaving ? "保存中…" : "💾 保存配置并重新探测"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        );
      })}
    </>
  );
};
