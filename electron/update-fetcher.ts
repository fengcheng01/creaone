/**
 * 桌面宿主的更新源取数实现。
 *
 * 内置 fetch 不读取系统代理设置，团队内网/代理环境下会直连失败，
 * 导致「检查更新失败」。这里改走 Chromium 网络栈（自动遵循系统代理与证书），
 * 并自行跟随重定向，保证每一跳都经过 http/https 与凭证校验。
 */
import { net } from 'electron';
import type { UpdateFetcher, UpdateManifestResponse } from '../src/runtime/updater.ts';

/** 允许跟随的最大重定向跳数。 */
const maxRedirects = 5;

/** 更新清单允许的最大字节数，与运行时校验保持一致。 */
const maxBodyBytes = 1024 * 1024;

/** 校验重定向目标：仅允许 http/https 且不得携带凭证。 */
function safeRedirectTarget(raw: unknown): URL | null {
  try {
    const target = new URL(String(raw));
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;
    if (target.username || target.password) return null;
    return target;
  } catch {
    return null;
  }
}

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
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });

    request.on('redirect', (_status, _method, redirectUrl) => {
      hops += 1;
      const target = safeRedirectTarget(redirectUrl);
      if (!target) {
        try { request.abort(); } catch { /* 忽略。 */ }
        finish(new Error('更新源重定向地址无效'));
        return;
      }
      if (hops > maxRedirects) {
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
