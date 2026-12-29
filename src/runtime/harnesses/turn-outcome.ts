/**
 * 统一轮次终态裁决模块：
 * 结合当前轮次的有效正文、按 callId 追踪的工具执行/未结算/失败/取消证据、引擎错误、
 * 终态原因、活跃后台任务及取消状态进行裁决：
 * 1. 未收到事件绝不等于未执行；只有明确未派发或引擎协议确认零执行才允许自动重试；
 * 2. 存在未结算、未解决的取消/失败工具时，前言正文不得掩盖未完成动作。
 */
import type { TurnErrorCategory, TurnLifecyclePhase, TurnRecoveryMode } from '../../shared/contract.ts';
import { classifyTurnError } from '../../shared/errors.ts';

/** 适配器向路由层上报的结构化终态证据（不含任何用户正文或敏感参数）。 */
export interface HarnessTurnOutcomeEvidence {
  engineVersion?: string;
  confirmedStarted?: boolean;
  /** 引擎协议明确确认本轮未执行任何推理或工具（如 Claude 显式返回 num_turns=0）。 */
  engineConfirmedZeroExecution?: boolean;
  eventCounts?: Record<string, number>;
  effectiveTextLength?: number;
  effectiveReasoningLength?: number;
  toolCallCount?: number;
  toolResultCount?: number;
  sideEffectToolCount?: number;
  /** 按 callId 精确追踪的未结算工具 ID 列表。 */
  unsettledToolCallIds?: string[];
  /** 按 callId 精确追踪的失败工具 ID 列表。 */
  failedToolCallIds?: string[];
  /** 按 callId 精确追踪的被取消工具 ID 列表。 */
  cancelledToolCallIds?: string[];
  subtype?: string;
  stopReason?: string;
  numTurns?: number;
  isError?: boolean;
  exitCode?: number | null;
  signal?: string | null;
  snapshotFilled?: boolean;
  resultFallbackUsed?: boolean;
  lateEventsDropped?: number;
  explicitNoTextAllowed?: boolean;
  stderrSummary?: string;
}

export interface TurnSettlementInput {
  /** 是否属于普通非空用户任务（空白协议探测等特殊操作可为 false）。 */
  hasUserTask: boolean;
  /** 请求是否已实际派发给引擎（默认 true；仅在确认派发前失败时传 false）。 */
  dispatched?: boolean;
  cancelled: boolean;
  delivered: boolean;
  effectiveTextLength: number;
  effectiveReasoningLength: number;
  toolCallCount: number;
  toolResultCount: number;
  sideEffectToolCount: number;
  /** 按 callId 追踪的未结算工具 ID 列表。 */
  unsettledToolCallIds?: string[];
  /** 按 callId 追踪的失败工具 ID 列表。 */
  failedToolCallIds?: string[];
  /** 按 callId 追踪的取消工具 ID 列表。 */
  cancelledToolCallIds?: string[];
  /** 最后一次工具事件（call 或 result）之后是否输出了有效最终答复正文。 */
  hasFinalTextAfterLastTool?: boolean;
  activeBackgroundTaskCount: number;
  adapterError?: unknown;
  adapterOutcome?: HarnessTurnOutcomeEvidence;
}

export interface TurnSettlementDecision {
  lifecycle: 'completed' | 'cancelled' | 'failed' | 'outcome_unknown';
  finishReason?: 'stop' | 'aborted';
  errorCategory?: TurnErrorCategory;
  errorMessage?: string;
  recoveryMode?: TurnRecoveryMode;
  sideEffectsObserved: boolean;
  confirmedZeroExecution: boolean;
  canAutoRetry: boolean;
  settlementReason: string;
}

const readOnlyToolNames = new Set([
  'read', 'read_file', 'glob', 'grep', 'ls', 'list_files', 'search', 'search_files',
  'read_session_history', 'web_search', 'websearch', 'browser_observe',
  'office_read_docx', 'office_read_xlsx', 'office_read_pptx', 'office_read_pdf',
  'desktop_observe', 'desktop_read',
]);

/** 判断工具名称是否可能产生副作用（写文件、命令执行、补丁应用、电脑/浏览器动作或未知外部工具）。 */
export function isSideEffectToolName(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase();
  if (!normalized) return false;
  if (readOnlyToolNames.has(normalized)) return false;
  // 常见只读 MCP 工具前缀
  if (normalized.endsWith('read_session_history') || normalized.includes('__read_')) return false;
  if (
    /^(?:write|edit|multiedit|notebookedit|apply_patch|run_shell|bash|powershell|shell|command|exec|delete|remove|move|rename|copy|mkdir|create|update|save|export|desktop_act|browser_act|computer_use|office_export|project_action)/u.test(normalized)
  ) {
    return true;
  }
  // 其余未明确列入只读集合的动态/MCP/外部工具保守按可能产生副作用处理，避免误重放。
  return true;
}

function mergeUniqueIds(left?: readonly string[], right?: readonly string[]): string[] {
  const out = new Set<string>();
  for (const id of left ?? []) if (id) out.add(id);
  for (const id of right ?? []) if (id) out.add(id);
  return [...out];
}

/** 合并两份终态证据，计数取较大值，callId 列表去重合并，布尔标记按逻辑或合并。 */
export function mergeOutcomeEvidence(
  current: HarnessTurnOutcomeEvidence | undefined,
  patch: Partial<HarnessTurnOutcomeEvidence>,
): HarnessTurnOutcomeEvidence {
  const eventCounts: Record<string, number> = { ...(current?.eventCounts ?? {}) };
  if (patch.eventCounts) {
    for (const [key, value] of Object.entries(patch.eventCounts)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        eventCounts[key] = Math.max(eventCounts[key] ?? 0, value);
      }
    }
  }
  const unsettledToolCallIds = mergeUniqueIds(current?.unsettledToolCallIds, patch.unsettledToolCallIds);
  const failedToolCallIds = mergeUniqueIds(current?.failedToolCallIds, patch.failedToolCallIds);
  const cancelledToolCallIds = mergeUniqueIds(current?.cancelledToolCallIds, patch.cancelledToolCallIds);
  return {
    ...current,
    ...patch,
    eventCounts,
    confirmedStarted: Boolean(current?.confirmedStarted || patch.confirmedStarted),
    engineConfirmedZeroExecution: Boolean(current?.engineConfirmedZeroExecution || patch.engineConfirmedZeroExecution),
    snapshotFilled: Boolean(current?.snapshotFilled || patch.snapshotFilled),
    resultFallbackUsed: Boolean(current?.resultFallbackUsed || patch.resultFallbackUsed),
    explicitNoTextAllowed: Boolean(current?.explicitNoTextAllowed || patch.explicitNoTextAllowed),
    effectiveTextLength: Math.max(current?.effectiveTextLength ?? 0, patch.effectiveTextLength ?? 0),
    effectiveReasoningLength: Math.max(current?.effectiveReasoningLength ?? 0, patch.effectiveReasoningLength ?? 0),
    toolCallCount: Math.max(current?.toolCallCount ?? 0, patch.toolCallCount ?? 0),
    toolResultCount: Math.max(current?.toolResultCount ?? 0, patch.toolResultCount ?? 0),
    sideEffectToolCount: Math.max(current?.sideEffectToolCount ?? 0, patch.sideEffectToolCount ?? 0),
    ...(unsettledToolCallIds.length ? { unsettledToolCallIds } : { unsettledToolCallIds: undefined }),
    ...(failedToolCallIds.length ? { failedToolCallIds } : { failedToolCallIds: undefined }),
    ...(cancelledToolCallIds.length ? { cancelledToolCallIds } : { cancelledToolCallIds: undefined }),
    lateEventsDropped: (current?.lateEventsDropped ?? 0) + (patch.lateEventsDropped ?? 0),
  };
}

/** 汇总单轮真实执行状态，输出唯一终态裁决。 */
export function evaluateTurnSettlement(input: TurnSettlementInput): TurnSettlementDecision {
  const outcome = input.adapterOutcome;
  const dispatched = input.dispatched !== false;
  const effectiveTextLength = Math.max(input.effectiveTextLength, outcome?.effectiveTextLength ?? 0);
  const effectiveReasoningLength = Math.max(input.effectiveReasoningLength, outcome?.effectiveReasoningLength ?? 0);
  const toolCallCount = Math.max(input.toolCallCount, outcome?.toolCallCount ?? 0);
  const toolResultCount = Math.max(input.toolResultCount, outcome?.toolResultCount ?? 0);
  const sideEffectToolCount = Math.max(input.sideEffectToolCount, outcome?.sideEffectToolCount ?? 0);
  const numTurns = outcome?.numTurns;
  const noActivityObserved =
    effectiveTextLength === 0 &&
    effectiveReasoningLength === 0 &&
    toolCallCount === 0 &&
    toolResultCount === 0 &&
    input.activeBackgroundTaskCount === 0;
  // 严格边界：未收到开始确认绝不等于未执行！
  // 仅在明确尚未派发（dispatched === false）或引擎协议明确确认零执行（num_turns=0 / engineConfirmedZeroExecution）时成立。
  const engineConfirmedZero = numTurns === 0 || outcome?.engineConfirmedZeroExecution === true;
  const confirmedZeroExecution = (!dispatched || engineConfirmedZero) && noActivityObserved;
  const sideEffectsObserved = sideEffectToolCount > 0;

  const unsettledIds = mergeUniqueIds(input.unsettledToolCallIds, outcome?.unsettledToolCallIds);
  const failedIds = mergeUniqueIds(input.failedToolCallIds, outcome?.failedToolCallIds);
  const cancelledIds = mergeUniqueIds(input.cancelledToolCallIds, outcome?.cancelledToolCallIds);
  const unsettledCount = unsettledIds.length > 0
    ? unsettledIds.length
    : Math.max(0, toolCallCount - toolResultCount);

  if (input.cancelled) {
    return {
      lifecycle: 'cancelled',
      finishReason: 'aborted',
      sideEffectsObserved,
      confirmedZeroExecution,
      canAutoRetry: false,
      settlementReason: 'user_cancelled',
    };
  }

  // 显式错误（抛出异常或协议标记 is_error / 非 success subtype）绝不能被吞成成功。
  const hasExplicitError = input.adapterError !== undefined || outcome?.isError === true ||
    Boolean(outcome?.subtype && outcome.subtype !== 'success');
  if (hasExplicitError) {
    const classified = classifyTurnError(
      input.adapterError,
      [outcome?.subtype, outcome?.stopReason, outcome?.stderrSummary].filter(Boolean).join('\n'),
      '引擎未成功完成本次请求，请检查状态后重试',
    );
    const uncertainCategory =
      classified.category === 'network' ||
      classified.category === 'process' ||
      classified.category === 'unknown' ||
      classified.category === 'api';
    // 本地预算耗尽属于可恢复的成本保护暂停，严禁自动重试或误报为普通失败。
    if (classified.category === 'budget_exhausted') {
      return {
        lifecycle: 'failed',
        errorCategory: 'budget_exhausted',
        errorMessage: classified.message,
        recoveryMode: 'resume_or_inspect',
        sideEffectsObserved,
        confirmedZeroExecution,
        canAutoRetry: false,
        settlementReason: 'task_budget_exhausted',
      };
    }
    if (classified.category === 'insufficient_balance') {
      return {
        lifecycle: 'failed',
        errorCategory: 'insufficient_balance',
        errorMessage: classified.message,
        recoveryMode: sideEffectsObserved ? 'resume_or_inspect' : 'fix_config',
        sideEffectsObserved,
        confirmedZeroExecution,
        canAutoRetry: false,
        settlementReason: 'insufficient_balance',
      };
    }
    // 已触发副作用工具或存在未结算工具后遇到断流/异常：无法确认最终状态，严禁自动重放。
    if ((sideEffectsObserved || unsettledCount > 0) && uncertainCategory) {
      return {
        lifecycle: 'outcome_unknown',
        errorCategory: 'outcome_unknown',
        errorMessage: `${classified.message}（本轮存在未结算或可能产生副作用的操作，请先核对当前状态再继续）`,
        recoveryMode: 'resume_or_inspect',
        sideEffectsObserved: sideEffectsObserved || unsettledCount > 0,
        confirmedZeroExecution: false,
        canAutoRetry: false,
        settlementReason: `error_after_side_effect:${classified.category}`,
      };
    }
    // 已派发且未获引擎确认零执行，发生连接中断/进程异常/API/未知错误：
    // 没收到开始事件绝不等于对方没执行，必须标为结果未知并禁止自动重放。
    if (dispatched && !confirmedZeroExecution && uncertainCategory &&
        !['auth', 'quota', 'budget_exhausted', 'rate_limited', 'insufficient_balance', 'context_overflow', 'model'].includes(classified.category)) {
      return {
        lifecycle: 'outcome_unknown',
        errorCategory: 'outcome_unknown',
        errorMessage: `${classified.message}（请求已发出但未确认对方是否已执行，已禁止自动重放，请核对后再继续）`,
        recoveryMode: 'resume_or_inspect',
        sideEffectsObserved,
        confirmedZeroExecution: false,
        canAutoRetry: false,
        settlementReason: `dispatched_error_unconfirmed:${classified.category}`,
      };
    }
    const autoRetryCategory = classified.category === 'empty_result' || classified.category === 'network' || classified.category === 'rate_limited';
    const canAutoRetry = confirmedZeroExecution && !sideEffectsObserved && autoRetryCategory;
    return {
      lifecycle: 'failed',
      errorCategory: classified.category,
      errorMessage: classified.message,
      recoveryMode: sideEffectsObserved ? 'resume_or_inspect' : classified.recoveryMode,
      sideEffectsObserved,
      confirmedZeroExecution,
      canAutoRetry,
      settlementReason: outcome?.subtype && outcome.subtype !== 'success'
        ? `protocol_error:${outcome.subtype}`
        : `adapter_error:${classified.category}`,
    };
  }

  // P1-2：按 callId 优先核对未结算工具，即便此前已输出“开始处理”等前言文本也不得判为 completed。
  if (unsettledCount > 0) {
    return {
      lifecycle: 'outcome_unknown',
      errorCategory: 'outcome_unknown',
      errorMessage: `本轮有 ${unsettledCount} 个工具调用未收到执行结果即结束，请先核对当前状态后再决定是否继续`,
      recoveryMode: 'resume_or_inspect',
      sideEffectsObserved: sideEffectsObserved || unsettledCount > 0,
      confirmedZeroExecution: false,
      canAutoRetry: false,
      settlementReason: 'unsettled_tool_calls',
    };
  }

  // 全部工具已返回后，核对是否存在未在后续回复中说明/解决的取消或失败工具。
  const hasResolutionText = input.hasFinalTextAfterLastTool !== undefined
    ? input.hasFinalTextAfterLastTool
    : (toolCallCount === 0 && effectiveTextLength > 0);
  if (cancelledIds.length > 0 && !hasResolutionText) {
    return {
      lifecycle: 'failed',
      errorCategory: 'unknown',
      errorMessage: `本轮有 ${cancelledIds.length} 个工具调用被取消且未生成后续说明`,
      recoveryMode: sideEffectsObserved ? 'resume_or_inspect' : 'retry_original',
      sideEffectsObserved,
      confirmedZeroExecution: false,
      canAutoRetry: false,
      settlementReason: 'tool_cancelled_without_resolution',
    };
  }
  if (failedIds.length > 0 && !hasResolutionText) {
    return {
      lifecycle: 'failed',
      errorCategory: 'unknown',
      errorMessage: `本轮有 ${failedIds.length} 个工具调用执行失败且未生成后续说明`,
      recoveryMode: sideEffectsObserved ? 'resume_or_inspect' : 'retry_original',
      sideEffectsObserved,
      confirmedZeroExecution: false,
      canAutoRetry: false,
      settlementReason: 'tool_failed_without_resolution',
    };
  }

  // 无显式错误且全部工具已妥善结算：存在有效正文即合法完成。
  if (effectiveTextLength > 0) {
    return {
      lifecycle: 'completed',
      finishReason: 'stop',
      sideEffectsObserved,
      confirmedZeroExecution: false,
      canAutoRetry: false,
      settlementReason: 'text_delivered',
    };
  }

  // 无正文但存在已全部结算的工具执行、活动中的后台任务或显式允许无正文协议操作：合法完成。
  if (toolCallCount > 0 && toolResultCount >= toolCallCount) {
    return {
      lifecycle: 'completed',
      finishReason: 'stop',
      sideEffectsObserved,
      confirmedZeroExecution: false,
      canAutoRetry: false,
      settlementReason: 'tool_only_completed',
    };
  }
  if (input.activeBackgroundTaskCount > 0) {
    return {
      lifecycle: 'completed',
      finishReason: 'stop',
      sideEffectsObserved,
      confirmedZeroExecution: false,
      canAutoRetry: false,
      settlementReason: 'background_tasks_active',
    };
  }
  if (outcome?.explicitNoTextAllowed || !input.hasUserTask) {
    return {
      lifecycle: 'completed',
      finishReason: 'stop',
      sideEffectsObserved,
      confirmedZeroExecution: false,
      canAutoRetry: false,
      settlementReason: 'no_text_allowed',
    };
  }

  // 普通非空用户任务：无正文、零工具、零活跃后台任务。
  if (confirmedZeroExecution) {
    const turnHint = numTurns === 0 ? '（引擎报告 num_turns=0）' : '';
    return {
      lifecycle: 'failed',
      errorCategory: 'empty_result',
      errorMessage: `引擎未生成有效回复即结束${turnHint}，确认未执行任何操作，可直接重试原消息`,
      recoveryMode: 'retry_original',
      sideEffectsObserved: false,
      confirmedZeroExecution: true,
      canAutoRetry: true,
      settlementReason: numTurns === 0 ? 'empty_success_num_turns_0' : 'empty_success_zero_execution',
    };
  }

  // 已派发但既无有效输出又无协议确认零执行：证据不足，标为结果未知，严禁自动重放。
  return {
    lifecycle: 'outcome_unknown',
    errorCategory: 'outcome_unknown',
    errorMessage: '请求已发出但未产出正文或工具结果，无法确认本轮是否已执行，请核对后再继续',
    recoveryMode: 'resume_or_inspect',
    sideEffectsObserved: false,
    confirmedZeroExecution: false,
    canAutoRetry: false,
    settlementReason: 'empty_success_unconfirmed',
  };
}

/** 将裁决结果映射为统一生命周期阶段。 */
export function decisionLifecyclePhase(decision: TurnSettlementDecision): TurnLifecyclePhase {
  return decision.lifecycle;
}
