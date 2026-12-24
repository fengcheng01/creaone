import { Select } from "./ui/Select";
import { useEffect, useState } from "react";
import {
  AlertTriangle, ArrowDown, ArrowRight, ArrowUp, Bell, Bookmark, Check, ChevronLeft, ChevronRight,
  Clock, Copy, Download, HardDrive, Link2, Pencil, Play, Search, Trash2, Upload,
} from "lucide-react";
import { apiClient } from "../api/client";
import type {
  FileVersions, MoveResult, VersionDiff, VersionDiffCellChange, VersionDiffExportField,
  VersionStorage, VersionStorageFile, VersionStorageSchedule,
} from "../types/contract";
import { useWorkbench } from "../stores/workbench";
import { fileSize } from "../utils/fileCatalog";
import { buildVersionScheduleInput, type VersionScheduleInput } from "../utils/versionStorage";
import {
  filterReminderHistory, filterScheduleHistory,
  type ReminderHistoryFilter, type ScheduleHistoryFilter,
} from "../utils/storageHistory";
import {
  ALL_DIFF_KINDS, applyImportedWorkbookFilters, moveWorkbookFilterPreset, normalizeWorkbookKinds,
  previewWorkbookFilterImport, readWorkbookFilterPresets, renameWorkbookFilterPreset,
  saveWorkbookFilterPreset, workbookFiltersActive, writeWorkbookFilterPresets,
  type WorkbookFilterImportMode, type WorkbookFilterPortable, type WorkbookFilterPreset,
} from "../utils/workbookFilters";

const message = (error: unknown) => error instanceof Error ? error.message : "操作未完成，请重试";
const mib = 1024 * 1024;
const quotaValue = (bytes: number) => bytes ? String(Math.round(bytes / mib * 10000) / 10000) : "";
const storageKey = (file: Pick<VersionStorageFile, "sessionId" | "path">) => file.sessionId + "\u0000" + file.path;
const moveDate = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium" });
const cleanupDate = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const localTimeZone = (() => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
})();
const commonTimeZones = [
  localTimeZone, "Asia/Shanghai", "Asia/Tokyo", "Asia/Singapore", "Europe/London",
  "Europe/Berlin", "America/New_York", "America/Los_Angeles", "Australia/Sydney", "UTC",
].filter((zone, index, list) => list.indexOf(zone) === index);
const kindLabels: Record<VersionDiffCellChange, string> = { changed: "改值", added: "新增", removed: "移除" };
const reminderMemoryKey = "creaone.storageReminder";
const scheduleStatus = {
  cleaned: "已清理", empty: "没有可清理副本", "within-quota": "未超出配额", failed: "执行失败",
} as const;

export function StorageReminderWatcher() {
  const { runtimeStatus, runtimeBaseUrl, pushToast } = useWorkbench();
  useEffect(() => {
    if (runtimeStatus !== "online") return;
    let disposed = false;
    let running = false;
    const check = async () => {
      if (disposed || running) return;
      running = true;
      try {
        const value = await apiClient.storageReminder();
        if (disposed) return;
        if (!value.needed || !value.notify) {
          localStorage.removeItem(reminderMemoryKey);
          return;
        }
        if (localStorage.getItem(reminderMemoryKey) === value.signature) return;
        if (!document.hasFocus() && window.creaoneHost?.notifyStorage) {
          const sent = await window.creaoneHost.notifyStorage().catch(() => false);
          if (sent) {
            localStorage.setItem(reminderMemoryKey, value.signature);
            void apiClient.recordStorageReminder({ signature: value.signature, channel: "system" }).catch(() => {});
            return;
          }
        }
        localStorage.setItem(reminderMemoryKey, value.signature);
        pushToast(value.message, "info");
        void apiClient.recordStorageReminder({ signature: value.signature, channel: "in-app" }).catch(() => {});
      } catch {
        // 本地存储提醒失败不打断当前任务，下一次定时检查会重试。
      } finally {
        running = false;
      }
    };
    const initial = window.setTimeout(() => void check(), 30_000);
    const timer = window.setInterval(() => void check(), 10 * 60_000);
    window.addEventListener("focus", check);
    return () => {
      disposed = true;
      window.clearTimeout(initial);
      window.clearInterval(timer);
      window.removeEventListener("focus", check);
    };
  }, [runtimeStatus, runtimeBaseUrl, pushToast]);
  return null;
}

export function VersionStoragePanel({ sessionId, initialScope = "session", initialSelection, initialOpenFiles = false }: {
  sessionId: string; initialScope?: "session" | "all";
  initialSelection?: string[]; initialOpenFiles?: boolean;
}) {
  const { isStreaming } = useWorkbench();
  const [scope, setScope] = useState<"session" | "all">(initialScope);
  const [stats, setStats] = useState<VersionStorage>();
  const initialSelectionKey = JSON.stringify(initialSelection ?? []);
  const [selected, setSelected] = useState<Set<string> | null>(() =>
    initialScope === "all" && initialSelection?.length
      ? new Set(initialSelection.map(path => storageKey({ sessionId, path })))
      : null);
  const [quota, setQuota] = useState("");
  const [busy, setBusy] = useState(true);
  const [confirm, setConfirm] = useState<"clean" | "run" | "retry" | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [filesOpen, setFilesOpen] = useState(initialOpenFiles);
  const [scheduleFilter, setScheduleFilter] = useState<ScheduleHistoryFilter>("all");
  const [reminderFilter, setReminderFilter] = useState<ReminderHistoryFilter>("all");
  const [notificationSupported, setNotificationSupported] = useState<boolean | null>(
    () => window.creaoneHost?.notificationStatus ? null : Boolean(window.creaoneHost?.notifyStorage),
  );

  useEffect(() => {
    if (!window.creaoneHost?.notificationStatus) return;
    let disposed = false;
    void window.creaoneHost.notificationStatus().then(value => {
      if (!disposed) setNotificationSupported(value.supported);
    }).catch(() => { if (!disposed) setNotificationSupported(false); });
    return () => { disposed = true; };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const requested = scope === initialScope && initialSelectionKey !== "[]"
      ? JSON.parse(initialSelectionKey) as string[]
      : [];
    const initialKeys = requested.map(path => storageKey({ sessionId, path }));
    setStats(undefined);
    setSelected(initialKeys.length ? new Set(initialKeys) : null);
    setConfirm(null);
    setError("");
    setNotice("");
    setBusy(true);
    void apiClient.versionStorage(sessionId, {
      action: "preview", scope,
      ...(initialKeys.length ? {
        selection: requested.map(path => ({ sessionId, path })),
      } : {}),
    }, signal).then(value => {
      if (signal.aborted) return;
      setStats(value);
      setQuota(quotaValue(value.quotaBytes));
    }).catch(err => { if (!signal.aborted) setError(message(err)); })
      .finally(() => { if (!signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [sessionId, scope, initialScope, initialSelectionKey]);

  const selectionInput = (keys: Set<string> | null = selected) => keys === null ? undefined
    : [...keys].map(key => {
      const cut = key.indexOf("\u0000");
      return { sessionId: key.slice(0, cut), path: key.slice(cut + 1) };
    });

  const apply = async (action: "preview" | "save" | "clean" | "schedule" | "run" | "retry", options: {
    keep?: number; days?: number; selection?: Set<string> | null; quotaBytes?: number;
    schedule?: VersionScheduleInput;
  } = {}) => {
    if (!stats) return;
    setBusy(true);
    setConfirm(null);
    setError("");
    setNotice("");
    try {
      const nextKeep = options.keep ?? stats.keep;
      const nextDays = options.days ?? stats.days;
      const chosen = options.selection === undefined ? selected : options.selection;
      const selection = selectionInput(chosen);
      const quotaBytes = options.quotaBytes ?? stats.quotaBytes;
      const value = await apiClient.versionStorage(sessionId, {
        action: action === "retry" ? "run" : action, scope,
        ...(scope === "session" ? { keep: nextKeep, days: nextDays } : {}),
        ...(scope === "all" && action === "save" ? { quotaBytes } : {}),
        ...(action === "schedule" && options.schedule ? { schedule: options.schedule } : {}),
        ...(action === "run" ? { runTrigger: "manual" as const }
          : action === "retry" ? { runTrigger: "retry" as const } : {}),
        ...(action !== "run" && action !== "retry" && selection ? { selection } : {}),
        ...(action === "clean" ? { plan: stats.plan } : {}),
      });
      setStats(value);
      setQuota(quotaValue(value.quotaBytes));
      if (action === "clean" || action === "schedule" || action === "run" || action === "retry") setSelected(null);
      if (action === "clean") setNotice("已清理 " + value.removed + " 份副本，释放 " + fileSize(value.released));
      if (action === "run") {
        const result = value.schedule.lastResult;
        setNotice(result?.status === "cleaned"
          ? result.message + "，释放 " + fileSize(value.released)
          : result?.message ?? "已执行一次清理检查。");
      }
      if (action === "retry") {
        const result = value.schedule.lastResult;
        setNotice(result?.status === "cleaned"
          ? "立即重试完成：" + result.message + "，释放 " + fileSize(value.released)
          : "立即重试完成：" + (result?.message ?? "没有符合当前策略的清理项。"));
      }
      if (action === "save") setNotice(scope === "all" ? "已保存空间配额。" : "已保存策略，清理时仍需确认。");
      if (action === "schedule") setNotice("已保存定时清理策略。");
    } catch (err) { setError(message(err)); }
    finally { setBusy(false); }
  };

  const choose = (next: Set<string>) => {
    setSelected(next);
    void apply("preview", { selection: next });
  };

  const toggle = (file: VersionStorageFile) => {
    if (!stats || !file.eligible) return;
    const next = selected === null
      ? new Set(stats.files.filter(item => item.eligible).map(storageKey))
      : new Set(selected);
    const key = storageKey(file);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    choose(next);
  };

  const total = stats?.sessions.reduce((sum, session) => sum + session.bytes, 0) ?? 0;
  const overallReclaimable = stats?.sessions.reduce((sum, session) => sum + session.reclaimable, 0) ?? 0;
  const savedQuota = stats?.quotaBytes ?? 0;
  const excess = scope === "all" && savedQuota && total > savedQuota ? total - savedQuota : 0;
  const eligibleKeys = stats?.files.filter(file => file.eligible).map(storageKey) ?? [];
  const checked = (file: VersionStorageFile) => file.eligible > 0 && (selected === null || selected.has(storageKey(file)));

  const selectForQuota = () => {
    if (!stats || !excess) return;
    const next = new Set<string>();
    let released = 0;
    for (const file of [...stats.files].sort((a, b) => b.reclaimable - a.reclaimable)) {
      if (!file.reclaimable) continue;
      next.add(storageKey(file));
      released += file.reclaimable;
      if (released >= excess) break;
    }
    choose(next);
  };

  const save = () => {
    if (!stats) return;
    if (scope === "all") {
      const megabytes = Number(quota);
      if (!Number.isFinite(megabytes) || megabytes < 0) {
        setError("请输入不小于 0 的配额；0 表示不限制。");
        return;
      }
      void apply("save", { quotaBytes: Math.round(megabytes * mib) });
    } else void apply("save");
  };

  const saveSchedule = (patch: Partial<VersionStorageSchedule>) => {
    if (!stats) return;
    void apply("schedule", { schedule: buildVersionScheduleInput(stats.schedule, patch) });
  };
  const scheduleTimeZones = [stats?.schedule.timeZone, ...commonTimeZones]
    .filter((zone, index, list): zone is string => !!zone && list.indexOf(zone) === index);
  const notificationHint = notificationSupported === null
    ? "正在检查系统通知能力…"
    : !notificationSupported
      ? "当前环境不支持系统通知，提醒只显示在应用内。"
      : typeof Notification !== "undefined" && Notification.permission === "denied"
        ? "系统通知权限已被拒绝，提醒只显示在应用内。"
        : "系统通知可用；若未收到，请在系统设置中允许 CreaOne 通知。";
  const nextScheduleTime = stats?.schedule.nextRunAt
    ? new Intl.DateTimeFormat("zh-CN", {
      timeZone: stats.schedule.timeZone, month: "numeric", day: "numeric",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).format(new Date(stats.schedule.nextRunAt))
    : "";
  const scheduleHistory = stats?.schedule.history ?? [];
  const reminderHistory = stats?.reminderHistory ?? [];
  const shownScheduleHistory = filterScheduleHistory(scheduleHistory, scheduleFilter);
  const shownReminderHistory = filterReminderHistory(reminderHistory, reminderFilter);
  const historyCount = scheduleHistory.length + reminderHistory.length;
  const scheduleTime = (value: string | null) => value ? new Intl.DateTimeFormat("zh-CN", {
    timeZone: stats?.schedule.timeZone, month: "numeric", day: "numeric",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(value)) : "";
  const retryPending = Boolean(stats?.schedule.retryCount && stats.schedule.retryScheduledFor);
  const scheduledFailure = Boolean(stats?.schedule.enabled && stats.schedule.lastResult?.status === "failed" &&
    stats.schedule.lastResult.trigger !== "manual");

  return <section className="version-tools storage-tools" aria-label="历史版本空间">
    <div className="version-tool-title">
      <HardDrive size={15} />
      <span>{scope === "all" ? "全部会话历史副本" : "本会话历史副本"}</span>
      {stats && <strong>{fileSize(total)}</strong>}
    </div>
    <div className="storage-scope" role="group" aria-label="统计范围">
      <button type="button" aria-pressed={scope === "session"} disabled={busy}
        onClick={() => setScope("session")}>本会话</button>
      <button type="button" aria-pressed={scope === "all"} disabled={busy}
        onClick={() => setScope("all")}>全部会话</button>
    </div>
    {stats && <>
      <div className={"version-meter" + (excess ? " over-quota" : "")} aria-hidden>
        <i style={{ width: (total ? (total - overallReclaimable) / total * 100 : 0) + "%" }} />
      </div>
      <div className="storage-summary">
        <span>受保护 {fileSize(total - overallReclaimable)}</span>
        <span>可清理 {fileSize(overallReclaimable)}</span>
      </div>
      {scope === "all" && stats.reminder.needed && <div className="storage-reminder" role="status">
        <AlertTriangle size={14} /><span>{stats.reminder.message}。</span>
        {stats.reminder.kind === "schedule-failed" && <button type="button"
          disabled={busy || isStreaming} onClick={() => { setNotice(""); setConfirm("retry"); }}>
          立即重试</button>}
      </div>}
      {scope === "all" && <>
        <p>{stats.sessions.length} 个会话 · {stats.filesLimited ? "仅列出主要文件" : stats.files.length + " 个相关文件"}</p>
        {!!stats.sessions.filter(session => session.bytes).length && <ul className="storage-sessions">
          {[...stats.sessions].filter(session => session.bytes).sort((a, b) => b.bytes - a.bytes).slice(0, 5).map(session =>
            <li key={session.id}><span title={session.title}>{session.title}</span>
              <strong>{fileSize(session.bytes)}</strong></li>)}
        </ul>}
      </>}
      <p>写入前备份 {fileSize(stats.backups)} · 版本内容 {fileSize(stats.contents)} · 共 {stats.count} 份</p>
      {scope === "session" ? <fieldset disabled={busy}>
        <label>每个文件<Select value={stats.keep} onChange={event => void apply("preview", { keep: Number(event.target.value) })}>
          <Select.Option value={0}>全部保留</Select.Option>
          {[1, 3, 5, 10, 20, 50].map(n => <Select.Option key={n} value={n}>至少保留最近 {n} 次写入</Select.Option>)}
        </Select></label>
        {stats.keep > 0 && <label>同时保留<Select value={stats.days}
          onChange={event => void apply("preview", { keep: stats.keep, days: Number(event.target.value) })}>
          <Select.Option value={0}>不额外保留</Select.Option>
          {[7, 30, 90, 180, 365].map(n => <Select.Option key={n} value={n}>最近 {n} 天的版本</Select.Option>)}
        </Select></label>}
      </fieldset> : <fieldset disabled={busy}>
        <label>空间配额（MiB）<input type="number" min="0" step="0.001" inputMode="decimal"
          aria-label="历史副本配额，单位 MiB" placeholder="0 表示不限制" value={quota}
          onChange={event => { setQuota(event.target.value); setError(""); }} /></label>
        <p>{savedQuota ? excess ? "当前超出配额 " + fileSize(excess) : "当前在配额内" : "未设置配额。"} 配额用于提示和辅助选择；自动清理由下方定时策略控制。</p>
      </fieldset>}
      {scope === "all" && <section className="storage-schedule" aria-label="定时保留与提醒">
        <div className="storage-schedule-title">
          <Clock size={14} /><strong>定时清理与提醒</strong>
          <label className="storage-switch">
            <input type="checkbox" checked={stats.schedule.enabled} disabled={busy}
              onChange={event => saveSchedule({ enabled: event.target.checked })} />
            自动清理
          </label>
        </div>
        <fieldset disabled={busy}>
          <label>执行频率<Select aria-label="定时清理频率"
            value={stats.schedule.mode === "daily" ? "daily" : String(stats.schedule.intervalHours)}
            onChange={event => {
              const value = event.target.value;
              if (value === "daily") saveSchedule({ mode: "daily", timeZone: stats.schedule.timeZone || localTimeZone });
              else saveSchedule({ mode: "interval", intervalHours: Number(value) });
            }}>
            <Select.Option value={12}>每 12 小时</Select.Option>
            <Select.Option value={24}>每 24 小时</Select.Option>
            <Select.Option value={168}>每 7 天</Select.Option>
            <Select.Option value="daily">每天固定时刻</Select.Option>
          </Select></label>
          {stats.schedule.mode === "daily" && <div className="storage-daily-schedule">
            <label>每日时刻<input type="time" aria-label="每日清理时刻" required value={stats.schedule.dailyTime}
              onChange={event => {
                if (/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(event.target.value)) {
                  saveSchedule({ dailyTime: event.target.value });
                }
              }} /></label>
            <label>时区<Select aria-label="定时清理时区" value={stats.schedule.timeZone}
              onChange={event => saveSchedule({ timeZone: event.target.value })}>
              {scheduleTimeZones.map(zone => <Select.Option key={zone} value={zone}>
                {zone}{zone === localTimeZone ? "（本机）" : ""}
              </Select.Option>)}
            </Select></label>
          </div>}
          <label className="storage-check">
            <input type="checkbox" checked={stats.schedule.quotaOnly}
              onChange={event => saveSchedule({ quotaOnly: event.target.checked })} />
            仅在超出空间配额时自动清理
          </label>
          <label className="storage-check">
            <input type="checkbox" checked={stats.schedule.notify}
              onChange={event => saveSchedule({ notify: event.target.checked })} />
            <Bell size={13} />清理失败、可清理副本或超出配额时提醒
          </label>
        </fieldset>
        <p className="storage-notify-status" role="note"><Bell size={12} />{notificationHint}</p>
        <p>{stats.schedule.enabled
          ? (stats.schedule.quotaOnly && !savedQuota
            ? "尚未设置空间配额，定时任务不会删除副本。"
            : stats.schedule.mode === "daily"
              ? "每天按所选时区在任务和文件操作空闲时检查并清理过期副本。"
              : "将在任务和文件操作空闲时，按各会话保留策略清理已过期的副本。")
          : "自动清理默认关闭；开启后仍不会处理受保护或待恢复的副本。"}
          {stats.schedule.nextRunAt && <> {retryPending ? "下次失败重试" : "下次检查"} {nextScheduleTime}
            （{stats.schedule.timeZone}）。</>}
        </p>
        {retryPending && <p className="storage-retry-status" role="status">
          上次执行失败，将在 {scheduleTime(stats.schedule.nextRunAt)} 自动重试第 {stats.schedule.retryCount}
          /{stats.schedule.maxRetries} 次；原定 {scheduleTime(stats.schedule.retryScheduledFor)}。
        </p>}
        {scheduledFailure && !stats.reminder.needed && <p className="storage-retry-status" role="status">
          上次定时清理失败；{retryPending ? "自动重试仍待执行。" : "自动重试次数已用尽或尚未安排，可立即重试。"}
        </p>}
        {stats.schedule.lastResult && <p>最近结果：{stats.schedule.lastResult.retryAttempt
          ? "自动重试 " + stats.schedule.lastResult.retryAttempt + "/" + stats.schedule.maxRetries + " · " : ""}
          {stats.schedule.lastResult.catchUp ? "错过计划后已补跑 · " : ""}
          {scheduleStatus[stats.schedule.lastResult.status]} · {stats.schedule.lastResult.message}
          {" "}（{cleanupDate.format(new Date(stats.schedule.lastResult.at))}）
          {stats.schedule.lastResult.catchUp && <>
            {" "}原定 {scheduleTime(stats.schedule.lastResult.scheduledFor ?? null)}
            {stats.schedule.lastResult.missedCount && stats.schedule.lastResult.missedCount > 1
              ? "，错过 " + stats.schedule.lastResult.missedCount + " 次计划" : ""}。
          </>}
          {stats.schedule.lastResult.nextRetryAt && <> 下次重试 {scheduleTime(stats.schedule.lastResult.nextRetryAt)}。</>}
        </p>}
        <div className="version-actions">
          {scheduledFailure && <button type="button" disabled={busy || isStreaming}
            onClick={() => { setNotice(""); setConfirm("retry"); }}>
            <Play size={13} />立即重试失败任务</button>}
          <button type="button" disabled={busy || isStreaming || stats.incomplete}
            onClick={() => { setNotice(""); setConfirm("run"); }}>
            <Play size={13} />立即按策略清理一次
          </button>
        </div>
      </section>}
      {!!eligibleKeys.length && <details className="storage-file-picker" open={filesOpen}
        onToggle={event => setFilesOpen(event.currentTarget.open)}>
        <summary>按文件选择 · 已选 {stats.affectedCount} 个</summary>
        <div className="storage-file-actions">
          <button type="button" disabled={busy} onClick={() => choose(new Set(eligibleKeys))}>全选可清理文件</button>
          <button type="button" disabled={busy} onClick={() => choose(new Set())}>全部取消</button>
          {!!excess && <button type="button" disabled={busy} onClick={selectForQuota}>选择足够释放超额的文件</button>}
        </div>
        <ul className="storage-files">
          {stats.files.map(file => <li key={storageKey(file)}>
            <label>
              <input type="checkbox" checked={checked(file)} disabled={busy || !file.eligible}
                onChange={() => toggle(file)} />
              <span>{scope === "all" && file.sessionTitle + " / "}{file.path}</span>
              <small>{file.reclaimable ? "可释放 " + fileSize(file.reclaimable)
                : file.eligible ? "需同时选择关联文件" : "受保护"}</small>
            </label>
          </li>)}
        </ul>
        {stats.filesLimited && <p>仅列出前 200 个文件；按文件选择时未列出的文件不会纳入清理。</p>}
      </details>}
      <p>默认只手动清理；开启定时策略后会按上方频率运行。撤销和中断恢复所需的副本始终保留。统计不含项目文件、Git 对象和数据库。</p>
      {stats.incomplete && <p role="alert">部分路径无法安全核对，已暂停清理。</p>}
      {confirm ? <div className="version-confirm">
        {confirm === "clean" ? <>
          <p>将处理 {stats.affectedCount} 个文件中的 {stats.eligible} 份副本</p>
          <ul>{stats.affected.map(path => <li key={path}>{path}</li>)}
            {stats.affectedCount > stats.affected.length && <li>另有 {stats.affectedCount - stats.affected.length} 个文件</li>}
          </ul>
          <p>永久删除后预计释放 {fileSize(stats.reclaimable)}，部分旧版本将无法再找回。继续吗？</p>
        </> : confirm === "retry" ? <>
          <p>立即重试上一次失败的定时清理任务</p>
          <p>将按当前各会话保留策略重新检查并清理可回收副本；成功后清除失败重试状态，失败后继续按退避策略安排后续重试。</p>
        </> : <>
          <p>将按各会话保留策略运行一次跨会话清理。</p>
          <p>{stats.schedule.quotaOnly
            ? (savedQuota ? "仅在历史副本超过 " + fileSize(savedQuota) + " 时删除可清理副本。"
              : "尚未设置空间配额，本次不会删除副本。")
            : "将永久删除当前可清理的 " + stats.eligible + " 份副本，预计释放 " + fileSize(stats.reclaimable) + "。"}</p>
        </>}
        <div className="version-actions"><button type="button" onClick={() => setConfirm(null)}>取消</button>
          <button type="button" disabled={busy || isStreaming} onClick={() => void apply(confirm)}>
            {confirm === "run" ? "确认运行" : confirm === "retry" ? "确认重试" : "确认清理"}</button></div>
      </div> : <div className="version-actions">
        <button type="button" disabled={busy} onClick={save}>{scope === "all" ? "保存配额" : "保存策略"}</button>
        <button type="button" disabled={busy || isStreaming || stats.incomplete || !stats.eligible || !!error}
          onClick={() => { setNotice(""); setConfirm("clean"); }}>
          <Trash2 size={13} />清理 {stats.eligible} 份</button>
      </div>}
      {!!stats.cleanup.length && <details className="storage-history">
        <summary>最近清理记录 · {stats.cleanup.length}</summary>
        <ul>{stats.cleanup.slice(0, 8).map(item => <li key={item.id}>
          <time>{cleanupDate.format(new Date(item.createdAt))}</time>
          <span>{item.trigger === "system" ? "自动清理 · " : ""}{item.scope === "all" ? "全部会话" : item.sessionTitle}
            {" · "}{item.copies} 份 · {fileSize(item.released)}</span>
        </li>)}</ul>
      </details>}
      <details className="storage-history storage-schedule-history">
        <summary>执行与提醒历史 · {historyCount}</summary>
        {!historyCount && <p>暂无执行或已发送的提醒记录。</p>}
        {!!historyCount && <div className="storage-history-filters">
          <label>执行结果<Select aria-label="筛选执行历史" value={scheduleFilter}
            onChange={event => setScheduleFilter(event.target.value as ScheduleHistoryFilter)}>
            <Select.Option value="all">全部结果</Select.Option>
            <Select.Option value="cleaned">已清理</Select.Option>
            <Select.Option value="failed">执行失败</Select.Option>
            <Select.Option value="retry">自动重试</Select.Option>
            <Select.Option value="empty">没有可清理副本</Select.Option>
            <Select.Option value="within-quota">未超出配额</Select.Option>
          </Select></label>
          <label>提醒渠道<Select aria-label="筛选提醒历史" value={reminderFilter}
            onChange={event => setReminderFilter(event.target.value as ReminderHistoryFilter)}>
            <Select.Option value="all">全部渠道</Select.Option>
            <Select.Option value="system">系统通知</Select.Option>
            <Select.Option value="in-app">应用内</Select.Option>
          </Select></label>
        </div>}
        {!!scheduleHistory.length && <div className="storage-history-section">
          <strong>定时执行 · {shownScheduleHistory.length}/{scheduleHistory.length}</strong>
          {!shownScheduleHistory.length && <p>没有符合筛选条件的执行记录。</p>}
          {!!shownScheduleHistory.length && <ul>{shownScheduleHistory.map(item => <li key={item.id}>
            <time>{cleanupDate.format(new Date(item.startedAt))}</time>
            <span>
              {item.catchUp && <em className="storage-history-badge">补跑</em>}
              {!!item.retryAttempt && <em className="storage-history-badge retry">重试 {item.retryAttempt}
                /{stats?.schedule.maxRetries ?? 3}</em>}
              {item.trigger === "manual" ? "手动执行" : item.trigger === "retry" ? "立即重试"
                : "定时执行"} · {scheduleStatus[item.status]} · {item.message}
              {item.catchUp && <>（原定 {scheduleTime(item.scheduledFor)}
                {item.missedCount > 1 ? "，错过 " + item.missedCount + " 次计划" : ""}）</>}
              {item.nextRetryAt && <>（下次重试 {scheduleTime(item.nextRetryAt)}）</>}
            </span>
          </li>)}</ul>}
        </div>}
        {!!reminderHistory.length && <div className="storage-history-section">
          <strong>已发提醒 · {shownReminderHistory.length}/{reminderHistory.length}</strong>
          {!shownReminderHistory.length && <p>没有符合筛选条件的提醒记录。</p>}
          {!!shownReminderHistory.length && <ul>{shownReminderHistory.map(item => <li key={item.id}>
            <time>{cleanupDate.format(new Date(item.createdAt))}</time>
            <span><em className="storage-history-badge">{item.channel === "system" ? "系统通知" : "应用内"}</em>
              {item.message}</span>
          </li>)}</ul>}
        </div>}
      </details>
    </>}
    {error && <p role="alert">{error} <button type="button" onClick={() => void apply("preview")}>刷新统计</button></p>}
    {(busy || notice) && <p role="status">{busy ? "正在核对副本…" : notice}</p>}
  </section>;
}

export function MovePanel({ sessionId, path, list, refresh }: {
  sessionId: string; path: string; list: FileVersions; refresh(): void;
}) {
  const { isStreaming, openDeliverable, refreshSnapshots, pushToast } = useWorkbench();
  const [destination, setDestination] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<MoveResult>();
  const [error, setError] = useState("");
  const [show, setShow] = useState(false);
  const request = async (action: "search" | "check" | "link" | "unlink", target?: string) => {
    setBusy(true);
    setError("");
    try {
      const value = await apiClient.versionMove(sessionId, {
        action, path: action === "unlink" ? target! : path,
        destination: action === "unlink" ? path : action === "search" ? undefined : target ?? destination,
        digest: action === "link" ? result?.digest : undefined
      });
      if (action === "link" || action === "unlink") {
        if (value.path) openDeliverable(sessionId, value.path);
        else refresh();
        pushToast(value.path ? "已关联历史版本" : "已解除历史关联");
        await refreshSnapshots();
      } else setResult(value);
    } catch (err) { setError(message(err)); setResult(undefined); }
    finally { setBusy(false); }
  };
  if (list.movedTo) return <button type="button" onClick={() => openDeliverable(sessionId, list.movedTo!)}>
    <Link2 size={14} />查看新位置 · {list.movedTo}</button>;
  const canLink = list.missing && list.items.some(item => item.version);
  if (!canLink && !list.origins?.length) return null;
  return <div className="version-tools">
    {!!list.moves?.length && <details className="move-timeline" open={list.moves.length <= 3}>
      <summary>路径时间线 · {list.moves.length} 次关联</summary>
      <ol>{list.moves.map(move => <li key={move.origin}>
        <div className="linked-file">
          <time dateTime={move.createdAt}>{moveDate.format(new Date(move.createdAt))}</time>
          <button type="button" disabled={busy || isStreaming} aria-label={"解除关联 " + move.origin}
            onClick={() => void request("unlink", move.origin)}>解除关联</button>
        </div>
        <span>{move.origin}</span>
        {move.linkedTo ? <strong> → {move.linkedTo}</strong> : <small> · 旧记录未保存当时的目标</small>}
      </li>)}</ol>
      <p>解除后仅拆分对应原路径的历史，磁盘文件保持不变。</p>
    </details>}
    {canLink && <button type="button" aria-expanded={show} onClick={() => setShow(!show)}><Link2 size={14} />已移动或重命名？关联新位置</button>}
    {canLink && show && <fieldset disabled={busy}>
      <button type="button" onClick={() => void request("search")}><Search size={13} />查找相同内容</button>
      {result && !result.digest && <>
        {!result.candidates.length && <p>未找到相同文件，可手动填写新路径。</p>}
        {result.candidates.map(candidate => <button type="button" key={candidate} onClick={() => {
          setDestination(candidate); void request("check", candidate);
        }}>{candidate}</button>)}
        {result.limited && <p>已达到搜索上限，可直接输入路径。</p>}
      </>}
      <input aria-label="文件新路径" placeholder="输入新位置的相对路径" value={destination}
        onChange={e => { setDestination(e.target.value); setResult(undefined); setError(""); }} />
      {result?.digest ? <>
        <p>{result.matched ? "内容与最近可用版本一致。" : "内容与最近可用版本不同，请确认这是同一文件。"}关联仅合并历史，不移动文件。</p>
        <button type="button" className="tool-primary" disabled={isStreaming} onClick={() => void request("link")}>确认关联</button>
      </> : <button type="button" disabled={!destination} onClick={() => void request("check")}>检查路径</button>}
    </fieldset>}
    {busy && <p role="status">正在核对文件…</p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

const sheetLabel = { added: "新增", removed: "移除", changed: "有变更", same: "无变化" };
const clipped = (value: string) => value.length > 160 ? value.slice(0, 159) + "…" : value;

export function WorkbookChanges({ sessionId, path, version, base, initial }: {
  sessionId: string; path: string; version: string; base?: string; initial: VersionDiff;
}) {
  const { pushToast } = useWorkbench();
  const [result, setResult] = useState(initial);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [copying, setCopying] = useState(false);
  const [presetTransfer, setPresetTransfer] = useState<"export" | "import" | null>(null);
  const [exportSheet, setExportSheet] = useState<"current" | "all">("current");
  const [filterField, setFilterField] = useState<"all" | VersionDiffExportField>("all");
  const [filterQuery, setFilterQuery] = useState("");
  const [filterKinds, setFilterKinds] = useState<VersionDiffCellChange[]>([...ALL_DIFF_KINDS]);
  const [presets, setPresets] = useState<WorkbookFilterPreset[]>([]);
  const [presetId, setPresetId] = useState("");
  const [importMode, setImportMode] = useState<WorkbookFilterImportMode>("merge");
  const [editingPreset, setEditingPreset] = useState(false);
  const [presetName, setPresetName] = useState("");
  const [pendingImport, setPendingImport] = useState<WorkbookFilterPortable[] | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const sheets = result.sheets ?? [];
  const workbook = result.workbook;
  const selected = workbook?.sheet ?? sheets.find(sheet => sheet.count)?.name ?? sheets[0]?.name ?? "";
  const sheet = sheets.find(item => item.name === selected) ?? sheets[0];
  const count = sheets.reduce((sum, row) => sum + row.count, 0);
  const currentDraft = { range: exportSheet, field: filterField, query: filterQuery, kinds: filterKinds };
  const filtered = workbookFiltersActive(currentDraft);
  const activeKinds = filterKinds.length < ALL_DIFF_KINDS.length ? filterKinds : undefined;
  const activeFields = filterQuery.trim() && filterField !== "all" ? [filterField] : undefined;
  const presetIndex = presets.findIndex(preset => preset.id === presetId);
  const importPreview = pendingImport ? previewWorkbookFilterImport(presets, pendingImport, importMode) : null;

  useEffect(() => {
    setPresets(readWorkbookFilterPresets(localStorage, path));
    setPresetId("");
    setEditingPreset(false);
    setPresetName("");
    setPendingImport(null);
  }, [path]);

  const load = async (name: string, page: number, signal?: AbortSignal) => {
    setLoading(true);
    setError("");
    setNotice("");
    try {
      const next = await apiClient.versionDiff(sessionId, path, version, signal ?? new AbortController().signal,
        base, { sheet: name, page });
      if (!signal?.aborted) setResult(next);
    } catch (err) { if (!signal?.aborted) setError(message(err)); }
    finally { if (!signal?.aborted) setLoading(false); }
  };

  const exportCsv = async () => {
    if (exporting || !window.creaoneHost?.saveDiffAs) return;
    setExporting(true);
    setError("");
    setNotice("");
    try {
      const query = filterQuery.trim();
      const saved = await window.creaoneHost.saveDiffAs(sessionId, path, version, result.versionHash,
        result.currentHash, base, exportSheet === "current" ? selected : undefined, query || undefined,
        activeFields, activeKinds);
      if (saved.saved) {
        const summary = saved.rows === undefined ? "已导出工作表差异 CSV" : "已导出 " + saved.rows + " 处差异";
        const text = saved.message ? summary + "；" + saved.message : summary;
        setNotice(text);
        pushToast(text);
      } else if (saved.message) setError(saved.message);
    } catch { setError("无法导出差异文件"); }
    finally { setExporting(false); }
  };

  const copyDiff = async () => {
    if (copying) return;
    setCopying(true);
    setError("");
    setNotice("");
    try {
      const value = await apiClient.copyVersionDiff(sessionId, {
        path, version, ...(base ? { base } : {}),
        currentHash: result.currentHash, versionHash: result.versionHash,
        ...(exportSheet === "current" ? { sheet: selected } : {}),
        ...(filterQuery.trim() ? { query: filterQuery.trim() } : {}),
        ...(activeFields ? { fields: activeFields } : {}),
        ...(activeKinds ? { kinds: activeKinds } : {}),
      });
      const copied = window.creaoneHost?.copyText
        ? await window.creaoneHost.copyText(value.text)
        : await navigator.clipboard.writeText(value.text).then(() => true).catch(() => false);
      if (!copied) {
        setError("无法写入剪贴板，请检查系统权限");
        return;
      }
      const summary = value.rows
        ? "已复制 " + value.rows + " 处差异"
        : "没有符合条件的差异，已复制表头";
      const text = value.truncated ? summary + "（内容较多，已复制前 1 MiB）" : summary;
      setNotice(text);
      pushToast(text);
    } catch (err) { setError(message(err)); }
    finally { setCopying(false); }
  };

  const toggleKind = (kind: VersionDiffCellChange) => {
    setPresetId("");
    setEditingPreset(false);
    if (filterKinds.includes(kind)) {
      if (filterKinds.length === 1) return;
      setFilterKinds(normalizeWorkbookKinds(filterKinds.filter(item => item !== kind)));
    } else {
      setFilterKinds(normalizeWorkbookKinds([...filterKinds, kind]));
    }
  };

  const applyPreset = (id: string) => {
    setPresetId(id);
    setEditingPreset(false);
    const preset = presets.find(item => item.id === id);
    if (!preset) return;
    setPresetName(preset.name);
    setExportSheet(preset.range);
    setFilterField(preset.field);
    setFilterQuery(preset.query);
    setFilterKinds(normalizeWorkbookKinds(preset.kinds));
  };

  const savePreset = () => {
    const saved = saveWorkbookFilterPreset(presets, currentDraft, selected);
    setPresets(saved.presets);
    setPresetId(saved.preset.id);
    setPresetName(saved.preset.name);
    setEditingPreset(false);
    writeWorkbookFilterPresets(localStorage, path, saved.presets);
    pushToast("已保存当前筛选条件");
  };

  const deletePreset = () => {
    if (!presetId) return;
    const next = presets.filter(item => item.id !== presetId);
    setPresets(next);
    setPresetId("");
    setPresetName("");
    setEditingPreset(false);
    writeWorkbookFilterPresets(localStorage, path, next);
    pushToast("已删除常用筛选条件");
  };

  const renamePreset = () => {
    if (!presetId || !presetName.trim()) {
      setError("请输入筛选预设名称。");
      return;
    }
    try {
      const renamed = renameWorkbookFilterPreset(presets, presetId, presetName);
      setPresets(renamed.presets);
      setPresetName(renamed.preset.name);
      setEditingPreset(false);
      setError("");
      writeWorkbookFilterPresets(localStorage, path, renamed.presets);
      pushToast(renamed.preset.name === presetName.trim() ? "已重命名筛选预设"
        : "名称已存在，已调整为「" + renamed.preset.name + "」");
    } catch (err) {
      setError(message(err));
    }
  };

  const movePreset = (direction: "up" | "down") => {
    if (!presetId) return;
    const next = moveWorkbookFilterPreset(presets, presetId, direction);
    if (next === presets) return;
    setPresets(next);
    writeWorkbookFilterPresets(localStorage, path, next);
  };

  const exportPresets = async () => {
    if (presetTransfer || !window.creaoneHost?.exportWorkbookFilters) return;
    if (!presets.length) {
      setNotice("当前工作簿还没有可导出的筛选预设。");
      return;
    }
    setPresetTransfer("export");
    setError("");
    setNotice("");
    try {
      const value = await window.creaoneHost.exportWorkbookFilters(presets, path);
      if (value.saved) {
        const text = "已导出 " + (value.count ?? presets.length) + " 个筛选预设";
        setNotice(text);
        pushToast(text);
      } else if (value.message) setError(value.message);
    } catch {
      setError("无法导出筛选预设");
    } finally {
      setPresetTransfer(null);
    }
  };

  const pickImportPresets = async () => {
    if (presetTransfer || !window.creaoneHost?.importWorkbookFilters) return;
    setPresetTransfer("import");
    setError("");
    setNotice("");
    try {
      const value = await window.creaoneHost.importWorkbookFilters();
      if (!value.opened) {
        if (value.message) setError(value.message);
        return;
      }
      setPendingImport(value.presets ?? []);
      setNotice("");
      setError("");
    } catch {
      setError("无法读取筛选预设文件");
    } finally {
      setPresetTransfer(null);
    }
  };

  const confirmImportPresets = () => {
    if (!pendingImport || presetTransfer) return;
    const applied = applyImportedWorkbookFilters(presets, pendingImport, importMode);
    setPendingImport(null);
    setPresets(applied.presets);
    writeWorkbookFilterPresets(localStorage, path, applied.presets);
    if (applied.imported.length) {
      const first = applied.imported[0];
      setPresetId(first.id);
      setPresetName(first.name);
      setEditingPreset(false);
      setExportSheet(first.range);
      setFilterField(first.field);
      setFilterQuery(first.query);
      setFilterKinds(normalizeWorkbookKinds(first.kinds));
    } else {
      setPresetId("");
      setPresetName("");
      setEditingPreset(false);
    }
    const parts: string[] = [];
    if (importMode === "replace") {
      parts.push(applied.imported.length
        ? "已覆盖当前工作簿的筛选预设，共 " + applied.imported.length + " 个"
        : "已清空当前工作簿的筛选预设");
    } else if (applied.imported.length) parts.push("已导入 " + applied.imported.length + " 个筛选预设");
    else parts.push("没有导入新的筛选预设");
    if (applied.duplicateCount) parts.push("跳过 " + applied.duplicateCount + " 个重复条件");
    if (applied.skippedCount) parts.push("另有 " + applied.skippedCount + " 个因容量不足而略过");
    const text = parts.join("，");
    setNotice(text);
    pushToast(text);
  };

  return <section className="workbook-diff" aria-label="工作簿差异">
    <div className="workbook-summary">
      <p>{sheets.filter(row => row.status !== "same").length} 张表有变化 · {count} 处单元格差异</p>
      <div className="workbook-summary-actions">
        <button type="button" disabled={copying || !result.workbook} title="复制筛选结果到剪贴板"
          onClick={() => void copyDiff()}>
          <Copy size={13} />{copying ? "正在复制…" : filtered ? "复制筛选结果" : "复制差异"}
        </button>
        <button type="button" disabled={exporting || !result.workbook || !window.creaoneHost?.saveDiffAs}
          title={window.creaoneHost?.saveDiffAs ? "按当前范围导出差异 CSV" : "桌面应用中可导出"} onClick={() => void exportCsv()}>
          <Download size={13} />{exporting ? "正在导出…"
            : filtered ? "导出筛选 CSV" : exportSheet === "current" ? "导出本表 CSV" : "导出全部 CSV"}</button>
      </div>
    </div>
    <div className="workbook-export-options">
      <label>工作表范围<Select aria-label="差异导出范围" value={exportSheet}
        onChange={event => { setPresetId(""); setExportSheet(event.target.value as "current" | "all"); }}>
        <Select.Option value="current">当前工作表</Select.Option><Select.Option value="all">全部工作表</Select.Option>
      </Select></label>
      <label>筛选字段<Select aria-label="差异筛选字段" value={filterField}
        onChange={event => { setPresetId(""); setFilterField(event.target.value as "all" | VersionDiffExportField); }}>
        <Select.Option value="all">单元格地址或内容</Select.Option>
        <Select.Option value="address">单元格地址</Select.Option>
        <Select.Option value="before">原值</Select.Option>
        <Select.Option value="after">新值</Select.Option>
      </Select></label>
      <label className="workbook-export-keyword">关键词<input type="search" aria-label="筛选差异关键词" maxLength={200}
        placeholder="留空匹配全部" value={filterQuery}
        onChange={event => { setPresetId(""); setFilterQuery(event.target.value); }} /></label>
      <div className="workbook-filter-kinds">
        <span>差异类型</span>
        <div role="group" aria-label="差异类型筛选">
          {ALL_DIFF_KINDS.map(kind => {
            const active = filterKinds.includes(kind);
            return <button key={kind} type="button" aria-pressed={active}
              disabled={active && filterKinds.length === 1} title={active && filterKinds.length === 1 ? "至少保留一种差异类型" : undefined}
              onClick={() => toggleKind(kind)}>{kindLabels[kind]}</button>;
          })}
        </div>
      </div>
      <div className="workbook-filter-presets">
        <Select aria-label="常用筛选条件" value={presetId} onChange={event => applyPreset(event.target.value)}>
          <Select.Option value="">常用筛选条件…</Select.Option>
          {presets.map(preset => <Select.Option key={preset.id} value={preset.id}>{preset.name}</Select.Option>)}
        </Select>
        <div className="workbook-filter-preset-actions">
          <button type="button" aria-label="保存当前筛选条件" title="保存当前筛选条件"
            onClick={savePreset}><Bookmark size={12} />保存</button>
          <button type="button" aria-label="重命名所选筛选条件" title="重命名所选筛选条件"
            disabled={!presetId} onClick={() => setEditingPreset(!editingPreset)}><Pencil size={12} />重命名</button>
          <button type="button" aria-label="上移所选筛选条件" title="上移所选筛选条件"
            disabled={presetIndex <= 0} onClick={() => movePreset("up")}><ArrowUp size={12} /></button>
          <button type="button" aria-label="下移所选筛选条件" title="下移所选筛选条件"
            disabled={presetIndex < 0 || presetIndex >= presets.length - 1}
            onClick={() => movePreset("down")}><ArrowDown size={12} /></button>
          <button type="button" aria-label="删除常用筛选条件" title="删除所选筛选条件"
            disabled={!presetId} onClick={deletePreset}>删除</button>
          <button type="button" aria-label="导出筛选预设" title={window.creaoneHost?.exportWorkbookFilters
            ? "把常用筛选导出为 JSON 文件" : "桌面应用中可导出筛选预设"}
            disabled={presetTransfer !== null || !presets.length || !window.creaoneHost?.exportWorkbookFilters}
            onClick={() => void exportPresets()}><Download size={12} />导出</button>
          <button type="button" aria-label="导入筛选预设" title={window.creaoneHost?.importWorkbookFilters
            ? "从 JSON 文件导入筛选预设" : "桌面应用中可导入筛选预设"}
            disabled={presetTransfer !== null || pendingImport !== null || !window.creaoneHost?.importWorkbookFilters}
            onClick={() => void pickImportPresets()}><Upload size={12} />导入</button>
        </div>
      </div>
      {editingPreset && <div className="workbook-filter-preset-rename">
        <input aria-label="筛选预设名称" maxLength={80} value={presetName}
          placeholder="输入新的预设名称"
          onChange={event => { setPresetName(event.target.value); setError(""); }}
          onKeyDown={event => {
            if (event.key === "Enter") { event.preventDefault(); renamePreset(); }
            if (event.key === "Escape") { setEditingPreset(false); setError(""); }
          }} />
        <button type="button" disabled={!presetName.trim() || presetName.trim().length > 80}
          onClick={renamePreset}><Check size={12} />保存名称</button>
        <button type="button" onClick={() => { setEditingPreset(false); setError(""); }}>取消</button>
      </div>}
      <div className="workbook-filter-import-mode">
        <label>导入方式<Select aria-label="筛选预设导入方式" value={importMode}
          onChange={event => setImportMode(event.target.value as WorkbookFilterImportMode)}>
          <Select.Option value="merge">合并到现有条件</Select.Option>
          <Select.Option value="replace">覆盖当前工作簿</Select.Option>
        </Select></label>
        <small>{importMode === "replace"
          ? "导入后仅保留文件中的条件；空文件包会清空当前工作簿的常用筛选。"
          : "保留现有条件，跳过重复项，并补足剩余容量。"}</small>
      </div>
      {pendingImport && importPreview && <div className="workbook-filter-import-preview"
        role="region" aria-label="筛选预设导入冲突预览">
        <div className="workbook-filter-import-head">
          <strong>导入预览</strong>
          <small>尚未写入当前工作簿</small>
        </div>
        <div className="workbook-filter-import-counts">
          <span>新增 <b>{importPreview.additions.length}</b></span>
          <span>重复跳过 <b>{importPreview.duplicates.length}</b></span>
          {!!importPreview.skipped.length && <span>容量略过 <b>{importPreview.skipped.length}</b></span>}
          {importMode === "replace" && <span className={importPreview.removed.length ? "danger" : ""}>
            覆盖移除 <b>{importPreview.removed.length}</b></span>}
        </div>
        {!!importPreview.duplicates.length && <p className="workbook-filter-import-conflict">
          重复：{importPreview.duplicates.map(item => item.name).join("、")}
        </p>}
        {!!importPreview.skipped.length && <p className="workbook-filter-import-conflict">
          略过：{importPreview.skipped.map(item => item.name).join("、")}
        </p>}
        {importMode === "replace" && <p className="workbook-filter-import-conflict">
          {importPreview.removed.length
            ? "覆盖后将移除：" + importPreview.removed.map(item => item.name).join("、")
            : "当前工作簿没有会被覆盖移除的预设。"}
        </p>}
        <div className="workbook-filter-import-actions">
          <button type="button" disabled={presetTransfer !== null}
            onClick={() => setPendingImport(null)}>取消</button>
          <button type="button" className="primary" disabled={presetTransfer !== null}
            onClick={confirmImportPresets}><Check size={12} />
            {importMode === "replace" ? "确认覆盖导入" : "确认合并导入"}</button>
        </div>
      </div>}
    </div>
    <Select aria-label="比较工作表" value={selected} onChange={event => void load(event.target.value, 0)}>
      {sheets.map(item => <Select.Option key={item.name} value={item.name}>{item.name} · {sheetLabel[item.status]} ({item.count})</Select.Option>)}
    </Select>
    {!!workbook?.cells.length && <ol>{workbook.cells.map(cell => <li key={cell.address}>
      <strong>{cell.address}</strong>
      <div><del>{cell.before === null ? "空白" : clipped(cell.before)}</del>
        <ArrowRight size={12} /><ins>{cell.after === null ? "空白" : clipped(cell.after)}</ins></div>
    </li>)}</ol>}
    {!!workbook && sheet?.count > 0 && <div className="workbook-pages">
      <button type="button" aria-label="上一页差异" disabled={loading || workbook.page <= 0}
        onClick={() => void load(selected, workbook.page - 1)}><ChevronLeft size={14} /></button>
      <span>{loading ? "正在读取…" : "第 " + (workbook.page + 1) + " / " + workbook.pages + " 页 · " +
        (workbook.page * workbook.pageSize + 1) + "–" + Math.min(sheet.count, (workbook.page + 1) * workbook.pageSize) +
        " / " + sheet.count}</span>
      <button type="button" aria-label="下一页差异" disabled={loading || workbook.page + 1 >= workbook.pages}
        onClick={() => void load(selected, workbook.page + 1)}><ChevronRight size={14} /></button>
    </div>}
    {workbook && sheet?.count === 0 && <p>此工作表没有单元格差异。</p>}
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <p>按表名和单元格地址比较，忽略样式。筛选作用于导出和复制，会在整份工作簿中查找，不受当前分页限制；复制结果最多 1 MiB，CSV 长值按 4,096 个字符截断。</p>
  </section>;
}
