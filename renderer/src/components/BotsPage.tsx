import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bot, ChevronRight, Clock3, History, Pause, Pencil, Play, Plus, Send, Settings2, ShieldCheck, X,
} from "lucide-react";
import { useOpenSession } from "../hooks/useOpenSession";
import { apiClient } from "../api/client";
import { useWorkbench } from "../stores/workbench";
import type {
  BotConsultation, BotMemory, BotMemorySuggestion, BotProfile, BotSchedule,
  CreateBotInput, ExecutionRun, MemoryBudgetSnapshot, ScheduleRule, UpdateBotInput,
} from "../types/contract";
import { resolveScheduleNextDuePreview } from "../utils/schedulePreview";
import { chooseOption, confirmAction } from "../utils/appDialog";
import "../styles/project-control.css";
import "../styles/bot-roundtable.css";
import { clearBotFocus, peekBotFocus, peekBotFocusTab, type BotFocusTab } from "../utils/botFocus";
import { BotRoundtableView } from "./BotRoundtableView";
import {
  PROJECT_CONTROL_LIVE_DEBOUNCE_MS, createEmptyBotDetailBucket, createLiveOpenHandler, isCurrentLiveResponse,
  memoryBudgetPercent, resolveBotSelection, scheduleCatchUpPolicy, scheduleCursorSensitiveChange,
  updateBotDetailBucket, type BotDetailBucket,
} from "../utils/projectControlLive";

const jobKindLabel: Record<string, string> = {
  incremental_review: "增量代码审查", regression: "回归检查", weekly_report: "周报", general: "通用任务",
};
const runStatusLabel: Record<string, string> = {
  pending: "待投递", queued: "排队中", running: "运行中", waiting_approval: "待审批",
  stopping_for_reassign: "停止中", succeeded: "成功", failed: "失败", cancelled: "已取消",
  skipped: "已跳过", interrupted: "已中断", needs_review: "需人工核对",
};
const memoryKindLabel: Record<string, string> = {
  rule: "规则", fact: "事实", experience: "经验", ephemeral: "临时",
};
const harnessOptions = [
  ["creaone-native", "CreaOne 内置 Agent"], ["codex", "Codex"], ["claude-code", "Claude Code"],
  ["pi", "Pi Agent"], ["deepseek-harness", "DeepSeek Harness"], ["opencode", "OpenCode"],
  ["antigravity", "Antigravity"], ["qoder", "Qoder"], ["mimo-code", "MiMo Code"],
] as const;
const weekdayLabels = ["日", "一", "二", "三", "四", "五", "六"];

function timeLabel(value: string | null | undefined) {
  if (!value) return "—";
  return new Date(value).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function scheduleSummary(schedule: BotSchedule) {
  const rule = schedule.normalizedRule;
  if (rule.scheduleType === "once") return `一次 · ${timeLabel(rule.runAt)}`;
  if (rule.scheduleType === "interval") {
    const minutes = rule.everyMinutes;
    return minutes % 1440 === 0 ? `每 ${minutes / 1440} 天` : minutes % 60 === 0
      ? `每 ${minutes / 60} 小时（${schedule.timezone}）` : `每 ${minutes} 分钟（${schedule.timezone}）`;
  }
  if (rule.scheduleType === "weekly") {
    return `每周 ${rule.weekdays.map(day => "周" + weekdayLabels[day]).join("、")} ${rule.time}`;
  }
  return `${rule.scheduleType === "weekdays" ? "工作日" : "每天"} ${rule.time}（${schedule.timezone}）`;
}

function botStateSummary(bot: BotProfile) {
  const availability = bot.enabled ? "可用" : "已停用";
  const schedule = bot.scheduleState === "enabled" ? "定时已开启"
    : bot.scheduleState === "paused" ? "定时暂停" : "未配置定时";
  return `${availability} · ${schedule}`;
}

function BotEditor({ bot, onClose, onSaved }: {
  bot: BotProfile | "new";
  onClose: () => void;
  onSaved: (bot: BotProfile) => void;
}) {
  const { workspaces, activeWorkspace, harnesses, pushToast } = useWorkbench();
  const existing = bot === "new" ? null : bot;
  const readOnlySupported = (id: string) => {
    const info = harnesses.find(item => item.id === id);
    if (!info) return id === "creaone-native" || id === "codex";
    return info.capabilities?.enforcedReadOnly === true && info.capabilities?.writesBypassApproval !== true;
  };
  const availableHarnessOptions: Array<[string, string, boolean]> = (harnesses.length
    ? harnesses.map(item => [item.id, item.name, item.capabilities?.enforcedReadOnly === true && item.capabilities?.writesBypassApproval !== true] as [string, string, boolean])
    : harnessOptions.map(([id, label]) => [id, label, id === "creaone-native" || id === "codex"] as [string, string, boolean]));
  const [name, setName] = useState(existing?.name ?? "");
  const [kind, setKind] = useState<BotProfile["kind"]>(existing?.kind ?? "project");
  const [templateId, setTemplateId] = useState("");
  const [templates, setTemplates] = useState<Array<{
    id: string; name: string; kind: BotProfile["kind"]; purpose: string;
  }>>([]);
  const [purpose, setPurpose] = useState(existing?.purpose ?? "");
  const [workspaceId, setWorkspaceId] = useState(existing?.workspaceId ?? activeWorkspace?.id ?? workspaces[0]?.id ?? "");
  const [harnessId, setHarnessId] = useState(existing?.preferredHarnessId ?? "creaone-native");
  const [permissionCap, setPermissionCap] = useState<"read_only" | "standard">(existing?.permissionCap ?? "read_only");
  const [allowedHarnesses, setAllowedHarnesses] = useState<string[]>(
    existing ? existing.allowedHarnesses : ["creaone-native"],
  );
  const [modelId, setModelId] = useState(existing?.modelId ?? "");
  const [reasoning, setReasoning] = useState(existing?.reasoning ?? "auto");
  const [collaborationMode, setCollaborationMode] = useState(existing?.collaborationMode ?? "auto");
  const [maxConcurrency, setMaxConcurrency] = useState(existing?.maxConcurrency ?? 1);
  const [autoCreate, setAutoCreate] = useState(existing?.autoCreateTaskCards ?? false);
  const [authorizedWorkspaceIds, setAuthorizedWorkspaceIds] = useState<string[]>(
    existing?.authorizedWorkspaceIds ?? [],
  );
  const [timezone, setTimezone] = useState(existing?.timezone ?? (() => {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
  })());
  const [dailyTokenBudget, setDailyTokenBudget] = useState(existing?.dailyTokenBudget?.toString() ?? "");
  const [dailyCallBudget, setDailyCallBudget] = useState(existing?.dailyCallBudget?.toString() ?? "");
  const [dailyDurationMinutes, setDailyDurationMinutes] = useState(
    existing?.dailyDurationMsBudget ? Math.round(existing.dailyDurationMsBudget / 60_000).toString() : "",
  );
  const [dailyCostBudgetUsd, setDailyCostBudgetUsd] = useState(
    existing?.dailyCostBudgetUsd?.toString() ?? "",
  );
  const [budgetAction, setBudgetAction] = useState<BotProfile["budgetExceededAction"]>(
    existing?.budgetExceededAction ?? "block_new",
  );
  const [enabled, setEnabled] = useState(existing?.enabled ?? true);
  const workspaceLocked = Boolean(existing?.workspaceLocked ?? existing?.homeSessionId);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void apiClient.botTemplates().then(setTemplates).catch(() => {});
  }, []);

  const applyTemplate = (id: string) => {
    setTemplateId(id);
    const template = templates.find(item => item.id === id);
    if (!template) return;
    setName(template.name);
    setKind(template.kind);
    setPurpose(template.purpose);
    if (template.kind === "personal") setAuthorizedWorkspaceIds([]);
  };

  const selectedReadOnlyInvalid = permissionCap === "read_only" && !readOnlySupported(harnessId);

  const submit = async () => {
    if (!name.trim() || !workspaceId || busy || selectedReadOnlyInvalid) return;
    setBusy(true);
    try {
      const mergedAllowed = [...new Set(allowedHarnesses)]
        .filter(id => permissionCap !== "read_only" || readOnlySupported(id));
      const baseInput: Omit<CreateBotInput, "dailyTokenBudget" | "dailyCallBudget"
        | "dailyDurationMsBudget" | "dailyCostBudgetUsd"> = {
        kind, name: name.trim(), purpose: purpose.trim(),
        ...(kind === "project" ? { workspaceId } : {}),
        authorizedWorkspaceIds: kind === "personal" ? authorizedWorkspaceIds : [],
        timezone: timezone.trim() || "UTC",
        preferredHarnessId: harnessId,
        permissionCap, modelId: modelId.trim(), reasoning, collaborationMode, maxConcurrency,
        budgetExceededAction: budgetAction,
        autoCreateTaskCards: autoCreate, enabled, allowedHarnesses: mergedAllowed,
      };
      const numericBudgets = {
        ...(dailyTokenBudget ? { dailyTokenBudget: Number(dailyTokenBudget) } : {}),
        ...(dailyCallBudget ? { dailyCallBudget: Number(dailyCallBudget) } : {}),
        ...(dailyDurationMinutes ? { dailyDurationMsBudget: Number(dailyDurationMinutes) * 60_000 } : {}),
        ...(dailyCostBudgetUsd ? { dailyCostBudgetUsd: Number(dailyCostBudgetUsd) } : {}),
      };
      const saved = existing
        ? await apiClient.updateBot(existing.id, {
          ...baseInput,
          dailyTokenBudget: numericBudgets.dailyTokenBudget ?? null,
          dailyCallBudget: numericBudgets.dailyCallBudget ?? null,
          dailyDurationMsBudget: numericBudgets.dailyDurationMsBudget ?? null,
          dailyCostBudgetUsd: numericBudgets.dailyCostBudgetUsd ?? null,
        } satisfies UpdateBotInput)
        : await apiClient.createBot({ ...baseInput, ...numericBudgets });
      onSaved(saved);
      pushToast(existing ? "Bot 配置已更新" : "Bot 已创建");
      onClose();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "保存 Bot 失败", "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="pc-modal-backdrop" role="presentation" onMouseDown={event => {
      if (event.target === event.currentTarget && !busy) onClose();
    }}>
      <div className="pc-modal pc-modal-wide" role="dialog" aria-modal="true" aria-label={existing ? "编辑 Bot" : "创建 Bot"}>
        <header>
          <h3>{existing ? "编辑 Bot" : "创建 Bot"}</h3>
          <button type="button" className="icon-btn" aria-label="关闭" disabled={busy} onClick={onClose}><X size={16} /></button>
        </header>
        {!existing && (
          <label className="pc-field">
            <span>从可编辑模板开始</span>
            <select value={templateId} onChange={event => applyTemplate(event.target.value)}>
              <option value="">空白 Bot</option>
              {templates.map(template => (
                <option key={template.id} value={template.id}>
                  {template.name} · {template.kind === "personal" ? "个人助理" : "项目专家"}
                </option>
              ))}
            </select>
            <small className="pc-hint">模板只填充身份和职责，不会自动授予工作空间、引擎、Skill 或更高权限。</small>
          </label>
        )}
        <div className="pc-row">
          <label className="pc-field">
            <span>Bot 类型</span>
            <select value={kind} onChange={event => {
              const next = event.target.value as BotProfile["kind"];
              setKind(next);
              if (next === "personal") setAuthorizedWorkspaceIds([]);
            }}>
              <option value="project">项目专家（绑定工作空间）</option>
              <option value="personal">个人助理（独立主对话）</option>
            </select>
          </label>
          <label className="pc-field">
            <span>名称 <em>*</em></span>
            <input autoFocus maxLength={128} value={name} placeholder="例如：项目守护 Bot"
              onChange={event => setName(event.target.value)} />
          </label>
          <label className="pc-field">
            <span>{kind === "personal" ? "个人空间" : "默认工作空间"} <em>*</em></span>
            <select value={kind === "personal" ? "personal" : workspaceId} disabled={kind === "personal" || workspaceLocked}
              title={workspaceLocked ? "已有绑定会话、记忆或活跃执行，不能修改工作空间" : undefined}
              onChange={event => setWorkspaceId(event.target.value)}>
              {kind === "personal"
                ? <option value="personal">个人助手空间（未绑定项目）</option>
                : workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
            </select>
            {workspaceLocked && <small className="pc-hint">该 Bot 已有绑定会话、记忆或活跃执行，工作空间不可更改。</small>}
          </label>
        </div>
        {kind === "personal" && (
          <div className="pc-field">
            <span>允许访问的项目（每个会话仍需单独选择）</span>
            <div className="pc-check-row" style={{ flexWrap: "wrap" }}>
              {workspaces.filter(workspace => workspace.id !== "personal").map(workspace => (
                <label key={workspace.id}>
                  <input type="checkbox" checked={authorizedWorkspaceIds.includes(workspace.id)}
                    onChange={event => setAuthorizedWorkspaceIds(previous => event.target.checked
                      ? [...new Set([...previous, workspace.id])]
                      : previous.filter(id => id !== workspace.id))} />
                  {workspace.name}
                </label>
              ))}
            </div>
            <small className="pc-hint">不勾选时只能在个人空间工作；授权不会复制其他 Bot 的会话、记忆或权限。</small>
          </div>
        )}
        <label className="pc-field">
          <span>职责</span>
          <textarea rows={2} maxLength={2000} value={purpose} placeholder="长期职责、关注范围与工作方式"
            onChange={event => setPurpose(event.target.value)} />
        </label>
        <div className="pc-row">
          <label className="pc-field">
            <span>默认引擎</span>
            <select value={harnessId} onChange={event => {
              const nextId = event.target.value;
              setHarnessId(nextId);
              setAllowedHarnesses(prev => prev.includes(nextId) ? prev : [...prev, nextId]);
            }}>
              {availableHarnessOptions.map(([value, label, canReadOnly]) => {
                const blocked = permissionCap === "read_only" && !canReadOnly;
                return (
                  <option key={value} value={value} disabled={blocked}>
                    {label}{blocked ? "（未通过只读验证）" : ""}
                  </option>
                );
              })}
            </select>
          </label>
          <label className="pc-field">
            <span>权限上限</span>
            <select value={permissionCap} onChange={event => {
              const nextCap = event.target.value as typeof permissionCap;
              setPermissionCap(nextCap);
              if (nextCap === "read_only" && !readOnlySupported(harnessId)) {
                const fallback = availableHarnessOptions.find(([, , ok]) => ok)?.[0] ?? "creaone-native";
                setHarnessId(fallback);
              }
            }}>
              <option value="read_only">只读保护（推荐）</option>
              <option value="standard">标准审批</option>
            </select>
          </label>
          <label className="pc-field">
            <span>自主协同</span>
            <select value={collaborationMode} onChange={event => setCollaborationMode(event.target.value as typeof collaborationMode)}>
              <option value="auto">Auto（推荐）</option>
              <option value="single">仅单 Agent</option>
              <option value="parallel">并行协同</option>
            </select>
          </label>
        </div>
        <div className="pc-row">
          <label className="pc-field">
            <span>默认模型（留空沿用引擎默认）</span>
            <input type="text" value={modelId} onChange={event => setModelId(event.target.value)} />
          </label>
          <label className="pc-field">
            <span>思考等级</span>
            <select value={reasoning} onChange={event => setReasoning(event.target.value as typeof reasoning)}>
              <option value="auto">自动</option><option value="low">低</option>
              <option value="medium">中</option><option value="high">高</option>
            </select>
          </label>
          <label className="pc-field">
            <span>最大并行执行</span>
            <input type="number" min={1} max={16} value={maxConcurrency}
              onChange={event => setMaxConcurrency(Math.max(1, Math.min(16, Number(event.target.value) || 1)))} />
          </label>
        </div>
        <div className="pc-row">
          <label className="pc-field">
            <span>用量统计时区</span>
            <input value={timezone} onChange={event => setTimezone(event.target.value)} placeholder="Asia/Shanghai" />
          </label>
          <label className="pc-field">
            <span>每日 Token 预算（留空不限）</span>
            <input type="number" min={1} value={dailyTokenBudget}
              onChange={event => setDailyTokenBudget(event.target.value)} />
          </label>
          <label className="pc-field">
            <span>每日调用预算（留空不限）</span>
            <input type="number" min={1} value={dailyCallBudget}
              onChange={event => setDailyCallBudget(event.target.value)} />
          </label>
          <label className="pc-field">
            <span>每日运行时长（分钟，留空不限）</span>
            <input type="number" min={1} max={1440} value={dailyDurationMinutes}
              onChange={event => setDailyDurationMinutes(event.target.value)} />
          </label>
          <label className="pc-field">
            <span>每日费用（USD，留空不限）</span>
            <input type="number" min={0.0001} step={0.01} value={dailyCostBudgetUsd}
              onChange={event => setDailyCostBudgetUsd(event.target.value)} />
          </label>
          <label className="pc-field">
            <span>超限后</span>
            <select value={budgetAction}
              onChange={event => setBudgetAction(event.target.value as BotProfile["budgetExceededAction"])}>
              <option value="block_new">阻止新执行</option>
              <option value="pause_schedules">阻止并暂停定时计划</option>
              <option value="stop_active">停止当前运行并阻止新执行</option>
            </select>
          </label>
        </div>
        <div className="pc-check-row" style={{ flexWrap: "wrap" }}>
          <span style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-muted)" }}>授权协同池：</span>
          {availableHarnessOptions.map(([value, label, canReadOnly]) => {
            const blocked = permissionCap === "read_only" && !canReadOnly;
            const checked = allowedHarnesses.includes(value);
            return (
              <label key={value} style={{ opacity: blocked ? 0.55 : 1 }}>
                <input type="checkbox" disabled={blocked} checked={checked && !blocked}
                  onChange={event => setAllowedHarnesses(prev => event.target.checked
                    ? [...new Set([...prev, value])]
                    : prev.filter(item => item !== value))} />
                {label}
              </label>
            );
          })}
        </div>
        <div className="pc-check-row">
          <label><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />可用</label>
          <label style={{ opacity: 0.6 }}>
            <input type="checkbox" disabled checked={autoCreate} onChange={event => setAutoCreate(event.target.checked)} />
            审查后自动生成任务卡（即将支持，当前不生效）
          </label>
        </div>
        <p className="pc-hint">
          {permissionCap === "read_only"
            ? "只读保护要求引擎显式通过只读能力验证；未验证的引擎会被拒绝。只读 Bot 的子任务同样保持只读。"
            : "标准审批权限仍需遵守工作空间边界与现有审批流程，不会自动获得提交、推送或发布权限。"}
        </p>
        <footer>
          <button type="button" disabled={busy} onClick={onClose}>取消</button>
          <button type="button" className="primary" disabled={busy || !name.trim() || !workspaceId || selectedReadOnlyInvalid} onClick={() => void submit()}>
            {busy ? "正在保存…" : existing ? "保存修改" : "创建 Bot"}
          </button>
        </footer>
      </div>
    </div>
  );
}

function ScheduleEditor({ bot, schedule, onClose, onSaved }: {
  bot: BotProfile;
  schedule?: BotSchedule | null;
  onClose: () => void;
  onSaved: (schedule: BotSchedule) => void;
}) {
  const { pushToast, sessions } = useWorkbench();
  const initialRule = schedule?.normalizedRule;
  const [jobKind, setJobKind] = useState<BotSchedule["jobKind"]>(schedule?.jobKind ?? "general");
  const [prompt, setPrompt] = useState(schedule?.prompt ?? "");
  const [targetRef, setTargetRef] = useState(schedule?.targetRef ?? "main");
  const [timezone, setTimezone] = useState(() => {
    if (schedule?.timezone) return schedule.timezone;
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai"; } catch { return "Asia/Shanghai"; }
  });
  const [scheduleType, setScheduleType] = useState<ScheduleRule["scheduleType"]>(initialRule?.scheduleType ?? "daily");
  const [time, setTime] = useState(initialRule && "time" in initialRule ? initialRule.time : "09:00");
  const [runAt, setRunAt] = useState(initialRule?.scheduleType === "once"
    ? initialRule.runAt : new Date(Date.now() + 60 * 60_000).toISOString());
  const [everyMinutes, setEveryMinutes] = useState(
    initialRule?.scheduleType === "interval" ? initialRule.everyMinutes : 60,
  );
  // R09：保留既有间隔计划的 startAt 锚点，避免编辑文案时丢弃起始时刻。
  const [intervalStartAt] = useState<string | undefined>(
    initialRule?.scheduleType === "interval" ? initialRule.startAt : undefined,
  );
  const [weekdays, setWeekdays] = useState<number[]>(
    initialRule?.scheduleType === "weekly" ? initialRule.weekdays : [1, 2, 3, 4, 5],
  );
  const [enabled, setEnabled] = useState(schedule?.enabled ?? false);
  const [fetchBeforeRun, setFetchBeforeRun] = useState(schedule?.fetchBeforeRun ?? false);
  const [template, setTemplate] = useState(schedule?.template ?? "");
  const [workspaceId, setWorkspaceId] = useState(schedule?.workspaceId ?? bot.workspaceId);
  const [deliveryMode, setDeliveryMode] = useState<BotSchedule["deliveryMode"]>(
    schedule?.deliveryMode ?? "run_record",
  );
  const [notifyPolicy, setNotifyPolicy] = useState<BotSchedule["notifyPolicy"]>(
    schedule?.notifyPolicy ?? "always",
  );
  const [originSessionId, setOriginSessionId] = useState(schedule?.originSessionId
    ?? sessions.find(session => session.botId === bot.id
      && session.workspaceId === (schedule?.workspaceId ?? bot.workspaceId))?.id ?? "");
  const [naturalText, setNaturalText] = useState("");
  const [busy, setBusy] = useState(false);

  const targetMissing = jobKind === "incremental_review" && !targetRef.trim();
  const weekdaysMissing = scheduleType === "weekly" && weekdays.length === 0;
  const originMissing = deliveryMode === "origin_chat" && !originSessionId;
  const runAtInvalid = scheduleType === "once" && !Number.isFinite(Date.parse(runAt));
  const intervalInvalid = scheduleType === "interval" && (!Number.isInteger(everyMinutes) || everyMinutes < 1);
  const previewRule: ScheduleRule | null = weekdaysMissing || runAtInvalid || intervalInvalid
    ? null
    : scheduleType === "weekly"
      ? { scheduleType: "weekly", time, weekdays }
      : scheduleType === "once"
        ? { scheduleType: "once", runAt }
        : scheduleType === "interval"
          ? { scheduleType: "interval", everyMinutes, ...(intervalStartAt ? { startAt: intervalStartAt } : {}) }
          : { scheduleType, time };
  const previewMeta = (() => {
    if (!previewRule) {
      return {
        text: runAtInvalid ? "请填写有效的 ISO 日期时间" : intervalInvalid
          ? "间隔必须为正整数分钟" : "请至少选择一个运行日",
        preserved: false,
      };
    }
    try {
      const resolved = resolveScheduleNextDuePreview(
        schedule,
        previewRule,
        timezone.trim() || "Asia/Shanghai",
        enabled,
        new Date(),
      );
      return { text: timeLabel(resolved.nextDueAt), preserved: resolved.preserved };
    } catch {
      return { text: "时区或时间无效，无法计算", preserved: false };
    }
  })();
  const nextRunPreview = previewMeta.text;

  useEffect(() => {
    if (deliveryMode !== "origin_chat") return;
    const candidates = sessions.filter(session => session.botId === bot.id
      && session.workspaceId === workspaceId);
    if (candidates.some(session => session.id === originSessionId)) return;
    if (schedule?.originSessionId === originSessionId && schedule.workspaceId === workspaceId) return;
    setOriginSessionId(candidates[0]?.id ?? "");
  }, [bot.id, deliveryMode, originSessionId, schedule?.originSessionId, schedule?.workspaceId,
    sessions, workspaceId]);

  const draftFromNaturalText = async () => {
    if (!naturalText.trim() || busy) return;
    setBusy(true);
    try {
      const draft = await apiClient.draftBotSchedule(bot.id, {
        text: naturalText, timezone: timezone.trim() || undefined,
        originSessionId: bot.homeSessionId, workspaceId,
      });
      setPrompt(draft.input.prompt);
      setTimezone(draft.input.timezone);
      setNotifyPolicy(draft.input.notifyPolicy ?? "always");
      setDeliveryMode(draft.input.deliveryMode ?? "run_record");
      setWorkspaceId(draft.input.workspaceId ?? bot.workspaceId);
      setJobKind(draft.input.jobKind ?? "general");
      const rule = draft.input.rule;
      setScheduleType(rule.scheduleType);
      if ("time" in rule) setTime(rule.time);
      if (rule.scheduleType === "weekly") setWeekdays(rule.weekdays);
      if (rule.scheduleType === "once") setRunAt(rule.runAt);
      if (rule.scheduleType === "interval") setEveryMinutes(rule.everyMinutes);
      pushToast(`已生成草稿：${draft.preview.destination} · ${draft.preview.reportPolicy}；请核对后保存`);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "无法从这段描述生成计划", "error");
    } finally {
      setBusy(false);
    }
  };

  const submit = async () => {
    if (!prompt.trim() || busy || targetMissing || weekdaysMissing || runAtInvalid || intervalInvalid
        || originMissing) return;
    setBusy(true);
    try {
      const rule: ScheduleRule = scheduleType === "weekly"
        ? { scheduleType: "weekly", time, weekdays }
        : scheduleType === "once"
          ? { scheduleType: "once", runAt }
          : scheduleType === "interval"
            ? { scheduleType: "interval", everyMinutes, ...(intervalStartAt ? { startAt: intervalStartAt } : {}) }
            : { scheduleType, time };
      const input = {
        jobKind: jobKind as BotSchedule["jobKind"], enabled, prompt: prompt.trim(),
        template: template.trim(), targetRef: targetRef.trim(),
        fetchBeforeRun, timezone: timezone.trim(), workspaceId, deliveryMode, notifyPolicy,
        ...(deliveryMode === "origin_chat" ? { originSessionId } : { originSessionId: null }),
        catchUpPolicy: scheduleCatchUpPolicy(schedule), rule,
      };
      let saved: BotSchedule;
      if (schedule) {
        const resetCursor = scheduleCursorSensitiveChange(schedule, { jobKind, targetRef: targetRef.trim() })
          ? await chooseOption({
            title: "目标分支或审查类型已变化",
            description: "旧审查游标可能已不再适用。请明确选择重置旧游标、保留旧游标，或取消本次保存。",
            options: [
              { id: "reset", label: "重置旧游标", description: "清除旧基准，下次增量审查重新建立游标" },
              { id: "keep", label: "保留旧游标", description: "继续沿用旧基准判断增量" },
            ],
            cancelLabel: "取消",
          })
          : "keep";
        if (resetCursor === null) return;
        saved = await apiClient.updateBotSchedule(bot.id, schedule.id, {
          ...input, ...(resetCursor === "reset" ? { resetCursor: true } : {}),
        });
        pushToast("定时计划已更新");
      } else {
        saved = await apiClient.createBotSchedule(bot.id, input);
        pushToast(enabled ? "定时计划已创建并开启" : "定时计划已创建（保持暂停）");
      }
      onSaved(saved);
      onClose();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : schedule ? "更新定时计划失败" : "创建定时计划失败", "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="pc-modal-backdrop" role="presentation" onMouseDown={event => {
      if (event.target === event.currentTarget && !busy) onClose();
    }}>
      <div className="pc-modal pc-modal-wide" role="dialog" aria-modal="true" aria-label={schedule ? "编辑定时计划" : "新建定时计划"}>
        <header>
          <h3>{bot.name} · {schedule ? "编辑定时计划" : "新建定时计划"}</h3>
          <button type="button" className="icon-btn" aria-label="关闭" disabled={busy} onClick={onClose}><X size={16} /></button>
        </header>
        <label className="pc-field">
          <span>用自然语言生成草稿</span>
          <div className="pc-row">
            <input value={naturalText} placeholder="例如：每天上午 9 点检查项目，仅异常时通知"
              onChange={event => setNaturalText(event.target.value)} />
            <button type="button" disabled={busy || !naturalText.trim()} onClick={() => void draftFromNaturalText()}>
              生成草稿
            </button>
          </div>
          <small className="pc-hint">只生成可编辑草稿，不会保存或启动；保存前请核对执行时间、时区、结果去向与授权范围。</small>
        </label>
        <div className="pc-row">
          <label className="pc-field">
            <span>任务类型</span>
            <select value={jobKind} onChange={event => setJobKind(event.target.value as BotSchedule["jobKind"])}>
              <option value="general">通用任务</option>
              <option value="incremental_review">增量代码审查</option>
              <option value="regression">回归检查</option>
              <option value="weekly_report">周报</option>
            </select>
          </label>
          <label className="pc-field">
            <span>目标分支 / ref{jobKind === "incremental_review" ? "（必需）" : "（可选）"}</span>
            <input type="text" value={targetRef} placeholder={jobKind === "incremental_review" ? "例如 main 或 origin/main" : ""}
              aria-invalid={targetMissing} onChange={event => setTargetRef(event.target.value)} />
          </label>
          <label className="pc-field">
            <span>时区</span>
            <input type="text" value={timezone} onChange={event => setTimezone(event.target.value)} />
          </label>
        </div>
        <div className="pc-row">
          <label className="pc-field">
            <span>执行工作空间</span>
            <select value={workspaceId} disabled={Boolean(schedule)} onChange={event => setWorkspaceId(event.target.value)}>
              <option value={bot.workspaceId}>{bot.kind === "personal" ? "个人空间（无项目）" : "Bot 绑定项目"}</option>
              {bot.authorizedWorkspaceIds.map(id => <option key={id} value={id}>已授权项目：{id}</option>)}
            </select>
          </label>
          <label className="pc-field">
            <span>结果去向</span>
            <select value={deliveryMode} onChange={event => setDeliveryMode(event.target.value as BotSchedule["deliveryMode"])}>
              <option value="run_record">独立运行记录</option>
              <option value="origin_chat">原始 Bot 对话</option>
            </select>
          </label>
          <label className="pc-field">
            <span>汇报策略</span>
            <select value={notifyPolicy} onChange={event => setNotifyPolicy(event.target.value as BotSchedule["notifyPolicy"])}>
              <option value="always">每次汇报</option>
              <option value="on_anomaly">仅异常通知</option>
            </select>
          </label>
        </div>
        {deliveryMode === "origin_chat" && (
          <label className="pc-field">
            <span>结果投递到哪条 Bot 对话</span>
            <select value={originSessionId} onChange={event => setOriginSessionId(event.target.value)}>
              {!originSessionId && <option value="">当前工作空间没有该 Bot 的对话</option>}
              {originSessionId && !sessions.some(session => session.id === originSessionId
                && session.workspaceId === workspaceId) && (
                <option value={originSessionId}>已保存的原对话（{originSessionId}）</option>
              )}
              {sessions.filter(session => session.botId === bot.id && session.workspaceId === workspaceId)
                .map(session => (
                  <option key={session.id} value={session.id}>{session.title || session.id}</option>
                ))}
            </select>
            <small className="pc-hint">结果只会投递到该 Bot 在当前工作空间中的对话。</small>
          </label>
        )}
        <label className="pc-field">
          <span>指令</span>
          <textarea rows={3} maxLength={100000} value={prompt} placeholder="定时触发时发送给该 Bot 的明确指令"
            onChange={event => setPrompt(event.target.value)} />
        </label>
        <label className="pc-field">
          <span>审查模板（可选）</span>
          <textarea rows={2} maxLength={100000} value={template} placeholder="支持 {{targetRef}} {{baseSha}} {{targetSha}} {{prompt}} {{mode}} 变量"
            onChange={event => setTemplate(event.target.value)} />
        </label>
        <div className="pc-row">
          <label className="pc-field">
            <span>周期</span>
            <select value={scheduleType} onChange={event => setScheduleType(event.target.value as ScheduleRule["scheduleType"])}>
              <option value="daily">每天</option><option value="weekdays">工作日</option><option value="weekly">每周</option>
              <option value="interval">固定间隔</option><option value="once">一次性</option>
            </select>
          </label>
          {"time" in (previewRule ?? {}) || scheduleType === "daily" || scheduleType === "weekdays" || scheduleType === "weekly" ? (
            <label className="pc-field">
              <span>本地时间</span>
              <input type="time" value={time} onChange={event => setTime(event.target.value)} />
            </label>
          ) : scheduleType === "interval" ? (
            <label className="pc-field">
              <span>每多少分钟</span>
              <input type="number" min={1} max={525600} value={everyMinutes}
                onChange={event => setEveryMinutes(Number(event.target.value))} />
            </label>
          ) : (
            <label className="pc-field">
              <span>执行时刻（ISO 8601，含时区）</span>
              <input value={runAt} placeholder="2026-12-28T09:00:00+08:00"
                onChange={event => setRunAt(event.target.value)} />
            </label>
          )}
          {scheduleType === "weekly" && (
            <div className="pc-field">
              <span>运行日</span>
              <div className="pc-weekdays">
                {weekdayLabels.map((label, day) => (
                  <button key={day} type="button" aria-pressed={weekdays.includes(day)} onClick={() => setWeekdays(prev =>
                    prev.includes(day) ? prev.filter(item => item !== day) : [...prev, day].sort())}>{label}</button>
                ))}
              </div>
            </div>
          )}
        </div>
        <div className="pc-check-row">
          <label><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />{schedule ? "保存后立即开启" : "创建后立即开启"}</label>
          <label><input type="checkbox" checked={fetchBeforeRun} onChange={event => setFetchBeforeRun(event.target.checked)} />运行前自动 fetch（无交互、超时保护）</label>
        </div>
        <p className="pc-hint" role="status">
          下次运行预览：<strong>{nextRunPreview}</strong>
          {!enabled ? "（保持暂停）" : previewMeta.preserved ? "（未修改调度规则，原定运行时间保持不变）" : ""}
        </p>
        {targetMissing && <p className="pc-hint pc-hint-error">增量代码审查必须填写目标分支 / ref。</p>}
        {weekdaysMissing && <p className="pc-hint pc-hint-error">每周计划至少选择一个运行日。</p>}
        {runAtInvalid && <p className="pc-hint pc-hint-error">一次性计划必须填写带时区的有效 ISO 日期时间。</p>}
        {intervalInvalid && <p className="pc-hint pc-hint-error">间隔必须是正整数分钟。</p>}
        {originMissing && <p className="pc-hint pc-hint-error">请先在该工作空间打开或新建一条 Bot 对话。</p>}
        <p className="pc-hint">
          定时执行默认关闭。开启前请确认引擎、工作空间、指令、权限上限与下次运行时间。增量审查在无新提交时静默跳过；
          普通对话、回归检查与周报不受空 diff 拦截。
        </p>
        <footer>
          <button type="button" disabled={busy} onClick={onClose}>取消</button>
          <button type="button" className="primary"
            disabled={busy || !prompt.trim() || targetMissing || weekdaysMissing || runAtInvalid
              || intervalInvalid || originMissing}
            onClick={() => void submit()}>
            {busy ? (schedule ? "正在保存…" : "正在创建…") : (schedule ? "保存修改" : "创建定时计划")}
          </button>
        </footer>
      </div>
    </div>
  );
}

function MemoryEditor({ bot, memory, onClose, onSaved }: {
  bot: BotProfile;
  memory?: BotMemory | null;
  onClose: () => void;
  onSaved: (memory: BotMemory) => void;
}) {
  const { pushToast } = useWorkbench();
  const [targetBot] = useState(() => ({
    id: bot.id,
    name: bot.name,
    workspaceId: bot.workspaceId,
  }));
  const [kind, setKind] = useState<string>(memory?.kind ?? "rule");
  const [title, setTitle] = useState(memory?.title ?? "");
  const [content, setContent] = useState(memory?.content ?? "");
  const [verified, setVerified] = useState(memory?.verified ?? false);
  const [pinned, setPinned] = useState(memory?.pinned ?? false);
  const [enabled, setEnabled] = useState(memory?.enabled ?? true);
  const [obsolete, setObsolete] = useState(memory?.obsolete ?? false);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!title.trim() || !content.trim() || busy) return;
    setBusy(true);
    try {
      const saved = memory
        ? await apiClient.updateBotMemory(targetBot.id, memory.id, {
          kind: kind as BotMemory["kind"], title: title.trim(), content: content.trim(),
          verified, pinned, enabled, obsolete,
        })
        : await apiClient.createBotMemory(targetBot.id, {
          workspaceId: targetBot.workspaceId, kind: kind as BotMemory["kind"], title: title.trim(),
          content: content.trim(), verified, pinned,
        });
      onSaved(saved);
      pushToast("记忆已保存");
      onClose();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "保存记忆失败", "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="pc-modal-backdrop" role="presentation" onMouseDown={event => {
      if (event.target === event.currentTarget && !busy) onClose();
    }}>
      <div className="pc-modal" role="dialog" aria-modal="true" aria-label={memory ? "编辑记忆" : "新建记忆"}>
        <header>
          <h3>{targetBot.name} · {memory ? "编辑记忆" : "新建记忆"}</h3>
          <button type="button" className="icon-btn" aria-label="关闭" disabled={busy} onClick={onClose}><X size={16} /></button>
        </header>
        <div className="pc-row">
          <label className="pc-field">
            <span>类别</span>
            <select value={kind} onChange={event => setKind(event.target.value)}>
              <option value="rule">规则（最高优先级）</option>
              <option value="fact">已验证事实</option>
              <option value="experience">经验</option>
              <option value="ephemeral">临时（不常驻注入）</option>
            </select>
          </label>
          <label className="pc-field">
            <span>标题 <em>*</em></span>
            <input autoFocus maxLength={256} value={title} onChange={event => setTitle(event.target.value)} />
          </label>
        </div>
        <label className="pc-field">
          <span>正文 <em>*</em></span>
          <textarea rows={5} maxLength={32000} value={content} onChange={event => setContent(event.target.value)} />
        </label>
        <div className="pc-check-row">
          <label><input type="checkbox" checked={verified} onChange={event => setVerified(event.target.checked)} />已验证</label>
          <label><input type="checkbox" checked={pinned} onChange={event => setPinned(event.target.checked)} />常驻优先</label>
          {memory && <>
            <label><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />启用</label>
            <label><input type="checkbox" checked={obsolete} onChange={event => setObsolete(event.target.checked)} />已过时</label>
          </>}
        </div>
        <p className="pc-hint">记忆按 Bot 与工作空间隔离；用户硬规则与项目规范会优先占用上下文预算，Bot 经验不会挤掉它们。</p>
        <footer>
          <button type="button" disabled={busy} onClick={onClose}>取消</button>
          <button type="button" className="primary" disabled={busy || !title.trim() || !content.trim()} onClick={() => void submit()}>
            {busy ? "正在保存…" : "保存记忆"}
          </button>
        </footer>
      </div>
    </div>
  );
}

function BotCollaborationDialog({ bots, caller, onClose }: {
  bots: BotProfile[];
  caller: BotProfile;
  onClose: () => void;
}) {
  const { workspaces, sessions, pushToast } = useWorkbench();
  const workspaceOptions = caller.kind === "personal"
    ? [caller.workspaceId, ...caller.authorizedWorkspaceIds]
    : [caller.workspaceId];
  const [mode, setMode] = useState<"consult" | "delegate">("consult");
  const [workspaceId, setWorkspaceId] = useState(workspaceOptions[0] ?? "personal");
  const canAccess = (bot: BotProfile, targetWorkspaceId: string) => bot.kind === "project"
    ? bot.workspaceId === targetWorkspaceId
    : targetWorkspaceId === "personal" || bot.authorizedWorkspaceIds.includes(targetWorkspaceId);
  const recipients = bots.filter(bot => bot.id !== caller.id && bot.enabled && !bot.archivedAt
    && canAccess(bot, workspaceId));
  const [recipientBotId, setRecipientBotId] = useState(recipients[0]?.id ?? "");
  const [question, setQuestion] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [acceptance, setAcceptance] = useState("");
  const [start, setStart] = useState(false);
  const [busy, setBusy] = useState(false);
  const [consultation, setConsultation] = useState<BotConsultation | null>(null);
  const [createdTaskId, setCreatedTaskId] = useState("");
  useEffect(() => {
    if (!recipients.some(bot => bot.id === recipientBotId)) {
      setRecipientBotId(recipients[0]?.id ?? "");
    }
    setConsultation(null);
    setCreatedTaskId("");
  }, [workspaceId, mode]);
  const sourceSessionId = sessions.find(session => session.botId === caller.id
    && session.workspaceId === workspaceId)?.id;

  const consult = async () => {
    if (!recipientBotId || !question.trim() || busy) return;
    setBusy(true);
    try {
      const result = await apiClient.consultBot(recipientBotId, {
        question: question.trim(), callerBotId: caller.id, workspaceId,
        ...(sourceSessionId ? { sourceSessionId } : {}),
      });
      setConsultation(result);
      if (result.status === "succeeded") pushToast("已收到轻量咨询结果");
      else pushToast(`咨询未成功：${result.error ?? result.status}`, "error");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "发起咨询失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const delegate = async () => {
    if (!recipientBotId || !title.trim() || busy) return;
    setBusy(true);
    try {
      const task = await apiClient.delegateBotTask(recipientBotId, {
        callerBotId: caller.id, workspaceId, title: title.trim(), description: description.trim(),
        acceptanceCriteria: acceptance.split("\n").map(item => item.trim()).filter(Boolean).map((text, index) => ({
          id: `criterion-${index + 1}`, text, required: true, status: "unverified" as const, evidenceRefs: [],
        })),
        ...(sourceSessionId ? { sourceSessionId } : {}),
        start,
      });
      setCreatedTaskId(task.id);
      pushToast(start ? "委派任务已创建并提交执行" : "委派任务卡已创建，尚未启动");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "创建委派任务失败", "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="pc-modal-backdrop" role="presentation" onMouseDown={event => {
      if (event.target === event.currentTarget && !busy) onClose();
    }}>
      <div className="pc-modal pc-modal-wide" role="dialog" aria-modal="true" aria-label="Bot 轻量咨询与委派">
        <header>
          <h3>{caller.name} · 咨询与委派</h3>
          <button type="button" className="icon-btn" aria-label="关闭" disabled={busy} onClick={onClose}><X size={16} /></button>
        </header>
        <div className="pc-tabs" role="tablist">
          <button type="button" role="tab" className={`pc-tab ${mode === "consult" ? "active" : ""}`}
            aria-selected={mode === "consult"} onClick={() => setMode("consult")}>快速咨询</button>
          <button type="button" role="tab" className={`pc-tab ${mode === "delegate" ? "active" : ""}`}
            aria-selected={mode === "delegate"} onClick={() => setMode("delegate")}>独立委派</button>
        </div>
        <div className="pc-row">
          <label className="pc-field">
            <span>工作空间</span>
            <select value={workspaceId} onChange={event => setWorkspaceId(event.target.value)}>
              {workspaceOptions.map(id => (
                <option key={id} value={id}>{workspaces.find(workspace => workspace.id === id)?.name ?? id}</option>
              ))}
            </select>
          </label>
          <label className="pc-field">
            <span>接收 Bot</span>
            <select value={recipientBotId} disabled={!recipients.length}
              onChange={event => { setRecipientBotId(event.target.value); setConsultation(null); setCreatedTaskId(""); }}>
              {!recipients.length && <option value="">该工作空间没有可用的其他 Bot</option>}
              {recipients.map(bot => (
                <option key={bot.id} value={bot.id}>{bot.name} · {bot.permissionCap === "read_only" ? "只读保护" : "标准审批"}</option>
              ))}
            </select>
          </label>
        </div>
        {mode === "consult" ? (
          <>
            <label className="pc-field">
              <span>咨询问题</span>
              <textarea rows={4} maxLength={20000} value={question} placeholder="只获取简短意见，不创建任务，也不会调用工具"
                onChange={event => setQuestion(event.target.value)} />
            </label>
            <p className="pc-hint">单次请求，最长 20 秒、最多 512 输出 Token，不注册工具；会记录调用方、接收方、工作空间和原会话。</p>
            {consultation && (
              <div className="bot-box" role="status">
                <strong>{consultation.status === "succeeded" ? consultation.answer : `未成功：${consultation.error ?? consultation.status}`}</strong>
                <small>来源 {caller.name} → {bots.find(bot => bot.id === recipientBotId)?.name ?? recipientBotId}
                  {" · "}模型 {consultation.providerId}/{consultation.modelId}
                  {" · "}{consultation.status === "timed_out" ? "已超时" : consultation.status}</small>
              </div>
            )}
            <footer>
              <button type="button" disabled={busy} onClick={onClose}>关闭</button>
              <button type="button" className="primary" disabled={busy || !recipientBotId || !question.trim()}
                onClick={() => void consult()}>{busy ? "正在咨询…" : "发送轻量咨询"}</button>
            </footer>
          </>
        ) : (
          <>
            <label className="pc-field">
              <span>任务标题</span>
              <input maxLength={256} value={title} onChange={event => setTitle(event.target.value)} />
            </label>
            <label className="pc-field">
              <span>任务说明</span>
              <textarea rows={3} maxLength={100000} value={description} onChange={event => setDescription(event.target.value)} />
            </label>
            <label className="pc-field">
              <span>验收项（每行一项）</span>
              <textarea rows={3} value={acceptance} onChange={event => setAcceptance(event.target.value)} />
            </label>
            <label className="pc-check-row">
              <input type="checkbox" checked={start} onChange={event => setStart(event.target.checked)} />
              确认后立即提交执行；不勾选时只创建任务卡，由用户稍后在任务中心启动
            </label>
            <p className="pc-hint">任务卡记录调用方、接收方、工作空间与来源会话；不会复制调用方权限、会话或记忆。重复提交会按任务指纹去重，循环委派会被拒绝。</p>
            {createdTaskId && <p className="pc-hint" role="status">任务卡已创建：<code>{createdTaskId}</code></p>}
            <footer>
              <button type="button" disabled={busy} onClick={onClose}>关闭</button>
              <button type="button" className="primary" disabled={busy || !recipientBotId || !title.trim()}
                onClick={() => void delegate()}>{busy ? "正在创建…" : start ? "确认并启动任务" : "创建任务卡（不启动）"}</button>
            </footer>
          </>
        )}
      </div>
    </div>
  );
}

export function BotsPage() {
  const { workspaces, sessions, activeSession, pushToast } = useWorkbench();
  const [bots, setBots] = useState<BotProfile[]>([]);
  const [workspaceFilter, setWorkspaceFilter] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(() => peekBotFocus() ?? activeSession?.botId ?? null);
  const { openSession, opening } = useOpenSession(selectedId);
  const chats = useMemo(() => sessions.filter(session => session.botId === selectedId &&
    (session.botSessionKind === "home" || session.botSessionKind === "extra"))
    .sort((a, b) => Number(b.botSessionKind === "home") - Number(a.botSessionKind === "home")
      || b.updatedAt.localeCompare(a.updatedAt)), [sessions, selectedId]);
  // R08：按 Bot ID 独立保存所有详情分区与错误状态，防止切换后上一位的用量或运行记录串页。
  const [detailByBotId, setDetailByBotId] = useState<Record<string, BotDetailBucket>>({});
  const [memoryBudgetByBotId, setMemoryBudgetByBotId] = useState<Record<string, MemoryBudgetSnapshot | null>>({});
  const currentBucket = useMemo(
    () => (selectedId ? detailByBotId[selectedId] ?? createEmptyBotDetailBucket() : createEmptyBotDetailBucket()),
    [detailByBotId, selectedId],
  );
  const schedules = currentBucket.schedules.data;
  const memories = currentBucket.memories.data;
  const memorySuggestions = currentBucket.suggestions.data;
  const runs = currentBucket.runs.data;
  const usage = currentBucket.usage.data;
  const memoryBudget = selectedId ? memoryBudgetByBotId[selectedId] ?? null : null;
  const [loading, setLoading] = useState(false);
  const [editing, setEditing] = useState<BotProfile | "new" | null>(null);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [editingSchedule, setEditingSchedule] = useState<BotSchedule | null>(null);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [editingMemory, setEditingMemory] = useState<BotMemory | null>(null);
  const [collaborationOpen, setCollaborationOpen] = useState(false);
  const [section, setSection] = useState<"bots" | "roundtable">("bots");
  const [tab, setTab] = useState<BotFocusTab>(() => peekBotFocusTab() ?? "overview");
  const [live, setLive] = useState(true);
  const [busy, setBusy] = useState(false);
  const [focusRun, setFocusRun] = useState<ExecutionRun | null>(null);
  const [newChatWorkspaceId, setNewChatWorkspaceId] = useState("personal");
  const botsRequestRef = useRef(0);
  const detailRequestRef = useRef(0);
  const selectedIdRef = useRef<string | null>(selectedId);
  selectedIdRef.current = selectedId;
  const budgetRequestRef = useRef(0);
  const loadBotsRef = useRef<() => Promise<void>>(async () => {});
  const loadDetailRef = useRef<(botId: string) => Promise<void>>(async () => {});

  const loadBots = useCallback(async () => {
    const request = ++botsRequestRef.current;
    setLoading(true);
    try {
      const list = await apiClient.bots(workspaceFilter || undefined);
      if (request !== botsRequestRef.current) return;
      setBots(list);
      setSelectedId(previous => {
        const focused = peekBotFocus();
        const next = resolveBotSelection(previous, list, focused);
        if (focused && next === focused) clearBotFocus();
        return next;
      });
    } catch (error) {
      if (request === botsRequestRef.current) {
        pushToast(error instanceof Error ? error.message : "读取 Bot 列表失败", "error");
      }
    } finally {
      if (request === botsRequestRef.current) setLoading(false);
    }
  }, [workspaceFilter, pushToast]);
  loadBotsRef.current = loadBots;

  useEffect(() => { void loadBots(); }, [loadBots]);

  useEffect(() => {
    const open = (event: Event) => {
      const detail = (event as CustomEvent<{ botId?: string; tab?: BotFocusTab; section?: "bots" | "roundtable" }>).detail;
      if (detail?.section) setSection(detail.section);
      if (detail?.botId) {
        setSection("bots");
        setWorkspaceFilter("");
        setSelectedId(detail.botId);
        if (detail.tab) setTab(detail.tab);
        clearBotFocus();
      }
    };
    window.addEventListener("creaone:open-bot", open);
    return () => window.removeEventListener("creaone:open-bot", open);
  }, []);

  const selected = useMemo(() => bots.find(bot => bot.id === selectedId) ?? null, [bots, selectedId]);

  const loadUsageSection = useCallback(async (botId: string) => {
    setDetailByBotId(prev => updateBotDetailBucket(prev, botId, cur => ({
      ...cur,
      usage: { ...cur.usage, loading: true, error: "" },
    })));
    try {
      const nextUsage = await apiClient.botUsage(botId);
      setDetailByBotId(prev => updateBotDetailBucket(prev, botId, cur => ({
        ...cur,
        usage: { data: nextUsage, loading: false, error: "" },
      })));
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : "读取今日用量失败";
      setDetailByBotId(prev => updateBotDetailBucket(prev, botId, cur => ({
        ...cur,
        usage: { data: null, loading: false, error: message },
      })));
    }
  }, []);

  const loadDetail = useCallback(async (botId: string) => {
    const request = ++detailRequestRef.current;
    setDetailByBotId(prev => updateBotDetailBucket(prev, botId, cur => ({
      schedules: { ...cur.schedules, loading: true, error: "" },
      memories: { ...cur.memories, loading: true, error: "" },
      suggestions: { ...cur.suggestions, loading: true, error: "" },
      runs: { ...cur.runs, loading: true, error: "" },
      usage: { ...cur.usage, loading: true, error: "" },
    })));
    const [schedulesRes, memoriesRes, suggestionsRes, runsRes, usageRes] = await Promise.allSettled([
      apiClient.botSchedules(botId),
      apiClient.botMemories(botId, undefined, true),
      apiClient.botMemorySuggestions(botId),
      apiClient.executionRuns({ botId, limit: 20 }),
      apiClient.botUsage(botId),
    ]);
    // 切换 Bot 或已有更新请求时，迟到的旧详情不得覆盖当前分区状态。
    if (!isCurrentLiveResponse(botId, selectedIdRef.current, request, detailRequestRef.current)) return;
    const errorOf = (reason: unknown, fallback: string) =>
      reason instanceof Error && reason.message ? reason.message : fallback;
    setDetailByBotId(prev => updateBotDetailBucket(prev, botId, cur => ({
      schedules: schedulesRes.status === "fulfilled"
        ? { data: schedulesRes.value, loading: false, error: "" }
        : { ...cur.schedules, loading: false, error: errorOf(schedulesRes.reason, "读取定时计划失败") },
      memories: memoriesRes.status === "fulfilled"
        ? { data: memoriesRes.value, loading: false, error: "" }
        : { ...cur.memories, loading: false, error: errorOf(memoriesRes.reason, "读取记忆失败") },
      suggestions: suggestionsRes.status === "fulfilled"
        ? { data: suggestionsRes.value, loading: false, error: "" }
        : { ...cur.suggestions, loading: false, error: errorOf(suggestionsRes.reason, "读取整理建议失败") },
      runs: runsRes.status === "fulfilled"
        ? { data: runsRes.value.items, loading: false, error: "" }
        : { ...cur.runs, loading: false, error: errorOf(runsRes.reason, "读取运行历史失败") },
      usage: usageRes.status === "fulfilled"
        ? { data: usageRes.value, loading: false, error: "" }
        : { data: null, loading: false, error: errorOf(usageRes.reason, "读取今日用量失败") },
    })));
  }, []);
  loadDetailRef.current = loadDetail;

  useEffect(() => {
    if (!selectedId) {
      detailRequestRef.current += 1;
      budgetRequestRef.current += 1;
      setScheduleOpen(false);
      setEditingSchedule(null);
      setMemoryOpen(false);
      setEditingMemory(null);
      setCollaborationOpen(false);
      return;
    }
    setFocusRun(null);
    setScheduleOpen(false);
    setEditingSchedule(null);
    setMemoryOpen(false);
    setEditingMemory(null);
    setCollaborationOpen(false);
    budgetRequestRef.current += 1;
    void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  useEffect(() => {
    setNewChatWorkspaceId(selected?.workspaceId ?? "personal");
  }, [selected?.id, selected?.workspaceId]);

  // 记忆预算快照与后端注入使用同一计算口径；记忆编辑/SSE 刷新后重新读取实际注入量。
  useEffect(() => {
    if (!selectedId) return;
    const request = ++budgetRequestRef.current;
    void apiClient.botMemoryBudget(selectedId).then(snapshot => {
      if (request !== budgetRequestRef.current || selectedIdRef.current !== selectedId) return;
      setMemoryBudgetByBotId(prev => ({ ...prev, [selectedId]: snapshot }));
    }).catch(() => {});
  }, [selectedId, memories]);

  // 全局 SSE 实时同步：150ms 防抖按当前选中项局部刷新；断线重连由 onOpen 兜底刷新。
  // 刷新只更新列表与详情数据，不触碰各编辑弹窗里尚未保存的本地草稿。
  useEffect(() => {
    let timer: number | null = null;
    const refresh = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void loadBotsRef.current();
        const currentId = selectedIdRef.current;
        if (currentId) void loadDetailRef.current(currentId);
      }, PROJECT_CONTROL_LIVE_DEBOUNCE_MS);
    };
    const handleOpen = createLiveOpenHandler(refresh);
    const unsubscribe = apiClient.subscribeSessionStream(null, {
      onOpen: () => { setLive(true); handleOpen(); },
      onReconnect: () => setLive(false),
      onProjectControlUpdated: payload => {
        if (payload?.entity === "roundtable") {
          window.dispatchEvent(new CustomEvent("creaone:project-control-updated", { detail: payload }));
          return;
        }
        refresh();
      },
      onRoundtableTurnDelta: payload => {
        window.dispatchEvent(new CustomEvent("creaone:roundtable-turn-delta", { detail: payload }));
      },
    });
    return () => {
      unsubscribe();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, []);

  const patchBot = async (bot: BotProfile, input: Record<string, unknown>, message: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const saved = await apiClient.updateBot(bot.id, input);
      setBots(prev => prev.map(item => item.id === saved.id ? saved : item));
      pushToast(message);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "更新 Bot 失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const patchSchedule = async (schedule: BotSchedule, input: Record<string, unknown>, message: string) => {
    if (!selected) return;
    const targetBotId = selected.id;
    setBusy(true);
    try {
      const saved = await apiClient.updateBotSchedule(targetBotId, schedule.id, input);
      setDetailByBotId(prev => updateBotDetailBucket(prev, targetBotId, cur => ({
        ...cur,
        schedules: { ...cur.schedules, data: cur.schedules.data.map(item => item.id === saved.id ? saved : item) },
      })));
      pushToast(message);
      void loadBots();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "更新定时计划失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const runScheduleNow = async (schedule: BotSchedule) => {
    if (!selected) return;
    const targetBotId = selected.id;
    setBusy(true);
    try {
      const run = await apiClient.runBotScheduleNow(targetBotId, schedule.id);
      const ownerBotId = run.botId || targetBotId;
      // R08：按回执所属 Bot ID 写回，绝不把旧 Bot 的迟到回执插入当前选中 Bot 列表。
      setDetailByBotId(prev => updateBotDetailBucket(prev, ownerBotId, cur => ({
        ...cur,
        runs: { ...cur.runs, data: [run, ...cur.runs.data.filter(item => item.id !== run.id)] },
      })));
      pushToast("已手动触发一次执行（不推进定时计划游标）");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "手动执行失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const archiveSelected = async (bot: BotProfile) => {
    if (busy) return;
    if (!(await confirmAction({
      title: `归档 Bot「${bot.name}」？`, description: "其定时计划会一并暂停，归档后不可再派发。",
      confirmLabel: "归档", tone: "danger",
    }))) return;
    setBusy(true);
    try {
      await apiClient.archiveBot(bot.id, bot.revision);
      pushToast("Bot 已归档");
      setSelectedId(null);
      await loadBots();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "归档 Bot 失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const deleteSchedule = async (schedule: BotSchedule) => {
    if (!selected || busy) return;
    const targetBotId = selected.id;
    if (!(await confirmAction({
      title: "删除该定时计划？", description: "已有活跃执行时会被拒绝。", confirmLabel: "删除", tone: "danger",
    }))) return;
    setBusy(true);
    try {
      await apiClient.deleteBotSchedule(targetBotId, schedule.id);
      setDetailByBotId(prev => updateBotDetailBucket(prev, targetBotId, cur => ({
        ...cur,
        schedules: { ...cur.schedules, data: cur.schedules.data.filter(item => item.id !== schedule.id) },
      })));
      pushToast("定时计划已删除");
      void loadBots();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "删除定时计划失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const deleteMemory = async (memory: BotMemory) => {
    if (!selected || busy) return;
    const targetBotId = selected.id;
    if (!(await confirmAction({
      title: "永久删除这条 Bot 记忆？", confirmLabel: "删除", tone: "danger",
    }))) return;
    setBusy(true);
    try {
      await apiClient.deleteBotMemory(targetBotId, memory.id);
      setDetailByBotId(prev => updateBotDetailBucket(prev, targetBotId, cur => ({
        ...cur,
        memories: { ...cur.memories, data: cur.memories.data.filter(item => item.id !== memory.id) },
      })));
      pushToast("记忆已删除");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "删除记忆失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const applyMemorySuggestion = async (suggestion: BotMemorySuggestion) => {
    if (!selected || suggestion.kind !== "obsolete" || busy) return;
    const targetBotId = selected.id;
    if (!(await confirmAction({
      title: "按建议归档这条记忆？",
      description: "归档只会停止注入并保留正文，之后可以恢复；不会永久删除。",
      confirmLabel: "归档记忆",
    }))) return;
    setBusy(true);
    try {
      const memoryId = suggestion.memoryIds[0];
      const saved = await apiClient.updateBotMemory(targetBotId, memoryId, { archived: true });
      setDetailByBotId(prev => updateBotDetailBucket(prev, targetBotId, cur => ({
        ...cur,
        memories: { ...cur.memories, data: cur.memories.data.map(item => item.id === saved.id ? saved : item) },
        suggestions: { ...cur.suggestions, data: cur.suggestions.data.filter(item => item !== suggestion) },
      })));
      pushToast("过时记忆已归档，可随时恢复");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "归档记忆失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const viewRun = (run: ExecutionRun) => {
    if (!selected || run.botId !== selected.id) return;
    if (!run.sessionId) { setFocusRun(run); return; }
    void openSession({
      kind: "existing", id: run.sessionId, bot: selected,
      focus: { runId: run.id, label: `执行记录 · ${runStatusLabel[run.status] ?? run.status}` },
    });
  };

  return (
    <section className="bots-page" aria-label={section === "roundtable" ? "圆桌讨论" : "我的 Bot"}>
      <header className="pc-page-head">
        <div>
          <span className="pc-eyebrow">全局</span>
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            <h2>{section === "roundtable" ? "圆桌讨论" : "我的 Bot"}</h2>
            <div className="bots-mode-switch" role="tablist" aria-label="Bot 页面视图">
              <button type="button" role="tab" aria-selected={section === "bots"}
                onClick={() => setSection("bots")}>我的 Bot</button>
              <button type="button" role="tab" aria-selected={section === "roundtable"}
                onClick={() => setSection("roundtable")}>圆桌讨论</button>
            </div>
          </div>
          <p>{section === "roundtable"
            ? "选择 2–5 个真实引擎 Bot 围绕同一需求开展独立提案、交叉评审与主持定稿，默认只读。"
            : "持久职责、独立会话与记忆；空闲时仅保存元数据，不启动后台进程。"}</p>
        </div>
        {section === "bots" && (
          <button type="button" className="primary" onClick={() => setEditing("new")}><Plus size={15} />新建 Bot</button>
        )}
      </header>
      {section === "roundtable" ? (
        <BotRoundtableView bots={bots} />
      ) : (
      <div className="bots-body">
        <aside className="bots-list" aria-label="Bot 列表">
          <div className="bots-list-head">
            <select aria-label="按工作空间筛选 Bot" value={workspaceFilter}
              onChange={event => setWorkspaceFilter(event.target.value)}>
              <option value="">全部空间</option>
              {workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
            </select>
          </div>
          {loading && !bots.length && <p className="pc-muted">正在读取…</p>}
          {!loading && !bots.length && (
            <div className="pc-empty">
              <Bot size={24} />
              <strong>还没有 Bot</strong>
              <span>项目守护 Bot 默认只读保护，适合持续审查提交、提取规则与回归验证。</span>
              <button type="button" className="primary" onClick={() => setEditing("new")}><Plus size={15} />创建第一个 Bot</button>
            </div>
          )}
          {bots.map(bot => (
            <button key={bot.id} type="button" className={`bot-row ${bot.id === selectedId ? "selected" : ""}`}
              onClick={() => setSelectedId(bot.id)}>
              <span className="bot-avatar"><Bot size={17} /></span>
              <span className="bot-row-main">
                <strong>{bot.name}</strong>
                <small>{bot.workspaceName ?? bot.workspaceId}</small>
                <small className={bot.enabled ? "" : "pc-muted"}>{botStateSummary(bot)}</small>
              </span>
              {bot.scheduleState === "enabled" && <span className="pc-chip pc-chip-green">定时</span>}
              <ChevronRight size={15} />
            </button>
          ))}
        </aside>
        <div className="bots-detail" aria-live="polite">
          {!selected ? (
            <div className="pc-empty"><Bot size={26} /><strong>选择一个 Bot 查看详情</strong>
              <span>点击左侧行只切换详情；点击“打开对话”才进入 Bot 聊天。</span></div>
          ) : (
            <>
              <header className="bot-detail-head">
                <span className="bot-avatar bot-avatar-lg"><Bot size={22} /></span>
                <div className="bot-detail-title">
                  <h3>{selected.name}</h3>
                  <p>{selected.purpose || "尚未填写职责"}</p>
                  <div className="bot-detail-chips">
                    <span className={`pc-chip ${selected.enabled ? "pc-chip-green" : "pc-chip-muted"}`}>
                      {selected.enabled ? "可用" : "已停用"}
                    </span>
                    <span className={`pc-chip ${selected.permissionCap === "read_only" ? "pc-chip-blue" : "pc-chip-amber"}`}>
                      <ShieldCheck size={12} />{selected.permissionCap === "read_only" ? "只读保护" : "标准审批"}
                    </span>
                    <span className="pc-chip pc-chip-muted">{selected.workspaceName ?? selected.workspaceId}</span>
                    <span className="pc-chip pc-chip-muted">{botStateSummary(selected)}</span>
                  </div>
                </div>
                <div className="bot-detail-actions">
                  <button type="button" className="primary" disabled={opening} onClick={() => void openSession({ kind: "home", bot: selected })}>
                    <Send size={15} />打开对话
                  </button>
                  {selected.kind === "personal" && selected.authorizedWorkspaceIds.length > 0 && (
                    <select aria-label="新对话工作空间" value={newChatWorkspaceId}
                      onChange={event => setNewChatWorkspaceId(event.target.value)}>
                      <option value="personal">个人空间（无项目）</option>
                      {selected.authorizedWorkspaceIds.map(id => (
                        <option key={id} value={id}>
                          {workspaces.find(workspace => workspace.id === id)?.name ?? id}
                        </option>
                      ))}
                    </select>
                  )}
                  <button type="button" disabled={opening} onClick={() => void openSession({
                    kind: "extra", bot: selected,
                    ...(selected.kind === "personal" ? { workspaceId: newChatWorkspaceId } : {}),
                  })}>
                    <Plus size={14} />新建 Bot 对话
                  </button>
                  <button type="button" onClick={() => setEditing(selected)}><Pencil size={14} />编辑配置</button>
                  <button type="button" onClick={() => setCollaborationOpen(true)}>咨询 / 委派</button>
                  <button type="button" disabled={busy} onClick={() => void patchBot(selected,
                    { enabled: !selected.enabled }, selected.enabled ? "Bot 已停用" : "Bot 已恢复可用")}>
                    {selected.enabled ? "停用" : "启用"}
                  </button>
                </div>
              </header>
              {focusRun && !focusRun.sessionId && (
                <div className="pc-focus-banner" role="status">
                  <History size={15} />
                  <span>正在查看执行记录 <code>{focusRun.id.slice(0, 8)}</code> · {runStatusLabel[focusRun.status] ?? focusRun.status}
                    {focusRun.reason ? ` · ${focusRun.reason}` : ""}</span>
                  <button type="button" onClick={() => setFocusRun(null)}>关闭</button>
                </div>
              )}
              <div className="pc-tabs-row">
                <div className="pc-tabs" role="tablist" aria-label="Bot 详情分区">
                  {([
                    ["overview", "概览与定时"], ["chats", "历史会话"], ["runs", "运行历史"], ["memories", "记忆与预算"], ["config", "配置与边界"],
                  ] as const).map(([key, label]) => (
                    <button key={key} type="button" role="tab" aria-selected={tab === key}
                      className={`pc-tab ${tab === key ? "active" : ""}`} onClick={() => setTab(key)}>{label}</button>
                  ))}
                </div>
                <span className={`pc-live-indicator ${live ? "on" : ""}`} aria-live="polite">
                  <span className="pc-live-dot" />{live ? "实时同步" : "重连中…"}
                </span>
              </div>
              <div className="bot-columns">
                <section className={`bot-box ${tab === "overview" ? "" : "pc-tab-hidden"}`}>
                  <h4><Settings2 size={15} />职责与保护</h4>
                  <dl className="pc-meta-grid">
                    <div><dt>默认引擎</dt><dd>{harnessOptions.find(([id]) => id === selected.preferredHarnessId)?.[1] ?? selected.preferredHarnessId}</dd></div>
                    <div><dt>模型</dt><dd>{selected.modelId || "沿用引擎默认"}</dd></div>
                    <div><dt>思考等级</dt><dd>{selected.reasoning === "auto" ? "自动" : selected.reasoning}</dd></div>
                    <div><dt>自主协同</dt><dd>{selected.collaborationMode === "auto" ? "Auto（推荐）"
                      : selected.collaborationMode === "single" ? "仅单 Agent" : "手动编排"}</dd></div>
                    <div><dt>最大并行</dt><dd>{selected.maxConcurrency}</dd></div>
                    <div><dt>自动建卡</dt><dd>{selected.autoCreateTaskCards ? "显式开启" : "默认关闭（人工确认）"}</dd></div>
                  </dl>
                  <p className="pc-hint">
                    {selected.permissionCap === "read_only"
                      ? "只读保护：主会话与子任务均沿用只读上限；工作空间外读取在无人值守场景直接拒绝，写入需独立验证任务。"
                      : "标准审批：仍受工作空间边界与现有审批流程约束。"}
                  </p>
                </section>
                <section className={`bot-box ${tab === "overview" ? "" : "pc-tab-hidden"}`}>
                  <h4><ShieldCheck size={15} />今日用量与预算</h4>
                  {currentBucket.usage.error ? (
                    <div className="pc-error" role="alert">
                      <span>暂时无法读取「{selected.name}」的用量：{currentBucket.usage.error}</span>
                      <button type="button" onClick={() => void loadUsageSection(selected.id)}>重新读取用量</button>
                    </div>
                  ) : usage ? (
                    <>
                      <dl className="pc-meta-grid">
                        <div><dt>日期与时区</dt><dd>{usage.day} · {usage.timezone}</dd></div>
                        <div><dt>调用 / 运行时长</dt><dd>{usage.calls} 次 · {Math.round(usage.durationMs / 1000)} 秒</dd></div>
                        <div><dt>Token</dt><dd>{usage.inputTokens.toLocaleString()} 输入 / {usage.outputTokens.toLocaleString()} 输出</dd></div>
                        <div><dt>费用</dt><dd>{usage.cost.status === "known" && usage.cost.amountUsd !== null
                          ? `$${usage.cost.amountUsd.toFixed(4)}` : "金额未知（模型价格或订阅状态未提供）"}</dd></div>
                        <div><dt>日预算</dt><dd>{usage.exceeded ? "已超限，按策略阻止新执行" : "未超限"}</dd></div>
                      </dl>
                      <p className="pc-hint">
                        {usage.budgets.tokens.limit ? `Token ${usage.budgets.tokens.used}/${usage.budgets.tokens.limit} · ` : ""}
                        {usage.budgets.calls.limit ? `调用 ${usage.budgets.calls.used}/${usage.budgets.calls.limit} · ` : ""}
                        {usage.budgets.durationMs.limit ? `时长 ${Math.round(usage.budgets.durationMs.used / 60_000)}/${Math.round(usage.budgets.durationMs.limit / 60_000)} 分钟 · ` : ""}
                        {usage.budgets.costUsd.limit ? `费用 ${usage.budgets.costUsd.used === null ? "未知" : `$${usage.budgets.costUsd.used.toFixed(4)}`}/$${usage.budgets.costUsd.limit.toFixed(4)} · ` : ""}
                        {usage.action === "pause_schedules" ? "超限时暂停定时计划" : "超限时仅阻止新执行"}
                      </p>
                    </>
                  ) : <p className="pc-muted">{currentBucket.usage.loading ? "正在读取今日用量…" : "尚未读取今日用量。"}</p>}
                </section>
                <section className={`bot-box ${tab === "overview" ? "" : "pc-tab-hidden"}`}>
                  <h4><Clock3 size={15} />定时与运行规则
                    <button type="button" className="pc-ghost" onClick={() => { setEditingSchedule(null); setScheduleOpen(true); }}><Plus size={13} />新建计划</button>
                  </h4>
                  {!schedules.length && <p className="pc-muted">尚未配置定时计划。定时默认关闭；暂停定时不会影响普通对话。</p>}
                  {schedules.map(schedule => (
                    <div key={schedule.id} className={`pc-schedule ${schedule.enabled ? "enabled" : ""}`}>
                      <div className="pc-schedule-head">
                        <strong>{jobKindLabel[schedule.jobKind] ?? schedule.jobKind}</strong>
                        <span className={`pc-chip ${schedule.enabled ? "pc-chip-green" : "pc-chip-muted"}`}>
                          {schedule.enabled ? "已开启" : "已暂停"}
                        </span>
                      </div>
                      <small>{scheduleSummary(schedule)}{schedule.targetRef ? ` · 目标 ${schedule.targetRef}` : ""}</small>
                      <small>下次运行：{timeLabel(schedule.nextDueAt)} · 上次审查提交：{schedule.lastSuccessfulCursor ? schedule.lastSuccessfulCursor.slice(0, 8) : "未建立"}</small>
                      <div className="pc-schedule-actions">
                        <button type="button" disabled={busy} onClick={() => void patchSchedule(schedule,
                          { enabled: !schedule.enabled }, schedule.enabled ? "定时计划已暂停（普通对话仍可用）" : "定时计划已开启")}>
                          {schedule.enabled ? <><Pause size={13} />暂停</> : <><Play size={13} />开启</>}
                        </button>
                        <button type="button" disabled={busy} onClick={() => void runScheduleNow(schedule)}>
                          <Play size={13} />立即运行
                        </button>
                        <button type="button" disabled={busy} onClick={() => {
                          setEditingSchedule(schedule);
                          setScheduleOpen(true);
                        }}>编辑</button>
                        {schedule.lastSuccessfulCursor && (
                          <button type="button" disabled={busy} onClick={() => void patchSchedule(schedule,
                            { resetCursor: true }, "已重置审查基准，下次定时运行将重新建立游标")}>
                            重置游标
                          </button>
                        )}
                        <button type="button" disabled={busy} onClick={() => void deleteSchedule(schedule)}>删除</button>
                      </div>
                    </div>
                  ))}
                </section>
                {tab === "chats" && (
                  <section className="bot-box bot-chat-history" aria-label="历史会话">
                    <h4><History size={15} />历史会话</h4>
                    {!chats.length && <p className="pc-muted">暂无对话。点击「打开对话」进入主对话。</p>}
                    {chats.map(session => (
                      <button key={session.id} type="button" className="bot-row"
                        aria-current={activeSession?.id === session.id} disabled={opening}
                        onClick={() => void openSession({ kind: "existing", id: session.id, bot: selected })}>
                        <span className={`pc-chip ${session.botSessionKind === "home" ? "pc-chip-blue" : "pc-chip-muted"}`}>
                          {session.botSessionKind === "home" ? "主对话" : "额外对话"}
                        </span>
                        <span className="bot-row-main">
                          <strong>{session.title}</strong>
                          <small>{timeLabel(session.updatedAt)} · {session.id.slice(0, 8)}</small>
                        </span>
                        {activeSession?.id === session.id && <span className="pc-chip pc-chip-green">当前</span>}
                        <ChevronRight size={15} />
                      </button>
                    ))}
                  </section>
                )}
                <section className={`bot-box ${tab === "runs" ? "" : "pc-tab-hidden"}`}>
                  <h4><History size={15} />最近运行
                    <button type="button" className="pc-ghost" onClick={() => void loadDetail(selected.id)}>刷新</button>
                  </h4>
                  {!runs.length && <p className="pc-muted">暂无执行记录。</p>}
                  <ul className="pc-run-list">
                    {runs.map(run => (
                      <li key={run.id} className={focusRun?.id === run.id ? "focused" : ""}>
                        <div className="pc-run-line">
                          <span className={`pc-run-state pc-run-${run.status}`}>{runStatusLabel[run.status] ?? run.status}</span>
                          <strong>{jobKindLabel[run.jobKind] ?? run.jobKind}</strong>
                          <time>{timeLabel(run.createdAt)}</time>
                        </div>
                        <small>{run.reason || "—"}{run.targetSha ? ` · ${run.targetSha.slice(0, 8)}` : ""}</small>
                        <button type="button" className="pc-link" disabled={opening} onClick={() => viewRun(run)}>
                          查看记录{run.sessionId ? "并打开会话" : ""} ›
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
                <section className={`bot-box ${tab === "memories" ? "" : "pc-tab-hidden"}`}>
                  <h4><ShieldCheck size={15} />记忆管理
                    <button type="button" className="pc-ghost" onClick={() => { setEditingMemory(null); setMemoryOpen(true); }}><Plus size={13} />新建记忆</button>
                  </h4>
                  {memorySuggestions.length > 0 && (
                    <div className="pc-budget" aria-label="记忆整理建议">
                      <div className="pc-budget-head">
                        <strong>整理建议</strong>
                        <span>{memorySuggestions.length} 项待核对，默认不会永久删除</span>
                      </div>
                      {memorySuggestions.map((suggestion, index) => {
                        const target = memories.find(memory => memory.id === suggestion.memoryIds[0]);
                        return (
                          <div key={`${suggestion.kind}:${suggestion.memoryIds.join(":")}:${index}`} className="pc-schedule">
                            <strong>{suggestion.kind === "duplicate" ? "可能重复"
                              : suggestion.kind === "obsolete" ? "已标记过时" : "长期未验证"}</strong>
                            <small>{suggestion.reason}</small>
                            {target && <small>涉及：{target.title}</small>}
                            {suggestion.kind === "obsolete" && (
                              <button type="button" disabled={busy} onClick={() => void applyMemorySuggestion(suggestion)}>
                                归档记忆
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {memoryBudget && (
                    <div className="pc-budget" aria-label="12KB 分桶记忆预算">
                      <div className="pc-budget-head">
                        <strong>12KB 上下文记忆预算</strong>
                        <span>实际注入 {memoryBudget.totalUsed}B / {memoryBudget.totalBudget}B · 经验额度动态取剩余</span>
                      </div>
                      {([
                        ["用户规则", memoryBudget.buckets.user.used, memoryBudget.buckets.user.cap],
                        ["项目共享", memoryBudget.buckets.project.used, memoryBudget.buckets.project.cap],
                        ["Bot 规则", memoryBudget.buckets.botRule.used, memoryBudget.buckets.botRule.cap],
                        ["Bot 经验（剩余额度）", memoryBudget.buckets.botExperience.used, memoryBudget.buckets.botExperience.cap],
                      ] as Array<[string, number, number]>).map(([label, used, cap]) => (
                        <div key={label} className="pc-budget-row">
                          <span>{label}</span>
                          <div className="pc-budget-bar"><i style={{ width: `${memoryBudgetPercent(used, cap)}%` }} /></div>
                          <code>{used}B / {cap}B</code>
                        </div>
                      ))}
                    </div>
                  )}
                  {!memories.length && <p className="pc-muted">暂无 Bot 专属记忆。规则与经验按 Bot 与工作空间隔离。</p>}
                  <ul className="pc-memory-list">
                    {memories.map(memory => (
                      <li key={memory.id} className={!memory.enabled || memory.obsolete ? "disabled" : ""}>
                        <div className="pc-memory-head">
                          <span className="pc-chip pc-chip-muted">{memoryKindLabel[memory.kind] ?? memory.kind}</span>
                          <strong>{memory.title}</strong>
                          {memory.verified && <span className="pc-chip pc-chip-green">已验证</span>}
                          {memory.pinned && <span className="pc-chip pc-chip-blue">常驻</span>}
                          {memory.obsolete && <span className="pc-chip pc-chip-amber">已过时</span>}
                          {memory.archivedAt && <span className="pc-chip pc-chip-muted">已归档</span>}
                        </div>
                        <p>{memory.content.length > 160 ? memory.content.slice(0, 160) + "…" : memory.content}</p>
                        <small>
                          来源 {memory.sourceSessionId ?? memory.sourceTaskId ?? memory.sourceCommit ?? "手动"}
                          {" · "}更新 {timeLabel(memory.updatedAt)}
                          {" · "}最近使用 {memory.lastUsedAt ? timeLabel(memory.lastUsedAt) : "尚未使用"}
                        </small>
                        <div className="pc-schedule-actions">
                          <button type="button" disabled={busy} onClick={() => {
                            const targetBotId = selected.id;
                            void apiClient.updateBotMemory(targetBotId, memory.id, { enabled: !memory.enabled }).then(saved => {
                              setDetailByBotId(prev => updateBotDetailBucket(prev, targetBotId, cur => ({
                                ...cur,
                                memories: { ...cur.memories, data: cur.memories.data.map(item => item.id === saved.id ? saved : item) },
                              })));
                            }).catch(error => pushToast(error instanceof Error ? error.message : "更新记忆失败", "error"));
                          }}>
                            {memory.enabled ? "停用" : "启用"}
                          </button>
                          <button type="button" disabled={busy} onClick={() => {
                            const targetBotId = selected.id;
                            void apiClient.updateBotMemory(targetBotId, memory.id, { obsolete: !memory.obsolete }).then(saved => {
                              setDetailByBotId(prev => updateBotDetailBucket(prev, targetBotId, cur => ({
                                ...cur,
                                memories: { ...cur.memories, data: cur.memories.data.map(item => item.id === saved.id ? saved : item) },
                              })));
                            }).catch(error => pushToast(error instanceof Error ? error.message : "更新记忆失败", "error"));
                          }}>
                            {memory.obsolete ? "恢复" : "标记过时"}
                          </button>
                          <button type="button" disabled={busy} onClick={() => {
                            const targetBotId = selected.id;
                            void apiClient.updateBotMemory(targetBotId, memory.id, { archived: !memory.archivedAt }).then(saved => {
                              setDetailByBotId(prev => updateBotDetailBucket(prev, targetBotId, cur => ({
                                ...cur,
                                memories: { ...cur.memories, data: cur.memories.data.map(item => item.id === saved.id ? saved : item) },
                              })));
                              pushToast(saved.archivedAt ? "记忆已归档，不再注入或执行" : "记忆已恢复");
                            }).catch(error => pushToast(error instanceof Error ? error.message : "更新记忆失败", "error"));
                          }}>
                            {memory.archivedAt ? "恢复归档" : "归档"}
                          </button>
                          <button type="button" disabled={busy} onClick={() => { setEditingMemory(memory); setMemoryOpen(true); }}>编辑</button>
                          <button type="button" disabled={busy} onClick={() => void deleteMemory(memory)}>删除</button>
                        </div>
                      </li>
                    ))}
                  </ul>
                </section>
                <section className={`bot-box ${tab === "config" ? "" : "pc-tab-hidden"}`}>
                  <h4><Settings2 size={15} />配置与边界</h4>
                  <dl className="pc-meta-grid">
                    <div><dt>授权引擎池</dt><dd>{selected.allowedHarnesses.length ? selected.allowedHarnesses.join("、") : "未授权（禁止派单）"}</dd></div>
                    <div><dt>首选引擎</dt><dd>{selected.preferredHarnessId}</dd></div>
                    <div><dt>技能继承</dt><dd>{selected.skillIds.length ? selected.skillIds.join("、") : "未配置"}</dd></div>
                    <div><dt>自动建卡</dt><dd>即将支持（当前不生效）</dd></div>
                  </dl>
                  <p className="pc-hint">
                    授权引擎池为空时禁止派单；只读 Bot 的引擎必须通过五维只读保护验证。协作模式为「仅单 Agent」时不会注册派单与子代理工具。
                  </p>
                  <div className="pc-schedule-actions">
                    <button type="button" onClick={() => setEditing(selected)}><Pencil size={13} />编辑配置</button>
                    <button type="button" disabled={busy} onClick={() => void archiveSelected(selected)}>归档 Bot</button>
                  </div>
                </section>
              </div>
              <details className={`pc-diagnostics ${tab === "config" ? "" : "pc-tab-hidden"}`}>
                <summary>诊断详情</summary>
                <dl>
                  <div><dt>Bot ID</dt><dd><code>{selected.id}</code></dd></div>
                  <div><dt>工作空间</dt><dd><code>{selected.workspaceId}</code></dd></div>
                  <div><dt>主会话</dt><dd><code>{selected.homeSessionId ?? "未创建（首条消息或打开对话时创建）"}</code></dd></div>
                  <div><dt>配置修订</dt><dd><code>{selected.revision}</code></dd></div>
                  <div><dt>权限上限</dt><dd><code>{selected.permissionCap}</code></dd></div>
                  <div><dt>授权引擎池</dt><dd><code>{selected.allowedHarnesses.join(", ") || "—"}</code></dd></div>
                  <div><dt>活跃执行</dt><dd><code>{selected.activeRunCount}</code></dd></div>
                </dl>
              </details>
            </>
          )}
        </div>
      </div>
      )}
      {editing && <BotEditor bot={editing} onClose={() => setEditing(null)} onSaved={saved => {
        setBots(prev => prev.some(item => item.id === saved.id)
          ? prev.map(item => item.id === saved.id ? saved : item) : [saved, ...prev]);
        setSelectedId(saved.id);
      }} />}
      {scheduleOpen && selected && <ScheduleEditor bot={selected} schedule={editingSchedule}
        onClose={() => { setScheduleOpen(false); setEditingSchedule(null); }}
        onSaved={schedule => {
          setDetailByBotId(prev => updateBotDetailBucket(prev, schedule.botId, cur => ({
            ...cur,
            schedules: {
              ...cur.schedules,
              data: cur.schedules.data.some(item => item.id === schedule.id)
                ? cur.schedules.data.map(item => item.id === schedule.id ? schedule : item)
                : [schedule, ...cur.schedules.data],
            },
          })));
          void loadBots();
        }} />}
      {memoryOpen && selected && <MemoryEditor key={`${selected.id}:${editingMemory?.id ?? "new"}`} bot={selected} memory={editingMemory}
        onClose={() => { setMemoryOpen(false); setEditingMemory(null); }}
        onSaved={memory => {
          setDetailByBotId(prev => updateBotDetailBucket(prev, memory.botId, cur => ({
            ...cur,
            memories: {
              ...cur.memories,
              data: cur.memories.data.some(item => item.id === memory.id)
                ? cur.memories.data.map(item => item.id === memory.id ? memory : item)
                : [memory, ...cur.memories.data],
            },
          })));
        }} />}
      {collaborationOpen && selected && <BotCollaborationDialog bots={bots} caller={selected}
        onClose={() => setCollaborationOpen(false)} />}
    </section>
  );
}
