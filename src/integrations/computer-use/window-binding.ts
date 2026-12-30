import { randomBytes } from 'node:crypto';
import {
  COMPUTER_USE_LIMITS,
  type DesktopActionGrantLevel, type DesktopCapability, type DesktopMode, type DesktopTaskActionCategory,
  type DesktopTaskScope, type DesktopWindowIdentity,
} from '../../../common/computer-use.ts';

const targetTtlMs = 10 * 60_000;
const targetLimit = 128;

export interface DesktopTargetRecord {
  targetRef: string;
  identity: DesktopWindowIdentity;
  issuedAt: number;
}

/**
 * 目标引用登记处：desktop_list_targets 返回的 targetRef 是不透明标识，本身不是授权。
 * 引用有过期时间与数量上限；真正读取前仍要重新核验窗口身份。
 */
export class DesktopTargetRegistry {
  private readonly records = new Map<string, DesktopTargetRecord>();

  issue(identity: DesktopWindowIdentity): string {
    this.prune();
    let targetRef = randomBytes(16).toString('hex');
    while (this.records.has(targetRef)) targetRef = randomBytes(16).toString('hex');
    this.records.set(targetRef, { targetRef, identity: { ...identity }, issuedAt: Date.now() });
    while (this.records.size > targetLimit) this.records.delete(this.records.keys().next().value!);
    return targetRef;
  }

  resolve(targetRef: string): DesktopTargetRecord | undefined {
    const record = this.records.get(targetRef);
    if (!record) return undefined;
    if (Date.now() - record.issuedAt > targetTtlMs) {
      this.records.delete(targetRef);
      return undefined;
    }
    return record;
  }

  prune(): void {
    const now = Date.now();
    for (const [ref, record] of this.records) if (now - record.issuedAt > targetTtlMs) this.records.delete(ref);
  }

  clear(): void {
    this.records.clear();
  }
}

/** 已授权的窗口绑定：绑定当前会话、轮次、窗口身份、能力与授权代次。 */
export interface DesktopBinding {
  windowBindingId: string;
  /** 宿主分配并维护的稳定任务标识：不依赖模型每次生成的 taskSummary 文案。 */
  taskId: string;
  sessionId: string;
  turnId: string;
  identity: DesktopWindowIdentity;
  capabilities: DesktopCapability[];
  mode: DesktopMode;
  /** turn 仅本轮有效；session 为用户明确勾选的当前会话常规操作授权。 */
  grantScope: 'turn' | 'session';
  /** 用户实际授予该窗口的操作确认级别：strict 或 window_once（绝不仅靠当前会话模式推导）。 */
  actionGrant: DesktopActionGrantLevel;
  /** 本次授权冻结绑定的任务目标与允许动作范围。 */
  taskScope: DesktopTaskScope;
  /** 每次授权或扩大范围都递增；旧观察随之失效。 */
  grantEpoch: number;
  driverGeneration: number;
  grantedAt: string;
  expiresAt: string;
  /** 本轮用户已独立确认过的截图发送目的地指纹（仅内存保存，不落库、不扩大全局设置）。 */
  authorizedVisionDestinations: Set<string>;
}

/** 当前会话内跨轮复用的单目标桌面授权记录（仅限常规 background 模式，不含 drive / 高风险动作）。 */
export interface DesktopSessionGrant {
  windowBindingId: string;
  /** 宿主分配并维护的稳定任务标识，跨轮复用同一授权基线时保持不变。 */
  taskId: string;
  sessionId: string;
  identity: DesktopWindowIdentity;
  capabilities: DesktopCapability[];
  mode: DesktopMode;
  /** 冻结本次跨轮授权的实际确认级别；从 full 收紧回 standard/workspace 时立即失效。 */
  actionGrant: DesktopActionGrantLevel;
  /** 冻结本次跨轮授权的任务目标与允许动作范围。 */
  taskScope: DesktopTaskScope;
  driverGeneration: number;
  grantedAt: string;
  expiresAt: string;
}

export function newBindingId(): string {
  return randomBytes(12).toString('hex');
}

/** 宿主生成稳定任务标识，避免把模型每次生成的描述文本当成任务身份。 */
export function newTaskId(): string {
  return randomBytes(8).toString('hex');
}

export function grantExpired(expiresAt: string, now = Date.now()): boolean {
  return Date.parse(expiresAt) <= now;
}

export function bindingExpired(binding: DesktopBinding, now = Date.now()): boolean {
  return grantExpired(binding.expiresAt, now);
}

export function bindingCovers(binding: DesktopBinding, capability: DesktopCapability): boolean {
  return binding.capabilities.includes(capability);
}

/** 窗口身份一致：pid、进程启动时间、应用、原生窗口标识与代次全部相同。 */
export function sameWindow(left: DesktopWindowIdentity, right: DesktopWindowIdentity): boolean {
  return left.pid === right.pid && left.appId === right.appId && left.nativeWindowId === right.nativeWindowId &&
    left.windowEpoch === right.windowEpoch && left.processStartTime === right.processStartTime;
}

/** 授权有效期：同一轮次内复用，到期后必须重新确认。 */
export function grantExpiry(now = Date.now()): string {
  return new Date(now + COMPUTER_USE_LIMITS.grantTtlMs).toISOString();
}

/** 会话级目标窗口授权有效期（仅用于当前会话同一窗口的常规观察、读取与可逆操作）。 */
export function sessionGrantExpiry(now = Date.now()): string {
  return new Date(now + COMPUTER_USE_LIMITS.sessionGrantTtlMs).toISOString();
}

const capabilityOrder: readonly DesktopCapability[] = ['read', 'act', 'paginate', 'vision', 'coordinate'];

/** 归一化能力集合的键，用来判断申请的范围是否超出已有授权。 */
export function scopeKey(capabilities: readonly DesktopCapability[], mode: DesktopMode): string {
  return mode + ':' + [...new Set(capabilities)].sort((a, b) => capabilityOrder.indexOf(a) - capabilityOrder.indexOf(b)).join(',');
}

export function sameScopeCapabilities(requested: readonly DesktopCapability[], granted: readonly DesktopCapability[]): boolean {
  return requested.every(capability => granted.includes(capability));
}

export function taskScopeCoversActions(
  scope: DesktopTaskScope,
  requested?: readonly DesktopTaskActionCategory[],
): boolean {
  return !requested || requested.every(action => scope.allowedActions.includes(action));
}
