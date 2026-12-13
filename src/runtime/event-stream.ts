import type { ServerResponse } from 'node:http';
import type { Publish, StreamEvents } from '../shared/contract.ts';
import { compactPayload } from '../storage/artifact-view.ts';

type Frame = { id: number; turnId?: string; text: string; compactText?: string; bytes: number };
const maxBufferedBytes = 2 * 1024 * 1024;
const maxReplayBytes = 8 * 1024 * 1024;
const maxReplayFrames = 512;

export class EventStreams {
  private readonly compactListeners = new WeakSet<ServerResponse>();
  private nextId = 0;
  private recentBytes = 0;
  private readonly listeners = new Map<string, Set<ServerResponse>>();
  private readonly droppedThrough = new Map<string, number>();
  private readonly recent: { sessionId: string; frame: Frame }[] = [];

  readonly publish: Publish = (type, data, replayTurnId, eventId) => {
    if (!('sessionId' in data)) return;
    const id = ++this.nextId;
    const prefix = 'id: ' + id + '\nevent: ' + type + '\ndata: ';
    const json = JSON.stringify(data);
    const text = prefix + json + '\n\n';
    const summary = compactPayload(type, data as Record<string, unknown>, eventId ?? ('eventId' in data ? data.eventId : undefined), json.length);
    const compactText = summary === data ? undefined : prefix + JSON.stringify(summary) + '\n\n';
    const bytes = Buffer.byteLength(text) + (compactText ? Buffer.byteLength(compactText) : 0);
    this.recent.push({ sessionId: data.sessionId, frame: { id, text, compactText, bytes, turnId: 'turnId' in data ? data.turnId : replayTurnId } });
    this.recentBytes += bytes;
    while (this.recentBytes > maxReplayBytes || this.recent.length > maxReplayFrames) {
      const { sessionId, frame } = this.recent.shift()!;
      this.recentBytes -= frame.bytes;
      this.droppedThrough.set(sessionId, frame.id);
    }
    for (const res of this.listeners.get(data.sessionId) ?? []) this.write(res, this.compactListeners.has(res) ? compactText ?? text : text);
  };

  connect(sessionId: string, res: ServerResponse, after?: string, activeTurnId?: string, compact = false) {
    if (compact) this.compactListeners.add(res);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    const list = this.listeners.get(sessionId) ?? new Set<ServerResponse>();
    this.listeners.set(sessionId, list);
    list.add(res);
    const detach = () => {
      clearInterval(timer);
      list.delete(res);
      if (!list.size && this.listeners.get(sessionId) === list) this.listeners.delete(sessionId);
    };
    const sendHeartbeat = (cursor?: number | '', replayGap = false) => {
      const data: StreamEvents['heartbeat'] = { ts: Date.now(), ...(replayGap && { replayGap }) };
      const id = cursor === undefined ? '' : 'id: ' + cursor + '\n';
      this.write(res, id + 'event: heartbeat\ndata: ' + JSON.stringify(data) + '\n\n');
    };
    const timer = setInterval(() => sendHeartbeat(), 15_000);
    res.once('close', detach);
    const cursor = after && /^\d+$/u.test(after) ? Number(after) : undefined;
    const restarted = cursor !== undefined && cursor > this.nextId;
    const last = restarted ? undefined : cursor;
    if (restarted || (last !== undefined && last < (this.droppedThrough.get(sessionId) ?? 0))) {
      // 空 id 清除浏览器缓存的游标，允许重放新的运行时或缓冲区中剩余的事件。
      sendHeartbeat('', true);
    }
    for (const { sessionId: owner, frame } of this.recent) {
      if (owner !== sessionId) continue;
      if (last !== undefined ? frame.id > last : activeTurnId && frame.turnId === activeTurnId) this.write(res, compact ? frame.compactText ?? frame.text : frame.text);
    }
    // 即使还没有会话事件，也建立续传游标以涵盖首次断线期间开始又结束的回合。
    sendHeartbeat(this.nextId);
  }

  forget(sessionId: string) {
    this.droppedThrough.delete(sessionId);
    const sockets = this.listeners.get(sessionId);
    this.listeners.delete(sessionId);
    for (const res of sockets ?? []) res.end();
    for (let i = this.recent.length - 1; i >= 0; i--) {
      if (this.recent[i].sessionId === sessionId) this.recentBytes -= this.recent.splice(i, 1)[0].frame.bytes;
    }
  }

  close() {
    for (const id of this.listeners.keys()) this.forget(id);
    this.recent.length = 0;
    this.recentBytes = 0;
    this.droppedThrough.clear();
  }

  private write(res: ServerResponse, text: string) {
    if (res.destroyed || res.writableEnded) return;
    if (res.writableLength > maxBufferedBytes) res.destroy();
    else res.write(text);
  }
}
