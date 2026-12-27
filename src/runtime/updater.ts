import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { canonicalUpdateManifestPayload } from '../../common/update-signature.ts';
import {
  evaluateMacOSCompatibility, MACOS_MINIMUM_SYSTEM_VERSION,
} from '../../common/macos-compatibility.ts';
import { hostMacOSVersion } from './macos-host-version.ts';
import { httpUrl } from '../shared/contract.ts';
import type { UpdateCheckResult } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import {
  MAX_UPDATE_REDIRECTS, isSecureUpdateUrl, safeUpdateRedirectTarget, secureUpdateUrl,
} from '../shared/update-url.ts';

const number = '(0|[1-9][0-9]*)';
const semver = new RegExp(`^${number}\\.${number}\\.${number}(?:-([0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?(?:\\+([0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?$`, 'u');
const digits = /^[0-9]+$/u;

/** 更新源清单允许的最大字节数，避免异常响应撑爆内存。 */
const maxManifestBytes = 1024 * 1024;

/** 更新源超时：走系统代理时首个响应常需 5 秒以上，过短的阈值会把可用网络误判为失败。 */
export const UPDATE_FEED_TIMEOUT_MS = 15_000;

/** 更新源取数结果：屏蔽宿主实现差异，只暴露运行时需要的最小信息。 */
export interface UpdateManifestResponse {
  ok: boolean;
  status: number;
  /** 最终响应地址；宿主实现无法提供时留空。 */
  url: string;
  text(): Promise<string>;
}

/** 更新源取数实现：桌面宿主可注入遵循系统代理的实现，纯 Node 场景使用内置 fetch。 */
export type UpdateFetcher = (url: string, init: { signal: AbortSignal }) => Promise<UpdateManifestResponse>;

function parseVersion(version: string) {
  const normalized = version.startsWith('v') ? version.slice(1) : version;
  const match = semver.exec(normalized);
  const pre = match?.[4]?.split('.') ?? [];
  if (!match || pre.some(part => digits.test(part) && part.length > 1 && part.startsWith('0'))) {
    throw new Error('无效的 SemVer 版本');
  }
  return { normalized, core: match.slice(1, 4).map(part => BigInt(part)), pre };
}

function compare(a: string | bigint, b: string | bigint) {
  return a === b ? 0 : a > b ? 1 : -1;
}

function compareVersion(a: ReturnType<typeof parseVersion>, b: ReturnType<typeof parseVersion>) {
  for (const [index, part] of a.core.entries()) {
    const order = compare(part, b.core[index]);
    if (order) return order;
  }
  if (!a.pre.length || !b.pre.length) return compare(BigInt(!a.pre.length), BigInt(!b.pre.length));
  for (const [index, left] of a.pre.entries()) {
    const right = b.pre[index];
    if (right === undefined) return 1;
    if (left === right) continue;
    const leftNumber = digits.test(left);
    const rightNumber = digits.test(right);
    if (leftNumber !== rightNumber) return leftNumber ? -1 : 1;
    return leftNumber ? compare(BigInt(left), BigInt(right)) : compare(left, right);
  }
  return compare(BigInt(a.pre.length), BigInt(b.pre.length));
}

const updateUrl = z.string().trim().max(8192).refine(isSecureUpdateUrl, '更新地址必须使用 HTTPS');
const asset = z.object({
  fileName: z.string().min(1).max(256),
  url: updateUrl,
  sha256: z.string().regex(/^[a-f0-9]{64}$/iu).optional(),
});
const manifestSchema = z.object({
  version: z.string().min(1).max(256),
  notes: z.string().max(256_000).default(''),
  publishedAt: z.iso.datetime({ offset: true }).nullish(),
  downloads: z.record(z.string(), asset).optional(),
  signature: z.string().min(1).max(512).optional(),
});

/** 内置取数实现：直接使用 Node 内置 fetch，不读取系统代理设置。 */
const defaultFetcher: UpdateFetcher = async (url, init) => {
  let current = secureUpdateUrl(url);
  if (!current) throw new Error('更新源必须使用 HTTPS 地址');
  for (let hops = 0; hops <= MAX_UPDATE_REDIRECTS; hops++) {
    const response = await fetch(current, {
      signal: init.signal, redirect: 'manual', headers: { Accept: 'application/json' },
    });
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      if (hops === MAX_UPDATE_REDIRECTS) throw new Error('更新源重定向次数过多');
      const next = safeUpdateRedirectTarget(location, current);
      if (!next) throw new Error('更新源重定向地址必须使用 HTTPS');
      current = next;
      continue;
    }
    return {
      ok: response.ok, status: response.status, url: current.href,
      text: async () => {
        if (!response.body) return response.text();
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        let finished = false;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) {
              finished = true;
              break;
            }
            if (!value) continue;
            total += value.byteLength;
            if (total > maxManifestBytes) {
              await reader.cancel().catch(() => {});
              throw new ApiError(50201, '更新清单过大');
            }
            chunks.push(value);
          }
          return Buffer.concat(chunks, total).toString('utf8');
        } finally {
          if (!finished) await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      },
    };
  }
  throw new Error('更新源重定向次数过多');
};

/** 把取数失败翻译成用户可读的原因，便于区分超时、网络不通与代理拦截。 */
function describeFeedFailure(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : '';
  const cause = (error as { cause?: { code?: string } } | undefined)?.cause;
  const code = cause?.code ?? '';
  if (name === 'TimeoutError' || name === 'AbortError' || /timeout|timed out|超时/iu.test(message)) {
    return '更新源请求超时，请检查网络或系统代理后重试';
  }
  if (/fetch failed|net::ERR_|ECONN|ENOTFOUND|EHOSTUNREACH|EAI_AGAIN|UND_ERR/iu.test(`${message} ${code}`)) {
    return '无法连接更新源，请检查网络或系统代理后重试';
  }
  return '无法拉取或解析更新清单';
}

/** 正式包内置 Ed25519 更新验签公钥在应用根目录下的相对路径。 */
export const EMBEDDED_UPDATE_PUBLIC_KEY_REL = 'electron/dist/update-public-key.pem';

/** 从应用内置公钥文件读取并校验 Ed25519 SPKI PEM；缺失或损坏时返回 null（交由调用方 Fail-Closed）。 */
export function loadEmbeddedUpdatePublicKey(appPath?: string): string | null {
  const candidates = [
    ...(appPath ? [join(appPath, 'electron', 'dist', 'update-public-key.pem')] : []),
    fileURLToPath(new URL('../../update-public-key.pem', import.meta.url)),
  ];
  for (const file of candidates) {
    try {
      const pem = readFileSync(file, 'utf8').trim();
      if (!pem) continue;
      const key = createPublicKey(pem);
      if (key.asymmetricKeyType !== 'ed25519') continue;
      return key.export({ type: 'spki', format: 'pem' }).toString();
    } catch {
      // 文件不存在或格式非法，继续检查下一个内置路径；正式模式最终由 requireSignature 拦截。
    }
  }
  return null;
}

export interface CheckUpdateOptions {
  publicKeyPem?: string;
  /** 正式打包态强制要求客户端内置受信公钥并验签，缺失公钥或签名一律拒绝。 */
  requireSignature?: boolean;
  appPath?: string;
  /** 是否允许环境变量 CREAONE_UPDATE_PUBLIC_KEY 覆盖内置公钥（正式打包态固定为 false）。 */
  allowEnvKeyOverride?: boolean;
  /** 当前 macOS 系统版本；桌面宿主默认读取系统产品版本，测试可显式注入。 */
  systemVersion?: string;
  /** 当前平台；测试可模拟 Windows 与 macOS，正式调用保持宿主机平台。 */
  platform?: NodeJS.Platform;
  /** 当前 CPU 架构；测试可模拟 Intel Mac，正式调用保持宿主机架构。 */
  arch?: NodeJS.Architecture;
}

async function readManifest(response: UpdateManifestResponse, options?: CheckUpdateOptions) {
  if (!response.ok) throw new ApiError(50201, `更新源返回 HTTP ${response.status}`);
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxManifestBytes) throw new ApiError(50201, '更新清单过大');
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new ApiError(50201, '更新源清单不是合法 JSON');
  }
  const parsed = manifestSchema.safeParse(payload);
  if (!parsed.success) throw new ApiError(50201, '更新源清单字段不符合约定');
  const embeddedKey = loadEmbeddedUpdatePublicKey(options?.appPath);
  const envKey = options?.allowEnvKeyOverride === false ? undefined : process.env.CREAONE_UPDATE_PUBLIC_KEY?.trim();
  const expectedKey = options?.publicKeyPem?.trim()
    || (options?.requireSignature ? embeddedKey : (envKey || embeddedKey));
  if (options?.requireSignature && !expectedKey) {
    throw new ApiError(50201, '客户端未内置受信更新公钥或公钥已损坏，已拒绝未验签更新。请从官方发布页下载最新安装包并覆盖安装。');
  }
  if (expectedKey) {
    const signature = parsed.data.signature;
    if (!signature) throw new ApiError(50201, '更新源清单签名校验失败，已拒绝更新');
    let valid = false;
    try {
      const signatureBytes = Buffer.from(signature, 'base64');
      valid = signatureBytes.length > 0 && verify(
        null,
        Buffer.from(canonicalUpdateManifestPayload(parsed.data), 'utf8'),
        expectedKey,
        signatureBytes,
      );
    } catch {
      valid = false;
    }
    if (!valid) throw new ApiError(50201, '更新源清单签名校验失败，已拒绝更新');
  }
  return parsed.data;
}

export async function checkUpdate(
  inputUrl: string,
  currentVersion: string,
  shutdown: AbortSignal,
  fetcher: UpdateFetcher = defaultFetcher,
  options?: CheckUpdateOptions,
): Promise<UpdateCheckResult> {
  const allowed = httpUrl.safeParse(inputUrl);
  if (!allowed.success) throw new ApiError(40001, '更新清单地址必须是有效的 HTTPS 地址');
  const feed = secureUpdateUrl(allowed.data);
  if (!feed) {
    throw new ApiError(40001, '旧版 HTTP 更新源不再受支持，请将更新清单迁移到 HTTPS 地址后重试');
  }
  const feedUrl = feed.href;
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(UPDATE_FEED_TIMEOUT_MS)]);
  let response: UpdateManifestResponse;
  try {
    response = await fetcher(feedUrl, { signal });
  } catch (error) {
    throw new ApiError(50201, describeFeedFailure(error));
  }
  // 注入的桌面取数器会在每一跳校验；这里再次核对最终地址，拒绝降级或带凭证的地址。
  if (response.url && !secureUpdateUrl(response.url)) {
    throw new ApiError(50201, '更新清单最终地址必须使用 HTTPS');
  }
  const { version, notes, publishedAt, downloads } = await readManifest(response, options);
  let latest: ReturnType<typeof parseVersion>;
  let current: ReturnType<typeof parseVersion>;
  try {
    latest = parseVersion(version);
    current = parseVersion(currentVersion);
  } catch {
    throw new ApiError(50201, '更新源清单版本号无效');
  }
  // 应用内下载需要与当前平台、芯片架构完全对应的安装包，才谈得上校验 SHA-256。
  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? process.arch;
  const hasNewerVersion = compareVersion(latest, current) > 0;
  const download = downloads?.[`${platform}-${arch}`]
    ?? (platform === 'win32' ? downloads?.[platform] : null)
    ?? null;
  if (platform === 'darwin' && hasNewerVersion) {
    const compatibility = evaluateMacOSCompatibility(options?.systemVersion ?? hostMacOSVersion());
    if (!compatibility.supported) {
      return {
        currentVersion, latestVersion: latest.normalized, hasUpdate: false,
        updateBlockedCode: 'macos-version',
        updateBlockedReason: compatibility.reason,
        minimumSystemVersion: MACOS_MINIMUM_SYSTEM_VERSION,
        notes, publishedAt: publishedAt ?? null,
        downloadUrl: null,
        download: null,
        feedUrl, checkedAt: new Date().toISOString(),
      };
    }
    if (arch !== 'arm64') {
      return {
        currentVersion, latestVersion: latest.normalized, hasUpdate: false,
        updateBlockedCode: 'macos-architecture',
        updateBlockedReason: '后续版本不再提供 Intel Mac 安装包；当前已安装版本可继续使用，或请迁移到 Apple Silicon Mac。',
        minimumSystemVersion: null,
        notes, publishedAt: publishedAt ?? null,
        downloadUrl: null,
        download: null,
        feedUrl, checkedAt: new Date().toISOString(),
      };
    }
  }
  return {
    currentVersion, latestVersion: latest.normalized, hasUpdate: hasNewerVersion,
    notes, publishedAt: publishedAt ?? null,
    downloadUrl: download?.url ?? null,
    download,
    feedUrl, checkedAt: new Date().toISOString(), ...(downloads && { downloads }),
  };
}
