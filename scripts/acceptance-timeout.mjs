import { setTimeout as delay } from 'node:timers/promises';

function timeoutError(description) {
  return new Error(`${description}超时`);
}

function abortReason(signal, description) {
  return signal.reason instanceof Error ? signal.reason : timeoutError(description);
}

export function createDeadline(timeoutMs, description = '验收') {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error(`${description}期限必须为正数毫秒`);
  return Date.now() + Math.floor(timeoutMs);
}

export function remainingTime(deadline, description = '验收') {
  const remaining = Math.floor(deadline - Date.now());
  if (remaining <= 0) throw timeoutError(description);
  return remaining;
}

function boundedSignal(timeoutMs, description, parent) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(timeoutError(description)), Math.max(1, timeoutMs));
  const forward = () => controller.abort(abortReason(parent, description));
  if (parent?.aborted) forward();
  else parent?.addEventListener('abort', forward, { once: true });
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      parent?.removeEventListener('abort', forward);
    },
  };
}

export function withAbort(promise, signal, description = '验收请求') {
  const work = Promise.resolve(promise);
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.reject(abortReason(signal, description));
  }
  return new Promise((resolve, reject) => {
    const finish = handler => value => {
      signal.removeEventListener('abort', onAbort);
      handler(value);
    };
    const onAbort = () => finish(reject)(abortReason(signal, description));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(finish(resolve), finish(reject));
  });
}

export async function waitFor(description, probe, timeoutMs = 30_000) {
  const deadline = createDeadline(timeoutMs, `等待${description}`);
  let lastError;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const control = boundedSignal(remaining, `等待${description}`);
    try {
      const value = await withAbort(
        Promise.resolve().then(() => probe({ signal: control.signal, deadline })),
        control.signal,
        `等待${description}`,
      );
      if (value) return value;
    } catch (error) {
      lastError = error;
      if (control.signal.aborted) break;
    } finally {
      control.dispose();
    }
    const pause = Math.min(100, deadline - Date.now());
    if (pause <= 0) break;
    await delay(pause);
  }
  throw new Error(`等待${description}超时${lastError ? `：${lastError.message}` : ''}`);
}

export async function completesWithin(promise, timeoutMs) {
  const control = boundedSignal(timeoutMs, '等待操作完成');
  try {
    await withAbort(promise, control.signal, '等待操作完成');
    return true;
  } catch (error) {
    if (control.signal.aborted) return false;
    throw error;
  } finally {
    control.dispose();
  }
}

export class CdpClient {
  constructor(url, {
    handshakeTimeoutMs = 15_000,
    callTimeoutMs = 15_000,
    WebSocketImpl = globalThis.WebSocket,
  } = {}) {
    if (typeof WebSocketImpl !== 'function') throw new Error('当前 Node.js 不支持 WebSocket');
    this.callTimeoutMs = callTimeoutMs;
    this.nextId = 1;
    this.pending = new Map();
    this.socket = new WebSocketImpl(url);
    this.ready = new Promise((resolveReady, rejectReady) => {
      let settled = false;
      const finish = callback => value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.socket.removeEventListener('open', onOpen);
        this.socket.removeEventListener('error', onError);
        this.socket.removeEventListener('close', onClose);
        callback(value);
      };
      const onOpen = finish(resolveReady);
      const onError = () => finish(rejectReady)(new Error('CDP WebSocket 连接失败'));
      const onClose = () => finish(rejectReady)(new Error('CDP WebSocket 握手前已关闭'));
      const timer = setTimeout(() => {
        finish(rejectReady)(new Error(`CDP WebSocket 握手超时（${handshakeTimeoutMs}ms）`));
        try { this.socket.close(); } catch { /* 尚未建立连接时关闭可能抛错。 */ }
      }, handshakeTimeoutMs);
      this.socket.addEventListener('open', onOpen, { once: true });
      this.socket.addEventListener('error', onError, { once: true });
      this.socket.addEventListener('close', onClose, { once: true });
    });
    this.socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data));
      if (!message.id) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    });
    this.socket.addEventListener('close', () => {
      for (const pending of this.pending.values()) pending.reject(new Error('调试连接已关闭'));
      this.pending.clear();
    });
  }

  async call(method, params = {}, { signal: parentSignal, timeoutMs = this.callTimeoutMs } = {}) {
    const description = `CDP ${method}`;
    const control = boundedSignal(timeoutMs, description, parentSignal);
    try {
      await withAbort(this.ready, control.signal, description);
      const id = this.nextId++;
      return await new Promise((resolveCall, rejectCall) => {
        let settled = false;
        const finish = handler => value => {
          if (settled) return;
          settled = true;
          this.pending.delete(id);
          control.signal.removeEventListener('abort', onAbort);
          handler(value);
        };
        const onAbort = () => finish(rejectCall)(abortReason(control.signal, description));
        if (control.signal.aborted) {
          onAbort();
          return;
        }
        this.pending.set(id, {
          resolve: finish(resolveCall),
          reject: finish(rejectCall),
        });
        control.signal.addEventListener('abort', onAbort, { once: true });
        try {
          this.socket.send(JSON.stringify({ id, method, params }));
        } catch (error) {
          finish(rejectCall)(error);
        }
      });
    } finally {
      control.dispose();
    }
  }

  async evaluate(expression, options = {}) {
    const result = await this.call('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
    }, options);
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result?.value;
  }

  close() {
    try { this.socket.close(); } catch { /* 调试连接可能尚未建立或已经关闭。 */ }
  }
}
