/**
 * 中间主对话交互区组件
 * 包含 4 大场景切换、Prompt Cache 提示条、流式消息与思考渲染、工具轨迹折叠卡、
 * L2/L3 风险审批卡、会话压缩摘要卡、/ 斜杠命令面板、右下角模型选择器与底部 Harness 遥测栏
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  resolveSceneMeta,
  type ApprovalCardItem,
  type ChatEntry,
  type ExtensionSkill,
  type SceneConfig,
  type SceneType
} from "../types/contract";
import { MarkdownRenderer } from "./MarkdownRenderer";
import {
  FORCE_CONFIRM_GUARDRAILS,
  HARD_DENY_GUARDRAILS,
  PERMISSION_MODE_OPTIONS,
  canAllowSessionForApproval,
  resolvePermissionModeMeta
} from "../utils/permissions";
import { filterEnabledChatSkills } from "../utils/skills";
import {
  formatCompactTokens,
  formatContextWindowTag,
  formatTokensPerSec,
  resolveModelOptionMeta,
  type ModelOptionMeta
} from "../utils/telemetry";
import { useWorkbench } from "../stores/workbench";

type SlashCommandId = "/compact" | "/skill" | "/new" | "/model" | "/mcp" | "/settings";

interface SlashCommandItem {
  id: SlashCommandId;
  title: string;
  desc: string;
  badge: string;
  keywords: string[];
}

const SLASH_COMMANDS: SlashCommandItem[] = [
  {
    id: "/compact",
    title: "压缩上下文历史",
    desc: "调用辅助模型浓缩早期对话并存入摘要，释放上下文窗口",
    badge: "压缩",
    keywords: ["compact", "yasuo", "压缩", "摘要", "上下文", "释放"]
  },
  {
    id: "/skill",
    title: "挂载工作法 Skill",
    desc: "检索并挂载已启用的工作法 Skill（支持 /skill 关键词）",
    badge: "技能",
    keywords: ["skill", "jineng", "技能", "工作法", "挂载"]
  },
  {
    id: "/new",
    title: "新建会话",
    desc: "在当前工作空间开启全新对话并刷新上下文缓存",
    badge: "新建",
    keywords: ["new", "xinjian", "新建", "清空", "会话"]
  },
  {
    id: "/model",
    title: "切换主模型 / 路由组",
    desc: "打开右下角可搜索模型选择器，切换模型或 Magpie 路由组",
    badge: "模型",
    keywords: ["model", "moxing", "模型", "magpie", "路由"]
  },
  {
    id: "/mcp",
    title: "MCP 服务配置",
    desc: "打开设置中心的标准 MCP 服务管理与工具探测面板",
    badge: "MCP",
    keywords: ["mcp", "tools", "工具", "服务"]
  },
  {
    id: "/settings",
    title: "打开设置中心",
    desc: "管理插件与技能、模型供应商、MCP 与两级记忆",
    badge: "设置",
    keywords: ["settings", "config", "shezhi", "设置", "配置"]
  }
];

/** 将普通文本中的行内反引号片段转为 <code> 元素渲染 */
function renderInlineCodeText(text: string): React.ReactNode {
  const parts = text.split(/(`[^`\n]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      return <code key={idx}>{part.slice(1, -1)}</code>;
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

/** 会话压缩摘要分割卡片组件（区分自动换窗摘要与手动 /compact 压缩） */
const CompactedSummaryCard: React.FC<{ entry: ChatEntry }> = ({ entry }) => {
  const [expanded, setExpanded] = useState(false);
  const isAuto = Boolean(entry.compactAuto);

  return (
    <div className="msg-row anim-in">
      <div className={`compact-divider ${isAuto ? "auto" : ""}`}>
        <div className="compact-divider-head">
          <div className="compact-divider-title">
            <span className={`compact-badge ${isAuto ? "auto" : ""}`}>
              {isAuto ? "⚡ 自动换窗摘要（≥75% 触发）" : "🗜 手动 /compact 压缩"}
            </span>
            <span className="compact-meta">
              {typeof entry.compactedCount === "number"
                ? `已浓缩 ${entry.compactedCount} 条早期消息`
                : "较早历史已浓缩为结构化摘要"}
              {typeof entry.compactedBeforeSeq === "number"
                ? ` · 游标 #${entry.compactedBeforeSeq}`
                : ""}
              {typeof entry.contextTokensAfter === "number"
                ? ` · 当前约 ${formatCompactTokens(entry.contextTokensAfter)} tok`
                : ""}
            </span>
          </div>
          {entry.content && (
            <button
              type="button"
              className="compact-toggle-btn"
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? "收起摘要 ▴" : "查看摘要 ▾"}
            </button>
          )}
        </div>
        {entry.content && (
          <div className={`compact-summary-body ${expanded ? "expanded" : ""}`}>
            {entry.content}
          </div>
        )}
      </div>
    </div>
  );
};

/** 单个助手轮次卡片组件 */
const AssistantMessageCard: React.FC<{
  entry: ChatEntry;
  scenes: SceneConfig[];
  streamingBusy: boolean;
  onContinueSteps: () => void;
  onLinkError: (msg: string) => void;
  onResolveApproval: (approvalId: string, decision: "allow_once" | "allow_session" | "reject", reason?: string) => Promise<void>;
}> = ({ entry, scenes, streamingBusy, onContinueSteps, onLinkError, onResolveApproval }) => {
  const [traceOpen, setTraceOpen] = useState(true);
  const [reasoningOpen, setReasoningOpen] = useState(false);
  const [rejectReasons, setRejectReasons] = useState<Record<string, string>>({});

  const subagents = entry.subagents ?? [];
  const runningToolCount = entry.toolCalls.filter((t) => t.status === "running").length;
  const runningSubCount = subagents.filter((s) => s.status === "running").length;
  const runningCount = runningToolCount + runningSubCount;
  const doneCount =
    entry.toolCalls.length - runningToolCount + (subagents.length - runningSubCount);

  return (
    <div className="msg-row anim-in">
      <div className="msg-assistant">
        <div className="msg-head">
          <span className="agent-avatar">C</span>
          <strong>CreaOne Main</strong>
          {entry.scene && <span>· {resolveSceneMeta(entry.scene, scenes).label}</span>}
          {entry.modelId && <span style={{ fontFamily: "var(--font-mono)" }}>· {entry.modelId}</span>}
          {entry.isStreaming && <span style={{ color: "var(--accent)" }}>· 正在执行</span>}
        </div>

        {/* 推理思考过程折叠区 */}
        {entry.reasoning && (
          <div className="reasoning-box">
            <button
              type="button"
              className="reasoning-toggle"
              onClick={() => setReasoningOpen((v) => !v)}
            >
              <span>{reasoningOpen ? "▾" : "▸"}</span>
              <span>推理过程 ({entry.reasoning.length} 字符)</span>
            </button>
            {reasoningOpen && <div className="reasoning-text">{entry.reasoning}</div>}
          </div>
        )}

        {/* 工具与 Subagent 调度轨迹折叠卡 */}
        {(entry.toolCalls.length > 0 || subagents.length > 0) && (
          <div className="trace-card">
            <button
              type="button"
              className="trace-summary"
              onClick={() => setTraceOpen((v) => !v)}
            >
              <span>
                {runningCount > 0
                  ? `⏳ 正在执行工具与子代理调用（已完成 ${doneCount} 步，进行中 ${runningCount} 步）`
                  : `✓ 已完成 ${doneCount} 步调用`}
                {subagents.length > 0 ? ` · 含 ${subagents.length} 个 Subagent` : ""}
              </span>
              <span style={{ fontFamily: "var(--font-mono)" }}>{traceOpen ? "收起 ▾" : "展开 ▸"}</span>
            </button>
            {traceOpen && (
              <div className="trace-body">
                {subagents.map((sub) => {
                  const statusClass =
                    sub.status === "running"
                      ? "badge running"
                      : sub.status === "error"
                        ? "badge fail"
                        : "badge";
                  const statusLabel =
                    sub.status === "running" ? "并发调研中" : sub.status === "error" ? "异常" : "已完成";
                  return (
                    <div key={sub.subagentId} className={`subagent-trace-item ${sub.status}`}>
                      <div className="trace-step">
                        <span className="badge sub">Subagent</span>
                        <span className={statusClass}>{statusLabel}</span>
                        <strong style={{ color: "var(--text-primary)" }}>{sub.role}</strong>
                        {typeof sub.durationMs === "number" && (
                          <span className="time">{sub.durationMs}ms</span>
                        )}
                      </div>
                      {sub.task && (
                        <div className="subagent-task-line">任务：{sub.task}</div>
                      )}
                      {sub.summary && (
                        <div className="subagent-summary-line">结论：{sub.summary}</div>
                      )}
                    </div>
                  );
                })}

                {entry.toolCalls.map((tool) => {
                  const isSubagentTool = tool.toolName === "spawn_subagent";
                  const badgeClass =
                    tool.status === "running"
                      ? "badge running"
                      : tool.status === "error"
                        ? "badge fail"
                        : "badge";
                  const statusLabel =
                    tool.status === "running" ? "执行中" : tool.status === "error" ? "失败" : tool.riskLevel;
                  return (
                    <div
                      key={tool.callId}
                      className={`trace-step-wrap ${isSubagentTool ? "subagent-tool-row" : ""}`}
                    >
                      <div className="trace-step">
                        <span className={badgeClass}>{statusLabel}</span>
                        {isSubagentTool && <span className="badge sub">Subagent</span>}
                        {tool.toolName.startsWith("mcp__") && (
                          <span className="source-tag local" style={{ fontSize: 10 }}>
                            MCP
                          </span>
                        )}
                        <strong style={{ color: "var(--text-primary)", fontFamily: "var(--font-mono)" }}>
                          {tool.toolName}
                        </strong>
                        {tool.summary && <span>{tool.summary}</span>}
                        {typeof tool.durationMs === "number" && (
                          <span className="time">{tool.durationMs}ms</span>
                        )}
                      </div>
                      {Object.keys(tool.args).length > 0 && (
                        <div className="trace-args">{JSON.stringify(tool.args)}</div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* L2 / L3 风险审批交互卡片 */}
        {entry.approvals.map((appr: ApprovalCardItem) => {
          const isPending = appr.status === "pending";
          const isAllowed = appr.status === "allow_once" || appr.status === "allow_session";
          return (
            <div
              key={appr.approvalId}
              className={`approval-card ${isAllowed ? "done" : appr.status === "reject" ? "rejected" : ""}`}
            >
              <div className="approval-top">
                <span>
                  {appr.title || "操作风险审批"} ·{" "}
                  <code style={{ fontFamily: "var(--font-mono)", fontSize: 11.5 }}>{appr.toolName}</code>
                </span>
                <span className={`risk-pill ${isAllowed ? "ok" : appr.status === "reject" ? "no" : ""}`}>
                  {isPending
                    ? `${appr.riskLevel} 等待确认`
                    : appr.status === "allow_session"
                      ? "✓ 已在本会话放行"
                      : appr.status === "allow_once"
                        ? "✓ 已允许本次执行"
                        : "✕ 已拒绝执行"}
                </span>
              </div>

              {appr.detail && (
                <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>{appr.detail}</div>
              )}

              {appr.guardrailReason && (
                <div className="approval-guardrail-note">
                  <span>🛡 安全护栏触发：</span>
                  <span>{appr.guardrailReason}</span>
                </div>
              )}

              {appr.commandOrPath && <div className="cmd-box">{appr.commandOrPath}</div>}

              {isPending && (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <input
                    type="text"
                    className="form-input"
                    style={{ fontSize: 12, padding: "5px 8px" }}
                    placeholder="可选：拒绝时填写给 Agent 的调整说明..."
                    value={rejectReasons[appr.approvalId] ?? ""}
                    onChange={(e) =>
                      setRejectReasons((prev) => ({ ...prev, [appr.approvalId]: e.target.value }))
                    }
                    disabled={appr.submitting}
                  />
                  <div className="approval-actions">
                    <button
                      type="button"
                      className="btn btn-accent"
                      disabled={appr.submitting}
                      onClick={() => void onResolveApproval(appr.approvalId, "allow_once")}
                    >
                      允许本次
                    </button>
                    {canAllowSessionForApproval(appr) && (
                      <button
                        type="button"
                        className="btn btn-subtle"
                        disabled={appr.submitting}
                        onClick={() => void onResolveApproval(appr.approvalId, "allow_session")}
                      >
                        本会话项目放行
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-danger"
                      disabled={appr.submitting}
                      onClick={() =>
                        void onResolveApproval(
                          appr.approvalId,
                          "reject",
                          rejectReasons[appr.approvalId]?.trim() || undefined
                        )
                      }
                    >
                      拒绝
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}

        {/* 正文文本渲染（全功能 GFM Markdown） */}
        {(entry.content || entry.isStreaming) && (
          <div className="msg-prose">
            {entry.content ? (
              <MarkdownRenderer content={entry.content} onLinkError={onLinkError} />
            ) : (
              <span style={{ color: "var(--text-muted)" }}>正在分析上下文并思考中…</span>
            )}
            {entry.isStreaming && <span className="stream-caret" />}
          </div>
        )}

        {/* 步数触顶阶段性汇总提示与一键继续 */}
        {entry.stepLimitReached && !entry.isStreaming && (
          <div className="step-limit-banner">
            <span>
              ⚡ 已达到单轮工具调用步数上限，以上为阶段性汇总结果（可在「设置 → 场景与行为」调节步数上限）。
            </span>
            <button
              type="button"
              className="btn btn-subtle"
              style={{ padding: "4px 10px", fontSize: 11.5 }}
              disabled={streamingBusy}
              onClick={onContinueSteps}
            >
              ▶ 继续执行剩余步骤
            </button>
          </div>
        )}

        {/* 错误与中断反馈 */}
        {entry.errorMessage && <div className="error-banner">执行异常：{entry.errorMessage}</div>}
        {entry.finishReason === "aborted" && (
          <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>■ 当前回复已被用户手动中断</div>
        )}
      </div>
    </div>
  );
};

export const ChatStage: React.FC = () => {
  const {
    runtimeStatus,
    activeWorkspace,
    activeSession,
    activeScene,
    activePermissionMode,
    scenes,
    chatEntries,
    loadingSessionData,
    isStreaming,
    sessionStats,
    compactingSession,
    compactCurrentSession,
    attachedFiles,
    selectedSkillId,
    plugins,
    skills,
    models,
    discoveredContextWindows,
    magpieStatus,
    selectedModelKey,
    setSelectedModelKey,
    cacheDirty,
    createSession,
    switchScene,
    switchPermissionMode,
    sendMessage,
    abortGeneration,
    resolveApproval,
    addAttachedFiles,
    removeAttachedFile,
    setSelectedSkillId,
    refreshContextCache,
    openSettings,
    pushToast
  } = useWorkbench();

  const [inputText, setInputText] = useState("");
  const [skillPopoverOpen, setSkillPopoverOpen] = useState(false);
  const [scenePopoverOpen, setScenePopoverOpen] = useState(false);
  const [permPopoverOpen, setPermPopoverOpen] = useState(false);
  const [pendingFullConfirm, setPendingFullConfirm] = useState(false);
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [modelSearchQuery, setModelSearchQuery] = useState("");
  const [slashSubView, setSlashSubView] = useState<"skill" | null>(null);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashActiveIndex, setSlashActiveIndex] = useState(0);
  const [sending, setSending] = useState(false);

  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const scenePopoverWrapRef = useRef<HTMLDivElement | null>(null);
  const permPopoverWrapRef = useRef<HTMLDivElement | null>(null);
  const modelPopoverWrapRef = useRef<HTMLDivElement | null>(null);
  const modelSearchInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  /** 消息更新时自动滚动到底部 */
  useEffect(() => {
    const el = chatScrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [chatEntries, activeSession?.id]);

  /** 点击外部关闭 Skill、场景与模型选择气泡 */
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (popoverRef.current && !popoverRef.current.contains(target)) {
        setSkillPopoverOpen(false);
      }
      if (scenePopoverWrapRef.current && !scenePopoverWrapRef.current.contains(target)) {
        setScenePopoverOpen(false);
      }
      if (permPopoverWrapRef.current && !permPopoverWrapRef.current.contains(target)) {
        setPermPopoverOpen(false);
        setPendingFullConfirm(false);
      }
      if (modelPopoverWrapRef.current && !modelPopoverWrapRef.current.contains(target)) {
        setModelPopoverOpen(false);
      }
    };
    document.addEventListener("click", handleClickOutside);
    return () => document.removeEventListener("click", handleClickOutside);
  }, []);

  /** 打开模型选择器时自动聚焦搜索框 */
  useEffect(() => {
    if (modelPopoverOpen) {
      window.setTimeout(() => {
        modelSearchInputRef.current?.focus();
      }, 20);
    } else {
      setModelSearchQuery("");
    }
  }, [modelPopoverOpen]);

  const activeSceneMeta = useMemo(
    () => resolveSceneMeta(activeScene, scenes),
    [activeScene, scenes]
  );

  const activePermMeta = useMemo(
    () => resolvePermissionModeMeta(activePermissionMode),
    [activePermissionMode]
  );

  /** 仅展示已启用且所属插件未停用/未隔离的 Skills */
  const enabledSkills = useMemo(
    () => filterEnabledChatSkills(skills, plugins),
    [skills, plugins]
  );

  const selectedSkill = useMemo(
    () => enabledSkills.find((s) => s.id === selectedSkillId) ?? null,
    [enabledSkills, selectedSkillId]
  );

  /** 聚合所有可用模型元数据（含 Magpie 路由组与发现结果上下文窗口） */
  const modelOptions = useMemo<ModelOptionMeta[]>(() => {
    const magpieMap = new Map(
      (magpieStatus?.models ?? []).map((item) => [item.id, item])
    );
    const items: ModelOptionMeta[] = [];
    for (const provider of models) {
      for (const m of provider.models) {
        items.push(resolveModelOptionMeta(provider, m, magpieMap, discoveredContextWindows));
      }
    }
    return items;
  }, [models, magpieStatus, discoveredContextWindows]);

  const selectedModelMeta = useMemo(
    () => modelOptions.find((m) => m.key === selectedModelKey) ?? modelOptions[0] ?? null,
    [modelOptions, selectedModelKey]
  );

  /** 按搜索词过滤并按供应商分组的模型列表 */
  const groupedModelOptions = useMemo(() => {
    const q = modelSearchQuery.trim().toLowerCase();
    const filtered = q
      ? modelOptions.filter(
          (item) =>
            item.modelId.toLowerCase().includes(q) ||
            item.displayName.toLowerCase().includes(q) ||
            item.providerName.toLowerCase().includes(q) ||
            item.triggerLabel.toLowerCase().includes(q)
        )
      : modelOptions;

    const groups: Array<{ providerId: string; providerName: string; items: ModelOptionMeta[] }> = [];
    const groupMap = new Map<string, { providerId: string; providerName: string; items: ModelOptionMeta[] }>();
    for (const item of filtered) {
      let grp = groupMap.get(item.providerId);
      if (!grp) {
        grp = {
          providerId: item.providerId,
          providerName: item.providerName,
          items: []
        };
        groupMap.set(item.providerId, grp);
        groups.push(grp);
      }
      grp.items.push(item);
    }
    return groups;
  }, [modelOptions, modelSearchQuery]);

  /** 解析斜杠命令触发状态与过滤结果 */
  const slashPopoverVisible =
    !slashDismissed && inputText.startsWith("/") && !inputText.includes("\n");

  const skillPrefixMatch = inputText.match(/^\/skill(?:\s+(.*))?$/i);
  const inSkillSubView =
    slashPopoverVisible &&
    (slashSubView === "skill" || Boolean(inputText.match(/^\/skill\s+/i)));

  const filteredSlashCommands = useMemo(() => {
    if (!slashPopoverVisible || inSkillSubView) return [];
    const q = inputText.slice(1).trim().toLowerCase();
    if (!q) return SLASH_COMMANDS;
    return SLASH_COMMANDS.filter(
      (cmd) =>
        cmd.id.toLowerCase().includes(q) ||
        cmd.title.toLowerCase().includes(q) ||
        cmd.desc.toLowerCase().includes(q) ||
        cmd.keywords.some((kw) => kw.toLowerCase().includes(q))
    );
  }, [slashPopoverVisible, inSkillSubView, inputText]);

  const filteredSlashSkills = useMemo(() => {
    if (!slashPopoverVisible || !inSkillSubView) return [];
    const rawQuery = skillPrefixMatch?.[1] ?? "";
    const q = rawQuery.trim().toLowerCase();
    if (!q) return enabledSkills;
    return enabledSkills.filter((sk) => {
      const sceneLabel = resolveSceneMeta(sk.scene, scenes).label;
      return (
        sk.name.toLowerCase().includes(q) ||
        (sk.description ?? "").toLowerCase().includes(q) ||
        sceneLabel.toLowerCase().includes(q) ||
        sk.source.toLowerCase().includes(q) ||
        sk.contentMd.toLowerCase().includes(q)
      );
    });
  }, [slashPopoverVisible, inSkillSubView, skillPrefixMatch, enabledSkills, scenes]);

  const activeSlashCount = inSkillSubView
    ? filteredSlashSkills.length
    : filteredSlashCommands.length;

  const clampedSlashIndex =
    activeSlashCount > 0 ? Math.min(slashActiveIndex, activeSlashCount - 1) : 0;

  /** 执行一级斜杠命令 */
  const executeSlashCommand = (cmdId: SlashCommandId) => {
    if (cmdId === "/skill") {
      setSlashSubView("skill");
      setInputText("/skill ");
      setSlashDismissed(false);
      setSlashActiveIndex(0);
      textareaRef.current?.focus();
      return;
    }

    setInputText("");
    setSlashSubView(null);
    setSlashDismissed(false);
    setSlashActiveIndex(0);

    if (cmdId === "/compact") {
      void compactCurrentSession();
    } else if (cmdId === "/new") {
      void createSession();
    } else if (cmdId === "/model") {
      setSkillPopoverOpen(false);
      setModelPopoverOpen(true);
    } else if (cmdId === "/mcp") {
      openSettings("mcp");
    } else if (cmdId === "/settings") {
      openSettings("plugins");
    }
  };

  /** 从斜杠命令菜单选用并挂载 Skill */
  const handlePickSlashSkill = (skill: ExtensionSkill) => {
    setSelectedSkillId(skill.id);
    setInputText("");
    setSlashSubView(null);
    setSlashDismissed(false);
    setSlashActiveIndex(0);
    void switchScene(skill.scene);
    textareaRef.current?.focus();
  };

  const handleInputChange = (nextValue: string) => {
    setInputText(nextValue);
    setSlashDismissed(false);
    setSlashActiveIndex(0);
    if (!nextValue.startsWith("/")) {
      setSlashSubView(null);
    } else if (!/^\/skill/i.test(nextValue)) {
      setSlashSubView(null);
    }
  };

  const handleSend = async () => {
    if (!inputText.trim() || sending || isStreaming) return;
    setSending(true);
    const content = inputText;
    setInputText("");
    setSlashSubView(null);
    setSlashDismissed(false);
    const ok = await sendMessage(content);
    if (!ok) {
      // 发送失败时恢复用户输入防止丢失
      setInputText(content);
    }
    setSending(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // 中文输入法组合输入态期间不拦截键盘导航与回车
    if (e.nativeEvent.isComposing) return;

    if (slashPopoverVisible) {
      if (e.key === "ArrowDown" && activeSlashCount > 0) {
        e.preventDefault();
        setSlashActiveIndex((prev) => (prev + 1) % activeSlashCount);
        return;
      }
      if (e.key === "ArrowUp" && activeSlashCount > 0) {
        e.preventDefault();
        setSlashActiveIndex((prev) => (prev - 1 + activeSlashCount) % activeSlashCount);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        if (inSkillSubView && !inputText.match(/^\/skill\s+/i)) {
          setSlashSubView(null);
        } else {
          setSlashDismissed(true);
        }
        return;
      }
      if ((e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) && activeSlashCount > 0) {
        e.preventDefault();
        if (inSkillSubView) {
          const picked = filteredSlashSkills[clampedSlashIndex];
          if (picked) handlePickSlashSkill(picked);
        } else {
          const picked = filteredSlashCommands[clampedSlashIndex];
          if (picked) executeSlashCommand(picked.id);
        }
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  const handlePickSkill = (skillId: string, scene: SceneType) => {
    setSelectedSkillId(skillId);
    setSkillPopoverOpen(false);
    void switchScene(scene);
  };

  /** 处理原生文件选择与拖放路径提取 */
  const handleFilesSelected = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const paths: string[] = [];
    for (let i = 0; i < fileList.length; i += 1) {
      const f = fileList.item(i);
      if (!f) continue;
      // Electron 环境下 File 对象可能携带 path 属性
      const electronPath = (f as File & { path?: string }).path;
      paths.push(electronPath || f.name);
    }
    addAttachedFiles(paths);
  };

  const handleDropFiles = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    handleFilesSelected(e.dataTransfer.files);
  };

  /** 计算底部遥测状态栏展示指标 */
  const safeContextWindow = sessionStats.contextWindow > 0 ? sessionStats.contextWindow : 128000;
  const contextTokens = Math.max(0, sessionStats.lastContextTokens);
  const contextPercent = Math.min(100, Math.round((contextTokens / safeContextWindow) * 100));
  const isContextHigh = contextPercent >= 75;
  const isContextCritical = contextPercent >= 90;
  const cacheHitPercent = Math.max(0, Math.min(100, Math.round(sessionStats.cacheHitRate)));
  const ringRadius = 6;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringOffset = ringCircumference * (1 - contextPercent / 100);
  const telemetryDetailTooltip = [
    `当前上下文占用：${contextTokens.toLocaleString()} / ${safeContextWindow.toLocaleString()} tokens (${contextPercent}%)`,
    `累计输入：${sessionStats.inputTokens.toLocaleString()} · 缓存命中：${sessionStats.cachedInputTokens.toLocaleString()} (${cacheHitPercent}%) · 累计输出：${sessionStats.outputTokens.toLocaleString()}`,
    `窗口上限：${formatContextWindowTag(safeContextWindow)} · 点击执行 /compact 压缩历史`
  ].join("\n");

  const handleContinueRemainingSteps = () => {
    if (isStreaming || sending) return;
    void sendMessage("请继续执行上面尚未完成的剩余步骤，并在完成后汇总最终结果。");
  };

  return (
    <main className="main-stage" onDragOver={(e) => e.preventDefault()} onDrop={handleDropFiles}>
      {/* Prompt Cache 延迟生效提示条 */}
      {cacheDirty && (
        <div className="cache-notice">
          <span>⚡ 检测到插件、技能或记忆变更：为保护当前对话 Prompt Cache，新配置将在下个会话生效。</span>
          <button
            type="button"
            className="btn btn-subtle"
            style={{ padding: "3px 9px", fontSize: 11 }}
            onClick={() => void refreshContextCache()}
          >
            立即刷新上下文（开新会话）
          </button>
        </div>
      )}

      {/* 消息流区域 */}
      <div className="chat-scroll" ref={chatScrollRef}>
        {loadingSessionData ? (
          <div className="empty-stage">
            <div style={{ fontSize: 13, color: "var(--text-muted)" }}>正在加载会话历史与快照…</div>
          </div>
        ) : chatEntries.length === 0 ? (
          <div className="empty-stage anim-in">
            <div className="empty-stage-title">
              {activeWorkspace ? `${activeWorkspace.name} · 工作台已就绪` : "CreaOne Workbench"}
            </div>
            <p style={{ fontSize: 13 }}>
              当前处于「<strong>{activeSceneMeta.label}</strong>」场景
              {activeWorkspace?.rootPath ? (
                <>
                  ，授权根目录为 <code>{activeWorkspace.rootPath}</code>
                </>
              ) : null}
              。输入指令或拖入文件开始协作，所有代码写操作前均自动保存快照。
            </p>
            {runtimeStatus === "online" && models.length === 0 && (
              <button
                type="button"
                className="btn btn-accent"
                onClick={() => openSettings("models")}
              >
                先前往设置中心配置模型 API
              </button>
            )}
          </div>
        ) : (
          chatEntries.map((entry) =>
            entry.role === "system" && entry.type === "session_compacted" ? (
              <CompactedSummaryCard key={entry.id} entry={entry} />
            ) : entry.role === "system" ? (
              <div key={entry.id} className="msg-row anim-in">
                <div className="compact-divider">
                  <div className="compact-summary-body expanded">{entry.content}</div>
                </div>
              </div>
            ) : entry.role === "user" ? (
              <div key={entry.id} className="msg-row anim-in">
                <div className="msg-user">
                  <div>{renderInlineCodeText(entry.content)}</div>
                  {(entry.attachedFiles?.length || entry.skillNames?.length) && (
                    <div className="msg-user-attachments">
                      {entry.skillNames?.map((sk) => (
                        <span key={sk} className="tag-chip skill">
                          ⚡ {sk}
                        </span>
                      ))}
                      {entry.attachedFiles?.map((f) => (
                        <span key={f} className="tag-chip">
                          📎 {f}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <AssistantMessageCard
                key={entry.id}
                entry={entry}
                scenes={scenes}
                streamingBusy={isStreaming || sending}
                onContinueSteps={handleContinueRemainingSteps}
                onLinkError={(msg) => pushToast(msg, "error")}
                onResolveApproval={resolveApproval}
              />
            )
          )
        )}
      </div>

      {/* 底部复合输入区 */}
      <div className="composer-wrap">
        <div className="composer-box" ref={popoverRef}>
          {/* `/` 斜杠命令弹出面板 */}
          {slashPopoverVisible && (
            <div className="slash-popover" role="listbox" aria-label="斜杠命令菜单">
              <div className="slash-popover-head">
                {inSkillSubView ? (
                  <>
                    <span>⚡ 选择工作法 Skill（↑↓ 导航 · Enter/Tab 挂载 · Esc 返回）</span>
                    <button
                      type="button"
                      className="slash-back-btn"
                      onClick={() => {
                        setSlashSubView(null);
                        setInputText("/");
                        setSlashActiveIndex(0);
                        textareaRef.current?.focus();
                      }}
                    >
                      ← 返回命令
                    </button>
                  </>
                ) : (
                  <span>斜杠命令（↑↓ 选择 · Enter/Tab 执行 · Esc 关闭）</span>
                )}
              </div>

              {inSkillSubView ? (
                filteredSlashSkills.length === 0 ? (
                  <div className="slash-empty">
                    {enabledSkills.length === 0
                      ? "暂无已启用的 Skill，可先在「设置 → 插件与技能」开启。"
                      : "未匹配到符合关键词的已启用 Skill。"}
                  </div>
                ) : (
                  <div className="slash-list">
                    {filteredSlashSkills.map((sk, idx) => (
                      <button
                        key={sk.id}
                        type="button"
                        role="option"
                        aria-selected={idx === clampedSlashIndex}
                        className={`slash-item ${idx === clampedSlashIndex ? "active" : ""}`}
                        onMouseEnter={() => setSlashActiveIndex(idx)}
                        onClick={() => handlePickSlashSkill(sk)}
                      >
                        <div className="slash-item-main">
                          <span className="slash-cmd">⚡ {sk.name}</span>
                          <span className="source-tag">
                            {resolveSceneMeta(sk.scene, scenes).shortLabel} · {sk.source}
                          </span>
                        </div>
                        <div className="slash-desc">
                          {sk.description || sk.contentMd.replace(/\s+/g, " ").slice(0, 72)}
                        </div>
                      </button>
                    ))}
                  </div>
                )
              ) : filteredSlashCommands.length === 0 ? (
                <div className="slash-empty">
                  未匹配到命令，可按 Esc 关闭或继续输入（支持 /compact、/skill、/new、/model、/mcp、/settings）
                </div>
              ) : (
                <div className="slash-list">
                  {filteredSlashCommands.map((cmd, idx) => (
                    <button
                      key={cmd.id}
                      type="button"
                      role="option"
                      aria-selected={idx === clampedSlashIndex}
                      className={`slash-item ${idx === clampedSlashIndex ? "active" : ""}`}
                      onMouseEnter={() => setSlashActiveIndex(idx)}
                      onClick={() => executeSlashCommand(cmd.id)}
                    >
                      <div className="slash-item-main">
                        <span className="slash-cmd">{cmd.id}</span>
                        <span className="slash-title">{cmd.title}</span>
                        <span className="slash-badge">{cmd.badge}</span>
                      </div>
                      <div className="slash-desc">{cmd.desc}</div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Skill 选择菜单 */}
          {skillPopoverOpen && !slashPopoverVisible && (
            <div className="skill-popover">
              <div style={{ fontSize: 11, color: "var(--text-muted)", padding: "4px 8px" }}>
                选择工作法 Skill（支持内置 / 团队 / 自定义）
              </div>
              {enabledSkills.length === 0 ? (
                <div style={{ padding: "10px 8px", fontSize: 12, color: "var(--text-muted)" }}>
                  暂无已启用 Skill，可在「设置 → 插件与技能」中扫描或开启启用开关。
                </div>
              ) : (
                enabledSkills.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    className="skill-opt"
                    onClick={() => handlePickSkill(s.id, s.scene)}
                  >
                    <div className="t">
                      <span>⚡ {s.name}</span>
                      <span className="source-tag">
                        {resolveSceneMeta(s.scene, scenes).shortLabel} · {s.source}
                      </span>
                    </div>
                    <div className="d">{s.contentMd.replace(/\s+/g, " ").slice(0, 72)}</div>
                  </button>
                ))
              )}
            </div>
          )}

          {/* 标签徽章栏：场景挂载工具 + 选中 Skill + 附加文件 */}
          <div className="composer-tags">
            <span className="tag-chip">{activeSceneMeta.toolsBadge}</span>
            {selectedSkill && (
              <span className="tag-chip skill">
                ⚡ {selectedSkill.name}
                <button type="button" onClick={() => setSelectedSkillId(null)} title="取消该 Skill">
                  ✕
                </button>
              </span>
            )}
            {attachedFiles.map((filePath) => (
              <span key={filePath} className="tag-chip">
                📎 {filePath}
                <button type="button" onClick={() => removeAttachedFile(filePath)} title="移除附件">
                  ✕
                </button>
              </span>
            ))}
          </div>

          <textarea
            ref={textareaRef}
            className="composer-input"
            value={inputText}
            onChange={(e) => handleInputChange(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="输入任务指令，/ 调用命令（如 /compact、/skill），可拖入文件（Enter 发送，Shift+Enter 换行）"
          />

          <div className="composer-bar">
            <div className="composer-tools">
              {/* 输入框左下角：场景下拉选择器（含自定义入口） */}
              <div className="composer-scene-wrap" ref={scenePopoverWrapRef}>
                <button
                  type="button"
                  className={`composer-scene-trigger ${scenePopoverOpen ? "open" : ""}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSkillPopoverOpen(false);
                    setPermPopoverOpen(false);
                    setPendingFullConfirm(false);
                    setModelPopoverOpen(false);
                    setScenePopoverOpen((v) => !v);
                  }}
                  title={`当前工作场景：${activeSceneMeta.label}\n${activeSceneMeta.description || ""}`}
                >
                  <span className="scene-trigger-dot" />
                  <span className="scene-trigger-name">{activeSceneMeta.shortLabel}</span>
                  <span className="model-trigger-caret">▾</span>
                </button>

                {scenePopoverOpen && (
                  <div
                    className="composer-scene-popover"
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.stopPropagation();
                        setScenePopoverOpen(false);
                        textareaRef.current?.focus();
                      }
                    }}
                  >
                    <div className="scene-popover-head">选择工作场景（同步切换右栏与系统指令）</div>
                    <div className="scene-popover-list">
                      {scenes.map((sc) => {
                        const isCur = sc.id === activeSceneMeta.id;
                        return (
                          <button
                            key={sc.id}
                            type="button"
                            className={`composer-scene-opt ${isCur ? "active" : ""}`}
                            onClick={() => {
                              setScenePopoverOpen(false);
                              void switchScene(sc.id);
                              textareaRef.current?.focus();
                            }}
                          >
                            <div className="scene-opt-main">
                              <div className="scene-opt-title">
                                <span>{sc.label}</span>
                                <span className={`source-tag ${sc.isBuiltin ? "builtin" : "local"}`}>
                                  {sc.isBuiltin ? "内置" : "自定义"}
                                </span>
                              </div>
                              {sc.description && <div className="scene-opt-desc">{sc.description}</div>}
                            </div>
                            {isCur && <span className="model-check">✓</span>}
                          </button>
                        );
                      })}
                    </div>
                    <div className="model-popover-foot">
                      <button
                        type="button"
                        className="model-manage-link"
                        onClick={() => {
                          setScenePopoverOpen(false);
                          openSettings("scenes");
                        }}
                      >
                        ＋ 自定义工作场景 / 调整步数上限
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* 输入框左下角：会话级权限模式开关（标准 / 工作区自动 / 完整访问） */}
              <div className="composer-perm-wrap" ref={permPopoverWrapRef}>
                <button
                  type="button"
                  className={`composer-perm-trigger mode-${activePermissionMode} ${permPopoverOpen ? "open" : ""}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSkillPopoverOpen(false);
                    setScenePopoverOpen(false);
                    setModelPopoverOpen(false);
                    setPendingFullConfirm(false);
                    setPermPopoverOpen((v) => !v);
                  }}
                  title={`当前会话权限策略：${activePermMeta.label}\n${activePermMeta.guardrailSummary}`}
                >
                  <span>{activePermMeta.icon}</span>
                  <span className="perm-trigger-name">{activePermMeta.shortLabel}</span>
                  {activePermissionMode === "full" && (
                    <span className="perm-trigger-warn">护栏</span>
                  )}
                  <span className="model-trigger-caret">▾</span>
                </button>

                {permPopoverOpen && (
                  <div
                    className="composer-perm-popover"
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.stopPropagation();
                        setPermPopoverOpen(false);
                        setPendingFullConfirm(false);
                        textareaRef.current?.focus();
                      }
                    }}
                  >
                    <div className="scene-popover-head">
                      当前会话权限策略（仅对本会话生效，新建会话恢复默认）
                    </div>

                    {pendingFullConfirm ? (
                      <div className="perm-confirm-box">
                        <div className="perm-confirm-title">⚡ 确认开启「完整访问」权限？</div>
                        <div className="perm-confirm-desc">
                          开启后仅对当前会话生效。常规构建/测试命令及工作空间外常规目录只读将自动放行，但以下<strong>命令与路径级安全护栏不受完整访问开关跳过</strong>（当前为本机非沙箱执行环境）：
                        </div>
                        <ul className="perm-confirm-list">
                          <li>
                            <strong>绝对红线（直接拒绝）：</strong>
                            {HARD_DENY_GUARDRAILS[0]}；{HARD_DENY_GUARDRAILS[1]}
                          </li>
                          <li>
                            <strong>次高危与越界写入（强制确认）：</strong>
                            {FORCE_CONFIRM_GUARDRAILS[0]}、{FORCE_CONFIRM_GUARDRAILS[2]}，以及写工作区外文件
                          </li>
                        </ul>
                        <div className="perm-confirm-actions">
                          <button
                            type="button"
                            className="btn btn-accent"
                            onClick={() => {
                              setPendingFullConfirm(false);
                              setPermPopoverOpen(false);
                              void switchPermissionMode("full");
                              textareaRef.current?.focus();
                            }}
                          >
                            确认开启完整访问
                          </button>
                          <button
                            type="button"
                            className="btn btn-subtle"
                            onClick={() => setPendingFullConfirm(false)}
                          >
                            暂不开启
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="scene-popover-list">
                        {PERMISSION_MODE_OPTIONS.map((opt) => {
                          const isCur = opt.id === activePermissionMode;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              className={`composer-scene-opt ${isCur ? "active" : ""} ${
                                opt.id === "full" ? "perm-opt-full" : ""
                              }`}
                              onClick={() => {
                                if (opt.id === "full" && activePermissionMode !== "full") {
                                  setPendingFullConfirm(true);
                                  return;
                                }
                                setPermPopoverOpen(false);
                                setPendingFullConfirm(false);
                                if (!isCur) {
                                  void switchPermissionMode(opt.id);
                                }
                                textareaRef.current?.focus();
                              }}
                            >
                              <div className="scene-opt-main">
                                <div className="scene-opt-title">
                                  <span>
                                    {opt.icon} {opt.label}
                                  </span>
                                  <span
                                    className={`source-tag ${
                                      opt.id === "full" ? "perm-full-badge" : "builtin"
                                    }`}
                                  >
                                    {opt.badge}
                                  </span>
                                </div>
                                <div className="scene-opt-desc">{opt.description}</div>
                              </div>
                              {isCur && <span className="model-check">✓</span>}
                            </button>
                          );
                        })}
                      </div>
                    )}

                    <div className="model-popover-foot">
                      <button
                        type="button"
                        className="model-manage-link"
                        onClick={() => {
                          setPermPopoverOpen(false);
                          setPendingFullConfirm(false);
                          openSettings("models");
                        }}
                      >
                        ⚙ 设置新会话默认权限模式与查看护栏
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <input
                ref={fileInputRef}
                type="file"
                multiple
                style={{ display: "none" }}
                onChange={(e) => {
                  handleFilesSelected(e.target.files);
                  e.target.value = "";
                }}
              />
              <button
                type="button"
                className="btn btn-subtle"
                style={{ padding: "4px 9px", fontSize: 12 }}
                onClick={() => fileInputRef.current?.click()}
              >
                📎 附加文件
              </button>
              <button
                type="button"
                className="btn btn-subtle"
                style={{ padding: "4px 9px", fontSize: 12 }}
                onClick={(e) => {
                  e.stopPropagation();
                  setScenePopoverOpen(false);
                  setPermPopoverOpen(false);
                  setPendingFullConfirm(false);
                  setModelPopoverOpen(false);
                  setSkillPopoverOpen((v) => !v);
                }}
              >
                ⚡ 选择 Skill
              </button>
              <button
                type="button"
                className="btn btn-subtle"
                style={{ padding: "4px 9px", fontSize: 12 }}
                onClick={() => openSettings("mcp")}
              >
                🔌 MCP 配置
              </button>
            </div>

            {/* 右侧操作组：右下角可搜索模型选择器 + 发送/停止按钮 */}
            <div className="composer-actions">
              <div className="composer-model-wrap" ref={modelPopoverWrapRef}>
                <button
                  type="button"
                  className={`composer-model-trigger ${modelPopoverOpen ? "open" : ""}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSkillPopoverOpen(false);
                    setScenePopoverOpen(false);
                    setPermPopoverOpen(false);
                    setPendingFullConfirm(false);
                    setModelPopoverOpen((v) => !v);
                  }}
                  title={
                    selectedModelMeta
                      ? `当前模型：${selectedModelMeta.triggerLabel} (${selectedModelMeta.modelId})\n供应商：${selectedModelMeta.providerName}\n上下文窗口：${selectedModelMeta.contextWindowTag}`
                      : "尚未配置模型，点击查看或前往设置"
                  }
                >
                  {selectedModelMeta ? (
                    <>
                      <span className={`model-dot ${selectedModelMeta.isRoutingGroup ? "routing" : ""}`} />
                      <span className="model-trigger-name">{selectedModelMeta.triggerLabel}</span>
                      <span className="model-trigger-ctx">{selectedModelMeta.contextWindowTag}</span>
                    </>
                  ) : (
                    <span className="model-trigger-name">配置模型</span>
                  )}
                  <span className="model-trigger-caret">▾</span>
                </button>

                {modelPopoverOpen && (
                  <div
                    className="composer-model-popover"
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.stopPropagation();
                        setModelPopoverOpen(false);
                        textareaRef.current?.focus();
                      }
                    }}
                  >
                    <div className="model-popover-head">
                      <input
                        ref={modelSearchInputRef}
                        type="text"
                        className="form-input model-popover-search"
                        value={modelSearchQuery}
                        onChange={(e) => setModelSearchQuery(e.target.value)}
                        placeholder="搜索模型名称、路由组或供应商…"
                      />
                    </div>

                    {modelOptions.length === 0 ? (
                      <div className="model-popover-empty">
                        <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                          尚未配置可用模型或 Magpie 本地路由。
                        </div>
                        <button
                          type="button"
                          className="btn btn-accent"
                          style={{ padding: "5px 10px", fontSize: 12 }}
                          onClick={() => {
                            setModelPopoverOpen(false);
                            openSettings("models");
                          }}
                        >
                          前往设置 → 模型配置
                        </button>
                      </div>
                    ) : groupedModelOptions.length === 0 ? (
                      <div className="model-popover-empty">
                        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                          未匹配到相关模型，请尝试其他关键词。
                        </div>
                      </div>
                    ) : (
                      <div className="model-popover-list">
                        {groupedModelOptions.map((grp) => (
                          <div key={grp.providerId} className="model-group">
                            <div className="model-group-label">{grp.providerName}</div>
                            {grp.items.map((opt) => {
                              const active = selectedModelMeta?.key === opt.key;
                              return (
                                <button
                                  key={opt.key}
                                  type="button"
                                  className={`composer-model-opt ${active ? "active" : ""}`}
                                  onClick={() => {
                                    setSelectedModelKey(opt.key);
                                    setModelPopoverOpen(false);
                                    textareaRef.current?.focus();
                                  }}
                                >
                                  <div className="model-opt-left">
                                    <div className="model-opt-title">
                                      {opt.isRoutingGroup && (
                                        <span className="routing-badge">路由组</span>
                                      )}
                                      <span className="model-opt-name">{opt.displayName}</span>
                                    </div>
                                    {opt.displayName !== opt.modelId && (
                                      <div className="model-opt-sub">{opt.modelId}</div>
                                    )}
                                  </div>
                                  <div className="model-opt-right">
                                    <span className="model-ctx-tag">{opt.contextWindowTag}</span>
                                    {active && <span className="model-check">✓</span>}
                                  </div>
                                </button>
                              );
                            })}
                          </div>
                        ))}
                      </div>
                    )}

                    <div className="model-popover-foot">
                      <button
                        type="button"
                        className="model-manage-link"
                        onClick={() => {
                          setModelPopoverOpen(false);
                          openSettings("models");
                        }}
                      >
                        ⚙ 管理模型供应商与 Magpie 路由
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {isStreaming ? (
                <button type="button" className="stop-btn" onClick={() => void abortGeneration()}>
                  ■ 停止生成
                </button>
              ) : (
                <button
                  type="button"
                  className="send-btn"
                  disabled={runtimeStatus !== "online" || sending || !inputText.trim()}
                  onClick={() => void handleSend()}
                >
                  {sending ? "发送中…" : "发送 ↵"}
                </button>
              )}
            </div>
          </div>
        </div>

        {/* 底部 DeepSeek Harness 风格单行遥测状态栏 */}
        <div className="telemetry-bar">
          <div className="telemetry-group">
            <span className="telemetry-item" title="当前会话已完成轮次、工具/推理步数及输出速度">
              <span className={`telemetry-dot ${isStreaming ? "live" : ""}`} aria-hidden="true" />
              <span>
                {sessionStats.rounds} 轮 {sessionStats.steps} 步
              </span>
              <span className="telemetry-sep">·</span>
              <span className={isStreaming ? "telemetry-rate-live" : ""}>
                {formatTokensPerSec(sessionStats.tokensPerSec)} tok/s
              </span>
            </span>

            <span className="telemetry-divider" aria-hidden="true" />

            <span
              className="telemetry-item"
              title={`累计输入 ${sessionStats.inputTokens.toLocaleString()} · 累计输出 ${sessionStats.outputTokens.toLocaleString()} · 缓存命中 ${sessionStats.cachedInputTokens.toLocaleString()}`}
            >
              <span aria-hidden="true">🛢</span>
              <span>{formatCompactTokens(sessionStats.totalTokens)} tok</span>
              <span className="telemetry-sep">·</span>
              <span>缓存命中 {cacheHitPercent}%</span>
            </span>
          </div>

          <button
            type="button"
            className={`telemetry-context-btn ${
              isContextCritical ? "danger" : isContextHigh ? "warn" : ""
            }`}
            disabled={compactingSession || runtimeStatus !== "online"}
            onClick={() => void compactCurrentSession()}
            title={telemetryDetailTooltip}
          >
            <svg className="context-ring" viewBox="0 0 18 18" aria-hidden="true">
              <circle className="context-ring-track" cx="9" cy="9" r={ringRadius} />
              <circle
                className="context-ring-fill"
                cx="9"
                cy="9"
                r={ringRadius}
                strokeDasharray={ringCircumference}
                strokeDashoffset={ringOffset}
              />
            </svg>
            <span>
              {compactingSession
                ? "压缩中…"
                : `${contextPercent}%`}
            </span>
            {!compactingSession && isContextHigh && (
              <span className="telemetry-compact-hint">压缩</span>
            )}
          </button>
        </div>
      </div>
    </main>
  );
};
