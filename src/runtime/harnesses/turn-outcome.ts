/**
 * 统一轮次终态裁决模块：
 * 结合当前轮次的有效正文、实际工具执行证据、引擎错误、终态原因、活跃后台任务及取消状态
 * 进行裁决，杜绝空 success / num_turns=0 被静默结算为正常完成。
 */
import type { TurnErrorCategory, TurnLifecyclePhase, TurnRecoveryMode } from '../../shared/contract.ts';
import { classifyTurnError } from '../../shared/errors.ts';

/** 适配器向路由层上报的结构化终态证据（不含任何用户正文或敏感参数）。 */
export interface HarnessTurnOutcomeEvidence {
  engineVersion?: string;
  confirmedStarted?: boolean;
  eventCounts?: Record<string, number>;
  effectiveTextLength?: number;
  effectiveReasoningLength?: number;
  toolCallCount?: number;
  toolResultCount?: number;
  sideEffectToolCount?: number;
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
  cancelled: boolean;
  delivered: boolean;
  effectiveTextLength: number;
  effectiveReasoningLength: number;
  toolCallCount: number;
  toolResultCount: number;
  sideEffectToolCount: number;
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

/** 合并两份终态证据，计数取较大值，布尔标记按逻辑或合并。 */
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
  return {
    ...current,
    ...patch,
    eventCounts,
    confirmedStarted: Boolean(current?.confirmedStarted || patch.confirmedStarted),
    snapshotFilled: Boolean(current?.snapshotFilled || patch.snapshotFilled),
    resultFallbackUsed: Boolean(current?.resultFallbackUsed || patch.resultFallbackUsed),
    explicitNoTextAllowed: Boolean(current?.explicitNoTextAllowed || patch.explicitNoTextAllowed),
    effectiveTextLength: Math.max(current?.effectiveTextLength ?? 0, patch.effectiveTextLength ?? 0),
    effectiveReasoningLength: Math.max(current?.effectiveReasoningLength ?? 0, patch.effectiveReasoningLength ?? 0),
    toolCallCount: Math.max(current?.toolCallCount ?? 0, patch.toolCallCount ?? 0),
    toolResultCount: Math.max(current?.toolResultCount ?? 0, patch.toolResultCount ?? 0),
    sideEffectToolCount: Math.max(current?.sideEffectToolCount ?? 0, patch.sideEffectToolCount ?? 0),
    lateEventsDropped: (current?.lateEventsDropped ?? 0) + (patch.lateEventsDropped ?? 0),
  };
}

/** 汇总单轮真实执行状态，输出唯一终态裁决。 */
export function evaluateTurnSettlement(input: TurnSettlementInput): TurnSettlementDecision {
  const outcome = input.adapterOutcome;
  const effectiveTextLength = Math.max(input.effectiveTextLength, outcome?.effectiveTextLength ?? 0);
  const effectiveReasoningLength = Math.max(input.effectiveReasoningLength, outcome?.effectiveReasoningLength ?? 0);
  const toolCallCount = Math.max(input.toolCallCount, outcome?.toolCallCount ?? 0);
  const toolResultCount = Math.max(input.toolResultCount, outcome?.toolResultCount ?? 0);
  const sideEffectToolCount = Math.max(input.sideEffectToolCount, outcome?.sideEffectToolCount ?? 0);
  const confirmedStarted = Boolean(input.delivered || outcome?.confirmedStarted);
  const numTurns = outcome?.numTurns;
  const zeroExecution = (numTurns === 0 || !confirmedStarted) &&
    effectiveTextLength === 0 &&
    effectiveReasoningLength === 0 &&
    toolCallCount === 0 &&
    toolResultCount === 0 &&
    input.activeBackgroundTaskCount === 0;
  const sideEffectsObserved = sideEffectToolCount > 0;

  if (input.cancelled) {
    return {
      lifecycle: 'cancelled',
      finishReason: 'aborted',
      sideEffectsObserved,
      confirmedZeroExecution: zeroExecution,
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
    // 已执行副作用工具后出现断流/进程异常/未知错误时，无法确认最终状态，标记为结果未知并禁止自动重放。
    if (sideEffectsObserved && (classified.category === 'network' || classified.category === 'process' || classified.category === 'unknown' || classified.category === 'api')) {
      return {
        lifecycle: 'outcome_unknown',
        errorCategory: 'outcome_unknown',
        errorMessage: `${classified.message}（本轮已触发可能产生副作用的操作，请先核对当前状态再继续）`,
        recoveryMode: 'resume_or_inspect',
        sideEffectsObserved: true,
        confirmedZeroExecution: false,
        canAutoRetry: false,
        settlementReason: `error_after_side_effect:${classified.category}`,
      };
    }
    const autoRetryCategory = classified.category === 'empty_result' || classified.category === 'network';
    const canAutoRetry = zeroExecution && !sideEffectsObserved && autoRetryCategory;
    return {
      lifecycle: 'failed',
      errorCategory: classified.category,
      errorMessage: classified.message,
      recoveryMode: sideEffectsObserved ? 'resume_or_inspect' : classified.recoveryMode,
      sideEffectsObserved,
      confirmedZeroExecution: zeroExecution,
      canAutoRetry,
      settlementReason: outcome?.subtype && outcome.subtype !== 'success'
        ? `protocol_error:${outcome.subtype}`
        : `adapter_error:${classified.category}`,
    };
  }

  // 无显式错误：存在有效正文即合法完成。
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

  // 无正文但存在已结算工具执行、活动中的后台任务或显式允许无正文协议操作：合法完成。
  if (toolCallCount > 0 && toolResultCount > 0) {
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

  // 已发起工具调用但未收到任何工具结果即结束：结果未知，严禁自动重放。
  if (toolCallCount > 0 && toolResultCount === 0) {
    return {
      lifecycle: 'outcome_unknown',
      errorCategory: 'outcome_unknown',
      errorMessage: '本轮已发起工具调用但未收到执行结果即结束，请先核对当前状态后再决定是否继续',
      recoveryMode: 'resume_or_inspect',
      sideEffectsObserved,
      confirmedZeroExecution: false,
      canAutoRetry: false,
      settlementReason: 'unsettled_tool_call',
    };
  }

  // 普通非空用户任务：无正文、零工具、零活跃后台任务。
  if (zeroExecution) {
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

  // 引擎曾确认开始（如收到 message_start / 思考流），但最终零正文零工具：证据不足，标为结果未知，不自动重放。
  return {
    lifecycle: 'outcome_unknown',
    errorCategory: 'outcome_unknown',
    errorMessage: '引擎已开始处理但未产出正文或工具结果，无法确认本轮是否生效，请核对后再继续',
    recoveryMode: 'resume_or_inspect',
    sideEffectsObserved: false,
    confirmedZeroExecution: false,
    canAutoRetry: false,
    settlementReason: 'empty_success_after_start',
  };
}

/** 将裁决结果映射为统一生命周期阶段。 */
export function decisionLifecyclePhase(decision: TurnSettlementDecision): TurnLifecyclePhase {
  return decision.lifecycle;
}
