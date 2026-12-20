import childProcess from 'node:child_process';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { compactArgs, describeTool, displayUrl } from './packaging-stages.mjs';

const marker = Symbol.for('creaone.packaging.instrumentation');
if (!globalThis[marker]) {
  globalThis[marker] = true;
  const startedAt = performance.now();
  const originalFetch = globalThis.fetch;
  const originalSpawn = childProcess.spawn;
  const originalExecFile = childProcess.execFile;

  function emit(stage, event, fields = {}) {
    const elapsed = ((performance.now() - startedAt) / 1000).toFixed(3);
    const details = Object.entries(fields)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(' ');
    process.stderr.write(`[creaone-pack +${elapsed}s] stage=${stage} event=${event}${details ? ' ' + details : ''}\n`);
  }

  function timeoutFor(stage) {
    const specific = {
      extract: 'CREAONE_EXTRACT_TIMEOUT_MS',
      compress: 'CREAONE_COMPRESS_TIMEOUT_MS',
      makensis: 'CREAONE_MAKENSIS_TIMEOUT_MS',
    }[stage];
    const configured = Number((specific && process.env[specific]) ||
      process.env.CREAONE_PACKAGING_CHILD_TIMEOUT_MS || 15 * 60 * 1000);
    return Number.isFinite(configured) && configured > 0 ? configured : 15 * 60 * 1000;
  }

  function terminateTree(child) {
    if (!child.pid) return;
    if (process.platform === 'win32') {
      try {
        const killer = originalSpawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'],
          { stdio: 'ignore', windowsHide: true });
        killer.unref();
        return;
      } catch { /* Fall through to the direct child kill. */ }
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL');
        return;
      } catch { /* 若未启用独立进程组，则回退直接终止子进程。 */ }
    }
    try { child.kill('SIGKILL'); } catch { /* The process may already have exited. */ }
  }

  function observeChild(child, tool, timeoutMs, started) {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      emit(tool.stage, 'timeout', { pid: child.pid, timeoutMs, executable: tool.executable });
      terminateTree(child);
    }, timeoutMs);
    timer.unref?.();
    child.once('error', error => {
      clearTimeout(timer);
      emit(tool.stage, 'error', { pid: child.pid, code: error.code, message: error.message });
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      emit(tool.stage, timedOut ? 'timed_out' : 'exit', {
        pid: child.pid, code, signal, durationMs: Math.round(performance.now() - started),
      });
    });
  }

  function wrappedSpawn(file, args, options) {
    const tool = describeTool(file, args);
    if (!tool) return originalSpawn.call(this, file, args, options);
    const started = performance.now();
    emit(tool.stage, 'start', { executable: tool.executable, args: compactArgs(tool.args),
      cwd: options?.cwd ?? process.cwd() });
    const child = originalSpawn.call(this, file, args, options);
    observeChild(child, tool, timeoutFor(tool.stage), started);
    return child;
  }

  function wrappedExecFile(file, args, options, callback) {
    let actualArgs = args;
    let actualOptions = options;
    let actualCallback = callback;
    if (typeof args === 'function') {
      actualCallback = args;
      actualArgs = [];
      actualOptions = undefined;
    } else if (typeof options === 'function') {
      actualCallback = options;
      actualOptions = undefined;
    }
    const tool = describeTool(file, actualArgs);
    if (!tool) return originalExecFile.call(this, file, actualArgs, actualOptions, actualCallback);
    const started = performance.now();
    emit(tool.stage, 'start', { executable: tool.executable, args: compactArgs(tool.args),
      cwd: actualOptions?.cwd ?? process.cwd() });
    const child = originalExecFile.call(this, file, actualArgs, actualOptions, actualCallback);
    observeChild(child, tool, timeoutFor(tool.stage), started);
    return child;
  }

  childProcess.spawn = wrappedSpawn;
  childProcess.execFile = wrappedExecFile;

  function patchBuilderGot() {
    try {
      const requireFromHere = createRequire(import.meta.url);
      const appBuilderPackage = requireFromHere.resolve('app-builder-lib/package.json');
      const requireFromBuilder = createRequire(appBuilderPackage);
      const gotModule = requireFromBuilder(requireFromBuilder.resolve('got'));
      const got = gotModule.default ?? gotModule;
      if (typeof got.stream !== 'function' || got.stream[marker]) return;
      const originalStream = got.stream;
      function instrumentedGotStream(url, options) {
        const shownUrl = displayUrl(url);
        const timeoutMs = downloadTimeout(options);
        const started = performance.now();
        let finalResponse = false;
        let responseReceived = false;
        let total = null;
        let transferred = 0;
        let lastBucket = -1;
        let lastProgressAt = performance.now();
        let timedOut = false;
        let timer;
        emit('download', 'start', { url: shownUrl, timeoutMs, transport: 'got' });
        const stream = originalStream.call(this, url, options);
        const arm = () => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            timedOut = true;
            const error = new Error(`下载在 ${timeoutMs}ms 内没有数据：${shownUrl}`);
            error.name = 'TimeoutError';
            stream.destroy(error);
          }, timeoutMs);
          timer.unref?.();
        };
        arm();
        stream.on('response', response => {
          arm();
          if (response.statusCode >= 300 && response.statusCode < 400) return;
          finalResponse = true;
          responseReceived = true;
          total = Number(response.headers['content-length']) || null;
          emit('download', 'headers', {
            url: shownUrl, status: response.statusCode, total,
            contentType: response.headers['content-type'], transport: 'got',
          });
        });
        stream.on('downloadProgress', progress => {
          arm();
          if (!finalResponse) return;
          transferred = Number(progress.transferred) || 0;
          const bucket = total ? Math.floor(transferred / total * 4) : -1;
          if (bucket > lastBucket || performance.now() - lastProgressAt >= 5000) {
            lastBucket = bucket;
            lastProgressAt = performance.now();
            emit('download', 'progress', { url: shownUrl, bytes: transferred, total, transport: 'got' });
          }
        });
        stream.once('end', () => {
          clearTimeout(timer);
          emit('download', 'complete', {
            url: shownUrl, bytes: transferred, total, responseReceived, transport: 'got',
            durationMs: Math.round(performance.now() - started),
          });
        });
        stream.once('error', error => {
          clearTimeout(timer);
          emit('download', timedOut ? 'timeout' : 'error', {
            url: shownUrl, bytes: transferred, total, responseReceived, transport: 'got',
            durationMs: Math.round(performance.now() - started), code: error?.code, message: error?.message,
          });
        });
        stream.once('close', () => clearTimeout(timer));
        return stream;
      }
      instrumentedGotStream[marker] = true;
      got.stream = instrumentedGotStream;
    } catch { /* Other downloader implementations remain subject to their own timeout. */ }
  }

  function downloadTimeout(init) {
    const requested = init?.timeout && typeof init.timeout === 'object' ? init.timeout.request : undefined;
    const configured = Number(process.env.CREAONE_DOWNLOAD_TIMEOUT_MS || requested || 10 * 60 * 1000);
    return Number.isFinite(configured) && configured > 0 ? configured : 10 * 60 * 1000;
  }

  patchBuilderGot();

  globalThis.fetch = async function instrumentedFetch(input, init) {
    const isBuilderDownload = init?.timeout != null && typeof init.timeout === 'object';
    if (!isBuilderDownload) return originalFetch.call(this, input, init);
    const url = displayUrl(input instanceof Request ? input.url : input);
    const timeoutMs = downloadTimeout(init);
    const abortController = new AbortController();
    const parentSignal = input instanceof Request ? input.signal : init?.signal;
    let timedOut = false;
    let timer;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        abortController.abort(new Error(`下载在 ${timeoutMs}ms 内没有数据：${url}`));
      }, timeoutMs);
      timer.unref?.();
    };
    const onParentAbort = () => abortController.abort(parentSignal.reason);
    const removeParentAbort = () => parentSignal?.removeEventListener?.('abort', onParentAbort);
    if (parentSignal?.aborted) onParentAbort();
    else parentSignal?.addEventListener('abort', onParentAbort, { once: true });
    arm();
    const started = performance.now();
    emit('download', 'start', { url, timeoutMs });
    const { timeout: _ignoredTimeout, ...fetchInit } = init;
    try {
      const response = await originalFetch.call(this, input, { ...fetchInit, signal: abortController.signal });
      const total = Number(response.headers.get('content-length')) || null;
      emit('download', 'headers', {
        url, status: response.status, total, contentType: response.headers.get('content-type') ?? undefined,
      });
      if (!response.body) {
        clearTimeout(timer);
        removeParentAbort();
        emit('download', 'complete', { url, bytes: 0, total, durationMs: Math.round(performance.now() - started) });
        return response;
      }
      const reader = response.body.getReader();
      let transferred = 0;
      let lastBucket = -1;
      let lastProgressAt = performance.now();
      const stream = new ReadableStream({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              clearTimeout(timer);
              removeParentAbort();
              emit('download', 'complete', {
                url, bytes: transferred, total, durationMs: Math.round(performance.now() - started),
              });
              controller.close();
              return;
            }
            arm();
            transferred += value.byteLength;
            const bucket = total ? Math.floor(transferred / total * 4) : -1;
            if (bucket > lastBucket || performance.now() - lastProgressAt >= 5000) {
              lastBucket = bucket;
              lastProgressAt = performance.now();
              emit('download', 'progress', { url, bytes: transferred, total });
            }
            controller.enqueue(value);
          } catch (error) {
            clearTimeout(timer);
            removeParentAbort();
            emit('download', timedOut ? 'timeout' : 'error', {
              url, bytes: transferred, total, durationMs: Math.round(performance.now() - started),
              code: error?.code, message: error?.message,
            });
            controller.error(error);
          }
        },
        async cancel(reason) {
          clearTimeout(timer);
          removeParentAbort();
          emit('download', 'cancelled', { url, bytes: transferred, total, reason: String(reason ?? '') });
          await reader.cancel(reason);
        },
      });
      return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch (error) {
      clearTimeout(timer);
      removeParentAbort();
      emit('download', timedOut ? 'timeout' : 'error', {
        url, durationMs: Math.round(performance.now() - started), code: error?.code, message: error?.message,
      });
      throw error;
    }
  };
}
