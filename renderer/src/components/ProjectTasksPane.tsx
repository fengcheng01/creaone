import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, Archive, ArrowDown, ArrowUp, Bot, CheckCircle2, ChevronDown, ChevronRight, CircleDashed, Pencil, Play, Plus,
  RefreshCw, RotateCcw, Search, Send, ShieldCheck, Square, Trash2, User, X,
} from "lucide-react";
import { useOpenSession } from "../hooks/useOpenSession";
import { apiClient } from "../api/client";
import { useWorkbench } from "../stores/workbench";
import type { AcceptanceCriterion, BotProfile, ProjectTask, ProjectTaskStatus } from "../types/contract";
import "../styles/project-control.css";
import { clearTaskFocus, peekTaskFocus } from "../utils/taskFocus";
import { confirmAction } from "../utils/appDialog";
import {
  PROJECT_CONTROL_LIVE_DEBOUNCE_MS, collectProjectTaskPages, createLiveOpenHandler, isCurrentLiveResponse,
  isTaskDetailActionable, pickLiveTaskDetail, reconcileCriterionResolutions, resolveTaskSelection, updateEntityDraft,
  type CriterionResolutionEntry, type TaskDetailSlot,
} from "../utils/projectControlLive";
import {
  addCriterionRow, buildProjectTaskPatch, formatLocalDateTimeInput, getLocalTimeZoneDisplay,
  initCriterionRows, moveCriterionRow, parseLocalDateTimeToIso, removeCriterionRow,
  serializeCriterionRows, toggleCriterionRowRequired, updateCriterionRowText,
  type EditableCriterionRow,
} from "../utils/projectTaskEditor";
import { rememberBotFocus } from "../utils/botFocus";

const statusLabel: Record<ProjectTaskStatus, string> = {
  todo: "待处理", queued: "排队中", in_progress: "进行中", waiting_approval: "待审批",
  pending_acceptance: "待验收", done: "已完成", failed: "失败", cancelled: "已取消",
  stopping_for_reassign: "转派中",
};

const statusFilters: Array<{ value: ProjectTaskStatus | "all"; label: string }> = [
  { value: "all", label: "全部" },
  { value: "waiting_approval", label: "待审批" },
  { value: "in_progress", label: "进行中" },
  { value: "pending_acceptance", label: "待验收" },
  { value: "todo", label: "待处理" },
  { value: "failed", label: "失败" },
  { value: "cancelled", label: "已取消" },
  { value: "done", label: "已完成" },
];

const runStatusLabel: Record<string, string> = {
  pending: "待投递", queued: "排队中", running: "运行中", waiting_approval: "待审批",
  stopping_for_reassign: "停止中", succeeded: "成功", failed: "失败", cancelled: "已取消",
  skipped: "已跳过", interrupted: "已中断", needs_review: "需人工核对",
};

const harnessOptions = [
  ["creaone-native", "CreaOne 内置 Agent"],
  ["codex", "Codex"],
  ["claude-code", "Claude Code"],
  ["pi", "Pi Agent"],
  ["deepseek-harness", "DeepSeek Harness"],
  ["opencode", "OpenCode"],
  ["antigravity", "Antigravity"],
] as const;

function shortSha(value: string | null | undefined) {
  return value ? value.slice(0, 8) : "—";
}

function timeLabel(value: string | null | undefined) {
  if (!value) return "—";
  return new Date(value).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

type AssignDraft = {
  kind: "agent" | "bot";
  botId: string;
  harnessId: string;
};

type CriterionResolution = CriterionResolutionEntry;

type CriterionResolutionMap = Record<string, CriterionResolution>;
const EMPTY_RESOLUTIONS: CriterionResolutionMap = {};

function AssignDialog({ task, bots, busy, onClose, onSubmit }: {
  task: ProjectTask;
  bots: BotProfile[];
  busy: boolean;
  onClose: () => void;
  onSubmit: (draft: AssignDraft) => void;
}) {
  const [draft, setDraft] = useState<AssignDraft>({
    kind: task.assigneeKind === "bot" && task.assigneeId ? "bot" : "agent",
    botId: task.assigneeKind === "bot" && task.assigneeId ? task.assigneeId : bots[0]?.id ?? "",
    harnessId: task.assigneeKind === "agent" && task.assigneeId ? task.assigneeId : "creaone-native",
  });
  const eligibleBots = bots.filter(bot => bot.workspaceId === task.workspaceId && bot.enabled);
  return (
    <div className="pc-modal-backdrop" role="presentation" onMouseDown={event => {
      if (event.target === event.currentTarget && !busy) onClose();
    }}>
      <div className="pc-modal" role="dialog" aria-modal="true" aria-label="指派执行者">
        <header>
          <h3>指派 Agent / Bot</h3>
          <button type="button" className="icon-btn" aria-label="关闭" disabled={busy} onClick={onClose}><X size={16} /></button>
        </header>
        <div className="pc-field">
          <span>执行者类型</span>
          <div className="pc-segmented">
            <button type="button" aria-pressed={draft.kind === "agent"}
              onClick={() => setDraft(prev => ({ ...prev, kind: "agent" }))}><User size={14} />Agent</button>
            <button type="button" aria-pressed={draft.kind === "bot"} disabled={!eligibleBots.length}
              onClick={() => setDraft(prev => ({ ...prev, kind: "bot" }))}><Bot size={14} />Bot</button>
          </div>
          {!eligibleBots.length && <small>当前工作空间没有可用 Bot，请先在“我的 Bot”中创建。</small>}
        </div>
        {draft.kind === "bot" ? (
          <label className="pc-field">
            <span>选择 Bot</span>
            <select value={draft.botId} onChange={event => setDraft(prev => ({ ...prev, botId: event.target.value }))}>
              {eligibleBots.map(bot => (
                <option key={bot.id} value={bot.id}>
                  {bot.name} · {bot.permissionCap === "read_only" ? "只读保护" : "标准审批"}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label className="pc-field">
            <span>选择 Agent 引擎</span>
            <select value={draft.harnessId} onChange={event => setDraft(prev => ({ ...prev, harnessId: event.target.value }))}>
              {harnessOptions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
        )}
        <footer>
          <button type="button" disabled={busy} onClick={onClose}>取消</button>
          <button type="button" className="primary" disabled={busy ||
            (draft.kind === "bot" ? !draft.botId : !draft.harnessId)}
            onClick={() => onSubmit(draft)}>
            {busy ? "正在指派…" : task.activeRunId ? "停止旧执行并转派" : "开始执行"}
          </button>
        </footer>
      </div>
    </div>
  );
}

function CriteriaRowEditor({
  rows,
  originalById,
  disabled,
  onChange,
}: {
  rows: EditableCriterionRow[];
  originalById?: ReadonlyMap<string, AcceptanceCriterion>;
  disabled?: boolean;
  onChange: (next: EditableCriterionRow[]) => void;
}) {
  return (
    <div className="pc-criteria-editor">
      {rows.map((row, index) => (
        <div key={row.id} className="pc-criterion-edit-row">
          <div className="pc-criterion-edit-main">
            <input
              type="text"
              value={row.text}
              disabled={disabled}
              placeholder={`验收条件 ${index + 1}`}
              aria-label={`验收条件 ${index + 1}`}
              onChange={event => onChange(updateCriterionRowText(rows, row.id, event.target.value, originalById))}
            />
            <div className="pc-criterion-edit-meta">
              <code title={row.id}>{String(index + 1).padStart(2, "0")}</code>
              {row.textModified
                ? <span className="pc-chip pc-chip-amber">已改写·将重置为未验证</span>
                : row.status === "verified"
                  ? <span className="pc-chip pc-chip-green">实测通过</span>
                  : row.status === "waived"
                    ? <span className="pc-chip pc-chip-amber">显式豁免</span>
                    : <span className="pc-chip pc-chip-muted">未验证</span>}
              <label className="pc-checkbox-inline">
                <input
                  type="checkbox"
                  checked={row.required}
                  disabled={disabled}
                  onChange={() => onChange(toggleCriterionRowRequired(rows, row.id))}
                />
                必需
              </label>
            </div>
          </div>
          <div className="pc-criterion-edit-ops">
            <button type="button" className="icon-btn" aria-label={`上移验收条件 ${index + 1}`}
              disabled={disabled || index === 0}
              onClick={() => onChange(moveCriterionRow(rows, row.id, "up"))}>
              <ArrowUp size={13} />
            </button>
            <button type="button" className="icon-btn" aria-label={`下移验收条件 ${index + 1}`}
              disabled={disabled || index === rows.length - 1}
              onClick={() => onChange(moveCriterionRow(rows, row.id, "down"))}>
              <ArrowDown size={13} />
            </button>
            <button type="button" className="icon-btn" aria-label={`删除验收条件 ${index + 1}`}
              disabled={disabled}
              onClick={() => onChange(removeCriterionRow(rows, row.id))}>
              <Trash2 size={13} />
            </button>
          </div>
        </div>
      ))}
      <button type="button" className="pc-ghost pc-add-criterion" disabled={disabled}
        onClick={() => onChange(addCriterionRow(rows))}>
        <Plus size={13} />添加验收条件
      </button>
    </div>
  );
}

function CreateTaskDialog({ defaultWorkspaceId, parentTask, onClose, onCreated }: {
  defaultWorkspaceId: string;
  parentTask?: ProjectTask | null;
  onClose: () => void;
  onCreated: (task: ProjectTask) => void;
}) {
  const { workspaces, pushToast } = useWorkbench();
  const localTz = useMemo(() => getLocalTimeZoneDisplay(), []);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState(
    parentTask ? `关联自已完成任务「${parentTask.title}」（${parentTask.id}）的新增要求：` : "",
  );
  const [workspaceId, setWorkspaceId] = useState(parentTask?.workspaceId || defaultWorkspaceId || workspaces[0]?.id || "");
  const [priority, setPriority] = useState<"low" | "normal" | "high" | "urgent">("normal");
  const [dueAt, setDueAt] = useState("");
  const [criteriaRows, setCriteriaRows] = useState<EditableCriterionRow[]>([]);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!title.trim() || !workspaceId || busy) return;
    let dueAtIso: string | undefined;
    if (dueAt.trim()) {
      const parsed = parseLocalDateTimeToIso(dueAt);
      if (!parsed.ok) {
        pushToast(parsed.error, "error");
        return;
      }
      dueAtIso = parsed.iso;
    }
    setBusy(true);
    try {
      const criteria = serializeCriterionRows(criteriaRows);
      const task = await apiClient.createProjectTask({
        workspaceId, title: title.trim(), description: description.trim(), priority,
        ...(dueAtIso ? { dueAt: dueAtIso } : {}),
        ...(parentTask ? { parentId: parentTask.id, sourceKind: "followup", sourceRef: parentTask.id } : {}),
        acceptanceCriteria: criteria,
      });
      onCreated(task);
      pushToast(parentTask ? "已创建关联任务卡" : "任务卡已创建");
      onClose();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "创建任务失败", "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="pc-modal-backdrop" role="presentation" onMouseDown={event => {
      if (event.target === event.currentTarget && !busy) onClose();
    }}>
      <div className="pc-modal pc-modal-wide" role="dialog" aria-modal="true" aria-label={parentTask ? "创建关联任务卡" : "新建任务卡"}>
        <header>
          <h3>{parentTask ? "创建关联任务卡" : "新建任务卡"}</h3>
          <button type="button" className="icon-btn" aria-label="关闭" disabled={busy} onClick={onClose}><X size={16} /></button>
        </header>
        {parentTask && (
          <p className="pc-hint">关联自已完成任务「{parentTask.title}」，原任务的验收清单保持锁定留档。</p>
        )}
        <label className="pc-field">
          <span>标题 <em>*</em></span>
          <input autoFocus maxLength={256} value={title} placeholder="例如：修复登录页在 Windows 上闪退"
            onChange={event => setTitle(event.target.value)} />
        </label>
        <label className="pc-field">
          <span>需求与约束</span>
          <textarea rows={4} maxLength={100000} value={description}
            placeholder="描述目标、复现步骤、边界条件与不要改动的范围"
            onChange={event => setDescription(event.target.value)} />
        </label>
        <div className="pc-row">
          <label className="pc-field">
            <span>工作空间 <em>*</em></span>
            <select value={workspaceId} onChange={event => setWorkspaceId(event.target.value)}>
              {workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
            </select>
          </label>
          <label className="pc-field">
            <span>优先级</span>
            <select value={priority} onChange={event => setPriority(event.target.value as typeof priority)}>
              <option value="low">低</option><option value="normal">普通</option>
              <option value="high">高</option><option value="urgent">紧急</option>
            </select>
          </label>
          <label className="pc-field">
            <span>截止时间 · {localTz}</span>
            <input type="datetime-local" value={dueAt} onChange={event => setDueAt(event.target.value)} />
          </label>
        </div>
        <div className="pc-field">
          <span>验收条件（每条独立编号，同名条件也可分别验收）</span>
          <CriteriaRowEditor rows={criteriaRows} disabled={busy} onChange={setCriteriaRows} />
        </div>
        <footer>
          <button type="button" disabled={busy} onClick={onClose}>取消</button>
          <button type="button" className="primary" disabled={busy || !title.trim() || !workspaceId} onClick={() => void submit()}>
            {busy ? "正在创建…" : parentTask ? "创建关联任务" : "创建任务卡"}
          </button>
        </footer>
      </div>
    </div>
  );
}

function EditTaskDialog({ task, onClose, onSaved }: {
  task: ProjectTask;
  onClose: () => void;
  onSaved: (task: ProjectTask) => void;
}) {
  const { pushToast } = useWorkbench();
  const localTz = useMemo(() => getLocalTimeZoneDisplay(), []);
  const initialDueAtInput = useMemo(() => formatLocalDateTimeInput(task.dueAt), [task.dueAt]);
  const originalById = useMemo(
    () => new Map(task.acceptanceCriteria.map(item => [item.id, item] as const)),
    [task.acceptanceCriteria],
  );
  const [title, setTitle] = useState(task.title);
  const [description, setDescription] = useState(task.description);
  const [priority, setPriority] = useState(task.priority);
  const [dueAt, setDueAt] = useState(initialDueAtInput);
  const [criteriaRows, setCriteriaRows] = useState<EditableCriterionRow[]>(() => initCriterionRows(task.acceptanceCriteria));
  const [busy, setBusy] = useState(false);
  const lockedDone = task.status === "done";
  const submit = async () => {
    if (!title.trim() || busy) return;
    const built = buildProjectTaskPatch(task, {
      title,
      description,
      priority,
      dueAtInput: dueAt,
      initialDueAtInput,
      criteriaRows,
    });
    if (!built.ok) {
      pushToast(built.error, "error");
      return;
    }
    if (Object.keys(built.patch).length === 0) {
      onClose();
      return;
    }
    setBusy(true);
    try {
      const saved = await apiClient.updateProjectTask(task.id, built.patch, task.revision);
      onSaved(saved);
      pushToast("任务卡已更新");
      onClose();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "更新任务失败", "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="pc-modal-backdrop" role="presentation" onMouseDown={event => {
      if (event.target === event.currentTarget && !busy) onClose();
    }}>
      <div className="pc-modal pc-modal-wide" role="dialog" aria-modal="true" aria-label="编辑任务卡">
        <header>
          <h3>编辑任务卡</h3>
          <button type="button" className="icon-btn" aria-label="关闭" disabled={busy} onClick={onClose}><X size={16} /></button>
        </header>
        <label className="pc-field">
          <span>标题 <em>*</em></span>
          <input autoFocus maxLength={256} value={title} onChange={event => setTitle(event.target.value)} />
        </label>
        <label className="pc-field">
          <span>需求与约束</span>
          <textarea rows={4} maxLength={100000} value={description} onChange={event => setDescription(event.target.value)} />
        </label>
        <div className="pc-row">
          <label className="pc-field">
            <span>优先级</span>
            <select value={priority} onChange={event => setPriority(event.target.value as typeof priority)}>
              <option value="low">低</option><option value="normal">普通</option>
              <option value="high">高</option><option value="urgent">紧急</option>
            </select>
          </label>
          <label className="pc-field">
            <span>截止时间 · {localTz}</span>
            <input type="datetime-local" value={dueAt} onChange={event => setDueAt(event.target.value)} />
          </label>
        </div>
        <div className="pc-field">
          <span>
            验收条件（{lockedDone ? "已完成任务已锁定验收清单，仅可修改标题、描述、优先级或截止时间" : "每条独立编号；改写已验证文本将重置为未验证"}）
          </span>
          {lockedDone ? (
            <div className="pc-criteria-locked">
              {task.acceptanceCriteria.length === 0
                ? <small className="pc-muted">未设置验收条件。</small>
                : task.acceptanceCriteria.map((item, idx) => (
                  <div key={item.id} className="pc-criterion-locked-row">
                    <code>{String(idx + 1).padStart(2, "0")}</code>
                    <span>{item.text}</span>
                    {criterionBadge(item)}
                  </div>
                ))}
            </div>
          ) : (
            <CriteriaRowEditor rows={criteriaRows} originalById={originalById} disabled={busy} onChange={setCriteriaRows} />
          )}
        </div>
        <footer>
          <button type="button" disabled={busy} onClick={onClose}>取消</button>
          <button type="button" className="primary" disabled={busy || !title.trim()} onClick={() => void submit()}>
            {busy ? "正在保存…" : "保存修改"}
          </button>
        </footer>
      </div>
    </div>
  );
}

function criterionBadge(criterion: AcceptanceCriterion) {
  if (criterion.status === "verified") return <span className="pc-chip pc-chip-green"><CheckCircle2 size={12} />实测通过</span>;
  if (criterion.status === "waived") return <span className="pc-chip pc-chip-amber"><ShieldCheck size={12} />显式豁免</span>;
  return <span className="pc-chip pc-chip-muted"><CircleDashed size={12} />未验证</span>;
}

export function ProjectTasksPane() {
  const { workspaces, activeWorkspace, setMainView, pushToast } = useWorkbench();
  const [workspaceId, setWorkspaceId] = useState(activeWorkspace?.id ?? "");
  const [status, setStatus] = useState<ProjectTaskStatus | "all">("all");
  const [query, setQuery] = useState("");
  const [grouped, setGrouped] = useState(true);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [items, setItems] = useState<ProjectTask[]>([]);
  const [total, setTotal] = useState(0);
  const [nextBefore, setNextBefore] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(() => peekTaskFocus());
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(() => peekTaskFocus());
  const { openSession } = useOpenSession(selectedId);
  // R01：按任务 ID 隔离详情快照、加载与错误态，杜绝切换失败或慢响应时把操作指向旧任务。
  const [detailById, setDetailById] = useState<Record<string, TaskDetailSlot>>({});
  const [busy, setBusy] = useState(false);
  const [bots, setBots] = useState<BotProfile[]>([]);
  const [createOpen, setCreateOpen] = useState(false);
  const [followupParent, setFollowupParent] = useState<ProjectTask | null>(null);
  const [editTask, setEditTask] = useState<ProjectTask | null>(null);
  const [live, setLive] = useState(true);
  const [assignTask, setAssignTask] = useState<ProjectTask | null>(null);
  const [reassignTask, setReassignTask] = useState<ProjectTask | null>(null);
  // 验收草稿按任务 ID 独立保存：切换任务或收到 SSE 局部刷新都不丢失对应实体尚未提交的编辑。
  const [resolutionsByTask, setResolutionsByTask] = useState<Record<string, CriterionResolutionMap>>({});
  const resolutionsByTaskRef = useRef(resolutionsByTask);
  resolutionsByTaskRef.current = resolutionsByTask;
  const requestRef = useRef(0);
  const detailRequestRef = useRef(0);
  const selectedIdRef = useRef<string | null>(selectedId);
  selectedIdRef.current = selectedId;
  const workspaceIdRef = useRef(workspaceId);
  workspaceIdRef.current = workspaceId;
  const itemsRef = useRef<ProjectTask[]>(items);
  itemsRef.current = items;
  const refreshRef = useRef<(append?: boolean, preserveLoaded?: boolean) => Promise<void>>(async () => {});
  const pendingFocusRef = useRef<string | null>(peekTaskFocus());
  const focusedTaskIdRef = useRef<string | null>(focusedTaskId);
  focusedTaskIdRef.current = focusedTaskId;
  const clearFocusTarget = useCallback(() => {
    pendingFocusRef.current = null;
    focusedTaskIdRef.current = null;
    setFocusedTaskId(null);
    clearTaskFocus();
  }, []);
  const currentDetailSlot = selectedId ? detailById[selectedId] : undefined;
  const detailLoading = Boolean(selectedId && currentDetailSlot?.status === "loading");
  const resolutions = selectedId ? resolutionsByTask[selectedId] ?? EMPTY_RESOLUTIONS : EMPTY_RESOLUTIONS;
  const setResolutions = useCallback((updater: CriterionResolutionMap | ((prev: CriterionResolutionMap) => CriterionResolutionMap)) => {
    const taskId = selectedId;
    if (!taskId) return;
    setResolutionsByTask(previous => updateEntityDraft(previous, taskId, current => {
      const base = current ?? EMPTY_RESOLUTIONS;
      const next = typeof updater === "function" ? updater(base) : updater;
      return Object.keys(next).length === 0 ? undefined : next;
    }));
  }, [selectedId]);
  const reconcileTaskResolutions = useCallback((task: ProjectTask, notify = false) => {
    const current = resolutionsByTaskRef.current[task.id];
    if (!current || Object.keys(current).length === 0) return { next: EMPTY_RESOLUTIONS, invalidatedIds: [] as string[] };
    const reconciled = reconcileCriterionResolutions(task.acceptanceCriteria, current);
    if (reconciled.invalidatedIds.length > 0) {
      setResolutionsByTask(previous => updateEntityDraft(previous, task.id, () =>
        Object.keys(reconciled.next).length === 0 ? undefined : reconciled.next));
      if (notify) {
        pushToast("验收条件已变更或删除，已清除对应待提交结论，请重新核对", "info");
      }
    }
    return reconciled;
  }, [pushToast]);

  const refresh = useCallback(async (append = false, preserveLoaded = false) => {
    const request = ++requestRef.current;
    setLoading(true);
    setError("");
    try {
      const loadPage = (before?: string) => apiClient.projectTasks({
        workspaceId: workspaceId || undefined,
        status: status === "all" ? undefined : status,
        q: query.trim() || undefined,
        limit: 30,
        ...(before ? { before } : {}),
      });
      const page = preserveLoaded && !append
        ? await collectProjectTaskPages(loadPage, itemsRef.current.length)
        : await loadPage(append ? nextBefore : undefined);
      if (request !== requestRef.current) return;
      setItems(prev => append ? [...prev, ...page.items.filter(item => !prev.some(old => old.id === item.id))] : page.items);
      setTotal(page.total);
      setNextBefore(page.nextBefore);
      const pending = pendingFocusRef.current;
      if (pending && page.items.some(item => item.id === pending)) {
        pendingFocusRef.current = null;
        clearTaskFocus();
        setFocusedTaskId(pending);
        focusedTaskIdRef.current = pending;
        setSelectedId(pending);
        return;
      }
      const ids = page.items.map(item => item.id);
      setSelectedId(previous => resolveTaskSelection(previous, ids, {
        append,
        focusedId: pending ?? focusedTaskIdRef.current,
      }));
    } catch (err) {
      if (request !== requestRef.current) return;
      setError(err instanceof Error ? err.message : "读取任务失败");
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, [workspaceId, status, query, nextBefore]);
  refreshRef.current = refresh;

  useEffect(() => {
    const timer = window.setTimeout(() => { void refresh(false); }, query ? 180 : 0);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, status, query]);

  useEffect(() => {
    if (pendingFocusRef.current) return;
    if (selectedId && selectedId === focusedTaskId) return;
    if (selectedId && !items.some(item => item.id === selectedId) && !loading) {
      setSelectedId(items[0]?.id ?? null);
    }
  }, [items, selectedId, focusedTaskId, loading]);

  const fetchTaskDetail = useCallback((taskId: string, silentError = false) => {
    const request = ++detailRequestRef.current;
    setDetailById(prev => {
      const existing = prev[taskId];
      if (silentError && existing?.status === "ready") return prev;
      return {
        ...prev,
        [taskId]: {
          status: "loading",
          task: existing?.task?.id === taskId ? existing.task : null,
        },
      };
    });
    return apiClient.projectTask(taskId).then(task => {
      if (!isCurrentLiveResponse(task.id, selectedIdRef.current, request, detailRequestRef.current)) return null;
      if (pendingFocusRef.current === task.id) {
        pendingFocusRef.current = null;
        clearTaskFocus();
      }
      reconcileTaskResolutions(task, true);
      setDetailById(prev => ({
        ...prev,
        [task.id]: {
          status: "ready",
          task: pickLiveTaskDetail(prev[task.id]?.task ?? null, task),
        },
      }));
      return task;
    }).catch(err => {
      if (!isCurrentLiveResponse(taskId, selectedIdRef.current, request, detailRequestRef.current)) return null;
      const message = err instanceof Error && err.message ? err.message : "读取任务详情失败";
      if (!silentError) {
        setDetailById(prev => ({
          ...prev,
          [taskId]: {
            status: "error",
            task: null,
            error: message,
          },
        }));
        pushToast(message, "error");
      }
      return null;
    });
  }, [pushToast, reconcileTaskResolutions]);

  useEffect(() => {
    if (!selectedId) {
      detailRequestRef.current += 1;
      setEditTask(null);
      setAssignTask(null);
      setReassignTask(null);
      return;
    }
    setEditTask(prev => (prev && prev.id !== selectedId ? null : prev));
    setAssignTask(prev => (prev && prev.id !== selectedId ? null : prev));
    setReassignTask(prev => (prev && prev.id !== selectedId ? null : prev));
    void fetchTaskDetail(selectedId, false);
  }, [selectedId, fetchTaskDetail]);

  useEffect(() => {
    void apiClient.bots().then(setBots).catch(() => {});
  }, []);

  // 全局 SSE：150ms 防抖局部刷新列表与当前详情；按工作空间过滤无关事件（缺少 workspaceId 时兜底刷新）。
  useEffect(() => {
    let timer: number | null = null;
    const schedule = (eventWorkspaceId?: string) => {
      const currentWorkspace = workspaceIdRef.current;
      if (currentWorkspace && eventWorkspaceId && eventWorkspaceId !== currentWorkspace) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void refreshRef.current(false, true);
        const requestedId = selectedIdRef.current;
        if (requestedId) {
          void fetchTaskDetail(requestedId, true);
        }
      }, PROJECT_CONTROL_LIVE_DEBOUNCE_MS);
    };
    const handleOpen = createLiveOpenHandler(() => schedule());
    const unsubscribe = apiClient.subscribeSessionStream(null, {
      onOpen: () => { setLive(true); handleOpen(); },
      onReconnect: () => setLive(false),
      onProjectControlUpdated: payload => schedule(payload?.workspaceId),
    });
    return () => {
      unsubscribe();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [fetchTaskDetail]);

  useEffect(() => {
    const focus = (event: Event) => {
      const taskId = (event as CustomEvent<{ taskId?: string }>).detail?.taskId;
      if (!taskId) return;
      pendingFocusRef.current = taskId;
      focusedTaskIdRef.current = taskId;
      setFocusedTaskId(taskId);
      setStatus("all");
      setQuery("");
      setSelectedId(taskId);
    };
    window.addEventListener("creaone:focus-task", focus);
    return () => window.removeEventListener("creaone:focus-task", focus);
  }, []);

  const applyTaskSnapshot = useCallback((task: ProjectTask) => {
    reconcileTaskResolutions(task, true);
    setItems(prev => prev.map(item => item.id === task.id ? { ...item, ...task } : item));
    setDetailById(prev => ({
      ...prev,
      [task.id]: {
        status: "ready",
        task: pickLiveTaskDetail(prev[task.id]?.task ?? null, task),
      },
    }));
  }, [reconcileTaskResolutions]);

  const reloadDetail = useCallback(async (id: string) => {
    const request = ++detailRequestRef.current;
    try {
      const task = await apiClient.projectTask(id);
      setItems(prev => prev.map(item => item.id === id ? { ...item, ...task } : item));
      if (!isCurrentLiveResponse(task.id, selectedIdRef.current, request, detailRequestRef.current)) return;
      reconcileTaskResolutions(task, true);
      setDetailById(prev => ({
        ...prev,
        [task.id]: {
          status: "ready",
          task: pickLiveTaskDetail(prev[task.id]?.task ?? null, task),
        },
      }));
    } catch (err) {
      if (!isCurrentLiveResponse(id, selectedIdRef.current, request, detailRequestRef.current)) return;
      const message = err instanceof Error && err.message ? err.message : "读取任务详情失败";
      setDetailById(prev => ({
        ...prev,
        [id]: { status: "error", task: null, error: message },
      }));
    }
  }, [reconcileTaskResolutions]);

  const groupedItems = useMemo(() => {
    const groups = new Map<ProjectTaskStatus, ProjectTask[]>();
    for (const item of items) {
      const list = groups.get(item.status) ?? [];
      list.push(item);
      groups.set(item.status, list);
    }
    return [...groups.entries()];
  }, [items]);

  const selectedSummary = useMemo(
    () => (selectedId ? items.find(item => item.id === selectedId) ?? (currentDetailSlot?.task?.id === selectedId ? currentDetailSlot.task : null) : null),
    [items, selectedId, currentDetailSlot],
  );
  const detailActionable = isTaskDetailActionable(selectedId, currentDetailSlot);
  const readyDetail = detailActionable ? currentDetailSlot.task : null;

  const assign = async (task: ProjectTask, draft: AssignDraft, reassign: boolean) => {
    if (task.id !== selectedIdRef.current) return;
    setBusy(true);
    try {
      const input = {
        requestId: crypto.randomUUID(), expectedRevision: task.revision,
        assigneeKind: draft.kind,
        assigneeId: draft.kind === "bot" ? draft.botId : draft.harnessId,
        harnessId: draft.kind === "bot" ? undefined : draft.harnessId,
      };
      const updated = reassign ? await apiClient.reassignProjectTask(task.id, input)
        : await apiClient.assignProjectTask(task.id, input);
      applyTaskSnapshot(updated);
      setAssignTask(null);
      setReassignTask(null);
      pushToast(reassign ? "已停止旧执行并转派" : "已指派并开始执行");
      void reloadDetail(updated.id);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "指派失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const runAction = async (targetTaskId: string, label: string, action: () => Promise<ProjectTask>) => {
    if (busy || targetTaskId !== selectedIdRef.current) return;
    setBusy(true);
    try {
      const updated = await action();
      applyTaskSnapshot(updated);
      pushToast(label);
      void refresh(false);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "操作失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const archiveTask = async (task: ProjectTask) => {
    if (busy || task.id !== selectedIdRef.current) return;
    if (!(await confirmAction({
      title: `归档任务卡「${task.title}」？`, description: "归档后不再出现在任务清单中。",
      confirmLabel: "归档", tone: "danger",
    }))) return;
    setBusy(true);
    try {
      await apiClient.archiveProjectTask(task.id, task.revision);
      setItems(prev => prev.filter(item => item.id !== task.id));
      setDetailById(prev => {
        if (!(task.id in prev)) return prev;
        const next = { ...prev };
        delete next[task.id];
        return next;
      });
      if (selectedId === task.id) {
        clearFocusTarget();
        setSelectedId(null);
      }
      pushToast("任务卡已归档");
      await refresh(false);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "归档任务卡失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const accept = (task: ProjectTask) => {
    if (task.id !== selectedIdRef.current) return;
    const reconciled = reconcileCriterionResolutions(task.acceptanceCriteria, resolutionsByTaskRef.current[task.id]);
    if (reconciled.invalidatedIds.length > 0) {
      setResolutionsByTask(previous => updateEntityDraft(previous, task.id, () =>
        Object.keys(reconciled.next).length === 0 ? undefined : reconciled.next));
      pushToast("部分验收条件已变更或删除，已清除失效草稿，请重新核对后再确认完成", "error");
      return;
    }
    const activeResolutions = reconciled.next;
    const unresolved = task.acceptanceCriteria.filter(item => item.required && item.status === "unverified"
      && !activeResolutions[item.id]);
    if (unresolved.length) {
      pushToast(`仍有 ${unresolved.length} 项必需验收未验证，请补充证据或显式豁免`, "error");
      return;
    }
    const incomplete = Object.values(activeResolutions).find(value =>
      value.status === "verified"
        ? !value.evidence.trim()
        : !value.reason.trim() || !value.operator.trim());
    if (incomplete) {
      pushToast("实测通过需要填写证据引用；显式豁免需要填写豁免理由与操作人", "error");
      return;
    }
    void runAction(task.id, "任务已确认完成", async () => {
      const updated = await apiClient.acceptProjectTask(task.id, {
        requestId: crypto.randomUUID(), expectedRevision: task.revision,
        resolutions: Object.entries(activeResolutions).map(([id, value]) => ({
          id, status: value.status,
          evidenceRefs: value.status === "verified"
            ? value.evidence.split(/[\n,]+/u).map(item => item.trim()).filter(Boolean) : [],
          ...(value.status === "waived"
            ? { waivedReason: value.reason.trim(), waivedBy: value.operator.trim() } : {}),
        })),
      });
      setResolutionsByTask(previous => updateEntityDraft(previous, task.id, () => undefined));
      return updated;
    });
  };

  const openBot = (botId: string) => {
    rememberBotFocus(botId);
    window.dispatchEvent(new CustomEvent("creaone:open-bot", { detail: { botId } }));
    setMainView("bots");
  };

  return (
    <div className="pc-tasks">
      <div className="pc-toolbar">
        <div className="pc-toolbar-filters">
          <label className="pc-search">
            <Search size={14} />
            <input type="search" value={query} maxLength={120} placeholder="搜索标题、描述或进展"
              aria-label="搜索任务卡" onChange={event => {
                clearFocusTarget();
                setQuery(event.target.value);
              }} />
            {query && <button type="button" aria-label="清除搜索" onClick={() => {
              clearFocusTarget();
              setQuery("");
            }}><X size={13} /></button>}
          </label>
          <select aria-label="按工作空间筛选" value={workspaceId} onChange={event => {
            clearFocusTarget();
            setWorkspaceId(event.target.value);
          }}>
            <option value="">全部空间</option>
            {workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
          </select>
          <button type="button" className="pc-ghost" aria-pressed={grouped} onClick={() => setGrouped(value => !value)}>
            {grouped ? <ChevronDown size={14} /> : <ChevronRight size={14} />}按状态分组
          </button>
        </div>
        <div className="pc-toolbar-actions">
          <span className={`pc-live-indicator ${live ? "on" : ""}`} aria-live="polite">
            <span className="pc-live-dot" />{live ? "实时同步" : "重连中…"}
          </span>
          <button type="button" className="pc-ghost" onClick={() => void refresh(false)} disabled={loading}>
            <RefreshCw size={14} className={loading ? "pc-spin" : ""} />刷新
          </button>
          <button type="button" className="primary" onClick={() => setCreateOpen(true)}>
            <Plus size={15} />新建任务卡
          </button>
        </div>
      </div>
      <div className="pc-status-tabs" role="group" aria-label="按状态筛选">
        {statusFilters.map(item => (
          <button key={item.value} type="button" aria-pressed={status === item.value}
            onClick={() => { clearFocusTarget(); setStatus(item.value); setSelectedId(null); }}>
            {item.label}
          </button>
        ))}
      </div>
      {error && <div className="pc-error" role="alert">{error}
        <button type="button" onClick={() => void refresh(false)}>重试</button></div>}
      <div className="pc-tasks-body">
        <div className="pc-task-list" aria-busy={loading}>
          {!loading && !items.length ? (
            <div className="pc-empty">
              <CircleDashed size={26} />
              <strong>{query || status !== "all" ? "没有符合条件的任务卡" : "还没有任务卡"}</strong>
              <span>无需先创建会话，直接记录待办并指派 Agent 或 Bot。</span>
              <button type="button" className="primary" onClick={() => setCreateOpen(true)}><Plus size={15} />新建任务卡</button>
            </div>
          ) : grouped ? groupedItems.map(([groupStatus, group]) => {
            const isCollapsed = collapsed.has(groupStatus);
            return (
              <section key={groupStatus} className="pc-group">
                <button type="button" className="pc-group-head" aria-expanded={!isCollapsed}
                  onClick={() => setCollapsed(prev => {
                    const next = new Set(prev);
                    if (next.has(groupStatus)) next.delete(groupStatus); else next.add(groupStatus);
                    return next;
                  })}>
                  {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  <span className={`pc-status-dot pc-status-${groupStatus}`} />
                  {statusLabel[groupStatus]} <small>{group.length}</small>
                </button>
                {!isCollapsed && group.map(task => (
                  <button key={task.id} type="button" className={`pc-task-row ${selectedId === task.id ? "selected" : ""}`}
                    onClick={() => { clearFocusTarget(); setSelectedId(task.id); }}>
                    <span className={`pc-status-chip pc-status-${task.status}`}>{statusLabel[task.status]}</span>
                    <span className="pc-task-row-main">
                      <strong>{task.title}</strong>
                      <small>{task.workspaceName ?? ""} · {task.assigneeName || (task.assigneeKind === "none" ? "未指派" : task.assigneeKind)}
                        {task.acceptanceCriteria.length ? ` · 验收 ${task.acceptanceCriteria.filter(c => c.status !== "unverified").length}/${task.acceptanceCriteria.length}` : ""}</small>
                    </span>
                    <time dateTime={task.updatedAt}>{timeLabel(task.updatedAt)}</time>
                  </button>
                ))}
              </section>
            );
          }) : items.map(task => (
            <button key={task.id} type="button" className={`pc-task-row ${selectedId === task.id ? "selected" : ""}`}
              onClick={() => { clearFocusTarget(); setSelectedId(task.id); }}>
              <span className={`pc-status-chip pc-status-${task.status}`}>{statusLabel[task.status]}</span>
              <span className="pc-task-row-main"><strong>{task.title}</strong>
                <small>{task.workspaceName ?? ""} · {timeLabel(task.updatedAt)}</small></span>
            </button>
          ))}
          {nextBefore && <button type="button" className="pc-load-more" disabled={loading}
            onClick={() => void refresh(true)}>{loading ? "正在加载…" : "加载更多任务卡"}</button>}
          {total > 0 && <small className="pc-count">已加载 {items.length} / {total}</small>}
        </div>
        <aside className="pc-detail" aria-label="任务详情" aria-busy={detailLoading}>
          {!selectedSummary && selectedId && focusedTaskId === selectedId && currentDetailSlot?.status === "error" ? (
            <div className="pc-error" role="alert">
              <span>无法定位任务卡（{selectedId}）：{currentDetailSlot.error || "请稍后重试"}</span>
              <button type="button" onClick={() => {
                clearFocusTarget();
                setSelectedId(items[0]?.id ?? null);
              }}>返回任务列表</button>
            </div>
          ) : !selectedSummary && selectedId && focusedTaskId === selectedId ? (
            <div className="pc-empty pc-detail-empty"><ClipboardListIcon /><strong>正在定位任务卡…</strong>
              <span>正在按编号读取目标任务详情，不会回退到其他任务。</span></div>
          ) : !selectedSummary ? (
            <div className="pc-empty pc-detail-empty"><ClipboardListIcon /><strong>选择左侧任务卡查看详情</strong>
              <span>筛选切换后，详情会同步到首个可见任务或显示空状态。</span></div>
          ) : (() => {
            const task = readyDetail ?? selectedSummary;
            const focusedByIdOnly = Boolean(focusedTaskId && task.id === focusedTaskId && !items.some(item => item.id === task.id));
            const activeRun = readyDetail
              ? (readyDetail.runs?.find(run => run.id === readyDetail.activeRunId) ?? readyDetail.runs?.[0] ?? null)
              : null;
            const awaiting = Boolean(readyDetail && readyDetail.status === "pending_acceptance");
            const actionDisabled = busy || !detailActionable;
            return (
              <>
                <header className="pc-detail-head">
                  <div>
                    <span className={`pc-status-chip pc-status-${task.status}`}>{statusLabel[task.status]}</span>
                    {focusedByIdOnly && <span className="pc-chip pc-chip-muted">已按编号定位</span>}
                    <h3>{task.title}</h3>
                    <small>{task.workspaceName ?? ""} · 更新于 {timeLabel(task.updatedAt)}</small>
                  </div>
                  <div className="pc-detail-actions">
                    <button type="button" disabled={actionDisabled} onClick={() => readyDetail && setEditTask(readyDetail)}>
                      <Pencil size={13} />编辑
                    </button>
                    {!task.activeRunId && task.status !== "stopping_for_reassign" && (
                      <button type="button" disabled={actionDisabled} onClick={() => readyDetail && void archiveTask(readyDetail)}>
                        <Archive size={13} />归档
                      </button>
                    )}
                    {["todo", "failed", "cancelled"].includes(task.status) && (
                      <button type="button" className="primary" disabled={actionDisabled} onClick={() => readyDetail && setAssignTask(readyDetail)}>
                        <Send size={14} />{task.assigneeId ? "指派 / 开始执行" : "指派 Agent / Bot"}
                      </button>
                    )}
                    {task.activeRunId && task.status !== "stopping_for_reassign" && (
                      <>
                        <button type="button" disabled={actionDisabled} onClick={() => readyDetail && setReassignTask(readyDetail)}>
                          <RotateCcw size={14} />转派
                        </button>
                        <button type="button" disabled={actionDisabled} onClick={() => readyDetail && void runAction(readyDetail.id, "已停止并取消任务",
                          () => apiClient.cancelProjectTask(readyDetail.id, readyDetail.revision, "用户取消", crypto.randomUUID()))}>
                          <Square size={13} />停止
                        </button>
                      </>
                    )}
                    {task.status === "todo" && task.assigneeId && !task.activeRunId && (
                      <button type="button" disabled={actionDisabled} onClick={() => readyDetail && void runAction(readyDetail.id, "已开始执行",
                        () => apiClient.startProjectTask(readyDetail.id, crypto.randomUUID(), readyDetail.revision))}>
                        <Play size={14} />开始
                      </button>
                    )}
                  </div>
                </header>
                <div className="pc-detail-scroll">
                  {currentDetailSlot?.status === "error" && (
                    <div className="pc-error" role="alert">
                      <span>暂时无法读取「{selectedSummary.title}」的详情：{currentDetailSlot.error || "请稍后重试"}。请重试后再编辑、转派或停止。</span>
                      <button type="button" onClick={() => void fetchTaskDetail(selectedSummary.id, false)}>
                        <RefreshCw size={13} />重新加载详情
                      </button>
                    </div>
                  )}
                  {task.description && <section className="pc-detail-section">
                    <h4>需求与约束</h4><p>{task.description}</p>
                  </section>}
                  <section className="pc-detail-section">
                    <h4>执行信息</h4>
                    <dl className="pc-meta-grid">
                      <div><dt>执行者</dt><dd>{task.assigneeKind === "bot" && task.assigneeId
                        ? <button type="button" className="pc-link" onClick={() => openBot(task.assigneeId!)}>
                          <Bot size={13} />{task.assigneeName ?? task.assigneeId}</button>
                        : task.assigneeName || (task.assigneeKind === "none" ? "未指派" : task.assigneeId || "—")}</dd></div>
                      <div><dt>优先级</dt><dd>{task.priority === "urgent" ? "紧急" : task.priority === "high" ? "高"
                        : task.priority === "low" ? "低" : "普通"}</dd></div>
                      <div><dt>关联会话</dt><dd>{task.linkedSessionId
                        ? <button type="button" className="pc-link" onClick={() => void openSession({ kind: "existing", id: task.linkedSessionId! })}>打开会话</button>
                        : activeRun?.sessionId
                          ? <button type="button" className="pc-link" onClick={() => void openSession({ kind: "existing", id: activeRun.sessionId! })}>打开执行会话</button>
                          : "—"}</dd></div>
                      <div><dt>当前版本</dt><dd>{activeRun?.targetSha
                        ? <code title={activeRun.targetSha}>{shortSha(activeRun.targetSha)}</code> : "—"}</dd></div>
                    </dl>
                  </section>
                  <section className="pc-detail-section">
                    <h4>验收清单 <small>{task.hasWaivers ? "含豁免项" : ""}</small>
                      {task.status === "done" && detailActionable && (
                        <button type="button" className="pc-ghost" onClick={() => { setFollowupParent(task); setCreateOpen(true); }}>
                          <Plus size={13} />创建关联任务
                        </button>
                      )}
                    </h4>
                    {task.status === "done" && (
                      <p className="pc-hint">原验收清单已锁定留档。如需追加新要求，请创建关联任务跟进。</p>
                    )}
                    {!task.acceptanceCriteria.length && <p className="pc-muted">未设置验收条件。</p>}
                    {task.acceptanceCriteria.map(criterion => {
                      const resolution = resolutions[criterion.id];
                      return (
                        <div key={criterion.id} className="pc-criterion">
                          <div className="pc-criterion-head">
                            <span>{criterion.required ? "必需" : "可选"} · {criterion.text}</span>
                            {resolution
                              ? <span className={`pc-chip pc-chip-${resolution.status === "verified" ? "green" : "amber"}`}>
                                {resolution.status === "verified" ? "待提交：实测通过" : "待提交：显式豁免"}
                              </span>
                              : criterionBadge(criterion)}
                          </div>
                          {criterion.status === "verified" && criterion.evidenceRefs.length > 0 && (
                            <small className="pc-evidence">证据：{criterion.evidenceRefs.join("、")}</small>
                          )}
                          {criterion.status === "waived" && (
                            <small className="pc-evidence">豁免：{criterion.waivedReason}（{criterion.waivedBy}）</small>
                          )}
                          {awaiting && criterion.status === "unverified" && (
                            <div className="pc-criterion-resolve">
                              <div className="pc-segmented" role="group" aria-label={`${criterion.text} 的验收结论`}>
                                {([
                                  ["unverified", "未处理"], ["verified", "实测通过"], ["waived", "签字豁免"],
                                ] as const).map(([value, label]) => (
                                  <button key={value} type="button" aria-pressed={(resolution?.status ?? "unverified") === value}
                                    className={(resolution?.status ?? "unverified") === value ? "active" : ""}
                                    onClick={() => setResolutions(prev => {
                                      if (value === "unverified") {
                                        const next = { ...prev }; delete next[criterion.id]; return next;
                                      }
                                      const previous = prev[criterion.id];
                                      return {
                                        ...prev,
                                        [criterion.id]: {
                                          status: value, evidence: previous?.evidence ?? "",
                                          reason: previous?.reason ?? "", operator: previous?.operator ?? "",
                                          criterionText: criterion.text,
                                        },
                                      };
                                    })}>{label}</button>
                                ))}
                              </div>
                              {resolution?.status === "verified" && (
                                <input type="text" placeholder="证据引用（逗号分隔，例如 test:xxx、文件:行号 或提交 SHA）"
                                  aria-label={`${criterion.text} 的证据引用`} aria-invalid={!resolution.evidence.trim()}
                                  value={resolution.evidence}
                                  onChange={event => setResolutions(prev => ({
                                    ...prev,
                                    [criterion.id]: { ...resolution, evidence: event.target.value },
                                  }))} />
                              )}
                              {resolution?.status === "waived" && (
                                <>
                                  <input type="text" placeholder="豁免理由（需用户明确签字）" aria-label={`${criterion.text} 的豁免理由`}
                                    aria-invalid={!resolution.reason.trim()} value={resolution.reason}
                                    onChange={event => setResolutions(prev => ({
                                      ...prev,
                                      [criterion.id]: { ...resolution, reason: event.target.value },
                                    }))} />
                                  <input type="text" placeholder="操作人（签字人）" aria-label={`${criterion.text} 的豁免操作人`}
                                    aria-invalid={!resolution.operator.trim()} value={resolution.operator}
                                    onChange={event => setResolutions(prev => ({
                                      ...prev,
                                      [criterion.id]: { ...resolution, operator: event.target.value },
                                    }))} />
                                </>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </section>
                  {awaiting && (
                    <section className="pc-detail-section pc-accept-actions">
                      <button type="button" className="primary" disabled={busy} onClick={() => accept(task)}>
                        <CheckCircle2 size={15} />确认完成
                      </button>
                      <details>
                        <summary><RefreshCw size={14} />发起复验（不推进定时计划）</summary>
                        <VerifyForm task={task} busy={busy} onSubmit={input => void runAction(task.id, "已发起复验（不推进定时计划）", () => apiClient.verifyProjectTask(task.id, {
                          requestId: crypto.randomUUID(), expectedRevision: task.revision, ...input,
                        }).then(updated => { applyTaskSnapshot(updated); return updated; }))} />
                      </details>
                      <details>
                        <summary><AlertTriangle size={14} />退回返工</summary>
                        <ReworkForm task={task} busy={busy} onSubmit={reason => void runAction(task.id, "已退回返工",
                          () => apiClient.reworkProjectTask(task.id, task.revision, reason, crypto.randomUUID()))} />
                      </details>
                    </section>
                  )}
                  {detailLoading && <div className="pc-muted">正在读取任务详情…</div>}
                  {task.runs && task.runs.length > 0 && (
                    <section className="pc-detail-section">
                      <h4>执行记录 <small>{task.runs.length}</small></h4>
                      <ul className="pc-run-list">
                        {task.runs.map(run => (
                          <li key={run.id}>
                            <div className="pc-run-line">
                              <span className={`pc-run-state pc-run-${run.status}`}>{runStatusLabel[run.status] ?? run.status}</span>
                              <strong>{run.trigger === "review" ? "复验" : run.trigger === "task" ? "任务执行"
                                : run.trigger === "manual" ? "手动触发" : run.trigger === "scheduled" ? "定时触发" : "对话"}</strong>
                              <time>{timeLabel(run.createdAt)}</time>
                            </div>
                            <small>{run.reason || "—"}{run.targetSha ? ` · ${shortSha(run.targetSha)}` : ""}</small>
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}
                  {task.events && task.events.length > 0 && (
                    <section className="pc-detail-section">
                      <h4>进展时间线</h4>
                      <ol className="pc-timeline">
                        {task.events.map(event => (
                          <li key={event.id}><span>{event.message}</span><time>{timeLabel(event.createdAt)}</time></li>
                        ))}
                      </ol>
                    </section>
                  )}
                  <details className="pc-diagnostics">
                    <summary>诊断详情</summary>
                    <dl>
                      <div><dt>任务 ID</dt><dd><code>{task.id}</code></dd></div>
                      <div><dt>状态</dt><dd><code>{task.status}</code> · 修订 {task.revision}</dd></div>
                      <div><dt>执行记录 ID</dt><dd><code>{task.activeRunId ?? activeRun?.id ?? "—"}</code></dd></div>
                      <div><dt>版本 SHA</dt><dd><code>{activeRun?.targetSha ?? "—"}</code></dd></div>
                    </dl>
                  </details>
                </div>
              </>
            );
          })()}
        </aside>
      </div>
      {createOpen && <CreateTaskDialog
        defaultWorkspaceId={workspaceId || activeWorkspace?.id || ""}
        parentTask={followupParent}
        onClose={() => { setCreateOpen(false); setFollowupParent(null); }}
        onCreated={task => {
          clearFocusTarget();
          setItems(prev => [task, ...prev.filter(item => item.id !== task.id)]);
          setDetailById(prev => ({ ...prev, [task.id]: { status: "ready", task } }));
          setSelectedId(task.id);
          void refresh(false);
        }} />}
      {assignTask && <AssignDialog task={assignTask} bots={bots} busy={busy}
        onClose={() => setAssignTask(null)} onSubmit={draft => void assign(assignTask, draft, false)} />}
      {reassignTask && <AssignDialog task={reassignTask} bots={bots} busy={busy}
        onClose={() => setReassignTask(null)} onSubmit={draft => void assign(reassignTask, draft, true)} />}
      {editTask && <EditTaskDialog task={editTask} onClose={() => setEditTask(null)} onSaved={saved => {
        applyTaskSnapshot(saved);
        void refresh(false);
      }} />}
    </div>
  );
}

function ClipboardListIcon() {
  return <CircleDashed size={26} aria-hidden="true" />;
}

function VerifyForm({ task, busy, onSubmit }: {
  task: ProjectTask;
  busy: boolean;
  onSubmit: (input: { targetSha?: string; targetRef?: string }) => void;
}) {
  const [ref, setRef] = useState("");
  const [sha, setSha] = useState("");
  return (
    <div className="pc-inline-form">
      <p>绑定当前任务卡与版本发起复验。手动复验绝不推进定时计划游标。</p>
      <input type="text" value={ref} placeholder="分支或 ref（可选，例如 fix/co-137）" onChange={event => setRef(event.target.value)} />
      <input type="text" value={sha} placeholder="目标提交 SHA（可选，优先级更高）" onChange={event => setSha(event.target.value)} />
      <button type="button" disabled={busy} onClick={() => onSubmit({
        ...(sha.trim() ? { targetSha: sha.trim() } : {}),
        ...(ref.trim() ? { targetRef: ref.trim() } : {}),
      })}>{busy ? "正在发起…" : "发起复验"}</button>
      <small>当前任务：{task.title}</small>
    </div>
  );
}

function ReworkForm({ task, busy, onSubmit }: {
  task: ProjectTask;
  busy: boolean;
  onSubmit: (reason: string) => void;
}) {
  const [reason, setReason] = useState("");
  return (
    <div className="pc-inline-form">
      <p>退回后任务回到“待处理”，全部历史证据保留。</p>
      <textarea rows={2} value={reason} placeholder="请填写未通过原因" onChange={event => setReason(event.target.value)} />
      <button type="button" disabled={busy || !reason.trim()} onClick={() => onSubmit(reason.trim())}>
        {busy ? "正在退回…" : "退回返工"}
      </button>
      <small>{task.title}</small>
    </div>
  );
}
