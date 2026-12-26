import { createHash, randomUUID } from 'node:crypto';
import {
  COMPUTER_USE_LIMITS,
  type DesktopBox, type DesktopFrameHandle,
} from '../../../common/computer-use.ts';
import { desktopError } from './errors.ts';

/** 截图帧的受限内存记录：不落盘、不进入会话历史或日志。 */
export interface StoredFrame {
  handle: DesktopFrameHandle;
  bytes: Buffer;
  sessionId: string;
  turnId: string;
  windowBindingId: string;
  grantEpoch: number;
  driverGeneration: number;
  roi: DesktopBox;
  /** 截图像素与窗口逻辑坐标的缩放（Retina / DPI）。 */
  scale: number;
  createdAt: number;
  /** 画面内容摘要，用于去重；不包含画面内容本身。 */
  hash: string;
}

export interface FrameOwner {
  sessionId: string;
  turnId: string;
  windowBindingId: string;
  grantEpoch: number;
  driverGeneration: number;
}

const totalBytesLimit = 32 * 1024 * 1024;

/**
 * 截图句柄登记处。句柄绑定会话、轮次、窗口绑定、授权代次与驱动代次，
 * 短期有效；轮次结束、目标变化、撤权或切换代次后立即销毁。
 */
export class DesktopFrameStore {
  private readonly frames = new Map<string, StoredFrame>();
  private readonly rings = new Map<string, string[]>();

  put(input: {
    bytes: Buffer; mimeType: string; width: number; height: number; scale: number; roi: DesktopBox;
    owner: FrameOwner; frameRevision: number;
  }): StoredFrame {
    this.sweep();
    const hash = createHash('sha256').update(input.bytes).digest('hex');
    const ring = this.rings.get(input.owner.windowBindingId) ?? [];
    // 画面没有变化时复用已有句柄，不重复占用内存。
    const same = ring.map(id => this.frames.get(id)).find(frame => frame && frame.hash === hash);
    if (same && same.grantEpoch === input.owner.grantEpoch && same.driverGeneration === input.owner.driverGeneration) {
      same.handle.frameRevision = input.frameRevision;
      return same;
    }
    while (ring.length >= COMPUTER_USE_LIMITS.frame.ringSize) {
      const evicted = ring.shift()!;
      this.frames.delete(evicted);
    }
    const screenshotId = randomUUID();
    const now = Date.now();
    const frame: StoredFrame = {
      handle: {
        screenshotId, width: input.width, height: input.height, mimeType: input.mimeType,
        frameRevision: input.frameRevision,
        capturedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + COMPUTER_USE_LIMITS.frame.ttlMs).toISOString(),
        bytes: input.bytes.length,
      },
      bytes: input.bytes,
      sessionId: input.owner.sessionId,
      turnId: input.owner.turnId,
      windowBindingId: input.owner.windowBindingId,
      grantEpoch: input.owner.grantEpoch,
      driverGeneration: input.owner.driverGeneration,
      roi: input.roi,
      scale: input.scale,
      createdAt: now,
      hash,
    };
    this.frames.set(screenshotId, frame);
    ring.push(screenshotId);
    this.rings.set(input.owner.windowBindingId, ring);
    this.enforceTotal();
    return frame;
  }

  /** 取回有效帧：过期、跨轮次、跨窗口、跨授权代次或跨驱动代次都不能复用。 */
  get(screenshotId: string, owner: FrameOwner): StoredFrame {
    this.sweep();
    const frame = this.frames.get(screenshotId);
    if (!frame) throw desktopError('frame_expired');
    if (frame.sessionId !== owner.sessionId || frame.turnId !== owner.turnId ||
        frame.windowBindingId !== owner.windowBindingId || frame.grantEpoch !== owner.grantEpoch ||
        frame.driverGeneration !== owner.driverGeneration) {
      throw desktopError('frame_expired');
    }
    return frame;
  }

  private enforceTotal(): void {
    let total = 0;
    for (const frame of this.frames.values()) total += frame.bytes.length;
    if (total <= totalBytesLimit) return;
    const oldest = [...this.frames.values()].sort((left, right) => left.createdAt - right.createdAt);
    for (const frame of oldest) {
      if (total <= totalBytesLimit) break;
      this.remove(frame.handle.screenshotId);
      total -= frame.bytes.length;
    }
  }

  private remove(screenshotId: string): void {
    const frame = this.frames.get(screenshotId);
    this.frames.delete(screenshotId);
    if (!frame) return;
    const ring = this.rings.get(frame.windowBindingId);
    if (!ring) return;
    const next = ring.filter(id => id !== screenshotId);
    if (next.length) this.rings.set(frame.windowBindingId, next);
    else this.rings.delete(frame.windowBindingId);
  }

  /** 离开视觉期、目标变化、取消或撤权时立即释放对应帧。 */
  releaseBinding(windowBindingId: string): void {
    for (const id of this.rings.get(windowBindingId) ?? []) this.frames.delete(id);
    this.rings.delete(windowBindingId);
  }

  releaseSession(sessionId: string): void {
    for (const [id, frame] of this.frames) if (frame.sessionId === sessionId) this.remove(id);
  }

  sweep(): void {
    const now = Date.now();
    for (const [id, frame] of this.frames) {
      if (now - frame.createdAt > COMPUTER_USE_LIMITS.frame.ttlMs) this.remove(id);
    }
  }

  get size(): number {
    return this.frames.size;
  }

  clear(): void {
    this.frames.clear();
    this.rings.clear();
  }
}
