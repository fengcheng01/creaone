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

export function desktopErrorCode(error: unknown): DesktopErrorCode | undefined {
  return isDesktopError(error) ? error.desktopCode : undefined;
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
    case 'action_blocked':
    case 'mode_not_granted':
    case 'pagination_not_allowed': return 'approval_denied';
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
