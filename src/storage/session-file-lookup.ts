import type { FileCatalog } from '../shared/contract.ts';

export type SessionFileLookup =
  | { status: 'found'; path: string }
  | { status: 'ambiguous' }
  | { status: 'incomplete' }
  | { status: 'missing' }
  | { status: 'invalid' };

function normalizeReferencePath(input: string) {
  if (!input || input.length > 4096 || input.includes('\0')) return undefined;
  const normalized = input.replaceAll('\\', '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:\//u.test(normalized)) return undefined;
  const segments = normalized.split('/').filter(segment => segment && segment !== '.');
  if (!segments.length || segments.includes('..') || segments.some(segment => segment.includes(':'))) {
    return undefined;
  }
  return segments.join('/');
}

export function isSessionFileLookupInput(input: string): boolean {
  return normalizeReferencePath(input) !== undefined;
}

/**
 * 直接路径在 Windows 上可能因目录分隔符或大小写与产物记录不同而失败。
 * 先尝试规范化后的完整相对路径。裸文件名可按完整清单中的唯一文件名回退；
 * 带目录的引用只能匹配唯一目录后缀，不能退回任意同名文件。
 * 清单被截断时仍可接受精确路径命中，但不能用“只看到一个候选”猜测。
 */
export function lookupSessionFile(
  catalog: Pick<FileCatalog, 'files' | 'limited'>,
  input: string,
  caseInsensitive = process.platform === 'win32',
): SessionFileLookup {
  const normalized = normalizeReferencePath(input);
  if (!normalized) return { status: 'invalid' };
  const key = (value: string) => {
    const normalizedValue = value.replaceAll('\\', '/').replace(/^(?:\.\/)+/u, '');
    return caseInsensitive ? normalizedValue.normalize('NFC').toLowerCase() : normalizedValue;
  };
  const targetKey = key(normalized);
  const exact = catalog.files.filter(file => key(file.path) === targetKey);
  if (exact.length > 1) return { status: 'ambiguous' };
  if (exact[0]) return { status: 'found', path: exact[0].path };

  const segments = normalized.split('/');
  const fileSegments = (path: string) => key(path).split('/');
  const matches = segments.length === 1
    ? catalog.files.filter(file => fileSegments(file.path).at(-1) === targetKey)
    : catalog.files.filter(file => {
      const candidate = fileSegments(file.path);
      if (candidate.length < segments.length) return false;
      const suffix = candidate.slice(candidate.length - segments.length);
      return suffix.every((segment, index) => segment === key(segments[index]));
    });
  if (matches.length > 1) return { status: 'ambiguous' };
  if (catalog.limited) return { status: 'incomplete' };
  return matches[0] ? { status: 'found', path: matches[0].path } : { status: 'missing' };
}

/** @deprecated 优先使用 lookupSessionFile；保留别名供旧调用方平滑迁移。 */
export const lookupBareSessionFile = lookupSessionFile;
