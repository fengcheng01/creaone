import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { sanitizeFontFamilyName, type SystemFontMeta } from '../common/appearance.ts';

export function parseSystemFonts(raw: string): SystemFontMeta[] {
  const entries: unknown = JSON.parse(raw);
  if (!Array.isArray(entries)) throw new Error('无效的字体清单');
  const result = new Map<string, SystemFontMeta>();
  for (const entry of entries) {
    const family = sanitizeFontFamilyName(entry?.family);
    if (!family || family.startsWith('__') || family.startsWith('.')) continue;
    if (typeof entry.monospace !== 'boolean' || !Array.isArray(entry.weights)) throw new Error('无效的字体元数据');
    const weights: number[] = entry.weights.filter((w: unknown) =>
      typeof w === 'number' && Number.isInteger(w) && w >= 1 && w <= 1000);
    result.set(family.toLowerCase(), { family, monospace: entry.monospace, weights });
  }
  if (!result.size) throw new Error('未能读取本机字体');
  return [...result.values()].sort((a, b) => a.family.localeCompare(b.family, 'zh-CN'));
}

export async function enumerateSystemFonts(executable: string) {
  const { stdout } = await promisify(execFile)(executable, [], {
    windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8'
  });
  return parseSystemFonts(stdout);
}

function scan() {
  if (!['darwin', 'win32'].includes(process.platform)) throw new Error('当前平台不支持读取本机字体');
  const name = process.platform === 'win32' ? 'creaone-system-fonts.exe' : 'creaone-system-fonts';
  const path = fileURLToPath(new URL('./' + name, import.meta.url));
  return enumerateSystemFonts(path.replace(/([\\/])app\.asar([\\/])/u, '$1app.asar.unpacked$2'));
}

// 并发打开选择器共享同一次读取；失败后允许手动重试。不要让子进程的路径或 stderr 跨过 IPC。
export function createFontCatalog(read: () => Promise<SystemFontMeta[]> = scan) {
  let cached: SystemFontMeta[] | undefined;
  let pending: Promise<SystemFontMeta[]> | undefined;
  return (refresh = false) => {
    if (pending) return pending;
    if (!refresh && cached) return Promise.resolve(cached);
    cached = undefined;
    pending = Promise.resolve().then(read).then(fonts => {
      cached = fonts;
      return fonts;
    }).catch(() => {
      throw new Error('无法读取本机字体');
    }).finally(() => { pending = undefined; });
    return pending;
  };
}
