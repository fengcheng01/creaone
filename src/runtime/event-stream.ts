import type { ServerResponse } from 'node:http';
import type { Publish } from '../shared/contract.ts';

type Frame = { id: number; turnId?: string; text: string; bytes: number };
const maxBufferedBytes = 2 * 1024 * 1024;
const maxReplayBytes = 8 * 1024 * 1024;
const maxReplayFrames = 512;

export class EventStreams {
  private nextId = 0;
  private recentBytes = 0;
  private readonly listeners = new Map<string, Set<ServerResponse>>();
  private readonly recent: { sessionId: string; frame: Frame }[] = [];

  readonly publish: Publish = (type, data, replayTurnId) => {
    if (!('sessionId' in data)) return;
    const id = ++this.nextId;
    const text = 'id: ' + id + '\nevent: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n';
    const bytes = Buffer.byteLength(text);
    this.recent.push({ sessionId: data.sessionId, frame: { id, text, bytes, turnId: 'turnId' in data ? data.turnId : replayTurnId } });
    this.recentBytes += bytes;
    while (this.recentBytes > maxReplayBytes || this.recent.length > maxReplayFrames) {
      this.recentBytes -= this.recent.shift()!.frame.bytes;
    }
    for (const res of this.listeners.get(data.sessionId) ?? []) this.write(res, text);
  };

  connect(sessionId: string, res: ServerResponse, after?: string, activeTurnId?: string) {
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
    const sendHeartbeat = () => this.write(res, 'event: heartbeat\ndata: ' + JSON.stringify({ ts: Date.now() }) + '\n\n');
    const timer = setInterval(sendHeartbeat, 15_000);
    res.once('close', detach);
    const last = after && /^\d+$/u.test(after) ? Number(after) : undefined;
    for (const { sessionId: owner, frame } of this.recent) {
      if (owner !== sessionId) continue;
      if (last !== undefined ? frame.id > last : activeTurnId && frame.turnId === activeTurnId) this.write(res, frame.text);
    }
    sendHeartbeat();
  }

  forget(sessionId: string) {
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
  }

  private write(res: ServerResponse, text: string) {
    if (res.destroyed || res.writableEnded) return;
    if (res.writableLength > maxBufferedBytes) res.destroy();
    else res.write(text);
  }
}
