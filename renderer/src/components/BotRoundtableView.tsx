import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Archive, Bot, Check, Copy, Download, PanelLeft, PanelRight, Pause, Pencil, Play,
  Plus, RefreshCw, Search, Send, ShieldCheck, Square, Users, X,
} from "lucide-react";
import { apiClient } from "../api/client";
import { useWorkbench } from "../stores/workbench";
import type {
  BotProfile,
  BotRoundtableArtifact,
  BotRoundtableDetail,
  BotRoundtableSummary,
  BotRoundtableTurn,
  RoundtableMode,
  RoundtableTurnDeltaPayload,
} from "../types/contract";
import { copyTextToClipboard } from "../utils/chatUi";

/** 轻量安全的圆桌 Markdown 段落渲染（零外部上下文依赖，不耦合聊天重型组件）。 */
function RoundtableMarkdown({ content }: { content: string }) {
  const blocks = useMemo(() => content.replace(/\r\n?/gu, "\n").split(/\n{2,}/u), [content]);
  return (
    <div className="rt-md">
      {blocks.map((block, idx) => {
        const trimmed = block.trim();
        if (!trimmed) return null;
        const heading = trimmed.match(/^(#{1,4})\s+(.+)$/u);
        if (heading) return <h4 key={idx}>{heading[2]}</h4>;
        const lines = trimmed.split("\n");
        if (lines.every(line => /^[-*•]\s+/u.test(line.trim()))) {
          return (
            <ul key={idx}>
              {lines.map((line, i) => <li key={i}>{line.trim().replace(/^[-*•]\s+/u, "")}</li>)}
            </ul>
          );
        }
        if (lines.every(line => /^\d+[.)]\s+/u.test(line.trim()))) {
          return (
            <ol key={idx}>
              {lines.map((line, i) => <li key={i}>{line.trim().replace(/^\d+[.)]\s+/u, "")}</li>)}
            </ol>
          );
        }
        return <p key={idx} style={{ whiteSpace: "pre-wrap" }}>{trimmed}</p>;
      })}
    </div>
  );
}

const statusLabel: Record<string, string> = {
  idle: "就绪",
  proposing: "独立提案中",
  reviewing: "交叉评审中",
  synthesizing: "主持定稿中",
  paused: "已暂停",
  stopped: "已停止",
  interrupted: "重启中断",
  budget_exhausted: "预算耗尽",
  completed: "已定稿",
  failed: "失败",
};

const turnStatusLabel: Record<string, string> = {
  queued: "排队中",
  running: "运行中",
  succeeded: "已完成",
  failed: "失败",
  timed_out: "超时",
  skipped: "已跳过",
  cancelled: "已取消",
  interrupted: "重启中断",
};

const harnessLabelMap: Record<string, string> = {
  "creaone-native": "CreaOne 内置",
  codex: "Codex",
  "claude-code": "Claude Code",
  antigravity: "Antigravity (ACP)",
  pi: "Pi Agent",
  "deepseek-harness": "DeepSeek Harness",
  opencode: "OpenCode",
  qoder: "Qoder",
  "mimo-code": "MiMo Code",
};

function fmtMs(ms: number) {
  if (!ms) return "—";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

function fmtTokens(input: number | null, output: number | null) {
  if (input === null || output === null) return "引擎未上报";
  return `${(input + output).toLocaleString()} tok`;
}

function harnessDisplay(harnessId: string, executionMode?: "deep_harness" | "light_consult") {
  if (executionMode === "light_consult") return "内置模型咨询";
  return harnessLabelMap[harnessId] ?? harnessId;
}

function botCanAccessWorkspace(bot: BotProfile, workspaceId: string) {
  if (workspaceId === "personal") return bot.kind === "personal";
  if (bot.kind === "project") return bot.workspaceId === workspaceId;
  return bot.authorizedWorkspaceIds.includes(workspaceId);
}

export function BotRoundtableView({ bots }: { bots: BotProfile[] }) {
  const { workspaces, activeWorkspace, harnesses, pushToast } = useWorkbench();
  const [list, setList] = useState<BotRoundtableSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<BotRoundtableDetail | null>(null);
  const [search, setSearch] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<"members" | "versions">("members");
  const [sidebarOpen, setSidebarOpen] = useState(() => typeof window === "undefined" ? true : window.innerWidth > 790);
  const [inspectorOpen, setInspectorOpen] = useState(() => typeof window === "undefined" ? true : window.innerWidth > 1120);

  // 请求代次号与最新选中 ID：切换圆桌时阻止旧异步请求回写覆盖当前详情。
  const selectedIdRef = useRef<string | null>(null);
  const detailRequestSeqRef = useRef(0);
  const listRequestSeqRef = useRef(0);

  // Composer 与结构化 @botId 绑定：按 roundtableId 严格隔离草稿与定向成员（严禁解析显示名）。
  const [draftsById, setDraftsById] = useState<Record<string, string>>({});
  const [mentionById, setMentionById] = useState<Record<string, string | null>>({});
  const [mentionMenuOpen, setMentionMenuOpen] = useState(false);
  // 成员实时逐字流式缓存（按 turnId 存储，落盘终态后自动清理）
  const [streamingByTurn, setStreamingByTurn] = useState<Record<string, { roundtableId: string; content: string }>>({});
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const feedRef = useRef<HTMLDivElement | null>(null);

  const activeDraftKey = selectedId ?? "__none__";
  const draft = draftsById[activeDraftKey] ?? "";
  const mentionBotId = mentionById[activeDraftKey] ?? null;
  const setDraft = useCallback((updater: string | ((prev: string) => string)) => {
    const key = selectedIdRef.current ?? "__none__";
    setDraftsById(prev => {
      const current = prev[key] ?? "";
      const next = typeof updater === "function" ? updater(current) : updater;
      if (next === current) return prev;
      return { ...prev, [key]: next };
    });
  }, []);
  const setMentionBotId = useCallback((nextBotId: string | null) => {
    const key = selectedIdRef.current ?? "__none__";
    setMentionById(prev => (prev[key] === nextBotId ? prev : { ...prev, [key]: nextBotId }));
  }, []);

  // 新建弹窗状态
  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newWorkspaceId, setNewWorkspaceId] = useState(activeWorkspace?.id ?? workspaces[0]?.id ?? "personal");
  const [newMode, setNewMode] = useState<RoundtableMode>("deep");
  const [newRounds, setNewRounds] = useState(2);
  const [newMaxConc, setNewMaxConc] = useState(3);
  const [newTimeoutSec, setNewTimeoutSec] = useState(180);
  const [pickedBotIds, setPickedBotIds] = useState<string[]>([]);
  const [newHostBotId, setNewHostBotId] = useState("");

  // 转任务卡确认弹窗
  const [taskArtifact, setTaskArtifact] = useState<BotRoundtableArtifact | null>(null);
  const [taskTitle, setTaskTitle] = useState("");
  const [taskAssigneeBotId, setTaskAssigneeBotId] = useState("");
  // 内联重命名状态（避免使用原生 window.prompt）
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");

  const isReadOnlyVerified = useCallback((harnessId: string) => {
    const info = harnesses.find(h => h.id === harnessId);
    if (!info) return ["creaone-native", "codex", "claude-code", "antigravity"].includes(harnessId);
    return info.capabilities?.enforcedReadOnly === true && info.capabilities?.writesBypassApproval !== true;
  }, [harnesses]);

  const applyDetailIfCurrent = useCallback((nextDetail: BotRoundtableDetail | null, expectedId: string | null, seq?: number) => {
    if (seq !== undefined && seq !== detailRequestSeqRef.current) return false;
    if (selectedIdRef.current !== expectedId) return false;
    setDetail(nextDetail);
    if (nextDetail) {
      const settledTurnIds = new Set<string>();
      for (const r of nextDetail.rounds) {
        for (const t of r.turns) {
          if (t.status !== "running" && t.status !== "queued") settledTurnIds.add(t.id);
        }
      }
      if (settledTurnIds.size > 0) {
        setStreamingByTurn(prev => {
          let changed = false;
          const next: Record<string, { roundtableId: string; content: string }> = {};
          for (const [turnId, entry] of Object.entries(prev)) {
            if (settledTurnIds.has(turnId)) { changed = true; continue; }
            next[turnId] = entry;
          }
          return changed ? next : prev;
        });
      }
    }
    return true;
  }, []);

  const refreshDetail = useCallback(async (id: string) => {
    const seq = ++detailRequestSeqRef.current;
    try {
      const d = await apiClient.botRoundtable(id);
      applyDetailIfCurrent(d, id, seq);
    } catch {
      // 忽略局部刷新瞬态异常
    }
  }, [applyDetailIfCurrent]);

  const loadList = useCallback(async (keepId?: string | null) => {
    const listSeq = ++listRequestSeqRef.current;
    setLoading(true);
    try {
      const items = await apiClient.botRoundtables({ includeArchived: showArchived });
      if (listSeq !== listRequestSeqRef.current) return;
      setList(items);
      const currentSelected = selectedIdRef.current;
      const nextId = (keepId && items.some(item => item.id === keepId))
        ? keepId
        : (currentSelected && items.some(item => item.id === currentSelected))
          ? currentSelected
          : (items[0]?.id ?? null);
      selectedIdRef.current = nextId;
      setSelectedId(nextId);
      if (nextId) {
        const detailSeq = ++detailRequestSeqRef.current;
        const d = await apiClient.botRoundtable(nextId);
        applyDetailIfCurrent(d, nextId, detailSeq);
      } else {
        ++detailRequestSeqRef.current;
        setDetail(null);
      }
    } catch (error) {
      if (listSeq === listRequestSeqRef.current) {
        pushToast(error instanceof Error ? error.message : "加载圆桌列表失败", "error");
      }
    } finally {
      if (listSeq === listRequestSeqRef.current) setLoading(false);
    }
  }, [showArchived, pushToast, applyDetailIfCurrent]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  // 订阅现有全局 SSE project_control_updated（entity === 'roundtable'），不新建第二套通道。
  useEffect(() => {
    let timer: number | undefined;
    const handler = (event: Event) => {
      const payload = (event as CustomEvent<{ entity?: string; roundtableId?: string; id?: string }>).detail;
      if (payload?.entity !== "roundtable") return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const listSeq = ++listRequestSeqRef.current;
        void apiClient.botRoundtables({ includeArchived: showArchived })
          .then(items => { if (listSeq === listRequestSeqRef.current) setList(items); })
          .catch(() => {});
        const currentId = selectedIdRef.current;
        if (currentId && (!payload.roundtableId || payload.roundtableId === currentId || payload.id === "reconciled")) {
          void refreshDetail(currentId);
        }
      }, 150);
    };
    window.addEventListener("creaone:project-control-updated", handler);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("creaone:project-control-updated", handler);
    };
  }, [showArchived, refreshDetail]);

  // 订阅圆桌成员逐字流式增量（复用全局 SSE 通道），实现运行中实时流式呈现。
  useEffect(() => {
    const onDelta = (event: Event) => {
      const payload = (event as CustomEvent<RoundtableTurnDeltaPayload>).detail;
      if (!payload?.turnId || !payload.roundtableId) return;
      if (payload.done) {
        setStreamingByTurn(prev => {
          if (!(payload.turnId in prev)) return prev;
          const next = { ...prev };
          delete next[payload.turnId];
          return next;
        });
        if (selectedIdRef.current === payload.roundtableId) {
          void refreshDetail(payload.roundtableId);
        }
        return;
      }
      setStreamingByTurn(prev => {
        const existing = prev[payload.turnId];
        const nextContent = typeof payload.content === "string"
          ? payload.content
          : `${existing?.content ?? ""}${payload.delta ?? ""}`;
        if (existing?.content === nextContent && existing?.roundtableId === payload.roundtableId) return prev;
        return {
          ...prev,
          [payload.turnId]: { roundtableId: payload.roundtableId, content: nextContent },
        };
      });
      if (selectedIdRef.current === payload.roundtableId && feedRef.current) {
        const el = feedRef.current;
        const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
        if (nearBottom) el.scrollTop = el.scrollHeight;
      }
    };
    window.addEventListener("creaone:roundtable-turn-delta", onDelta);
    return () => {
      window.removeEventListener("creaone:roundtable-turn-delta", onDelta);
    };
  }, [refreshDetail]);

  // 运行中兜底轻量轮询，确保即使极端环境丢失 SSE 也能同步进度（流式正文已由 SSE 实时驱动）
  useEffect(() => {
    if (!detail || !["proposing", "reviewing", "synthesizing"].includes(detail.status)) return;
    const id = detail.id;
    const interval = window.setInterval(() => {
      if (selectedIdRef.current === id) void refreshDetail(id);
    }, 4000);
    return () => window.clearInterval(interval);
  }, [detail?.id, detail?.status, refreshDetail]);

  const selectRoundtable = async (id: string) => {
    if (selectedIdRef.current === id && detail?.id === id) return;
    selectedIdRef.current = id;
    setSelectedId(id);
    setMentionMenuOpen(false);
    setRenaming(false);
    if (detail?.id !== id) setDetail(null);
    if (window.innerWidth <= 790) setSidebarOpen(false);
    await refreshDetail(id);
  };

  const filteredList = useMemo(() => {
    const q = search.trim().toLowerCase();
    return list.filter(item =>
      (showArchived ? Boolean(item.archivedAt) : !item.archivedAt) &&
      (!q || item.title.toLowerCase().includes(q) || (item.workspaceName ?? "").toLowerCase().includes(q)),
    );
  }, [list, search, showArchived]);

  const botEligibility = useCallback((bot: BotProfile, workspaceId: string, mode: RoundtableMode) => {
    if (!bot.enabled || bot.archivedAt) return { ok: false, reason: "Bot 已停用或归档" };
    if (!botCanAccessWorkspace(bot, workspaceId)) {
      return { ok: false, reason: "未授权访问当前工作空间，禁止因入群扩权" };
    }
    if (mode === "deep") {
      if (!bot.allowedHarnesses.includes(bot.preferredHarnessId)) {
        return { ok: false, reason: "首选引擎不在该 Bot 授权引擎池内" };
      }
      if (!isReadOnlyVerified(bot.preferredHarnessId)) {
        return { ok: false, reason: `引擎 ${bot.preferredHarnessId} 尚未通过真实只读验收，仅允许轻量咨询` };
      }
    }
    return { ok: true, reason: "" };
  }, [isReadOnlyVerified]);

  const openCreateModal = () => {
    const ws = activeWorkspace?.id ?? workspaces[0]?.id ?? "personal";
    setNewWorkspaceId(ws);
    setNewMode("deep");
    setNewRounds(2);
    setNewMaxConc(3);
    setNewTimeoutSec(180);
    setNewTitle("");
    const eligible = bots.filter(b => botEligibility(b, ws, "deep").ok);
    const defaults = eligible.slice(0, Math.min(3, eligible.length)).map(b => b.id);
    setPickedBotIds(defaults);
    setNewHostBotId(defaults[0] ?? "");
    setCreateOpen(true);
  };

  // 当作用域或模式切换时，自动剔除不合规的已选成员
  useEffect(() => {
    if (!createOpen) return;
    setPickedBotIds(prev => {
      const next = prev.filter(id => {
        const b = bots.find(item => item.id === id);
        return Boolean(b && botEligibility(b, newWorkspaceId, newMode).ok);
      });
      if (!next.includes(newHostBotId)) setNewHostBotId(next[0] ?? "");
      return next;
    });
  }, [createOpen, newWorkspaceId, newMode, bots, botEligibility, newHostBotId]);

  const submitCreate = async () => {
    if (pickedBotIds.length < 2 || pickedBotIds.length > 5 || !newHostBotId || busy) return;
    setBusy(true);
    try {
      const wsName = workspaces.find(w => w.id === newWorkspaceId)?.name ?? newWorkspaceId;
      const created = await apiClient.createBotRoundtable({
        workspaceId: newWorkspaceId,
        title: newTitle.trim() || `圆桌讨论 · ${wsName}`,
        mode: newMode,
        plannedRounds: newRounds,
        memberBotIds: pickedBotIds,
        hostBotId: newHostBotId,
        maxConcurrency: newMaxConc,
        memberTimeoutMs: newTimeoutSec * 1000,
      });
      setCreateOpen(false);
      setShowArchived(false);
      selectedIdRef.current = created.id;
      ++detailRequestSeqRef.current;
      setSelectedId(created.id);
      setDetail(created);
      await loadList(created.id);
      pushToast("圆桌讨论已创建");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "创建圆桌失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const handleSend = async () => {
    if (!detail || !draft.trim() || busy) return;
    const targetId = detail.id;
    const content = draft.trim();
    const targetBotId = mentionBotId;
    setBusy(true);
    try {
      const res = await apiClient.sendBotRoundtableMessage(targetId, {
        content,
        ...(targetBotId ? { targetBotId } : {}),
        expectedRevision: detail.revision,
      });
      setDraftsById(prev => ({ ...prev, [targetId]: "" }));
      setMentionById(prev => ({ ...prev, [targetId]: null }));
      setMentionMenuOpen(false);
      if (selectedIdRef.current === targetId) {
        ++detailRequestSeqRef.current;
        setDetail(res.roundtable);
        window.setTimeout(() => {
          if (feedRef.current) feedRef.current.scrollTop = feedRef.current.scrollHeight;
        }, 50);
      }
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "发送失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const handleControl = async (action: "pause" | "resume" | "stop" | "finalize_now", hostBotId?: string) => {
    if (!detail || busy) return;
    const targetId = detail.id;
    setBusy(true);
    try {
      const next = await apiClient.controlBotRoundtable(targetId, {
        action,
        ...(hostBotId ? { hostBotId } : {}),
        expectedRevision: detail.revision,
      });
      applyDetailIfCurrent(next, targetId);
      const tips: Record<typeof action, string> = {
        pause: "已软暂停：不再派发新成员，运行中调用将自然收尾",
        resume: "已恢复讨论进度",
        stop: "已停止讨论并取消未完成调用",
        finalize_now: "已触发提前定稿，仅使用已完成提案汇总",
      };
      pushToast(tips[action]);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "控制操作失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const startRename = () => {
    if (!detail) return;
    setRenameDraft(detail.title);
    setRenaming(true);
  };

  const commitRename = async () => {
    if (!detail) { setRenaming(false); return; }
    const targetId = detail.id;
    const next = renameDraft.trim();
    setRenaming(false);
    if (!next || next === detail.title) return;
    try {
      const saved = await apiClient.updateBotRoundtable(targetId, {
        title: next,
        expectedRevision: detail.revision,
      });
      applyDetailIfCurrent(saved, targetId);
      await loadList(saved.id);
      pushToast("圆桌已重命名");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "重命名失败", "error");
    }
  };

  const handleArchiveToggle = async () => {
    if (!detail) return;
    const targetId = detail.id;
    try {
      const saved = await apiClient.updateBotRoundtable(targetId, {
        archived: !detail.archivedAt,
        expectedRevision: detail.revision,
      });
      applyDetailIfCurrent(saved, targetId);
      await loadList(saved.id);
      pushToast(saved.archivedAt ? "圆桌已归档（讨论历史与方案版本已保留）" : "已取消归档");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "归档操作失败", "error");
    }
  };

  const handleSwitchHost = async (botId: string) => {
    if (!detail) return;
    const targetId = detail.id;
    try {
      const saved = await apiClient.updateBotRoundtable(targetId, {
        hostBotId: botId,
        expectedRevision: detail.revision,
      });
      applyDetailIfCurrent(saved, targetId);
      pushToast("已切换主持 Bot");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "切换主持失败", "error");
    }
  };

  const handleRetryTurn = async (turnId: string) => {
    if (!detail || busy) return;
    const targetId = detail.id;
    setBusy(true);
    try {
      const next = await apiClient.retryBotRoundtableTurn(targetId, turnId);
      applyDetailIfCurrent(next, targetId);
      pushToast("已单独重试该成员");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "单成员重试失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const handleSkipTurn = async (turnId: string) => {
    if (!detail || busy) return;
    const targetId = detail.id;
    setBusy(true);
    try {
      const next = await apiClient.skipBotRoundtableTurn(targetId, turnId);
      applyDetailIfCurrent(next, targetId);
      pushToast("已跳过该成员");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "跳过失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const handleCopyArtifact = async (artifact: BotRoundtableArtifact) => {
    const ok = await copyTextToClipboard(artifact.markdown);
    pushToast(ok ? `已复制方案 v${artifact.version} Markdown` : "复制失败", ok ? "info" : "error");
  };

  const handleExportArtifact = async (artifact: BotRoundtableArtifact) => {
    if (!detail) return;
    try {
      const { filename, markdown } = await apiClient.exportBotRoundtableArtifact(detail.id, artifact.id);
      const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
      URL.revokeObjectURL(url);
      pushToast(`已导出 ${filename}`);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "导出失败", "error");
    }
  };

  const handleConfirmArtifact = async (artifact: BotRoundtableArtifact) => {
    if (!detail) return;
    try {
      await apiClient.confirmBotRoundtableArtifact(detail.id, artifact.id, !artifact.confirmedByUser);
      await refreshDetail(detail.id);
      pushToast(artifact.confirmedByUser ? "已取消决策确认" : "已确认决策：后续追加需求将自动继承");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "确认决策失败", "error");
    }
  };

  const openTaskModal = (artifact: BotRoundtableArtifact) => {
    if (!detail) return;
    setTaskArtifact(artifact);
    setTaskTitle(`实施：${detail.title}（v${artifact.version}）`);
    setTaskAssigneeBotId(detail.hostBotId);
  };

  const submitTaskCard = async () => {
    if (!detail || !taskArtifact || busy) return;
    setBusy(true);
    try {
      const res = await apiClient.createTaskFromRoundtableArtifact(detail.id, taskArtifact.id, {
        title: taskTitle.trim() || undefined,
        assigneeBotId: taskAssigneeBotId || undefined,
        priority: "normal",
      });
      setTaskArtifact(null);
      await refreshDetail(detail.id);
      pushToast(res.deduplicated
        ? `已关联既有任务卡 ${res.task.id.slice(0, 8)}（幂等防重）`
        : `已创建实施任务卡 ${res.task.id.slice(0, 8)}，请在任务中心确认启动`);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "创建任务卡失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const isRunning = Boolean(detail && ["proposing", "reviewing", "synthesizing"].includes(detail.status));
  const latestRound = detail?.rounds[detail.rounds.length - 1];
  const hostMember = detail?.members.find(m => m.botId === detail.hostBotId);
  const mentionMember = detail?.members.find(m => m.botId === mentionBotId);
  const narrowOverlay = typeof window !== "undefined" && (
    (window.innerWidth <= 1120 && inspectorOpen) || (window.innerWidth <= 790 && sidebarOpen)
  );

  const stepClass = (step: "proposing" | "reviewing" | "synthesizing") => {
    if (!detail || !latestRound) return "";
    if (detail.status === "completed") return "done";
    if (detail.status === "failed" && latestRound.stage === step) return "err";
    const order = ["proposing", "reviewing", "synthesizing"] as const;
    const cur = detail.status === "paused" ? (latestRound.pausedFromStage ?? latestRound.stage) : latestRound.stage;
    const curIdx = order.indexOf(cur as typeof order[number]);
    const idx = order.indexOf(step);
    if (idx < curIdx) return "done";
    if (idx === curIdx) {
      return ["paused", "stopped", "interrupted", "budget_exhausted"].includes(detail.status) ? "warn" : "active";
    }
    return "";
  };

  const renderTurnCard = (turn: BotRoundtableTurn) => {
    if (!detail) return null;
    const isHost = turn.botId === detail.hostBotId;
    const isFinal = turn.stage === "synthesizing" && turn.status === "succeeded";
    const artifact = isFinal ? detail.artifacts.find(a => a.sourceTurnId === turn.id) : undefined;
    const cardStateCls = isFinal ? "final"
      : (turn.status === "failed" || turn.status === "timed_out") ? "failed"
        : turn.status === "interrupted" ? "interrupted" : "";
    return (
      <article key={turn.id} className={`rt-turn-card ${cardStateCls}`}>
        <div className="rt-turn-head">
          <div className="rt-turn-author">
            <span className="bot-msg-avatar" aria-hidden="true">
              {turn.botAvatar?.trim() ? turn.botAvatar.trim().slice(0, 2) : <Bot size={13} />}
            </span>
            <strong>{turn.botName ?? turn.botId}</strong>
            {isHost && <span className="pc-chip pc-chip-blue">主持</span>}
            <span className={`pc-chip ${turn.executionMode === "light_consult" ? "pc-chip-amber" : "pc-chip-muted"}`}>
              {harnessDisplay(turn.harnessId, turn.executionMode)}
              {turn.modelId ? ` · ${turn.modelId}` : ""}
            </span>
            {turn.externalSessionId && (
              <span className="pc-chip pc-chip-muted" title="真实外部引擎独立线程 ID">
                <code>{turn.externalSessionId.slice(0, 10)}</code>
              </span>
            )}
            <span className={`pc-chip ${
              turn.status === "succeeded" ? "pc-chip-green"
                : turn.status === "running" ? "pc-chip-blue"
                  : (turn.status === "failed" || turn.status === "timed_out") ? "pc-chip-red"
                    : "pc-chip-amber"
            }`}>{turnStatusLabel[turn.status] ?? turn.status}</span>
          </div>
          <div className="rt-turn-stats">
            <span>{fmtMs(turn.durationMs)}</span>
            <span>{fmtTokens(turn.inputTokens, turn.outputTokens)}</span>
          </div>
        </div>

        {turn.status === "queued" && <p className="pc-muted">等待调度派发…</p>}
        {turn.status === "running" && (() => {
          const liveEntry = streamingByTurn[turn.id];
          const liveText = liveEntry && liveEntry.roundtableId === detail.id ? liveEntry.content : "";
          return liveText ? (
            <div className="rt-stream-body">
              <RoundtableMarkdown content={liveText} />
              <div className="rt-stream-indicator">
                <span className="rt-stream-dot" aria-hidden="true" />
                <span>正在流式输出…</span>
              </div>
            </div>
          ) : (
            <p className="pc-muted">
              正在通过 {harnessDisplay(turn.harnessId, turn.executionMode)} 执行只读分析…
            </p>
          );
        })()}
        {(turn.status === "failed" || turn.status === "timed_out" || turn.status === "interrupted" || turn.status === "cancelled") && (
          <div className="rt-failed-block">
            <p className="pc-error" style={{ margin: 0 }}>{turn.errorMessage || "执行异常中断"}</p>
            {turn.contentMarkdown && (
              <div className="rt-partial-box">
                <div className="rt-partial-label">中断前已输出的部分内容（未完成，不会参与互评或定稿）</div>
                <RoundtableMarkdown content={turn.contentMarkdown} />
              </div>
            )}
          </div>
        )}
        {turn.status === "skipped" && <p className="pc-muted">已跳过该成员本阶段发言。</p>}
        {turn.status === "succeeded" && (
          <>
            {!isFinal && turn.summaryText && (
              <div className="rt-turn-summary">
                <strong>结构化摘要</strong>：{turn.summaryText}
              </div>
            )}
            <RoundtableMarkdown content={turn.contentMarkdown} />
          </>
        )}

        <div className="rt-turn-foot">
          <span className="pc-muted">
            {isFinal && artifact ? `方案 v${artifact.version} · 不可变归档` : `独立圆桌会话 · attempt #${turn.attempt}`}
          </span>
          <div className="rt-turn-actions">
            {["failed", "timed_out", "interrupted", "cancelled"].includes(turn.status) && (
              <>
                <button type="button" className="primary rt-btn-sm" disabled={busy}
                  onClick={() => void handleRetryTurn(turn.id)}>单独重试</button>
                <button type="button" className="pc-ghost" disabled={busy}
                  onClick={() => void handleSkipTurn(turn.id)}>跳过</button>
              </>
            )}
            {isFinal && artifact && (
              <>
                <button type="button" className="pc-ghost" onClick={() => void handleCopyArtifact(artifact)}>
                  <Copy size={12} />复制 MD
                </button>
                <button type="button" className="pc-ghost" onClick={() => void handleExportArtifact(artifact)}>
                  <Download size={12} />导出 .md
                </button>
                <button type="button" className="pc-ghost" onClick={() => void handleConfirmArtifact(artifact)}>
                  <Check size={12} />{artifact.confirmedByUser ? "已确认决策" : "确认决策"}
                </button>
                <button type="button" className="primary rt-btn-sm"
                  onClick={() => openTaskModal(artifact)}>
                  {artifact.linkedTaskId ? "已建任务卡" : "转为实施任务卡"}
                </button>
              </>
            )}
            {turn.status === "succeeded" && !isFinal && (
              <button type="button" className="pc-ghost" onClick={() => {
                setMentionBotId(turn.botId);
                textareaRef.current?.focus();
              }}>@ 追问</button>
            )}
          </div>
        </div>
      </article>
    );
  };

  return (
    <div className={`rt-shell ${sidebarOpen ? "" : "rt-no-left"} ${inspectorOpen ? "" : "rt-no-right"}`}>
      {/* 左栏：圆桌列表 */}
      <nav className="rt-sidebar" aria-label="圆桌讨论列表">
        <div className="rt-sidebar-top">
          <div className="rt-search">
            <Search size={13} />
            <input value={search} onChange={e => setSearch(e.target.value)} placeholder="搜索圆桌或工作空间…" />
          </div>
          <button type="button" className="primary rt-btn-md" onClick={openCreateModal}>
            <Plus size={13} />新建
          </button>
        </div>
        <div className="rt-list">
          {loading && !filteredList.length && <p className="pc-muted" style={{ padding: 12 }}>正在加载圆桌…</p>}
          {!loading && !filteredList.length && (
            <div className="pc-empty" style={{ padding: 18 }}>
              <Users size={22} />
              <strong>{showArchived ? "暂无已归档圆桌" : "还没有圆桌讨论"}</strong>
              <span>选择 2–5 个真实引擎 Bot 发起跨引擎方案评审。</span>
              {!showArchived && (
                <button type="button" className="primary" onClick={openCreateModal}><Plus size={14} />新建圆桌讨论</button>
              )}
            </div>
          )}
          {filteredList.map(item => (
            <button key={item.id} type="button"
              className={`rt-list-item ${item.id === selectedId ? "selected" : ""}`}
              onClick={() => void selectRoundtable(item.id)}>
              <div className="rt-list-item-head">
                <span className="rt-list-item-title">{item.title}</span>
                <span className={`pc-chip ${
                  item.status === "completed" ? "pc-chip-green"
                    : ["proposing", "reviewing", "synthesizing"].includes(item.status) ? "pc-chip-blue"
                      : item.status === "failed" ? "pc-chip-red" : "pc-chip-amber"
                }`}>{statusLabel[item.status] ?? item.status}</span>
              </div>
              <div className="rt-list-item-meta">
                <span>{item.members.length} 位 Bot · {item.plannedRounds} 轮</span>
                <span className="pc-chip">{item.mode === "deep" ? "深度只读" : "轻量咨询"}</span>
              </div>
              <div className="rt-list-item-meta">
                <span>{item.workspaceName ?? item.workspaceId}</span>
                <span>{fmtMs(item.usage.totalDurationMs)}</span>
              </div>
            </button>
          ))}
        </div>
        <div className="rt-sidebar-foot">
          <span>{showArchived ? "已归档圆桌" : "活跃圆桌"}</span>
          <button type="button" className="pc-ghost" onClick={() => setShowArchived(prev => !prev)}>
            {showArchived ? "返回活跃列表" : "查看已归档"}
          </button>
        </div>
      </nav>

      {/* 中栏：主讨论区 */}
      <main className="rt-stage" aria-label="圆桌讨论主区">
        {!detail ? (
          <div className="pc-empty" style={{ margin: "auto" }}>
            <Users size={28} />
            <strong>选择或新建一个圆桌讨论</strong>
            <span>宿主统一调度独立提案、交叉评审与主持定稿，默认只读且会话严格隔离。</span>
            <button type="button" className="primary" onClick={openCreateModal}><Plus size={14} />新建圆桌讨论</button>
          </div>
        ) : (
          <>
            <header className="rt-stage-head">
              <div className="rt-stage-head-row">
                <div className="rt-stage-title-wrap">
                  <button type="button" className="pc-ghost" title="切换左侧圆桌列表"
                    onClick={() => setSidebarOpen(prev => !prev)}><PanelLeft size={14} /></button>
                  {renaming ? (
                    <input
                      aria-label="重命名圆桌讨论"
                      value={renameDraft}
                      autoFocus
                      style={{ height: 26, padding: "0 8px", borderRadius: 6, border: "1px solid var(--accent)", minWidth: 160 }}
                      onChange={e => setRenameDraft(e.target.value)}
                      onBlur={() => void commitRename()}
                      onKeyDown={e => {
                        if (e.key === "Enter") void commitRename();
                        if (e.key === "Escape") setRenaming(false);
                      }}
                    />
                  ) : (
                    <>
                      <h3 className="rt-stage-title" title={detail.title}>{detail.title}</h3>
                      <button type="button" className="pc-ghost" title="重命名" onClick={startRename}>
                        <Pencil size={13} />
                      </button>
                    </>
                  )}
                  <span className={`pc-chip ${detail.mode === "deep" ? "pc-chip-blue" : "pc-chip-amber"}`}>
                    {detail.mode === "deep" ? "深度只读" : "轻量咨询"}
                  </span>
                  <span className="pc-chip rt-ws-chip">{detail.workspaceName ?? detail.workspaceId}</span>
                  <span className="pc-chip">{statusLabel[detail.status] ?? detail.status}</span>
                </div>
                <div className="rt-stage-actions">
                  {isRunning && (
                    <>
                      <button type="button" className="pc-ghost" disabled={busy} onClick={() => void handleControl("pause")}>
                        <Pause size={13} />暂停
                      </button>
                      <button type="button" className="pc-ghost" disabled={busy} onClick={() => void handleControl("stop")}>
                        <Square size={13} />停止
                      </button>
                      <button type="button" className="primary rt-btn-sm" disabled={busy}
                        onClick={() => void handleControl("finalize_now")}>立即定稿</button>
                    </>
                  )}
                  {(detail.status === "paused" || detail.status === "interrupted") && (
                    <>
                      <button type="button" className="primary rt-btn-sm" disabled={busy}
                        onClick={() => void handleControl("resume")}><Play size={13} />继续</button>
                      <button type="button" className="pc-ghost" disabled={busy}
                        onClick={() => void handleControl("finalize_now")}>立即定稿</button>
                    </>
                  )}
                  {detail.status === "stopped" && latestRound && (
                    <button type="button" className="primary rt-btn-sm" disabled={busy}
                      onClick={() => void handleControl("finalize_now")}>基于已有结果定稿</button>
                  )}
                  <button type="button" className="pc-ghost" title={detail.archivedAt ? "取消归档" : "归档"}
                    onClick={() => void handleArchiveToggle()}><Archive size={13} /></button>
                  <button type="button" className="pc-ghost" title="显示/隐藏成员与方案检查器"
                    onClick={() => setInspectorOpen(prev => !prev)}><PanelRight size={14} /></button>
                </div>
              </div>
              <div className="rt-stepper">
                <div className="rt-stepper-steps">
                  <span className={`rt-step-pill ${stepClass("proposing")}`}>1. 独立提案</span>
                  {detail.plannedRounds >= 2 && (
                    <>
                      <span>→</span>
                      <span className={`rt-step-pill ${stepClass("reviewing")}`}>
                        2. 交叉评审{detail.plannedRounds === 3 ? " (2轮递进)" : ""}
                      </span>
                    </>
                  )}
                  <span>→</span>
                  <span className={`rt-step-pill ${stepClass("synthesizing")}`}>
                    {detail.plannedRounds >= 2 ? "3" : "2"}. 定稿（{hostMember?.botName ?? "主持"}）
                  </span>
                </div>
                <div className="rt-stepper-metrics">
                  <span>耗时 <strong>{fmtMs(detail.usage.totalDurationMs)}</strong></span>
                  <span>调用 <strong>{detail.usage.callsUsed}/{detail.usage.callBudget}</strong></span>
                  <span>方案 <strong>{detail.latestArtifactVersion ? `v${detail.latestArtifactVersion}` : "待定稿"}</strong></span>
                </div>
              </div>
            </header>

            <div className="rt-feed" ref={feedRef}>
              <div className="rt-feed-inner">
                {detail.rounds.length === 0 ? (
                  <div className="pc-empty" style={{ padding: 28 }}>
                    <Users size={24} />
                    <strong>圆桌已就绪（{detail.members.length} 位成员）</strong>
                    <span>在下方输入需求开始独立提案，或使用 @ 指定单个成员定向追问。</span>
                  </div>
                ) : detail.rounds.map(round => (
                  <div key={round.id} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    <div className="rt-round-divider">
                      第 {round.roundIndex} 轮（rev {round.revision}）· {round.kind === "mention" ? "定向 @追问" : "宿主编排讨论"}
                    </div>
                    <div className="rt-user-bubble">{round.userPrompt}</div>

                    {round.turns.filter(t => t.stage === "proposing").length > 0 && (
                      <>
                        <div className="rt-stage-tag">阶段一 · 独立提案（成员并行分析，互不可见）</div>
                        {round.turns.filter(t => t.stage === "proposing").map(renderTurnCard)}
                      </>
                    )}
                    {round.turns.filter(t => t.stage === "reviewing" && (t.reviewPass || 1) === 1).length > 0 && (
                      <>
                        <div className="rt-stage-tag">阶段二 · 第 1 轮交叉评审（仅传递结构化提案摘要）</div>
                        {round.turns.filter(t => t.stage === "reviewing" && (t.reviewPass || 1) === 1).map(renderTurnCard)}
                      </>
                    )}
                    {round.turns.filter(t => t.stage === "reviewing" && t.reviewPass >= 2).length > 0 && (
                      <>
                        <div className="rt-stage-tag">阶段二 · 第 2 轮收敛修订评审（聚焦具体争议点）</div>
                        {round.disputeDigest.length > 0 && (
                          <div className="rt-turn-summary">
                            <strong>本轮争议清单</strong>
                            <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
                              {round.disputeDigest.map((item, idx) => <li key={idx}>{item}</li>)}
                            </ul>
                          </div>
                        )}
                        {round.turns.filter(t => t.stage === "reviewing" && t.reviewPass >= 2).map(renderTurnCard)}
                      </>
                    )}
                    {round.turns.filter(t => t.stage === "synthesizing").length > 0 && (
                      <>
                        <div className="rt-stage-tag">阶段三 · 主持定稿（汇总共识、保留有依据分歧）</div>
                        {round.turns.filter(t => t.stage === "synthesizing").map(renderTurnCard)}
                      </>
                    )}
                    {round.turns.filter(t => t.stage === "mention").length > 0 && (
                      <>
                        <div className="rt-stage-tag">定向追问回复</div>
                        {round.turns.filter(t => t.stage === "mention").map(renderTurnCard)}
                      </>
                    )}

                    {round.stage === "budget_exhausted" && (
                      <div className="rt-banner" role="status">
                        <div>
                          <strong>预算已耗尽，未执行主持定稿（绝不突破限额或伪称定稿成功）</strong>
                          <div className="pc-muted">所有已完成提案与评审已保留；可提高预算或切换有日预算余额的主持后重试。</div>
                        </div>
                      </div>
                    )}
                    {round.stage === "failed" && (
                      <div className="rt-banner error" role="alert">
                        <div>
                          <strong>本轮未能产出有效结果</strong>
                          <div className="pc-muted">请针对单个失败成员重试、跳过或切换暂代主持后继续。</div>
                        </div>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <div className="rt-composer-dock">
              <div className="rt-composer-wrap">
                {mentionMenuOpen && (
                  <div className="rt-mention-popover" role="listbox" aria-label="选择定向追问成员">
                    {detail.members.map(member => (
                      <button key={member.botId} type="button" className="rt-mention-item"
                        onClick={() => {
                          setMentionBotId(member.botId);
                          setMentionMenuOpen(false);
                          setDraft(prev => prev.endsWith("@") ? prev.slice(0, -1) : prev);
                          textareaRef.current?.focus();
                        }}>
                        <span className="bot-msg-avatar">
                          {member.botAvatar?.trim() ? member.botAvatar.trim().slice(0, 2) : <Bot size={12} />}
                        </span>
                        <strong>{member.botName}</strong>
                        <span className="pc-chip" style={{ marginLeft: "auto" }}>
                          {detail.mode === "light" ? "内置模型咨询" : harnessDisplay(member.preferredHarnessId)}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
                <div className="rt-composer-box">
                  {mentionMember && (
                    <div className="rt-mention-pill">
                      <span>定向追问 @{mentionMember.botName}</span>
                      <button type="button" aria-label="取消定向追问" style={{ padding: 0 }}
                        onClick={() => setMentionBotId(null)}><X size={12} /></button>
                    </div>
                  )}
                  <textarea
                    ref={textareaRef}
                    rows={1}
                    value={draft}
                    onChange={e => {
                      const val = e.target.value;
                      setDraft(val);
                      if (val.endsWith("@")) setMentionMenuOpen(true);
                    }}
                    onKeyDown={e => {
                      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        void handleSend();
                      }
                    }}
                    placeholder={mentionMember
                      ? `向 ${mentionMember.botName} 发起定向追问（仅唤醒该成员）…`
                      : "输入需求或追加需求开启新一轮讨论，或点击 @ 指定单个 Bot…"}
                  />
                  <div className="rt-composer-bar">
                    <div className="rt-composer-left">
                      <button type="button" className="pc-ghost" onClick={() => setMentionMenuOpen(prev => !prev)}>
                        @ 指定 Bot
                      </button>
                      <span className={`pc-chip ${detail.mode === "deep" ? "pc-chip-green" : "pc-chip-amber"}`}>
                        <ShieldCheck size={11} />
                        {detail.mode === "deep" ? "默认只读 · 禁止递归派单" : "内置模型咨询 · 不读代码"}
                      </span>
                      <span className="pc-muted rt-composer-hint">普通发送开启新一轮并继承已确认决策</span>
                    </div>
                    <button type="button" className="primary rt-btn-sm"
                      disabled={busy || !draft.trim() || isRunning}
                      onClick={() => void handleSend()}>
                      <Send size={13} />发送
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </>
        )}
      </main>

      {narrowOverlay && (
        <div className="rt-scrim" onClick={() => {
          if (window.innerWidth <= 1120) setInspectorOpen(false);
          if (window.innerWidth <= 790) setSidebarOpen(false);
        }} />
      )}

      {/* 右栏检查器：成员与预算 / 方案版本 */}
      <aside className="rt-inspector" aria-label="成员与方案检查器">
        <div className="rt-ins-tabs">
          <div className="rt-ins-tab-list" role="tablist">
            <button type="button" className={inspectorTab === "members" ? "active" : ""}
              onClick={() => setInspectorTab("members")}>成员与预算</button>
            <button type="button" className={inspectorTab === "versions" ? "active" : ""}
              onClick={() => setInspectorTab("versions")}>方案与决策</button>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 4, marginBottom: 6 }}>
            {detail && (
              <button type="button" className="pc-ghost" title="刷新" onClick={() => void refreshDetail(detail.id)}>
                <RefreshCw size={12} />
              </button>
            )}
            <button type="button" className="pc-ghost" title="关闭检查器" onClick={() => setInspectorOpen(false)}>
              <X size={13} />
            </button>
          </div>
        </div>
        <div className="rt-ins-body">
          {!detail ? (
            <p className="pc-muted">选择圆桌后查看成员状态、预算与方案版本。</p>
          ) : inspectorTab === "members" ? (
            <>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <strong className="rt-section-title">成员状态（{detail.members.length}/5）</strong>
                {detail.members.map(member => {
                  const isHost = member.botId === detail.hostBotId;
                  return (
                    <div key={member.botId} className="rt-member-card">
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                          <span className="bot-msg-avatar">
                            {member.botAvatar?.trim() ? member.botAvatar.trim().slice(0, 2) : <Bot size={12} />}
                          </span>
                          <strong className="rt-member-name">{member.botName}</strong>
                          {isHost && <span className="pc-chip pc-chip-blue">主持</span>}
                        </div>
                        <span className="pc-chip">
                          {member.latestStatus ? (turnStatusLabel[member.latestStatus] ?? member.latestStatus) : "就绪"}
                        </span>
                      </div>
                      <div className="pc-muted">
                        {detail.mode === "light" ? "内置模型咨询" : harnessDisplay(member.preferredHarnessId)}
                        {member.modelId ? ` · ${member.modelId}` : ""}
                      </div>
                      <div className="pc-muted">
                        耗时 {fmtMs(member.totalDurationMs)} · {member.usageUnknown && member.totalInputTokens === null
                          ? "引擎未上报"
                          : fmtTokens(member.totalInputTokens, member.totalOutputTokens)}
                      </div>
                      <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                        {!isHost && (
                          <button type="button" className="pc-ghost" onClick={() => void handleSwitchHost(member.botId)}>
                            设为暂代主持
                          </button>
                        )}
                        <button type="button" className="pc-ghost" onClick={() => {
                          setMentionBotId(member.botId);
                          if (window.innerWidth <= 1120) setInspectorOpen(false);
                          textareaRef.current?.focus();
                        }}>@ 追问</button>
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="rt-budget-card">
                <strong className="rt-section-title">预算与定稿预留额度</strong>
                <div className="rt-budget-row">
                  <span>调用次数（讨论上限 {detail.usage.discussionCallLimit} + 预留 {detail.usage.synthesisCallReserve}）</span>
                  <span>{detail.usage.callsUsed}/{detail.usage.callBudget}</span>
                </div>
                <div className="rt-bar-track">
                  <div className="rt-bar-fill" style={{
                    width: `${Math.min(100, Math.round((detail.usage.callsUsed / Math.max(1, detail.usage.callBudget)) * 100))}%`,
                  }} />
                  <div className="rt-bar-fill reserve" style={{
                    width: `${Math.round((detail.usage.synthesisCallReserve / Math.max(1, detail.usage.callBudget)) * 100)}%`,
                  }} />
                </div>
                <div className="pc-muted">
                  已知累计 Token：{detail.usage.knownTotalTokens.toLocaleString()}
                  {detail.usage.hasUnknownUsage ? "（部分成员引擎未上报）" : ""}
                  {detail.usage.tokenBudget ? ` / ${detail.usage.tokenBudget.toLocaleString()}（定稿预留 ${detail.usage.synthesisTokenReserve.toLocaleString()}）` : ""}
                </div>
                <div className="pc-muted">
                  并发上限 {detail.maxConcurrency} · 单成员超时 {Math.round(detail.memberTimeoutMs / 1000)}s
                </div>
              </div>
            </>
          ) : (
            <>
              <strong className="rt-section-title">方案版本历史（{detail.artifacts.length}）</strong>
              {detail.artifacts.length === 0 ? (
                <p className="pc-muted">尚无定稿方案。</p>
              ) : [...detail.artifacts].reverse().map((art, idx) => (
                <div key={art.id} className={`rt-version-card ${idx === 0 ? "current" : ""}`}>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 6, alignItems: "center" }}>
                    <strong className="rt-member-name">{art.title}</strong>
                    <span className={`pc-chip ${art.confirmedByUser ? "pc-chip-green" : "pc-chip-muted"}`}>
                      {art.confirmedByUser ? "已确认" : "待确认"}
                    </span>
                  </div>
                  <div className="pc-muted">
                    v{art.version} · {new Date(art.createdAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                    {art.linkedTaskId ? ` · 任务卡 ${art.linkedTaskId.slice(0, 8)}` : ""}
                  </div>
                  <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                    <button type="button" className="pc-ghost" onClick={() => void handleCopyArtifact(art)}>复制</button>
                    <button type="button" className="pc-ghost" onClick={() => void handleExportArtifact(art)}>导出 .md</button>
                    <button type="button" className="primary rt-btn-sm" onClick={() => openTaskModal(art)}>
                      {art.linkedTaskId ? "已建卡" : "转任务卡"}
                    </button>
                  </div>
                </div>
              ))}
            </>
          )}
        </div>
      </aside>

      {/* 新建圆桌弹窗 */}
      {createOpen && (
        <div className="pc-modal-backdrop" role="presentation" onMouseDown={e => {
          if (e.target === e.currentTarget && !busy) setCreateOpen(false);
        }}>
          <div className="pc-modal pc-modal-wide" role="dialog" aria-modal="true" aria-label="新建圆桌讨论">
            <header>
              <h3>新建圆桌讨论</h3>
              <button type="button" className="icon-btn" onClick={() => setCreateOpen(false)}><X size={16} /></button>
            </header>
            <label className="pc-field">
              <span>讨论主题</span>
              <input value={newTitle} onChange={e => setNewTitle(e.target.value)} placeholder="例如：跨引擎写通道并发与只读隔离方案" />
            </label>
            <div className="pc-row">
              <label className="pc-field">
                <span>讨论作用域</span>
                <select value={newWorkspaceId} onChange={e => setNewWorkspaceId(e.target.value)}>
                  {workspaces.map(w => (
                    <option key={w.id} value={w.id}>
                      {w.kind === "personal" ? `${w.name}（无代码上下文）` : `项目：${w.name}`}
                    </option>
                  ))}
                </select>
              </label>
              <label className="pc-field">
                <span>讨论模式</span>
                <select value={newMode} onChange={e => setNewMode(e.target.value as RoundtableMode)}>
                  <option value="deep">深度方案讨论（真实引擎 · 默认只读）</option>
                  <option value="light">轻量咨询（内置模型快速咨询 · 不读代码）</option>
                </select>
              </label>
            </div>
            <div className="pc-row">
              <label className="pc-field">
                <span>讨论轮数</span>
                <select value={newRounds} onChange={e => setNewRounds(Number(e.target.value))}>
                  <option value={1}>1 轮（独立提案 → 主持定稿）</option>
                  <option value={2}>2 轮 · 默认（独立提案 → 1 轮交叉评审 → 定稿）</option>
                  <option value={3}>3 轮（独立提案 → 2 轮递增争议评审 → 定稿）</option>
                </select>
              </label>
              <label className="pc-field">
                <span>单成员超时 / 并发</span>
                <select value={`${newTimeoutSec}-${newMaxConc}`} onChange={e => {
                  const [t, c] = e.target.value.split("-").map(Number);
                  setNewTimeoutSec(t);
                  setNewMaxConc(c);
                }}>
                  <option value="180-3">180s 超时 · 最多 3 成员并行</option>
                  <option value="120-2">120s 超时 · 最多 2 成员并行</option>
                  <option value="60-3">60s 超时 · 最多 3 成员并行</option>
                </select>
              </label>
            </div>
            <div className="pc-field">
              <span>选择 2–5 个已有 Bot（按作用域与真实只读能力自动核验）</span>
              <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 220, overflow: "auto" }}>
                {bots.map(bot => {
                  const check = botEligibility(bot, newWorkspaceId, newMode);
                  const checked = pickedBotIds.includes(bot.id);
                  return (
                    <label key={bot.id} style={{
                      display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8,
                      padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border-hairline)",
                      opacity: check.ok ? 1 : 0.52,
                    }}>
                      <span style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                        <input type="checkbox" checked={checked} disabled={!check.ok}
                          onChange={e => {
                            if (e.target.checked) {
                              if (pickedBotIds.length >= 5) { pushToast("单场圆桌最多选择 5 个 Bot"); return; }
                              const next = [...pickedBotIds, bot.id];
                              setPickedBotIds(next);
                              if (!newHostBotId) setNewHostBotId(bot.id);
                            } else {
                              const next = pickedBotIds.filter(id => id !== bot.id);
                              setPickedBotIds(next);
                              if (newHostBotId === bot.id) setNewHostBotId(next[0] ?? "");
                            }
                          }} />
                        <span>
                          <strong>{bot.name}</strong>{" "}
                          <span className="pc-chip">{newMode === "deep" ? harnessDisplay(bot.preferredHarnessId) : "内置模型咨询"}</span>
                          {bot.modelId && <span className="pc-chip" style={{ marginLeft: 4 }}>{bot.modelId}</span>}
                          <small style={{ display: "block", color: check.ok ? "var(--text-muted)" : "var(--red)" }}>
                            {check.ok ? (bot.purpose || "可用") : check.reason}
                          </small>
                        </span>
                      </span>
                      <span className={`pc-chip ${check.ok ? "pc-chip-green" : "pc-chip-red"}`}>
                        {check.ok ? "可用" : "不可选"}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
            <label className="pc-field">
              <span>指定主持 Bot</span>
              <select value={newHostBotId} onChange={e => setNewHostBotId(e.target.value)} disabled={pickedBotIds.length === 0}>
                {pickedBotIds.map(id => {
                  const b = bots.find(item => item.id === id);
                  return <option key={id} value={id}>{b?.name ?? id}</option>;
                })}
              </select>
            </label>
            <footer>
              <span className="pc-muted">已选 {pickedBotIds.length} 名成员（需 2–5 名）</span>
              <div style={{ display: "flex", gap: 8 }}>
                <button type="button" onClick={() => setCreateOpen(false)}>取消</button>
                <button type="button" className="primary" disabled={busy || pickedBotIds.length < 2 || !newHostBotId}
                  onClick={() => void submitCreate()}>创建圆桌</button>
              </div>
            </footer>
          </div>
        </div>
      )}

      {/* 转为实施任务卡确认弹窗 */}
      {taskArtifact && detail && (
        <div className="pc-modal-backdrop" role="presentation" onMouseDown={e => {
          if (e.target === e.currentTarget && !busy) setTaskArtifact(null);
        }}>
          <div className="pc-modal" role="dialog" aria-modal="true" aria-label="确认转为实施任务卡">
            <header>
              <h3>确认转为实施任务卡</h3>
              <button type="button" className="icon-btn" onClick={() => setTaskArtifact(null)}><X size={16} /></button>
            </header>
            <label className="pc-field">
              <span>任务标题</span>
              <input value={taskTitle} onChange={e => setTaskTitle(e.target.value)} />
            </label>
            <label className="pc-field">
              <span>执行 Bot（仍遵守既有授权与审批边界）</span>
              <select value={taskAssigneeBotId} onChange={e => setTaskAssigneeBotId(e.target.value)}>
                <option value="">暂不指派（仅建任务卡）</option>
                {detail.members.map(m => (
                  <option key={m.botId} value={m.botId}>
                    {m.botName}（{harnessDisplay(m.preferredHarnessId)}）
                  </option>
                ))}
              </select>
            </label>
            <p className="pc-hint">
              幂等防重键：<code>{`roundtable:${detail.id}:plan:v${taskArtifact.version}`}</code>。讨论默认只读，确认后仅生成任务卡。
            </p>
            <footer>
              <button type="button" onClick={() => setTaskArtifact(null)}>取消</button>
              <button type="button" className="primary" disabled={busy} onClick={() => void submitTaskCard()}>确认建卡</button>
            </footer>
          </div>
        </div>
      )}
    </div>
  );
}
