import type { DesktopMode } from '../../../common/computer-use.ts';

/** 当前持有全局桌面操作租约的轮次。 */
export interface DesktopLeaseHolder {
  sessionId: string;
  turnId: string;
  windowBindingId: string;
  appName: string;
  title: string;
  mode: DesktopMode;
  acquiredAt: string;
}

/**
 * 停机屏障的四个阶段：
 * - idle：没有租约；
 * - active：持有者可以派发；
 * - stopping：已冻结派发，等待 helper 确认没有在途输入；
 * - quarantined：无法确认停机（卡死、崩溃、被终止），租约不释放，直到用户确认。
 */
export type DesktopLeasePhase = 'idle' | 'active' | 'stopping' | 'quarantined';

/**
 * 一台桌面只允许一个真实操作租约，包括只读观察与后台语义修改。
 * 这是纯状态机：异步的 helper 确认由 DesktopControlManager 编排，这里只保证状态转换本身正确。
 */
export class DesktopSessionLock {
  private holder: DesktopLeaseHolder | null = null;
  private origin: DesktopLeaseHolder | null = null;
  private phase: DesktopLeasePhase = 'idle';
  private inFlight = 0;

  get current(): DesktopLeaseHolder | null {
    return this.phase === 'active' ? this.holder : null;
  }

  get phaseState(): DesktopLeasePhase {
    return this.phase;
  }

  get quarantined(): boolean {
    return this.phase === 'quarantined';
  }

  /** 停机或隔离期间不派发任何动作。 */
  get frozen(): boolean {
    return this.phase === 'stopping' || this.phase === 'quarantined';
  }

  get inFlightCount(): number {
    return this.inFlight;
  }

  /** 当前归属者，不论是 active、stopping 还是 quarantined。 */
  owner(): DesktopLeaseHolder | null {
    return this.phase === 'quarantined' ? this.origin ?? this.holder : this.holder;
  }

  /** 隔离前的持有者；界面据此说明是谁的操作状态未确认。 */
  get quarantineOrigin(): DesktopLeaseHolder | null {
    return this.phase === 'quarantined' ? this.origin ?? this.holder : null;
  }

  /** 其他会话或轮次占着租约时的持有者。 */
  occupiedBy(sessionId: string, turnId: string): DesktopLeaseHolder | null {
    const holder = this.phase === 'quarantined' ? this.origin ?? this.holder : this.holder;
    if (!holder || (holder.sessionId === sessionId && holder.turnId === turnId)) return null;
    return holder;
  }

  /**
   * 领取全局租约。同一轮次重复领取返回原租约；停机中、隔离中或被其他轮次持有时返回 null。
   */
  acquire(candidate: Omit<DesktopLeaseHolder, 'acquiredAt'>): DesktopLeaseHolder | null {
    if (this.phase === 'idle') {
      this.holder = { ...candidate, acquiredAt: new Date().toISOString() };
      this.phase = 'active';
      return this.holder;
    }
    if (this.phase !== 'active') return null;
    return this.holder!.sessionId === candidate.sessionId && this.holder!.turnId === candidate.turnId ? this.holder : null;
  }

  /** 该轮次是否仍是租约的归属者（含停机与隔离阶段）。 */
  ownedBy(sessionId: string, turnId: string): boolean {
    const holder = this.phase === 'quarantined' ? this.origin ?? this.holder : this.holder;
    return Boolean(holder && holder.sessionId === sessionId && holder.turnId === turnId);
  }

  /** 冻结派发并进入停机屏障；返回 true 表示调用方必须完成 helper 确认后才能释放。 */
  beginStop(): boolean {
    if (!this.holder || this.phase !== 'active') return false;
    this.phase = 'stopping';
    return true;
  }

  /** helper 明确确认没有在途输入且不再发送动作：释放租约。 */
  confirmStop(): DesktopLeaseHolder | null {
    if (this.phase !== 'stopping') return null;
    const released = this.holder;
    this.holder = null;
    this.phase = 'idle';
    this.inFlight = 0;
    return released;
  }

  /** 无法确认停机：保持占用并进入隔离，不伪造成功回执。 */
  quarantine(): DesktopLeaseHolder | null {
    if (!this.holder) return null;
    this.origin = this.origin ?? this.holder;
    this.phase = 'quarantined';
    return this.quarantineOrigin;
  }

  /** 用户明确确认桌面状态后解除隔离；之后仍需要重新授权才能操作。 */
  acknowledge(): DesktopLeaseHolder | null {
    if (this.phase !== 'quarantined') return null;
    const origin = this.quarantineOrigin;
    this.holder = null;
    this.origin = null;
    this.phase = 'idle';
    this.inFlight = 0;
    return origin;
  }

  enterFlight(): void {
    this.inFlight += 1;
  }

  leaveFlight(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
  }
}
