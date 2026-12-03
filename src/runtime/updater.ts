import { z } from 'zod';
import { httpUrl } from '../shared/contract.ts';
import type { UpdateCheckResult } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';

const number = '(0|[1-9][0-9]*)';
const semver = new RegExp(`^${number}\\.${number}\\.${number}(?:-([0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?(?:\\+([0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?$`, 'u');
const digits = /^[0-9]+$/u;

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

const asset = z.object({
  fileName: z.string().min(1).max(256),
  url: httpUrl,
  sha256: z.string().regex(/^[a-f0-9]{64}$/iu).optional(),
});
const manifestSchema = z.object({
  version: z.string().min(1).max(256),
  notes: z.string().max(256_000).default(''),
  publishedAt: z.iso.datetime({ offset: true }).nullish(),
  downloads: z.record(z.string(), asset).optional(),
});

async function readManifest(response: Response) {
  if (!response.ok || !response.body) throw new Error('更新源未返回清单');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 1024 * 1024) throw new Error('更新清单过大');
    chunks.push(chunk);
  }
  return manifestSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

export async function checkUpdate(inputUrl: string, currentVersion: string, shutdown: AbortSignal): Promise<UpdateCheckResult> {
  const allowed = httpUrl.safeParse(inputUrl);
  if (!allowed.success) throw new ApiError(40001, '更新清单地址必须使用 HTTP 或 HTTPS');
  const feedUrl = allowed.data;
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(5000)]);
  try {
    const response = await fetch(feedUrl, { signal, headers: { Accept: 'application/json' } });
    // fetch 仅跟随 HTTP(S) 重定向。再次校验最终地址，拒绝带凭证的地址。
    if (!httpUrl.safeParse(response.url).success) throw new Error('更新清单重定向地址无效');
    const { version, notes, publishedAt, downloads } = await readManifest(response);
    const latest = parseVersion(version);
    return {
      currentVersion, latestVersion: latest.normalized, hasUpdate: compareVersion(latest, parseVersion(currentVersion)) > 0,
      notes, publishedAt: publishedAt ?? null,
      downloadUrl: downloads?.[`${process.platform}-${process.arch}`]?.url ?? downloads?.[process.platform]?.url ?? null,
      feedUrl, checkedAt: new Date().toISOString(), ...(downloads && { downloads }),
    };
  } catch {
    throw new ApiError(50201, '无法拉取或解析更新清单');
  }
}
