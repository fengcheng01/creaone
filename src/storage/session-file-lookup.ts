import { basename } from 'node:path';
import type { FileCatalog } from '../shared/contract.ts';

export type BareSessionFileLookup =
  | { status: 'found'; path: string }
  | { status: 'ambiguous' }
  | { status: 'incomplete' }
  | { status: 'missing' }
  | { status: 'invalid' };

export function isBareSessionFileName(input: string): boolean {
  return Boolean(input) && !input.includes('/') && !input.includes('\\');
}

/**
 * 只从完整清单中确认唯一的裸文件名。清单被截断时保留“不完整”状态，
 * 即使当前只看到一个命中，也不能据此绕过其他目录中的同名文件。
 */
export function lookupBareSessionFile(
  catalog: Pick<FileCatalog, 'files' | 'limited'>,
  input: string,
  caseInsensitive = process.platform === 'win32',
): BareSessionFileLookup {
  if (!isBareSessionFileName(input)) return { status: 'invalid' };
  const key = (value: string) => caseInsensitive ? value.toLowerCase() : value;
  const matches = catalog.files.filter(file => key(basename(file.path)) === key(input));
  if (matches.length > 1) return { status: 'ambiguous' };
  if (catalog.limited) return { status: 'incomplete' };
  return matches[0] ? { status: 'found', path: matches[0].path } : { status: 'missing' };
}
