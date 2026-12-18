import type {
  GuidanceResult, Input, TurnInputOperation, TurnInputOperationKind, TurnInputOperationState, TurnInputReasonCode,
  TurnInputSnapshot,
} from "../../../src/shared/contract.ts";

/** 与运行时契约中的未了结状态保持一致；渲染层只能以 `import type` 引用契约，故在此重复列出。 */
const unresolvedStates: readonly TurnInputOperationState[] = ["stopping", "settling", "starting", "blocked"];
/** 已了结的结果只在短时间内提示，久远的历史记录不再占用输入框上方的位置。 */
const SETTLED_NOTICE_MS = 10 * 60 * 1000;

/** restore 只在界面内生效：把原文放回输入框，再确认结果。 */
export type TurnInputAction = Input<"turnInputResolve">["action"] | "restore";

/** 同一会话最多一条未了结的停止当前轮并发送。 */
export function pendingStopAndSend(snapshot: TurnInputSnapshot | null | undefined): TurnInputOperation | undefined {
  return snapshot?.operations.find((operation) =>
    operation.kind === "stop_and_send" && unresolvedStates.includes(operation.state));
}

/** 需要继续展示的记录：未了结的、等待送达的引导，以及刚有结果、等待用户确认的。 */
export function visibleTurnInputOperations(
  snapshot: TurnInputSnapshot | null | undefined,
  now = Date.now(),
): TurnInputOperation[] {
  return (snapshot?.operations ?? []).filter((operation) => {
    // 内置引擎的引导经指令队列注入：进度与「转为排队 / 撤回」都在队列栏，这里不再重复一份，
    // 也不提供「放回输入框」，避免原文回到输入框后与保留的队列条重复发送。
    if (operation.channel === "step") return false;
    if (operation.state === "pending" || operation.state === "accepted") return true;
    if (operation.kind === "stop_and_send" && unresolvedStates.includes(operation.state)) return true;
    const updatedAt = Date.parse(operation.updatedAt);
    return Number.isFinite(updatedAt) && now - updatedAt < SETTLED_NOTICE_MS;
  });
}

export interface TurnInputStatus {
  title: string;
  /** 需要用户核对的原因；没有待核对事项时省略。 */
  detail?: string;
}

function blockReason(operation: TurnInputOperation): string {
  switch (operation.reasonCode) {
    case "ROUTE_CHANGED":
      return "等待期间执行配置或权限已变化";
    case "RESTART_INTERRUPTED":
      return "运行时已重启，没有自动补发";
    default:
      return operation.message ?? "没有发送这条消息";
  }
}

function guidanceStatus(operation: TurnInputOperation): TurnInputStatus {
  switch (operation.state) {
    case "pending":
      return { title: "正在向当前轮次发送引导" };
    case "accepted":
      return { title: "引导已排队，本轮下个步骤送达" };
    case "delivered":
      return { title: "引导已送达本轮" };
    case "missed":
      return { title: "本轮已结束，这条引导没有送达" };
    case "uncertain": {
      // 原因由运行时给出（重启、引擎在回执前断开等）；没有说明时只提示核对。
      const fallback = operation.reasonCode === "DELIVERY_UNKNOWN" ? "运行时已重启，请查看本轮回复" : "请查看本轮回复";
      return { title: "无法确认这条引导是否送达", detail: operation.message ?? fallback };
    }
    default:
      return { title: "引导未被受理", detail: operation.message };
  }
}

export function turnInputStatus(operation: TurnInputOperation, snapshot: TurnInputSnapshot): TurnInputStatus {
  if (operation.kind === "guidance") return guidanceStatus(operation);
  switch (operation.state) {
    case "stopping":
      return { title: "正在停止当前轮，收尾后发送" };
    case "settling":
      return {
        title: "等待当前操作收尾后发送",
        ...(snapshot.blocking ? { detail: snapshot.blocking } : {}),
      };
    case "starting":
      return { title: "正在发送" };
    case "committed":
      return { title: "已停止上一轮并发送这条消息" };
    case "blocked":
      return { title: "没有发送，请核对后处理", detail: blockReason(operation) };
    case "cancelled":
      return { title: "已撤回，没有发送" };
    case "requeued":
      return { title: "已转为排队，排在队列末尾" };
    default:
      return { title: "处理中" };
  }
}

/**
 * 重试命中原记录时，原请求的正文是否已无处可取：内置引导看队列里是否还留着那条指令，
 * 实时引导看记录是否还保留原文（用户确认结果后正文会清除）。取不到时把原文放回输入框。
 */
export function replayedGuidanceOriginalLost(result: GuidanceResult, requestId: string, now = Date.now()): boolean {
  const operation = result.operation;
  if (!result.replayed || !operation) return false;
  if (operation.state !== "missed" && operation.state !== "uncertain") return false;
  if (operation.channel === "step") return !result.queue?.items.some((item) => item.id === requestId);
  // 实时引导的原文靠状态条的「放回输入框」取回：用户确认后正文清除，或提示已过展示时限，状态条都不再提供。
  const settledAt = Date.parse(operation.updatedAt);
  return !operation.content || !Number.isFinite(settledAt) || now - settledAt >= SETTLED_NOTICE_MS;
}

/** 重试命中原记录时的提示：如实说明原结果，并说明本次没有重复发送。 */
export function replayedGuidanceNotice(operation: TurnInputOperation, restored: boolean): string {
  if (operation.state === "delivered") return "这条引导之前已送达，本次没有重复发送";
  if (operation.state === "missed") {
    if (restored) return "这条引导之前没有送达，本次没有重复加入；原文已放回输入框，可以编辑后重新引导";
    return operation.channel === "step"
      ? "这条引导之前没有送达，仍保留在队列中，可以转为排队或撤回；本次没有重复加入"
      : "这条引导之前没有送达，原文可在上方提示中取回；本次没有重复发送";
  }
  if (operation.state === "uncertain") {
    return restored
      ? "无法确认这条引导之前是否送达，本次没有重复发送；原文已放回输入框，请先查看本轮回复"
      : "无法确认这条引导之前是否送达，请查看本轮回复；本次没有重复发送";
  }
  return "这条引导之前已提交，仍在等待送达；本次没有重复发送";
}

/** 每种状态下允许的处理；与运行时 resolve 的来源状态一致。引导被引擎受理后不能撤回。 */
export function turnInputActions(state: TurnInputOperationState, kind: TurnInputOperationKind): TurnInputAction[] {
  if (kind === "guidance") {
    if (state === "pending" || state === "accepted") return [];
    return state === "delivered" ? ["acknowledge"] : ["restore", "acknowledge"];
  }
  if (state === "blocked") return ["retry", "requeue", "cancel"];
  if (unresolvedStates.includes(state)) return ["cancel"];
  return ["acknowledge"];
}

export function turnInputActionLabel(action: TurnInputAction, state: TurnInputOperationState): string {
  switch (action) {
    case "retry":
      return "重试";
    case "requeue":
      return "转为排队";
    case "cancel":
      return state === "blocked" ? "撤回" : "取消待发";
    case "restore":
      return "放回输入框";
    case "acknowledge":
      return "知道了";
  }
}

export interface StopAndSendGate {
  snapshot: TurnInputSnapshot | null;
  streaming: boolean;
  stopping: boolean;
  /** 输入框有正文或引用。 */
  contentReady: boolean;
  /** 没有附件与技能：首版只受理纯文本。 */
  plainText: boolean;
  /** 没有编排与多 Agent 流水线。 */
  orchestrationFree: boolean;
  /** 在线、未在加载、没有其他提交进行中。 */
  interactive: boolean;
}

export interface StopAndSendAvailability {
  allowed: boolean;
  /** 不能登记的原因，用于菜单项的说明；可受理时省略。 */
  reason?: string;
}

function capabilityReason(reason: TurnInputReasonCode | undefined): string {
  switch (reason) {
    case "TURN_CHANGED":
      return "当前轮次已在停止，收尾后可以直接发送";
    case "OPERATION_ACTIVE":
      return "已有一条「停止当前轮并发送」在处理，请先查看它的进度";
    case "SETTLEMENT_BLOCKED":
      return "协同任务或编排正在收尾，暂时不能登记";
    default:
      return "当前轮次不能登记停止并发送";
  }
}

/** 菜单项是否可用的本地判定；运行时受理时会以真实状态再核对一次。 */
export function resolveStopAndSendGate(gate: StopAndSendGate): StopAndSendAvailability {
  if (!gate.interactive) return { allowed: false, reason: "正在同步会话状态，请稍候" };
  if (!gate.streaming || gate.stopping) return { allowed: false, reason: "当前没有可停止的轮次" };
  if (!gate.snapshot?.turn) return { allowed: false, reason: "轮次状态尚未同步，请稍候" };
  if (!gate.snapshot.turn.canStopAndSend) {
    return { allowed: false, reason: capabilityReason(gate.snapshot.turn.reason) };
  }
  if (!gate.plainText) return { allowed: false, reason: "仅支持纯文本，附件和技能请排到下一轮" };
  if (!gate.orchestrationFree) return { allowed: false, reason: "编排执行中，请先完成或中止" };
  if (!gate.contentReady) return { allowed: false, reason: "请输入停止后要发送的内容" };
  return { allowed: true };
}
