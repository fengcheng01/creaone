import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bot, ChevronRight, Clock3, History, Pause, Pencil, Play, Plus, Send, Settings2, ShieldCheck, X,
} from "lucide-react";
import { useOpenSession } from "../hooks/useOpenSession";
import { apiClient } from "../api/client";
import { useWorkbench } from "../stores/workbench";
import type {
  BotMemory, BotProfile, BotSchedule, CreateBotInput, ExecutionRun, MemoryBudgetSnapshot, ScheduleRule,
} from "../types/contract";
import { nextScheduleDuePreview } from "../utils/schedulePreview";
import { chooseOption, confirmAction } from "../utils/appDialog";
import "../styles/project-control.css";
import { clearBotFocus, peekBotFocus } from "../utils/botFocus";
import {
  PROJECT_CONTROL_LIVE_DEBOUNCE_MS, createLiveOpenHandler, isCurrentLiveResponse, memoryBudgetPercent,
  resolveBotSelection, scheduleCatchUpPolicy, scheduleCursorSensitiveChange,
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
  const [enabled, setEnabled] = useState(existing?.enabled ?? true);
  const workspaceLocked = Boolean(existing?.workspaceLocked ?? existing?.homeSessionId);
  const [busy, setBusy] = useState(false);

  const selectedReadOnlyInvalid = permissionCap === "read_only" && !readOnlySupported(harnessId);

  const submit = async () => {
    if (!name.trim() || !workspaceId || busy || selectedReadOnlyInvalid) return;
    setBusy(true);
    try {
      const mergedAllowed = [...new Set(allowedHarnesses)]
        .filter(id => permissionCap !== "read_only" || readOnlySupported(id));
      const input: CreateBotInput = {
        name: name.trim(), purpose: purpose.trim(), workspaceId, preferredHarnessId: harnessId,
        permissionCap, modelId: modelId.trim(), reasoning, collaborationMode, maxConcurrency,
        autoCreateTaskCards: autoCreate, enabled, allowedHarnesses: mergedAllowed,
      };
      const saved = existing ? await apiClient.updateBot(existing.id, input) : await apiClient.createBot(input);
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
        <div className="pc-row">
          <label className="pc-field">
            <span>名称 <em>*</em></span>
            <input autoFocus maxLength={128} value={name} placeholder="例如：项目守护 Bot"
              onChange={event => setName(event.target.value)} />
          </label>
          <label className="pc-field">
            <span>默认工作空间 <em>*</em></span>
            <select value={workspaceId} disabled={workspaceLocked}
              title={workspaceLocked ? "已有绑定会话、记忆或活跃执行，不能修改工作空间" : undefined}
              onChange={event => setWorkspaceId(event.target.value)}>
              {workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
            </select>
            {workspaceLocked && <small className="pc-hint">该 Bot 已有绑定会话、记忆或活跃执行，工作空间不可更改。</small>}
          </label>
        </div>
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
  const { pushToast } = useWorkbench();
  const initialRule = schedule?.normalizedRule;
  const [jobKind, setJobKind] = useState<BotSchedule["jobKind"]>(schedule?.jobKind ?? "general");
  const [prompt, setPrompt] = useState(schedule?.prompt ?? "");
  const [targetRef, setTargetRef] = useState(schedule?.targetRef ?? "main");
  const [timezone, setTimezone] = useState(() => {
    if (schedule?.timezone) return schedule.timezone;
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai"; } catch { return "Asia/Shanghai"; }
  });
  const [scheduleType, setScheduleType] = useState<ScheduleRule["scheduleType"]>(initialRule?.scheduleType ?? "daily");
  const [time, setTime] = useState(initialRule?.time ?? "09:00");
  const [weekdays, setWeekdays] = useState<number[]>(
    initialRule?.scheduleType === "weekly" ? initialRule.weekdays : [1, 2, 3, 4, 5],
  );
  const [enabled, setEnabled] = useState(schedule?.enabled ?? false);
  const [fetchBeforeRun, setFetchBeforeRun] = useState(schedule?.fetchBeforeRun ?? false);
  const [template, setTemplate] = useState(schedule?.template ?? "");
  const [busy, setBusy] = useState(false);

  const targetMissing = jobKind === "incremental_review" && !targetRef.trim();
  const weekdaysMissing = scheduleType === "weekly" && weekdays.length === 0;
  const previewRule: ScheduleRule | null = weekdaysMissing
    ? null
    : scheduleType === "weekly"
      ? { scheduleType: "weekly", time, weekdays }
      : { scheduleType, time } as ScheduleRule;
  const nextRunPreview = (() => {
    if (!previewRule) return "请至少选择一个运行日";
    try {
      return timeLabel(nextScheduleDuePreview(previewRule, timezone.trim() || "Asia/Shanghai", new Date()));
    } catch {
      return "时区或时间无效，无法计算";
    }
  })();

  const submit = async () => {
    if (!prompt.trim() || busy || targetMissing || weekdaysMissing) return;
    setBusy(true);
    try {
      const rule: ScheduleRule = scheduleType === "weekly"
        ? { scheduleType: "weekly", time, weekdays }
        : { scheduleType, time } as ScheduleRule;
      const input = {
        jobKind: jobKind as BotSchedule["jobKind"], enabled, prompt: prompt.trim(),
        template: template.trim(), targetRef: targetRef.trim(),
        fetchBeforeRun, timezone: timezone.trim(),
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
            </select>
          </label>
          <label className="pc-field">
            <span>时间</span>
            <input type="time" value={time} onChange={event => setTime(event.target.value)} />
          </label>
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
        <p className="pc-hint" role="status">下次运行预览：<strong>{nextRunPreview}</strong>{enabled ? "" : "（保持暂停）"}</p>
        {targetMissing && <p className="pc-hint pc-hint-error">增量代码审查必须填写目标分支 / ref。</p>}
        {weekdaysMissing && <p className="pc-hint pc-hint-error">每周计划至少选择一个运行日。</p>}
        <p className="pc-hint">
          定时执行默认关闭。开启前请确认引擎、工作空间、指令、权限上限与下次运行时间。增量审查在无新提交时静默跳过；
          普通对话、回归检查与周报不受空 diff 拦截。
        </p>
        <footer>
          <button type="button" disabled={busy} onClick={onClose}>取消</button>
          <button type="button" className="primary" disabled={busy || !prompt.trim() || targetMissing || weekdaysMissing} onClick={() => void submit()}>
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
  const [schedules, setSchedules] = useState<BotSchedule[]>([]);
  const [memories, setMemories] = useState<BotMemory[]>([]);
  const [runs, setRuns] = useState<ExecutionRun[]>([]);
  const [memoryBudget, setMemoryBudget] = useState<MemoryBudgetSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [editing, setEditing] = useState<BotProfile | "new" | null>(null);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [editingSchedule, setEditingSchedule] = useState<BotSchedule | null>(null);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [editingMemory, setEditingMemory] = useState<BotMemory | null>(null);
  const [tab, setTab] = useState<"overview" | "chats" | "runs" | "memories" | "config">("overview");
  const [live, setLive] = useState(true);
  const [busy, setBusy] = useState(false);
  const [focusRun, setFocusRun] = useState<ExecutionRun | null>(null);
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
      const botId = (event as CustomEvent<{ botId?: string }>).detail?.botId;
      if (botId) { setWorkspaceFilter(""); setSelectedId(botId); clearBotFocus(); }
    };
    window.addEventListener("creaone:open-bot", open);
    return () => window.removeEventListener("creaone:open-bot", open);
  }, []);

  const selected = useMemo(() => bots.find(bot => bot.id === selectedId) ?? null, [bots, selectedId]);

  const loadDetail = useCallback(async (botId: string) => {
    const request = ++detailRequestRef.current;
    try {
      const [nextSchedules, nextMemories, nextRuns] = await Promise.all([
        apiClient.botSchedules(botId),
        apiClient.botMemories(botId, undefined, true),
        apiClient.executionRuns({ botId, limit: 20 }),
      ]);
      // 切换 Bot 或已有更新请求时，迟到的旧详情不得覆盖当前选中项。
      if (!isCurrentLiveResponse(botId, selectedIdRef.current, request, detailRequestRef.current)) return;
      setSchedules(nextSchedules);
      setMemories(nextMemories);
      setRuns(nextRuns.items);
    } catch (error) {
      if (!isCurrentLiveResponse(botId, selectedIdRef.current, request, detailRequestRef.current)) return;
      pushToast(error instanceof Error ? error.message : "读取 Bot 详情失败", "error");
    }
  }, [pushToast]);
  loadDetailRef.current = loadDetail;

  useEffect(() => {
    if (!selectedId) {
      detailRequestRef.current += 1;
      budgetRequestRef.current += 1;
      setSchedules([]); setMemories([]); setRuns([]);
      setMemoryBudget(null);
      setScheduleOpen(false);
      setEditingSchedule(null);
      setMemoryOpen(false);
      setEditingMemory(null);
      return;
    }
    setFocusRun(null);
    setRuns([]);
    setSchedules([]);
    setMemories([]);
    setScheduleOpen(false);
    setEditingSchedule(null);
    setMemoryOpen(false);
    setEditingMemory(null);
    budgetRequestRef.current += 1;
    setMemoryBudget(null);
    void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  // 记忆预算快照与后端注入使用同一计算口径；记忆编辑/SSE 刷新后重新读取实际注入量。
  useEffect(() => {
    if (!selectedId) { setMemoryBudget(null); return; }
    const request = ++budgetRequestRef.current;
    void apiClient.botMemoryBudget(selectedId).then(snapshot => {
      if (request !== budgetRequestRef.current || selectedIdRef.current !== selectedId) return;
      setMemoryBudget(snapshot);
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
      onProjectControlUpdated: () => refresh(),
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
    setBusy(true);
    try {
      const saved = await apiClient.updateBotSchedule(selected.id, schedule.id, input);
      setSchedules(prev => prev.map(item => item.id === saved.id ? saved : item));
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
    setBusy(true);
    try {
      const run = await apiClient.runBotScheduleNow(selected.id, schedule.id);
      setRuns(prev => [run, ...prev.filter(item => item.id !== run.id)]);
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
    if (!(await confirmAction({
      title: "删除该定时计划？", description: "已有活跃执行时会被拒绝。", confirmLabel: "删除", tone: "danger",
    }))) return;
    setBusy(true);
    try {
      await apiClient.deleteBotSchedule(selected.id, schedule.id);
      setSchedules(prev => prev.filter(item => item.id !== schedule.id));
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
    if (!(await confirmAction({
      title: "永久删除这条 Bot 记忆？", confirmLabel: "删除", tone: "danger",
    }))) return;
    setBusy(true);
    try {
      await apiClient.deleteBotMemory(selected.id, memory.id);
      setMemories(prev => prev.filter(item => item.id !== memory.id));
      pushToast("记忆已删除");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "删除记忆失败", "error");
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
    <section className="bots-page" aria-label="我的 Bot">
      <header className="pc-page-head">
        <div>
          <span className="pc-eyebrow">全局</span>
          <h2>我的 Bot</h2>
          <p>持久职责、独立会话与记忆；空闲时仅保存元数据，不启动后台进程。</p>
        </div>
        <button type="button" className="primary" onClick={() => setEditing("new")}><Plus size={15} />新建 Bot</button>
      </header>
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
                  <button type="button" disabled={opening} onClick={() => void openSession({ kind: "extra", bot: selected })}>
                    <Plus size={14} />新建 Bot 对话
                  </button>
                  <button type="button" onClick={() => setEditing(selected)}><Pencil size={14} />编辑配置</button>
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
                        </div>
                        <p>{memory.content.length > 160 ? memory.content.slice(0, 160) + "…" : memory.content}</p>
                        <div className="pc-schedule-actions">
                          <button type="button" disabled={busy} onClick={() => void apiClient.updateBotMemory(selected.id, memory.id,
                            { enabled: !memory.enabled }).then(saved => {
                              setMemories(prev => prev.map(item => item.id === saved.id ? saved : item));
                            }).catch(error => pushToast(error instanceof Error ? error.message : "更新记忆失败", "error"))}>
                            {memory.enabled ? "停用" : "启用"}
                          </button>
                          <button type="button" disabled={busy} onClick={() => void apiClient.updateBotMemory(selected.id, memory.id,
                            { obsolete: !memory.obsolete }).then(saved => {
                              setMemories(prev => prev.map(item => item.id === saved.id ? saved : item));
                            }).catch(error => pushToast(error instanceof Error ? error.message : "更新记忆失败", "error"))}>
                            {memory.obsolete ? "恢复" : "标记过时"}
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
      {editing && <BotEditor bot={editing} onClose={() => setEditing(null)} onSaved={saved => {
        setBots(prev => prev.some(item => item.id === saved.id)
          ? prev.map(item => item.id === saved.id ? saved : item) : [saved, ...prev]);
        setSelectedId(saved.id);
      }} />}
      {scheduleOpen && selected && <ScheduleEditor bot={selected} schedule={editingSchedule}
        onClose={() => { setScheduleOpen(false); setEditingSchedule(null); }}
        onSaved={schedule => {
          if (selectedIdRef.current === schedule.botId) {
            setSchedules(prev => prev.some(item => item.id === schedule.id)
              ? prev.map(item => item.id === schedule.id ? schedule : item) : [schedule, ...prev]);
          }
          void loadBots();
        }} />}
      {memoryOpen && selected && <MemoryEditor key={`${selected.id}:${editingMemory?.id ?? "new"}`} bot={selected} memory={editingMemory}
        onClose={() => { setMemoryOpen(false); setEditingMemory(null); }}
        onSaved={memory => {
          if (selectedIdRef.current !== memory.botId) return;
          setMemories(prev => prev.some(item => item.id === memory.id)
            ? prev.map(item => item.id === memory.id ? memory : item) : [memory, ...prev]);
        }} />}
    </section>
  );
}
