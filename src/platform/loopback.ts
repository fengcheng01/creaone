import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

// 自动端口可能落在 Fetch 禁止的范围，例如自定义动态端口范围的 Windows。
// https://fetch.spec.whatwg.org/#port-blocking
const blockedPorts = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000,
  6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);

export function isLoopbackHostHeader(host: string | undefined, port: number): boolean {
  if (!host || !Number.isInteger(port) || port <= 0) return false;
  const normalized = host.trim().toLowerCase();
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}` || normalized === `[::1]:${port}`;
}

/** 判断主机名是否为本机回环或未指定地址（含 IPv4 映射 IPv6 形式），防止 SSRF 或转发回环绕过。 */
export function isLoopbackOrUnspecifiedHost(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/\.$/u, '').replace(/^\[|\]$/gu, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '0.0.0.0' || host === '::' || host === '::1') return true;
  if (/^127(?:\.\d{1,3}){3}$/u.test(host)) return true;
  if (/^::ffff:127(?:\.\d{1,3}){3}$/u.test(host)) return true;
  if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/u.test(host)) return true;
  if (host === '::ffff:0.0.0.0' || host === '::ffff:0:0') return true;
  return false;
}

export async function listenLoopback(server: Server, port = 0): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt++) {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    const assigned = (server.address() as AddressInfo).port;
    if (port !== 0 || (assigned >= 1024 && !blockedPorts.has(assigned))) return;

    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }
  throw new Error('未能分配可通过 HTTP 访问的本地端口');
}
