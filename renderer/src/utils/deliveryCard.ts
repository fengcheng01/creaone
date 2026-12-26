/**
 * 右侧 Diff 区交付验证卡纯函数状态机
 * 严格根据持久化会话事件（tool_result + snapshot_created）与活跃快照集合计算，绝不解析模型总结文本
 */

import type {
  FileSnapshot,
  GitCheckpoint,
  ProjectActionId,
  ProjectActionResult,
  ProjectActionStatus,
  SessionEventRecord
} from "../types/contract";

export type DeliveryStatus =
  | "empty"
  | "unverified"
  | "compile_only"
  | "dependencies_ready"
  | "verified"
  | "stale"
  | "failed"
  | "no_tests"
  | "dependencies_missing"
  | "env_error"
  | "rejected"
  | "approval_timeout"
  | "timed_out"
  | "aborted";

export type DeliveryTone = "neutral" | "info" | "success" | "warn" | "error";

export interface DeliveryCardState {
  status: DeliveryStatus;
  tone: DeliveryTone;
  badgeText: string;
  headline: string;
  detail: string;
  changedFiles: string[];
  latestAction: ProjectActionResult | null;
  previousPassedAction: ProjectActionResult | null;
  staleAfterEdit: boolean;
  failureExcerpt: string;
  externalEditNote: string;
}

const EXTERNAL_EDIT_NOTE =
  "状态仅基于 CreaOne 观测到的工具结果与文件快照；外部编辑器改动不承诺仍有效。请审阅下方 Diff 后由您决定保留或撤销。";

/** 将未知对象收窄为有效的结构化 ProjectActionResult */
export function parseProjectActionResult(raw: unknown): ProjectActionResult | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.kind !== "project_action_result") return null;
  const actionId = obj.actionId;
  if (!["compile", "test_class", "npm_ci", "npm_build", "npm_test"].includes(String(actionId))) return null;
  const validStatuses: ProjectActionStatus[] = [
    "passed",
    "failed",
    "no_tests",
    "dependencies_missing",
    "env_error",
    "rejected",
    "approval_timeout",
    "timed_out",
    "aborted"
  ];
  if (typeof obj.status !== "string" || !validStatuses.includes(obj.status as ProjectActionStatus)) {
    return null;
  }
  const stats =
    obj.testStats && typeof obj.testStats === "object"
      ? (obj.testStats as Record<string, unknown>)
      : null;
  return {
    kind: "project_action_result",
    actionId: actionId as ProjectActionId,
    actionLabel: typeof obj.actionLabel === "string" ? obj.actionLabel : String(actionId),
    status: obj.status as ProjectActionStatus,
    commandPreview: typeof obj.commandPreview === "string" ? obj.commandPreview : "",
    workingDir: typeof obj.workingDir === "string" ? obj.workingDir : "",
    jdkHome: typeof obj.jdkHome === "string" ? obj.jdkHome : "",
    jdkVersion: typeof obj.jdkVersion === "string" ? obj.jdkVersion : null,
    exitCode: typeof obj.exitCode === "number" ? obj.exitCode : null,
    durationMs: typeof obj.durationMs === "number" ? obj.durationMs : 0,
    truncated: Boolean(obj.truncated),
    summary: typeof obj.summary === "string" ? obj.summary : "",
    logExcerpt: typeof obj.logExcerpt === "string" ? obj.logExcerpt : "",
    testStats:
      stats &&
      typeof stats.run === "number" &&
      typeof stats.failures === "number" &&
      typeof stats.errors === "number" &&
      typeof stats.skipped === "number"
        ? {
            run: stats.run,
            failures: stats.failures,
            errors: stats.errors,
            skipped: stats.skipped
          }
        : undefined,
    executedAt: typeof obj.executedAt === "string" ? obj.executedAt : ""
  };
}

/** 格式化单条验证动作的统计或退出信息 */
function formatActionMeta(action: ProjectActionResult): string {
  const parts: string[] = [];
  if (action.actionLabel) parts.push(action.actionLabel);
  if (action.testStats) {
    const { run, failures, errors, skipped } = action.testStats;
    parts.push(`用例 ${run} · 失败 ${failures} · 错误 ${errors} · 跳过 ${skipped}`);
  }
  if (action.durationMs > 0) {
    parts.push(`${Math.max(1, Math.round(action.durationMs))} ms`);
  }
  return parts.join(" · ");
}

/**
 * 根据按 seq 排序的会话事件流、快照列表与 Git Checkpoint 列表，推导右侧 Diff 区交付验证卡状态。
 */
export function deriveDeliveryCardState(
  events: SessionEventRecord[],
  snapshots: FileSnapshot[],
  checkpoints: GitCheckpoint[] = []
): DeliveryCardState {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const activeFileSet = new Set<string>();
  for (const s of snapshots) {
    if (!s.reverted && s.filePath) activeFileSet.add(s.filePath);
  }
  for (const cp of checkpoints) {
    if (cp.reverted) continue;
    for (const f of cp.files ?? []) {
      if (!f.reverted && f.filePath) activeFileSet.add(f.filePath);
    }
  }
  const snapshotFiles = Array.from(activeFileSet);

  let lastEditSeq = 0;
  let lastVerifySeq = 0;
  let latestAction: ProjectActionResult | null = null;
  let previousPassedAction: ProjectActionResult | null = null;
  const fallbackEventFiles = new Set<string>();

  for (const ev of sorted) {
    const p = (ev.payload ?? {}) as Record<string, unknown>;
    if (ev.type === "snapshot_created") {
      if (ev.seq > lastEditSeq) lastEditSeq = ev.seq;
      const snapObj =
        p.snapshot && typeof p.snapshot === "object"
          ? (p.snapshot as Record<string, unknown>)
          : null;
      if (snapObj && typeof snapObj.filePath === "string" && snapObj.filePath) {
        fallbackEventFiles.add(snapObj.filePath);
      }
      continue;
    }
    if (ev.type === "checkpoint_created") {
      if (ev.seq > lastEditSeq) lastEditSeq = ev.seq;
      const cpObj =
        p.checkpoint && typeof p.checkpoint === "object"
          ? (p.checkpoint as Record<string, unknown>)
          : null;
      const files = Array.isArray(cpObj?.files) ? cpObj.files : [];
      for (const f of files) {
        if (f && typeof f === "object" && typeof (f as Record<string, unknown>).filePath === "string") {
          const fp = String((f as Record<string, unknown>).filePath);
          if (fp) fallbackEventFiles.add(fp);
        }
      }
      continue;
    }
    if (ev.type === "tool_result") {
      const toolName = typeof p.toolName === "string" ? p.toolName : "";
      if (toolName === "run_project_action") {
        const parsed = parseProjectActionResult(p.output);
        if (parsed) {
          latestAction = parsed;
          lastVerifySeq = ev.seq;
          if (parsed.status === "passed" && parsed.actionId !== "npm_ci") {
            previousPassedAction = parsed;
          }
        }
        continue;
      }
      if (
        Boolean(p.ok) &&
        (toolName === "write_file" ||
          toolName === "patch_file" ||
          toolName === "office_export_spreadsheet" ||
          toolName === "office_export_word" ||
          toolName === "office_format_docx" ||
          toolName === "office_edit_pptx" ||
          toolName === "office_export_pptx" ||
          toolName === "office_update_spreadsheet")
      ) {
        if (ev.seq > lastEditSeq) lastEditSeq = ev.seq;
        const outObj =
          p.output && typeof p.output === "object"
            ? (p.output as Record<string, unknown>)
            : null;
        if (outObj && typeof outObj.path === "string" && outObj.path) {
          fallbackEventFiles.add(outObj.path);
        }
      }
    }
  }

  const hasAnyDiffRecord = snapshots.length > 0 || checkpoints.length > 0;
  const changedFiles = hasAnyDiffRecord ? snapshotFiles : Array.from(fallbackEventFiles);

  // 无未撤销文件变更且无验证动作
  if (changedFiles.length === 0 && !latestAction) {
    return {
      status: "empty",
      tone: "neutral",
      badgeText: "暂无改动",
      headline: "当前会话暂无代码变更或验证记录",
      detail: "修改文件或运行预设验证后，这里会汇总改动文件与真实验证结果。",
      changedFiles,
      latestAction: null,
      previousPassedAction: null,
      staleAfterEdit: false,
      failureExcerpt: "",
      externalEditNote: EXTERNAL_EDIT_NOTE
    };
  }

  // 有代码改动但从未运行过项目验证动作
  if (!latestAction) {
    return {
      status: "unverified",
      tone: "neutral",
      badgeText: "未验证",
      headline: `已修改 ${changedFiles.length} 个文件，尚未运行项目验证`,
      detail: "当前仅完成了文件改写，尚未运行项目构建或测试预设。",
      changedFiles,
      latestAction: null,
      previousPassedAction: null,
      staleAfterEdit: false,
      failureExcerpt: "",
      externalEditNote: EXTERNAL_EDIT_NOTE
    };
  }

  // 验证完成后又发生了新的代码编辑，或已产生的快照/Checkpoint被全部撤销，旧验证结果失效
  const allSnapshotsReverted = hasAnyDiffRecord && changedFiles.length === 0;
  if (lastEditSeq > lastVerifySeq || allSnapshotsReverted) {
    const refAction = previousPassedAction ?? latestAction;
    const previousDetail = formatActionMeta(refAction);
    return {
      status: "stale",
      tone: "warn",
      badgeText: "修改后未重验",
      headline: allSnapshotsReverted
        ? "代码改动已撤销，旧验证结果不再适用"
        : "验证后代码已再次修改，当前结果已失效",
      detail: `参考记录：${previousDetail || refAction.summary}。请重新运行项目构建或测试以确认当前工作区状态。`,
      changedFiles,
      latestAction,
      previousPassedAction,
      staleAfterEdit: true,
      failureExcerpt: latestAction.logExcerpt,
      externalEditNote: EXTERNAL_EDIT_NOTE
    };
  }

  // 最新验证动作发生在最新修改之后（或未发生写入直接验证）
  const metaLine = formatActionMeta(latestAction);
  if (latestAction.status === "passed") {
    if (latestAction.actionId === "npm_ci") {
      return {
        status: "dependencies_ready",
        tone: "info",
        badgeText: "依赖已准备",
        headline: "npm 依赖已安装，尚未验证代码",
        detail: `${metaLine}。npm ci 已成功完成；还需要单独运行构建或测试预设。`,
        changedFiles,
        latestAction,
        previousPassedAction,
        staleAfterEdit: false,
        failureExcerpt: "",
        externalEditNote: EXTERNAL_EDIT_NOTE
      };
    }
    if (latestAction.actionId === "compile") {
      return {
        status: "compile_only",
        tone: "info",
        badgeText: "编译通过，测试未运行",
        headline: "编译通过，测试未运行",
        detail: `${metaLine}。仅完成编译检查，尚未通过定向单元测试验证功能逻辑。`,
        changedFiles,
        latestAction,
        previousPassedAction,
        staleAfterEdit: false,
        failureExcerpt: "",
        externalEditNote: EXTERNAL_EDIT_NOTE
      };
    }
    if (latestAction.actionId === "npm_build") {
      return {
        status: "compile_only",
        tone: "info",
        badgeText: "构建通过，测试未运行",
        headline: "npm 构建脚本通过，测试未运行",
        detail: `${metaLine}。已运行项目根 package.json 的 build 脚本，尚未通过测试脚本验证功能逻辑。`,
        changedFiles,
        latestAction,
        previousPassedAction,
        staleAfterEdit: false,
        failureExcerpt: "",
        externalEditNote: EXTERNAL_EDIT_NOTE
      };
    }
    if (latestAction.actionId === "npm_test") {
      return {
        status: "verified",
        tone: "success",
        badgeText: "npm 测试脚本通过",
        headline: "npm 测试脚本退出成功",
        detail: `${metaLine}。${latestAction.summary || "npm run test 已成功退出"}；结果未解析测试框架统计。`,
        changedFiles,
        latestAction,
        previousPassedAction,
        staleAfterEdit: false,
        failureExcerpt: "",
        externalEditNote: EXTERNAL_EDIT_NOTE
      };
    }
    return {
      status: "verified",
      tone: "success",
      badgeText: "定向测试通过",
      headline: "定向测试通过",
      detail: `${metaLine}。最新代码改动已由预设测试类实跑通过。`,
      changedFiles,
      latestAction,
      previousPassedAction,
      staleAfterEdit: false,
      failureExcerpt: "",
      externalEditNote: EXTERNAL_EDIT_NOTE
    };
  }

  const nonPassCopy: Record<
    Exclude<ProjectActionStatus, "passed">,
    { badgeText: string; headline: string; tone: DeliveryTone }
  > = {
    failed: { badgeText: "验证失败", headline: "项目构建或测试失败", tone: "error" },
    no_tests: { badgeText: "未命中测试", headline: "未检测到实际执行的测试，不能视为通过", tone: "error" },
    dependencies_missing: {
      badgeText: "依赖未准备",
      headline: "当前工作目录尚未准备 npm 依赖",
      tone: "warn"
    },
    env_error: { badgeText: "环境异常", headline: "验证环境或项目配置异常", tone: "error" },
    rejected: { badgeText: "审批已拒绝", headline: "用户拒绝了本次验证审批", tone: "warn" },
    approval_timeout: { badgeText: "审批超时", headline: "本次验证等待审批超时", tone: "warn" },
    timed_out: { badgeText: "验证超时", headline: "项目验证超时", tone: "warn" },
    aborted: { badgeText: "验证已取消", headline: "项目验证已被手动中止", tone: "warn" }
  };

  const copy = nonPassCopy[latestAction.status];
  return {
    status: latestAction.status,
    tone: copy.tone,
    badgeText: copy.badgeText,
    headline: copy.headline,
    detail: [latestAction.summary, metaLine].filter(Boolean).join(" · "),
    changedFiles,
    latestAction,
    previousPassedAction,
    staleAfterEdit: false,
    failureExcerpt: latestAction.logExcerpt,
    externalEditNote: EXTERNAL_EDIT_NOTE
  };
}
