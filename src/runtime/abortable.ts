export function abortReasonOf(signal: AbortSignal) {
  return signal.reason ?? new DOMException('已取消', 'AbortError');
}

/** 让任意等待与取消信号竞争；迟到的成功或拒绝都会被安全吸收，不产生未处理拒绝。 */
export function awaitWithAbort<T>(promise: PromiseLike<T>, signal: AbortSignal): Promise<T> {
  const observed = Promise.resolve(promise);
  if (signal.aborted) {
    void observed.catch(() => {});
    return Promise.reject(abortReasonOf(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(abortReasonOf(signal));
    };
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
    observed.then(
      value => { cleanup(); resolve(value); },
      error => { cleanup(); reject(error); },
    );
  });
}

/** 异步可迭代流的取消感知包装：取消时立即退出等待，且不等待底层挂起的 next()/return()。 */
export async function* abortableStream<T>(iterable: AsyncIterable<T>, signal: AbortSignal): AsyncGenerator<T> {
  const iterator = iterable[Symbol.asyncIterator]();
  try {
    while (true) {
      const next = await awaitWithAbort(iterator.next(), signal);
      if (next.done) return;
      yield next.value;
    }
  } finally {
    try {
      const closing = iterator.return?.();
      if (closing && typeof (closing as Promise<unknown>).catch === 'function') {
        (closing as Promise<unknown>).catch(() => {});
      }
    } catch {
      // 取消路径上的底层清理失败不得覆盖原始取消原因。
    }
  }
}
