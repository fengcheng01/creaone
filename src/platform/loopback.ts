import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { isIP } from 'node:net';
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

export type HostTargetClassification = 'public' | 'loopback' | 'private' | 'metadata' | 'internal_name';

const metadataHosts = new Set([
  '169.254.169.254',
  '169.254.170.2',
  'fd00:ec2::254',
  'metadata.google.internal',
  'metadata.goog',
]);

function normalizeHost(rawHostname: string): string {
  return rawHostname.trim().toLowerCase().replace(/\.$/u, '').replace(/^\[|\]$/gu, '');
}

function ipv4Octets(host: string): number[] | undefined {
  const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/u.exec(host);
  const target = mapped ? mapped[1] : host;
  const parts = target.split('.');
  if (parts.length !== 4) return undefined;
  const octets = parts.map(part => (/^\d+$/u.test(part) ? Number(part) : -1));
  if (octets.some(n => n < 0 || n > 255)) return undefined;
  return octets;
}

function mappedHexIpv4Octets(host: string): number[] | undefined {
  const match = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(host);
  if (!match) return undefined;
  const high = Number.parseInt(match[1], 16);
  const low = Number.parseInt(match[2], 16);
  return [(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff];
}

/** 同步分类主机目标：覆盖回环、云元数据、RFC1918/链路本地/CGNAT/ULA/IPv4-mapped IPv6 与内网域名。 */
export function classifyHostTarget(rawHostname: string): HostTargetClassification {
  const host = normalizeHost(rawHostname);
  if (!host) return 'public';
  if (metadataHosts.has(host)) return 'metadata';
  if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback';
  if (host === '0.0.0.0' || host === '::' || host === '::1') return 'loopback';
  if (host === '::ffff:0.0.0.0' || host === '::ffff:0:0') return 'loopback';

  const octets = ipv4Octets(host) ?? mappedHexIpv4Octets(host);
  if (octets) {
    const [a, b, c, d] = octets;
    if (a === 169 && b === 254 && ((c === 169 && d === 254) || (c === 170 && d === 2))) return 'metadata';
    if (a === 0 || a === 127) return 'loopback';
    // RFC1918 / 链路本地 / CGNAT
    if (a === 10) return 'private';
    if (a === 172 && b >= 16 && b <= 31) return 'private';
    if (a === 192 && b === 168) return 'private';
    if (a === 169 && b === 254) return 'private';
    if (a === 100 && b >= 64 && b <= 127) return 'private';
    return 'public';
  }

  // IPv6 链路本地 fe80::/10 与 ULA fc00::/7
  if (/^fe[89ab][0-9a-f]?:/u.test(host)) return 'private';
  if (/^f[cd][0-9a-f]{0,2}:/u.test(host)) return 'private';

  if (
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localdomain') ||
    host.endsWith('.home.arpa') ||
    (!host.includes('.') && !host.includes(':'))
  ) {
    return 'internal_name';
  }
  return 'public';
}

/** 判断主机名是否为本机回环或未指定地址（含 IPv4 映射 IPv6 形式），防止 SSRF 或转发回环绕过。 */
export function isLoopbackOrUnspecifiedHost(rawHostname: string): boolean {
  return classifyHostTarget(rawHostname) === 'loopback';
}

const targetSeverity: Record<HostTargetClassification, number> = {
  public: 0,
  internal_name: 1,
  private: 2,
  loopback: 3,
  metadata: 4,
};

/** 异步检测浏览器目标 URL（含带超时 DNS 解析），拦截 DNS 重绑定至回环/内网/云元数据地址。 */
export async function inspectBrowserUrlTarget(
  rawUrl: string,
  timeoutMs = 1500,
): Promise<{
  origin: string;
  hostname: string;
  classification: HostTargetClassification;
  resolvedAddresses: string[];
}> {
  const parsed = new URL(rawUrl);
  const hostname = normalizeHost(parsed.hostname);
  let classification = classifyHostTarget(hostname);
  const resolvedAddresses: string[] = [];
  if (classification === 'public' && isIP(hostname) === 0) {
    let timer: NodeJS.Timeout | undefined;
    try {
      const results = await Promise.race([
        lookup(hostname, { all: true, verbatim: true }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('DNS lookup timeout')), timeoutMs);
          timer.unref();
        }),
      ]);
      for (const entry of results) {
        resolvedAddresses.push(entry.address);
        const addrClass = classifyHostTarget(entry.address);
        if (targetSeverity[addrClass] > targetSeverity[classification]) {
          classification = addrClass;
        }
      }
    } catch {
      // DNS 暂不可用或超时交由浏览器真实导航处理，不阻塞公网访问。
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  return { origin: parsed.origin, hostname, classification, resolvedAddresses };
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
