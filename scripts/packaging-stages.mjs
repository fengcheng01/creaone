import { basename } from 'node:path';

export function describeTool(file, args = []) {
  const executable = basename(String(file)).toLowerCase();
  const values = Array.isArray(args) ? args.map(String) : [];
  if (executable === '7za.exe' || executable === '7z.exe') {
    const operation = values.find(value => /^[a-z]$/iu.test(value))?.toLowerCase();
    const stage = operation === 'x' || operation === 'e' ? 'extract'
      : operation === 'a' || operation === 'u' ? 'compress' : '7zip';
    return { executable, stage, args: values };
  }
  if (executable === 'makensis.exe' || executable === 'makensis') {
    return { executable, stage: 'makensis', args: values };
  }
  return null;
}

export function displayUrl(value) {
  try {
    const url = new URL(String(value));
    return url.origin + url.pathname;
  } catch {
    return String(value).split('?')[0];
  }
}

export function compactArgs(args) {
  const values = Array.isArray(args) ? args.map(String) : [];
  return values.slice(0, 12).map(value => value
    .replace(/((?:password|passwd|token|secret|key)[^=]*=)[^\s]+/giu, '$1<redacted>')
    .replace(/\s+/gu, ' ').slice(0, 320)).join(' ');
}
