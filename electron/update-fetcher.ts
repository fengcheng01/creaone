/**
 * 桌面宿主的更新源取数实现。
 *
 * 内置 fetch 不读取系统代理设置，团队内网/代理环境下会直连失败，
 * 导致「检查更新失败」。这里改走 Chromium 网络栈（自动遵循系统代理与证书），
 * 并自行跟随重定向，保证每一跳都经过 http/https 与凭证校验。
 */
import { net } from 'electron';
import type { UpdateFetcher, UpdateManifestResponse } from '../src/runtime/updater.ts';
import { MAX_UPDATE_REDIRECTS } from '../src/shared/update-url.ts';
import { safeRedirectTarget } from './update-url.ts';

/** 更新清单允许的最大字节数，与运行时校验保持一致。 */
const maxBodyBytes = 1024 * 1024;

/** 创建遵循系统代理的更新源取数实现，供运行时注入使用。 */
export function createUpdateFetcher(): UpdateFetcher {
  return (url, init) => new Promise<UpdateManifestResponse>((resolve, reject) => {
    const signal = init.signal;
    let settled = false;
    let current = url;
    let hops = 0;
    let request: Electron.ClientRequest;
    let onAbort: () => void = () => {};

    const finish = (error: Error | null, value?: UpdateManifestResponse) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(value!);
    };

    try {
      request = net.request({ url: current, method: 'GET', redirect: 'manual' });
    } catch (error) {
      reject(error instanceof Error ? error : new Error('更新源请求失败'));
      return;
    }

    onAbort = () => {
      try { request.abort(); } catch { /* 请求已结束时忽略。 */ }
      finish(new Error('更新源请求已取消'));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });

    request.on('redirect', (_status, _method, redirectUrl) => {
      hops += 1;
      const target = safeRedirectTarget(redirectUrl, current);
      if (!target) {
        try { request.abort(); } catch { /* 忽略。 */ }
        finish(new Error('更新源重定向地址必须使用 HTTPS'));
        return;
      }
      if (hops > MAX_UPDATE_REDIRECTS) {
        try { request.abort(); } catch { /* 忽略。 */ }
        finish(new Error('更新源重定向次数过多'));
        return;
      }
      current = target.href;
      request.followRedirect();
    });

    request.on('response', response => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBodyBytes) {
          try { request.abort(); } catch { /* 忽略。 */ }
          finish(new Error('更新清单过大'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        finish(null, {
          ok: response.statusCode >= 200 && response.statusCode < 300,
          status: response.statusCode,
          url: current,
          text: () => Promise.resolve(text),
        });
      });
      response.on('error', error => finish(error instanceof Error ? error : new Error('更新源响应中断')));
    });

    request.on('error', error => finish(error instanceof Error ? error : new Error('更新源请求失败')));
    request.setHeader('Accept', 'application/json');
    request.end();
  });
}
