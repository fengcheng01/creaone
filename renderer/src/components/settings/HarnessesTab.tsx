import { focusAdjacentButton } from "../../utils/buttonNavigation";
/**
 * 设置中心「Agent 引擎」Tab
 * 展示 CreaOne 内置、Claude Code、Codex、Pi Agent、内置 ACP（DeepSeek Harness / OpenCode / Antigravity / Qoder）与自定义本地 ACP 引擎的探测状态、版本号、认证状态与能力标签，
 * 支持内置 ACP 预设一键填表、新增/编辑/环境变量脱敏与增量更新、重新探测及二次确认删除自定义引擎。
 */

import { EngineBrandIcon } from "../icons/ModelBrandIcon";
import { Select } from "../ui/Select";
import React, { useEffect, useMemo, useRef, useState } from "react";
import type { AcpHarnessPreset, FastshAccelerationStatus, HarnessId, HarnessInfo, HarnessUpgradeInfo } from "../../types/contract";
import { apiClient } from "../../api/client";
import {
  DEFAULT_ACP_PRESETS,
  formatHarnessArgsInput,
  harnessServerBaseline,
  summarizeHarnessProbe,
  syncHarnessDrafts,
  type HarnessDraftFields,
  type HarnessDraftState
} from "../../utils/harness";
import { formatContextWindowTag } from "../../utils/telemetry";
import { copyTextWithHost } from "../../utils/chatUi";
import { useWorkbench } from "../../stores/workbench";
import { AgentModelSharing, useAgentModelSharingState } from "./AgentModelSharing";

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

type HarnessDetailSection = "model" | "launch" | "diagnostics";
type HarnessStatusFilter = "all" | "ready" | "issue" | "missing" | "unauthenticated";

function normalizeHarnessVer(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^(?:omp\/|v)/iu, '');
  return cleaned || null;
}

function harnessStatus(h: HarnessInfo) {
  const bypassesApproval = h.probeStatus === "bypasses_approval" ||
    (h.available && h.authenticated && h.capabilities.writesBypassApproval === true);
  if (h.probeStatus === "path_invalid") {
    return { tone: "offline" as const, label: "路径失效", bypassesApproval: false };
  }
  if (h.probeStatus === "launch_failed") {
    return { tone: "offline" as const, label: "启动失败", bypassesApproval: false };
  }
  if (h.probeStatus === "handshake_failed") {
    return { tone: "offline" as const, label: "ACP 握手失败", bypassesApproval: false };
  }
  if (h.probeStatus === "not_installed") {
    return { tone: "offline" as const, label: h.id === "zcode" && h.version ? "未安装桥接" : "未安装", bypassesApproval: false };
  }
  const tone = !h.available ? "offline" : h.authenticated && !bypassesApproval ? "ready" : "unauth";
  const label = !h.available
    ? h.executablePath ? "连接异常" : h.id === "zcode" && h.version ? "未安装桥接" : "未安装"
    : bypassesApproval ? "写入未受审批约束"
      : h.probeStatus === "auth_or_model_failed" || !h.authenticated
        ? "未登录/未配置模型"
        : "已就绪";
  return { tone, label, bypassesApproval };
}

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
    openSettings,
    probeHarness,
    checkHarnessUpdates,
    installHarness,
    updateHarnessConfig,
    createAcpHarness,
    deleteAcpHarness,
    switchSessionHarness,
    pushToast,
    agentConfig,
    saveAgentConfig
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
  const [failedCopyCommand, setFailedCopyCommand] = useState<string | null>(null);
  const [selectedHarnessId, setSelectedHarnessId] = useState<HarnessId | null>(activeHarness ?? null);
  const [detailSection, setDetailSection] = useState<HarnessDetailSection>("model");
  const [harnessQuery, setHarnessQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<HarnessStatusFilter>("all");
  const [modelManagerOpen, setModelManagerOpen] = useState(false);
  const [modelRefreshToken, setModelRefreshToken] = useState(0);
  // 正在一键安装的引擎 id
  const [installingId, setInstallingId] = useState<HarnessId | null>(null);
  const agentModelSharingState = useAgentModelSharingState();

  // 新增自定义 ACP 引擎折叠表单状态
  const [addFormOpen, setAddFormOpen] = useState(false);
  const [creatingAcp, setCreatingAcp] = useState(false);
  const [newAcpForm, setNewAcpForm] = useState<NewAcpFormState>(() =>
    buildNewAcpFormFromPreset(DEFAULT_ACP_PRESETS[0])
  );

  // 删除二次确认与执行中状态
  const [confirmDeleteId, setConfirmDeleteId] = useState<HarnessId | null>(null);
  const [deletingId, setDeletingId] = useState<HarnessId | null>(null);
  const [fastshStatus, setFastshStatus] = useState<FastshAccelerationStatus | null>(null);
  const [savingFastsh, setSavingFastsh] = useState(false);

  const presetOptions = useMemo(
    () => (acpPresets.length > 0 ? acpPresets : DEFAULT_ACP_PRESETS),
    [acpPresets]
  );

  /** 打开设置页时自动拉取最新引擎状态与预设模板 */
  useEffect(() => {
    void Promise.all([refreshHarnesses(), refreshAcpPresets()]);
  }, [refreshHarnesses, refreshAcpPresets]);

  useEffect(() => {
    let timer: number | undefined;
    const refresh = () => {
      if (timer !== undefined) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        void apiClient.getFastshStatus().then(setFastshStatus).catch(() => undefined);
      }, 80);
    };
    refresh();
    const unsubscribe = apiClient.subscribeSessionStream(null, { onOpen: refresh, onMcpServersUpdated: refresh });
    return () => {
      window.clearTimeout(timer);
      unsubscribe();
    };
  }, []);

  const handleToggleFastsh = async (enabled: boolean) => {
    if (savingFastsh || enabled === (agentConfig.fastshAccelerationEnabled !== false)) return;
    setSavingFastsh(true);
    try {
      await saveAgentConfig({ fastshAccelerationEnabled: enabled });
      setFastshStatus(await apiClient.getFastshStatus());
    } catch {
      // 全局 toast 已展示保存失败；状态保持服务端下一次返回值。
    } finally {
      setSavingFastsh(false);
    }
  };

  useEffect(() => {
    if (!harnesses.length) return;
    if (selectedHarnessId && harnesses.some(item => item.id === selectedHarnessId)) return;
    setSelectedHarnessId(
      activeHarness && harnesses.some(item => item.id === activeHarness) ? activeHarness : harnesses[0].id
    );
  }, [activeHarness, harnesses, selectedHarnessId]);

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

  const handleProtocolChange = async (h: HarnessInfo, protocol: "auto" | "rpc" | "acp") => {
    if (savingId === h.id) return;
    setSavingId(h.id);
    try {
      await updateHarnessConfig(h.id, { protocol });
    } finally {
      setSavingId(null);
      setDetailSection("diagnostics");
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
    const copied = await copyTextWithHost(command);
    setFailedCopyCommand(copied ? null : command);
    if (copied) pushToast("已复制升级命令");
    else pushToast("复制失败，请手动复制升级命令", "error");
  };

  /** 检查所有外部引擎的版本更新（联网核对最新版本，仅提示不自动安装） */
  const handleExportDiagnostics = async () => {
    try {
      const report = await apiClient.getRuntimeDiagnostics();
      const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `creaone-runtime-diagnostics-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      pushToast("已导出脱敏诊断报告");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "导出诊断报告失败", "error");
    }
  };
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

  const selectedHarness = harnesses.find(item => item.id === selectedHarnessId) ?? null;
  const selectedStatus = selectedHarness ? harnessStatus(selectedHarness) : null;
  const matchUpdateForHarness = (h: HarnessInfo) => {
    const info = harnessUpdates[h.id];
    if (!info) return undefined;
    return normalizeHarnessVer(info.currentVersion) === normalizeHarnessVer(h.version) ? info : undefined;
  };
  const selectedUpdate = selectedHarness ? matchUpdateForHarness(selectedHarness) : undefined;
  const selectedDraft = selectedHarness
    ? drafts[selectedHarness.id] ?? {
        name: selectedHarness.name ?? "",
        command: selectedHarness.command ?? "",
        argsText: formatArgsInput(selectedHarness.args),
        executablePath: selectedHarness.configuredPath ?? "",
        defaultModel: selectedHarness.defaultModel ?? "",
        envText: "",
        removedEnvKeys: []
      }
    : null;
  const statusCounts: Record<HarnessStatusFilter, number> = {
    all: harnesses.length,
    ready: harnesses.filter(item => harnessStatus(item).tone === "ready").length,
    issue: harnesses.filter(item => {
      const status = harnessStatus(item);
      return !item.available || status.bypassesApproval;
    }).length,
    missing: harnesses.filter(item => !item.available && !item.executablePath).length,
    unauthenticated: harnesses.filter(item => item.available && !item.authenticated).length,
  };
  const filteredHarnesses = harnesses.filter(item => {
    const status = harnessStatus(item);
    const matchesQuery = !harnessQuery.trim() || [
      item.name, item.id, item.version ?? "", item.executablePath ?? ""
    ].some(value => value.toLocaleLowerCase().includes(harnessQuery.trim().toLocaleLowerCase()));
    if (!matchesQuery) return false;
    if (statusFilter === "ready") return status.tone === "ready";
    if (statusFilter === "issue") return !item.available || status.bypassesApproval;
    if (statusFilter === "missing") return !item.available && !item.executablePath;
    if (statusFilter === "unauthenticated") return item.available && !item.authenticated;
    return true;
  });

  return (
    <>
      <section className="ext-card harness-manager-head" data-setting-id="agent-engines">
        <div className="ext-top harness-toolbar">
          <div>
            <strong>Agent 引擎</strong>
            <div className="harness-manager-subtitle">
              左侧选择只用于查看和配置，不会切换当前会话使用的 Agent。
            </div>
          </div>
          <div className="harness-toolbar-actions">
            <button
              type="button"
              className="btn btn-subtle"
              disabled={checkingUpdates || installingId !== null || probingAll || probingHarnessId !== null}
              onClick={() => void handleProbeAll()}
            >
              {probingAll ? "检测中…" : "检测全部"}
            </button>
            <button
              type="button"
              className="btn btn-subtle"
              disabled={checkingUpdates || installingId !== null || probingAll || !!probingHarnessId}
              onClick={() => void handleCheckUpdates()}
            >
              {checkingUpdates ? "检查中…" : "检查更新"}
            </button>
            <button
              type="button"
              className={`btn ${addFormOpen ? "btn-subtle" : "btn-accent"}`}
              onClick={handleToggleAddForm}
            >
              {addFormOpen ? "收起添加表单" : "添加 ACP"}
            </button>
            <button
              type="button"
              className="btn btn-subtle"
              onClick={() => void handleExportDiagnostics()}
            >
              导出诊断报告
            </button>
            <button
              type="button"
              className="btn btn-subtle"
              onClick={() => setModelManagerOpen(true)}
            >
              管理模型连接
            </button>
          </div>
        </div>
        {probeSummary && (
          <div className={`harness-probe-summary ${probeSummary.issues.length > 0 ? "has-issues" : ""}`} role="status">
            <div className="harness-probe-summary-head">
              <strong>检测结果</strong>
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
      </section>

      {fastshStatus?.supported && (
        <section className="ext-card" aria-label="Windows fastsh 终端加速">
          <div className="ext-top">
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <strong>优先使用 fastsh 加速终端</strong>
              <span className={`source-tag ${fastshStatus.state === "available" ? "builtin" : ""}`}>
                {fastshStatus.state === "available" ? "可用"
                  : fastshStatus.state === "disabled" ? "已关闭"
                    : fastshStatus.state === "error" ? "连接异常"
                      : fastshStatus.state === "unconfigured" ? "未启用" : "不可用"}
              </span>
            </div>
            <span className="source-tag">{savingFastsh ? "保存中…" : "仅 Windows"}</span>
          </div>
          <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-secondary)", lineHeight: 1.55 }}>
            复用已在 CreaOne 中配置并连接的 fastsh MCP，不安装程序、不修改外部 Agent 全局配置，也不会重复启动服务。
            只有工具定义通过官方协议校验、当前权限和工作目录范围可验证时才用于兼容的只读查询；PowerShell 专用命令和写入命令继续走原生终端。
          </div>
          <div style={{ fontSize: "var(--ui-font-detail)", color: "var(--text-secondary)", marginTop: 7 }}>
            {fastshStatus.state === "available" && fastshStatus.serverName
              ? `已验证服务「${fastshStatus.serverName}」的 run / run_batch / session 定义。`
              : fastshStatus.reason}
            {fastshStatus.state === "available" ? " 不会宣称固定加速倍数，耗时以实际调用记录为准。" : ""}
          </div>
          <label className="about-checkbox-row" style={{ marginTop: 10 }}>
            <input
              type="checkbox"
              checked={fastshStatus.state === "unconfigured" ? false : agentConfig.fastshAccelerationEnabled !== false}
              disabled={savingFastsh || fastshStatus.state === "unconfigured"}
              onChange={(event) => void handleToggleFastsh(event.target.checked)}
              style={{ accentColor: "var(--accent)" }}
            />
            <span>内置 Agent 与共享 MCP 的第三方 Agent 优先使用 fastsh</span>
          </label>
        </section>
      )}

      {/* 折叠/展开：添加自定义本地 ACP 引擎表单区 */}
      {addFormOpen && (
        <form className="ext-card acp-create-card anim-in" onSubmit={(e) => void handleCreateAcp(e)}>
          <div className="ext-top">
            <div>
              <strong style={{ fontSize: "var(--ui-font-size)" }}>接入自定义本地 ACP 引擎（JSON-RPC 2.0 over stdio）</strong>
              <div style={{ fontSize: "var(--ui-font-detail)", color: "var(--text-secondary)", marginTop: 2 }}>
                选择内置快捷预设或手动填写任意兼容 Agent Client Protocol 的本地命令行工具。
              </div>
            </div>
            <button
              type="button"
              className="btn btn-subtle"
              style={{ fontSize: "var(--ui-font-detail)", padding: "4px 9px" }}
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
      <div className="harness-workspace">
        <aside className="harness-sidebar" aria-label="Agent 引擎列表">
          <div className="harness-sidebar-filters">
            <input
              className="harness-search"
              type="search"
              aria-label="搜索 Agent 引擎"
              value={harnessQuery}
              placeholder="名称、版本或路径"
              onChange={event => setHarnessQuery(event.target.value)}
            />
            <Select
              className="form-select harness-status-filter"
              aria-label="按状态筛选 Agent 引擎"
              value={statusFilter}
              onChange={event => setStatusFilter(event.target.value as HarnessStatusFilter)}
            >
              <Select.Option value="all">全部状态 · {statusCounts.all}</Select.Option>
              <Select.Option value="ready">已就绪 · {statusCounts.ready}</Select.Option>
              <Select.Option value="issue">异常 · {statusCounts.issue}</Select.Option>
              <Select.Option value="missing">未安装 · {statusCounts.missing}</Select.Option>
              <Select.Option value="unauthenticated">未认证 · {statusCounts.unauthenticated}</Select.Option>
            </Select>
          </div>
          <div className="harness-list" role="listbox" aria-label="Agent 引擎"
            onKeyDown={event => focusAdjacentButton(event, "vertical")}>
            {filteredHarnesses.map(item => {
              const status = harnessStatus(item);
              const current = activeHarness === item.id;
              const update = matchUpdateForHarness(item);
              const selected = selectedHarnessId === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={selected} tabIndex={selected ? 0 : -1}
                  className={`harness-list-item ${selected ? "is-selected" : ""}`}
                  onClick={() => setSelectedHarnessId(item.id)}
                >
                  <span className={`harness-dot ${status.tone}`} aria-hidden="true" />
                  <EngineBrandIcon harnessId={item.id} size={16} />
                  <span className="harness-list-copy">
                    <span className="harness-list-title">
                      <strong>{item.name}</strong>
                      {current && <span className="source-tag local">当前会话</span>}
                      {update?.hasUpdate && (
                        <span className="harness-update-mark">{update.repairRequired ? "需修复" : "可更新"}</span>
                      )}
                    </span>
                    <span className="harness-list-meta">
                      <code>{item.id === "creaone-native" ? "内置" : item.version ? `v${item.version.replace(/^v/iu, "")}` : item.executablePath ? "版本未知" : "未检测到"}</code>
                      <span className={`harness-list-status tone-${status.tone}`}>{status.label}</span>
                    </span>
                  </span>
                </button>
              );
            })}
            {!filteredHarnesses.length && <div className="harness-list-empty">没有符合筛选条件的引擎</div>}
          </div>
        </aside>

        <section className="harness-detail-pane" aria-label="选中引擎详情">
          {selectedHarness && selectedDraft && selectedStatus ? (
            <>
              <header className="harness-detail-header">
                <div className="harness-detail-identity">
                  <span className={`harness-dot ${selectedStatus.tone}`} aria-hidden="true" />
                  <div>
                    <div className="harness-detail-title">
                      <h3>{selectedHarness.name}</h3>
                      {selectedHarness.id !== "omp" && (selectedHarness.kind === "acp" || selectedHarness.id.startsWith("acp-")) && (
                        <span className="harness-badge tone-acp">ACP</span>
                      )}
                      <span className={`harness-status-pill ${selectedStatus.tone}`}>{selectedStatus.label}</span>
                    </div>
                    <div className="harness-detail-version">
                      <code>{selectedHarness.id === "creaone-native" ? "CreaOne 内置 AgentLoop" :
                        selectedHarness.version ? `v${selectedHarness.version.replace(/^(?:omp\/|v)/iu, "")}` : "版本未知"}</code>
                      {selectedUpdate?.hasUpdate && <strong>→ v{String(selectedUpdate.latestVersion ?? "").replace(/^v/iu, "")}</strong>}
                      {selectedUpdate?.status === "latest" && <span>已是最新</span>}
                      {selectedUpdate?.status === "unknown" && (
                        <span className="harness-version-unknown" title={selectedUpdate.note || "未能获取远端最新版本"}>
                          远端版本未知
                        </span>
                      )}
                    </div>
                  </div>
                </div>
                <div className="harness-detail-actions">
                  {selectedHarness.available && selectedHarness.capabilities.canBeMaster && activeHarness !== selectedHarness.id && (
                    <button
                      type="button"
                      className="btn btn-subtle"
                      disabled={isStreaming || switchingHarness || deletingId === selectedHarness.id}
                      onClick={() => void switchSessionHarness(selectedHarness.id)}
                    >
                      设为当前引擎
                    </button>
                  )}
                  {!selectedHarness.executablePath && INSTALLABLE_HARNESS_IDS.has(selectedHarness.id) && (
                    <button
                      type="button"
                      className="btn btn-accent"
                      disabled={checkingUpdates || installingId !== null || probingHarnessId === selectedHarness.id || deletingId === selectedHarness.id}
                      onClick={() => void handleInstall(selectedHarness.id)}
                    >
                      {installingId === selectedHarness.id ? "安装中…" :
                        selectedHarness.id === "zcode" ? "安装 ACP 桥接" : "一键安装"}
                    </button>
                  )}
                  {selectedUpdate?.canUpgrade && (
                    <button
                      type="button"
                      className="btn btn-accent"
                      title={selectedUpdate.upgradeCommand ?? undefined}
                      disabled={checkingUpdates || installingId !== null || probingHarnessId === selectedHarness.id || deletingId === selectedHarness.id || savingId === selectedHarness.id}
                      onClick={() => void handleInstall(selectedHarness.id, true)}
                    >
                      {installingId === selectedHarness.id
                        ? (selectedUpdate.repairRequired ? "修复中…" : "升级中…")
                        : (selectedUpdate.repairRequired ? "一键修复" : "一键升级")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-subtle"
                    disabled={checkingUpdates || installingId !== null || probingAll || probingHarnessId === selectedHarness.id}
                    onClick={() => void probeHarness(selectedHarness.id)}
                  >
                    {probingHarnessId === selectedHarness.id ? "检测中…" : "重新检测"}
                  </button>
                  {selectedUpdate?.upgradeCommand && (
                    <button
                      type="button"
                      className="btn btn-subtle"
                      title={selectedUpdate.upgradeCommand}
                      onClick={() => void handleCopyUpgrade(selectedUpdate.upgradeCommand!)}
                    >
                      复制命令
                    </button>
                  )}
                  {selectedHarness.id.startsWith("acp-") && (
                    confirmDeleteId === selectedHarness.id ? (
                      <span className="acp-delete-confirm">
                        <button
                          type="button"
                          className="btn btn-danger"
                          disabled={deletingId === selectedHarness.id}
                          onClick={() => void handleConfirmDelete(selectedHarness.id)}
                        >
                          {deletingId === selectedHarness.id ? "删除中…" : "确认删除"}
                        </button>
                        <button type="button" className="btn btn-subtle" onClick={() => setConfirmDeleteId(null)}>取消</button>
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-danger"
                        disabled={probingHarnessId === selectedHarness.id || savingId === selectedHarness.id || deletingId === selectedHarness.id}
                        onClick={() => setConfirmDeleteId(selectedHarness.id)}
                      >
                        删除
                      </button>
                    )
                  )}
                </div>
              </header>

              {failedCopyCommand && failedCopyCommand === selectedUpdate?.upgradeCommand && (
                <div className="harness-reason-banner" role="status">
                  <label>复制失败，请手动复制
                    <input type="text" readOnly value={failedCopyCommand} aria-label="升级命令"
                      style={{ width: "100%", marginTop: 4, userSelect: "text" }}
                      onFocus={event => event.currentTarget.select()} />
                  </label>
                </div>
              )}

              {selectedHarness.reason && (
                <div className={`harness-reason-banner ${selectedStatus.tone}`}>
                  <span>{!selectedHarness.available ? "✕" : "⚠"} {selectedHarness.reason}</span>
                </div>
              )}

              {selectedHarness.compatibilityNotice && (
                <div className="harness-reason-banner" role="status">
                  <span>ℹ {selectedHarness.compatibilityNotice}</span>
                </div>
              )}

              <div className="harness-detail-tabs" onKeyDown={focusAdjacentButton} role="tablist" aria-label="引擎配置区域">
                <button type="button" role="tab" aria-selected={detailSection === "model"} tabIndex={detailSection === "model" ? 0 : -1}
                  onClick={() => setDetailSection("model")}>模型配置</button>
                <button type="button" role="tab" aria-selected={detailSection === "launch"} tabIndex={detailSection === "launch" ? 0 : -1}
                  onClick={() => setDetailSection("launch")}>启动配置</button>
                <button type="button" role="tab" aria-selected={detailSection === "diagnostics"} tabIndex={detailSection === "diagnostics" ? 0 : -1}
                  onClick={() => setDetailSection("diagnostics")}>能力与诊断</button>
              </div>

              <div className="harness-detail-content">
                {detailSection === "model" && (
                  <>
                    {selectedHarness.id === "creaone-native" ? (
                      <div className="harness-section-card harness-native-model-card">
                        <div>
                          <strong>CreaOne 原生模型</strong>
                          <p>使用设置中心「模型服务」中的供应商与默认模型，不需要为内置 Agent 单独配置兼容连接。</p>
                        </div>
                        <button type="button" className="btn btn-subtle" onClick={() => openSettings("models")}>管理模型服务</button>
                      </div>
                    ) : (
                      <>
                        <div className="harness-section-card">
                          <div className="harness-section-heading">
                            <div>
                              <strong>默认模型</strong>
                              <span>仅作用于这个引擎；保存失败时当前草稿会保留。</span>
                            </div>
                          </div>
                          <div className="harness-single-field">
                            <label className="form-group">
                              <span className="form-label">CLI 默认模型</span>
                              {selectedHarness.models.length > 0 ? (
                                <Select
                                  className="form-select"
                                  value={selectedDraft.defaultModel}
                                  onChange={(event) => handleDraftFieldChange(selectedHarness.id, "defaultModel", event.target.value)}
                                >
                                  <Select.Option value="">跟随 CLI 默认配置</Select.Option>
                                  {selectedHarness.models.map((model) => (
                                    <Select.Option key={model.id} value={model.id}>
                                      {model.label || model.id}
                                      {typeof model.contextWindow === "number" && model.contextWindow > 0
                                        ? ` (${formatContextWindowTag(model.contextWindow)})`
                                        : ""}
                                    </Select.Option>
                                  ))}
                                </Select>
                              ) : (
                                <input
                                  type="text"
                                  className="form-input"
                                  value={selectedDraft.defaultModel}
                                  onChange={(event) => handleDraftFieldChange(selectedHarness.id, "defaultModel", event.target.value)}
                                  placeholder="留空则使用 CLI 默认模型"
                                />
                              )}
                            </label>
                            <button
                              type="button"
                              className="btn btn-accent"
                              disabled={savingId === selectedHarness.id}
                              onClick={() => void handleSave(selectedHarness)}
                            >
                              {savingId === selectedHarness.id ? "保存中…" : "保存模型配置"}
                            </button>
                          </div>
                        </div>
                      </>
                    )}
                    <AgentModelSharing
                      harnessId={selectedHarness.id}
                      refreshToken={modelRefreshToken}
                      hidden={selectedHarness.id === "creaone-native"}
                      state={agentModelSharingState}
                    />
                  </>
                )}

                {detailSection === "launch" && (
                  <div className="harness-section-card">
                    {selectedHarness.id === "creaone-native" ? (
                      <div className="harness-native-launch">
                        <strong>内置运行环境</strong>
                        <p>CreaOne AgentLoop 随应用启动，使用工作区权限、Worker 隔离和内置工具策略，无需配置外部命令。</p>
                      </div>
                    ) : (
                      <>
                        <div className="harness-section-heading">
                          <div>
                            <strong>启动配置</strong>
                            <span>手动路径优先且不会静默回退；留空时按 PATH 中健康入口校验启动。</span>
                          </div>
                        </div>
                        <div className="harness-form-grid">
                          {selectedHarness.id.startsWith("acp-") && (
                            <>
                              <div className="form-group">
                                <label className="form-label">引擎显示名称</label>
                                <input
                                  type="text"
                                  className="form-input"
                                  value={selectedDraft.name}
                                  onChange={(event) => handleDraftFieldChange(selectedHarness.id, "name", event.target.value)}
                                  placeholder="例如 Gemini CLI (ACP)"
                                />
                              </div>
                              <div className="form-group">
                                <label className="form-label">启动命令</label>
                                <input
                                  type="text"
                                  className="form-input"
                                  value={selectedDraft.command}
                                  onChange={(event) => handleDraftFieldChange(selectedHarness.id, "command", event.target.value)}
                                  placeholder="例如 gemini 或 opencode"
                                />
                              </div>
                              <div className="form-group" style={{ gridColumn: "1 / -1" }}>
                                <label className="form-label">启动参数（空格或逐行拆分）</label>
                                <textarea
                                  className="form-textarea acp-args-textarea"
                                  rows={2}
                                  value={selectedDraft.argsText}
                                  onChange={(event) => handleDraftFieldChange(selectedHarness.id, "argsText", event.target.value)}
                                  placeholder="例如 --experimental-acp"
                                />
                              </div>
                            </>
                          )}
                          <div className="form-group" style={{ gridColumn: "1 / -1" }}>
                            <label className="form-label">手动可执行路径（留空自动检测）</label>
                            <input
                              type="text"
                              className="form-input"
                              value={selectedDraft.executablePath}
                              onChange={(event) => handleDraftFieldChange(selectedHarness.id, "executablePath", event.target.value)}
                              placeholder="例如 /usr/local/bin/claude 或 C:\\Users\\...\\npm\\codex.cmd"
                            />
                          </div>
                          {selectedHarness.id.startsWith("acp-") && (
                            <div className="form-group" style={{ gridColumn: "1 / -1" }}>
                              <label className="form-label">环境变量（加密保存，仅展示脱敏键名）</label>
                              <div className="acp-env-keys-bar">
                                {(selectedHarness.envKeys ?? []).length > 0 ? (
                                  (selectedHarness.envKeys ?? []).map((envKey) => {
                                    const markedRemove = selectedDraft.removedEnvKeys.includes(envKey);
                                    return (
                                      <span key={envKey} className={`acp-env-key-chip ${markedRemove ? "marked-remove" : ""}`}>
                                        <code>{envKey}=••••••</code>
                                        <button
                                          type="button"
                                          className="acp-env-key-remove"
                                          title={markedRemove ? "撤销移除" : "保存时删除该环境变量"}
                                          onClick={() => handleToggleRemoveEnvKey(selectedHarness.id, envKey)}
                                        >
                                          {markedRemove ? "撤销" : "✕"}
                                        </button>
                                      </span>
                                    );
                                  })
                                ) : (
                                  <span className="harness-muted-copy">暂未配置自定义环境变量</span>
                                )}
                              </div>
                              <textarea
                                className="form-textarea acp-env-textarea"
                                rows={3}
                                value={selectedDraft.envText}
                                onChange={(event) => handleDraftFieldChange(selectedHarness.id, "envText", event.target.value)}
                                placeholder="增量更新：每行一条 KEY=VALUE 新增或覆盖；KEY= 表示删除"
                              />
                              <div className="acp-env-hint">🔒 已保存的密钥值不会回传明文；未修改时可留空。</div>
                            </div>
                          )}
                          <div className="harness-save-row" style={{ gridColumn: "1 / -1" }}>
                            <span>{selectedHarness.checkedAt ? `上次检测：${new Date(selectedHarness.checkedAt).toLocaleString("zh-CN")}` : "尚未完成实时检测"}</span>
                            <button
                              type="button"
                              className="btn btn-accent"
                              disabled={savingId === selectedHarness.id || deletingId === selectedHarness.id}
                              onClick={() => void handleSave(selectedHarness)}
                            >
                              {savingId === selectedHarness.id ? "保存中…" : "保存配置并重新探测"}
                            </button>
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                )}

                {detailSection === "diagnostics" && (
                  <div className="harness-diagnostics-grid">
                    <section className="harness-section-card">
                      <div className="harness-section-heading">
                        <div>
                          <strong>入口与诊断</strong>
                          <span>{selectedHarness.checkedAt ? `检测于 ${new Date(selectedHarness.checkedAt).toLocaleString("zh-CN")}` : "尚未检测"}</span>
                        </div>
                      </div>
                      <dl className="harness-diagnostic-list">
                        <div><dt>标识</dt><dd><code>{selectedHarness.id}</code></dd></div>
                        <div><dt>真实版本</dt><dd><code>{selectedHarness.version ?? "未知"}</code></dd></div>
                        <div><dt>实际入口</dt><dd><code>{selectedHarness.executablePath || "未检测到可执行文件"}</code></dd></div>
                        <div><dt>手动路径</dt><dd><code>{selectedHarness.configuredPath || "未指定（自动检测）"}</code></dd></div>
                        {selectedHarness.protocol && (
                          <div>
                            <dt>通信协议</dt>
                            <dd>
                              <code>{selectedHarness.protocol === "omp-rpc" ? "原生 RPC" : "ACP"}</code>
                              {typeof selectedHarness.protocolVersion === "number" ? <code> v{selectedHarness.protocolVersion}</code> : null}
                            </dd>
                          </div>
                        )}
                        {selectedHarness.id.startsWith("acp-") && (
                          <div><dt>启动命令</dt><dd><code>{selectedHarness.command || "-"} {(selectedHarness.args ?? []).join(" ")}</code></dd></div>
                        )}
                        {selectedHarness.id !== "creaone-native" && (
                          <div><dt>共享模型来源</dt><dd><code>{selectedHarness.sharedConnectionId || "使用 Agent 自身配置"}</code></dd></div>
                        )}
                      </dl>
                      {selectedUpdate?.note && <p className="harness-diagnostic-note">{selectedUpdate.note}</p>}
                      {selectedUpdate?.channel && selectedUpdate.channel !== "unknown" && (
                        <p className="harness-diagnostic-note">安装渠道：<code>{selectedUpdate.channel}</code></p>
                      )}
                      {selectedUpdate?.conflictPaths && selectedUpdate.conflictPaths.length > 0 && (
                        <p className="harness-diagnostic-note">
                          检测到其他同名安装（当前使用上方实际入口）：{selectedUpdate.conflictPaths.join("、")}
                        </p>
                      )}
                    </section>
                    <section className="harness-section-card">
                      <div className="harness-section-heading">
                        <div>
                          <strong>能力与约束</strong>
                          <span>按实际探测结果展示</span>
                        </div>
                      </div>
                      <div className="harness-caps-row">
                        <span className={`harness-cap-pill ${selectedHarness.capabilities.canBeMaster && selectedHarness.capabilities.canInjectMcp ? "on master-orch" : ""}`}>
                          {selectedHarness.capabilities.canBeMaster && selectedHarness.capabilities.canInjectMcp ? "✓ 支持 Master 编排（MCP 注入）" : "✕ 暂不支持 Master 编排"}
                        </span>
                        <span className={`harness-cap-pill ${selectedHarness.capabilities.supportsResume ? "on" : ""}`}>{selectedHarness.capabilities.supportsResume ? "✓" : "✕"} 会话续接</span>
                        <span className={`harness-cap-pill ${selectedHarness.capabilities.supportsApprovals ? "on" : ""}`}>{selectedHarness.capabilities.supportsApprovals ? "✓" : "✕"} 审批穿透</span>
                        <span className={`harness-cap-pill ${selectedHarness.capabilities.supportsStreaming ? "on" : ""}`}>{selectedHarness.capabilities.supportsStreaming ? "✓" : "✕"} 实时流式</span>
                        <span className={`harness-cap-pill ${selectedHarness.capabilities.canInjectMcp ? "on" : ""}`}>{selectedHarness.capabilities.canInjectMcp ? "✓" : "✕"} MCP 注入</span>
                        <span className={`harness-cap-pill ${selectedHarness.capabilities.supportsOfficeAndBrowser ? "on" : ""}`}>{selectedHarness.capabilities.supportsOfficeAndBrowser ? "✓ 办公与工作浏览器" : "未接入办公与工作浏览器"}</span>
                        {selectedHarness.capabilities.supportsWriteWorker === false && (
                          <span className="harness-cap-pill">暂不承担写入型 Worker</span>
                        )}
                      </div>
                      {selectedHarness.id === "pi" && (
                        <p className="harness-diagnostic-note">Pi 使用 RPC 模式；可先运行 pi 登录，或选择 CreaOne 共享模型。工具调用由 CreaOne 审批。</p>
                      )}
                      {selectedHarness.id === "omp" && (
                        <>
                          <p className="harness-diagnostic-note">
                            Oh My Pi 通过同一个引擎入口连接。原生 RPC 支持流式回复、用量统计与宿主工具；若原生 RPC 不可用，会在确认任务开始前回退到 ACP。
                          </p>
                          <div className="harness-single-field">
                            <label className="form-group">
                              <span className="form-label">高级：通信协议</span>
                              <Select
                                className="form-select"
                                value={selectedHarness.protocolPreference ?? "auto"}
                                disabled={savingId === selectedHarness.id || probingHarnessId === selectedHarness.id}
                                onChange={(event) => void handleProtocolChange(selectedHarness, event.target.value as "auto" | "rpc" | "acp")}
                              >
                                <Select.Option value="auto">自动（优先原生 RPC，失败时回退 ACP）</Select.Option>
                                <Select.Option value="rpc">仅原生 RPC（不自动回退）</Select.Option>
                                <Select.Option value="acp">兼容模式（ACP）</Select.Option>
                              </Select>
                              <div className="acp-env-hint">
                                仅在排查兼容问题时修改；保存后会重新探测。不会自动切换模型或重跑已开始的任务。
                              </div>
                            </label>
                          </div>
                        </>
                      )}
                      {selectedHarness.id === "deepseek-harness" && (
                        <p className="harness-diagnostic-note">共享模式使用隔离 DSH_HOME，不复用原生凭据目录，原生 ACP 插件不会自动继承。</p>
                      )}
                    </section>
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="harness-detail-empty">请选择一个 Agent 引擎查看配置与诊断</div>
          )}
        </section>
      </div>

      {modelManagerOpen && (
        <div
          className="harness-model-dialog-backdrop"
          onMouseDown={(event) => {
            if (event.target !== event.currentTarget) return;
            setModelManagerOpen(false);
            setModelRefreshToken(value => value + 1);
          }}
        >
          <div className="harness-model-dialog" role="dialog" aria-modal="true" aria-label="管理 Agent 模型连接">
            <header>
              <div>
                <strong>模型连接管理</strong>
                <span>管理自动接入状态、旧版兼容连接；每个引擎的默认模型在对应详情中选择。</span>
              </div>
              <button
                type="button"
                className="btn btn-subtle"
                onClick={() => {
                  setModelManagerOpen(false);
                  setModelRefreshToken(value => value + 1);
                }}
              >关闭</button>
            </header>
            <AgentModelSharing connectionsOnly />
          </div>
        </div>
      )}
    </>
  );
};
