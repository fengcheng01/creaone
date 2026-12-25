import type { ServerResponse } from 'node:http';
import type { Publish, StreamEvents } from '../shared/contract.ts';
import { compactPayload } from '../storage/artifact-view.ts';

type Frame = { id: number; turnId?: string; text: string; compactText?: string; bytes: number };
type SessionBucket = { frames: Frame[]; bytes: number };
const maxBufferedBytes = 2 * 1024 * 1024;
const maxSessionBytes = 2 * 1024 * 1024;
const maxSessionFrames = 128;
const maxReplayBytes = 8 * 1024 * 1024;
const maxReplayFrames = 512;

export class EventStreams {
  private readonly compactListeners = new WeakSet<ServerResponse>();
  private nextId = 0;
  private recentBytes = 0;
  private recentFrames = 0;
  private readonly listeners = new Map<string, Map<ServerResponse, () => void>>();
  private readonly droppedThrough = new Map<string, number>();
  private readonly buckets = new Map<string, SessionBucket>();

  private evictOldest(sessionId: string, bucket: SessionBucket) {
    const frame = bucket.frames.shift();
    if (!frame) return;
    bucket.bytes -= frame.bytes;
    this.recentBytes -= frame.bytes;
    this.recentFrames--;
    this.droppedThrough.set(sessionId, frame.id);
    if (!bucket.frames.length) this.buckets.delete(sessionId);
  }

  private evictGlobal() {
    while (this.recentBytes > maxReplayBytes || this.recentFrames > maxReplayFrames) {
      // 优先淘汰占用字节最大的会话桶，避免高频大帧会话挤出其余安静会话的重放缓冲。
      let victimId: string | undefined;
      let victimBucket: SessionBucket | undefined;
      for (const [id, bucket] of this.buckets) {
        if (!bucket.frames.length) continue;
        if (!victimBucket || bucket.bytes > victimBucket.bytes ||
            (bucket.bytes === victimBucket.bytes && bucket.frames.length > victimBucket.frames.length)) {
          victimId = id;
          victimBucket = bucket;
        }
      }
      if (!victimId || !victimBucket) break;
      this.evictOldest(victimId, victimBucket);
    }
  }

  readonly publish: Publish = (type, data, replayTurnId, eventId, createdAt) => {
    const payload = (type === 'turn_completed' || type === 'turn_error') && createdAt
      ? { ...data, createdAt }
      : data;
    if (!('sessionId' in payload)) return;
    const id = ++this.nextId;
    const prefix = 'id: ' + id + '\nevent: ' + type + '\ndata: ';
    const json = JSON.stringify(payload);
    const text = prefix + json + '\n\n';
    const summary = compactPayload(type, payload as Record<string, unknown>,
      eventId ?? ('eventId' in payload ? payload.eventId : undefined), json.length);
    const compactText = summary === payload ? undefined : prefix + JSON.stringify(summary) + '\n\n';
    const bytes = Buffer.byteLength(text) + (compactText ? Buffer.byteLength(compactText) : 0);
    const bucket = this.buckets.get(payload.sessionId) ?? { frames: [], bytes: 0 };
    bucket.frames.push({ id, text, compactText, bytes, turnId: 'turnId' in payload ? payload.turnId : replayTurnId });
    bucket.bytes += bytes;
    this.buckets.set(payload.sessionId, bucket);
    this.recentBytes += bytes;
    this.recentFrames++;
    while (bucket.bytes > maxSessionBytes || bucket.frames.length > maxSessionFrames) {
      this.evictOldest(payload.sessionId, bucket);
    }
    this.evictGlobal();
    for (const res of this.listeners.get(payload.sessionId)?.keys() ?? []) {
      this.write(res, this.compactListeners.has(res) ? compactText ?? text : text);
    }
  };

  /** 向所有活跃 SSE 连接广播全局轻量通知（如后台引擎复检结果变化），不写入会话重放桶。 */
  broadcastGlobal<K extends keyof StreamEvents>(type: K, data: StreamEvents[K]): void {
    const text = 'event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n';
    for (const sockets of this.listeners.values()) {
      for (const res of sockets.keys()) {
        this.write(res, text);
      }
    }
  }

  connect(sessionId: string, res: ServerResponse, after?: string, activeTurnId?: string, compact = false) {
    if (compact) this.compactListeners.add(res);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    const list = this.listeners.get(sessionId) ?? new Map<ServerResponse, () => void>();
    this.listeners.set(sessionId, list);
    let detached = false;
    const detach = () => {
      if (detached) return;
      detached = true;
      clearInterval(timer);
      res.off('close', detach);
      res.off('error', detach);
      list.delete(res);
      if (!list.size && this.listeners.get(sessionId) === list) this.listeners.delete(sessionId);
    };
    list.set(res, detach);
    const sendHeartbeat = (cursor?: number | '', replayGap = false) => {
      const data: StreamEvents['heartbeat'] = { ts: Date.now(), ...(replayGap && { replayGap }) };
      const id = cursor === undefined ? '' : 'id: ' + cursor + '\n';
      this.write(res, id + 'event: heartbeat\ndata: ' + JSON.stringify(data) + '\n\n');
    };
    const timer = setInterval(() => sendHeartbeat(), 15_000);
    timer.unref?.();
    res.once('close', detach);
    res.once('error', detach);
    const cursor = after && /^\d+$/u.test(after) ? Number(after) : undefined;
    const restarted = cursor !== undefined && cursor > this.nextId;
    const last = restarted ? undefined : cursor;
    if (restarted || (last !== undefined && last < (this.droppedThrough.get(sessionId) ?? 0))) {
      // 空 id 清除浏览器缓存的游标，允许重放新的运行时或缓冲区中剩余的事件。
      sendHeartbeat('', true);
    }
    for (const frame of this.buckets.get(sessionId)?.frames ?? []) {
      if (last !== undefined ? frame.id > last : activeTurnId && frame.turnId === activeTurnId) {
        this.write(res, compact ? frame.compactText ?? frame.text : frame.text);
      }
    }
    // 即使还没有会话事件，也建立续传游标以涵盖首次断线期间开始又结束的回合。
    sendHeartbeat(this.nextId);
  }

  forget(sessionId: string) {
    this.droppedThrough.delete(sessionId);
    const sockets = this.listeners.get(sessionId);
    this.listeners.delete(sessionId);
    for (const [res, detach] of sockets ?? []) {
      detach();
      res.end();
    }
    const bucket = this.buckets.get(sessionId);
    if (bucket) {
      this.recentBytes -= bucket.bytes;
      this.recentFrames -= bucket.frames.length;
      this.buckets.delete(sessionId);
    }
  }

  close() {
    for (const id of [...this.listeners.keys()]) this.forget(id);
    this.buckets.clear();
    this.recentBytes = 0;
    this.recentFrames = 0;
    this.droppedThrough.clear();
  }

  private write(res: ServerResponse, text: string) {
    if (res.destroyed || res.writableEnded) return;
    if (res.writableLength + Buffer.byteLength(text) > maxBufferedBytes) res.destroy();
    else res.write(text);
  }
}
