import {
  DESKTOP_ERROR_MESSAGE, DESKTOP_ERROR_STATUS,
  type DesktopErrorCode, type DesktopFailureReason,
} from '../../../common/computer-use.ts';
import { ApiError } from '../../shared/errors.ts';

/**
 * 电脑操作的统一错误：固定文案 + 稳定原因码。
 * detail 只允许放宿主自己生成的上下文（应用名、步骤序号），不得拼接窗口标题、控件值或应用原文。
 */
export class DesktopError extends ApiError {
  readonly desktopCode: DesktopErrorCode;

  constructor(code: DesktopErrorCode, detail?: string) {
    super(DESKTOP_ERROR_STATUS[code], detail ? `${DESKTOP_ERROR_MESSAGE[code]}（${detail}）` : DESKTOP_ERROR_MESSAGE[code]);
    this.name = 'DesktopError';
    this.desktopCode = code;
  }
}

export function desktopError(code: DesktopErrorCode, detail?: string): DesktopError {
  return new DesktopError(code, detail);
}

export function isDesktopError(error: unknown): error is DesktopError {
  return error instanceof DesktopError;
}

/** 原生驱动拒绝请求时附带的协议错误码；见 protocol.ts 的 DESKTOP_RPC_ERROR。 */
export function rpcErrorCode(error: unknown): number | undefined {
  const code = (error as { rpcCode?: unknown } | null)?.rpcCode;
  return typeof code === 'number' ? code : undefined;
}

/** helper 明确表示没有发出的协议错误码：即使请求已写给 helper，目标应用也没有收到任何输入。 */
export function rpcRefused(error: unknown): boolean {
  const code = rpcErrorCode(error);
  return code === 4001 || code === 4003 || code === 4004 || code === -32602 || code === -32601;
}

/**
 * 把 helper 的协议错误翻译成固定文案的 DesktopError；保留 written 与协议错误码，
 * 供回执区分「已写出、结果未知」和「明确未发出」。helper 的原始消息不直接外泄。
 */
export function translateRpcError(error: unknown): unknown {
  const code = rpcErrorCode(error);
  if (code === undefined) return error;
  const table: Record<number, DesktopErrorCode> = {
    4001: 'target_changed', 4002: 'driver_unavailable', 4003: 'permission_missing', 4004: 'capability_insufficient',
    5001: 'driver_unavailable', [-32602]: 'invalid_request', [-32601]: 'invalid_request',
  };
  return Object.assign(desktopError(table[code] ?? 'driver_unavailable'), {
    written: (error as { written?: unknown } | null)?.written === true, rpcCode: code,
  });
}

export function desktopErrorCode(error: unknown): DesktopErrorCode | undefined {
  return isDesktopError(error) ? error.desktopCode : undefined;
}

/** 根据稳定错误码或回执失败原因返回可读、脱敏的恢复建议。 */
export function desktopRecoveryHint(code?: DesktopErrorCode | string, failureReason?: DesktopFailureReason): string {
  const key = code ?? failureReason ?? '';
  switch (key) {
    case 'stale_observation':
      return '页面或控件位置已变化（窗口绑定仍然有效）：请直接复用 windowBindingId 重新 desktop_observe 刷新控件，无需重新绑定窗口。';
    case 'target_changed':
    case 'window_changed':
      return '目标窗口本身已变化或关闭：请重新列出/观察目标窗口确认身份，不要沿用旧引用重试。';
    case 'ambiguous_target':
      return '匹配到多个控件：请补充角色或更精确的名称后再定位，不要猜测目标。';
    case 'capability_insufficient':
    case 'pattern_unsupported':
    case 'unsupported_action':
      return '目标控件缺少语义能力：不要反复换参数或盲点坐标；如已授权视觉辅助可按需定位，否则请请求人工接管。';
    case 'permission_missing':
      return '缺少系统权限：已提醒一次，请等待用户在系统设置中完成授权后再继续，不要反复重试。';
    case 'precondition_failed':
      return '前置条件不成立，本步未发出。注意 action.expect 只校验派发前的状态；如需校验动作执行后的结果，请移除 expect 并改用顶层 waitFor。';
    case 'verification_failed':
      return '动作已发出，但后置验证超时或未确认生效。请先重新 desktop_observe 核对界面状态，不要盲目重复动作。';
    case 'approval_denied':
      return '用户已拒绝该操作或同轮已拒绝：请说明原因并等待用户决定，不要更换工具或模式绕过。';
    case 'scope_mismatch':
      return '当前窗口授权范围不包含此操作：请通过 scope 一次申请缺少的能力/动作范围（如 read+act 或 paginate），并向用户说明新增原因。';
    case 'action_blocked':
      return '该操作被安全规则拦截（如浏览器路由锁定、防盲点门禁、坐标越界或批次限制）：请按错误说明调整方式，不要强行重试。';
    case 'pagination_not_allowed':
      return '当前授权未包含受控翻页范围：如需跨页请在 desktop_read 传入 scope: { capabilities: ["read", "paginate"] } 集中申请追加。';
    case 'replay_blocked':
      return '上一个相同动作结果未知：禁止直接重放或盲点坐标，请先重新 desktop_observe 核实实际效果；确认未生效后再显式传 retry: true。';
    case 'vision_unavailable':
      return '视觉辅助当前不可用或目的地未获授权：请继续不依赖视觉的语义操作，或提醒用户在设置中配置/确认。';
    case 'mode_not_granted':
      return '当前未授予真实键鼠模式：请优先使用语义操作；确需真实键鼠时请先说明原因并等待用户独立确认。';
    case 'timeout':
      return '目标应用响应超时：请先重新观察确认是否已生效，不要立即重复提交。';
    case 'sensitive_target':
      return '目标属于敏感控件（如密码或凭据）：请请求人工接管，由用户亲自完成输入。';
    case 'user_took_over':
    case 'handoff_pending':
      return '当前正等待用户接管处理：请暂停操作并等待用户交还。';
    case 'cancelled':
      return '用户已停止本轮电脑操作：如需继续，请等待用户发起新一轮指令。';
    case 'lease_busy':
      return '其他会话正在占用桌面：请等待对方结束或由用户停止后再试。';
    case 'lease_quarantined':
      return '上次停机未确认，桌面已隔离：请提示用户核对桌面状态并在设置中解除隔离。';
    default:
      return '请核对当前窗口状态与错误原因，避免无进展的重复重试。';
  }
}

/** 把任意失败归类成回执使用的稳定原因码；原始错误文本不外泄。 */
export function failureReasonOf(error: unknown): DesktopFailureReason {
  if (error === undefined || error === null) return 'not_dispatched';
  if (isDesktopError(error)) return desktopFailureReason(error.desktopCode);
  if (error instanceof Error && error.name === 'AbortError') return 'cancelled';
  return 'driver_unavailable';
}

export function desktopFailureReason(code: DesktopErrorCode): DesktopFailureReason {
  switch (code) {
    case 'stale_observation': return 'stale_observation';
    case 'target_changed': return 'target_changed';
    case 'ambiguous_target': return 'ambiguous_target';
    case 'sensitive_target': return 'sensitive_target';
    case 'lease_busy': return 'lease_lost';
    case 'lease_lost': return 'lease_lost';
    case 'approval_denied': return 'approval_denied';
    case 'lease_quarantined': return 'lease_lost';
    case 'replay_blocked': return 'replay_blocked';
    case 'user_took_over': return 'user_took_over';
    case 'handoff_pending': return 'user_took_over';
    case 'cancelled': return 'cancelled';
    case 'action_blocked': return 'action_blocked';
    case 'mode_not_granted': return 'mode_not_granted';
    case 'pagination_not_allowed': return 'scope_mismatch';
    case 'budget_exceeded': return 'budget_exceeded';
    case 'permission_missing': return 'not_operable';
    case 'capability_insufficient': return 'unsupported_action';
    case 'pattern_unsupported': return 'unsupported_action';
    case 'target_not_found': return 'window_changed';
    case 'not_bound':
    case 'not_authorized':
    case 'grant_expired': return 'lease_lost';
    case 'driver_unavailable': return 'driver_unavailable';
    case 'timeout': return 'driver_unavailable';
    case 'disabled':
    case 'unsupported_platform':
    case 'helper_unavailable':
    case 'helper_mismatch': return 'driver_unavailable';
    default: return 'not_dispatched';
  }
}
