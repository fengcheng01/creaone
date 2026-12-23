import { execFileSync } from 'node:child_process';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

export function redactDiagnosticText(value) {
  return String(value ?? '')
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]+/giu, '$1[REDACTED]')
    .replace(
      /("(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret|authorization)"\s*:\s*")([^"]*)(")/giu,
      '$1[REDACTED]$3',
    )
    .replace(
      /\b(Authorization\s*[:=]\s*)[^\r\n]+/giu,
      '$1[REDACTED]',
    )
    .replace(
      /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret)\s*[=:]\s*)([^\s"',;}]+)/giu,
      '$1[REDACTED]',
    );
}

export function diagnosticTail(value, limit = 12_000) {
  const text = redactDiagnosticText(value);
  if (text.length <= limit) return text;
  return `…[已截断 ${text.length - limit} 字符]\n${text.slice(-limit)}`;
}

async function readTailFile(path, maxBytes = 65_536) {
  let handle;
  try {
    handle = await open(path, 'r');
    const info = await handle.stat();
    const length = Math.min(info.size, maxBytes);
    const buffer = Buffer.alloc(length);
    if (length) await handle.read(buffer, 0, length, info.size - length);
    return {
      exists: true,
      size: info.size,
      truncated: info.size > maxBytes,
      tail: diagnosticTail(buffer.toString('utf8')),
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, size: 0, truncated: false, tail: '' };
    return {
      exists: true,
      size: null,
      truncated: false,
      tail: '',
      error: redactDiagnosticText(error instanceof Error ? error.message : String(error)),
    };
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function collectCrashDiagnostics(userDataDirectory) {
  const directory = userDataDirectory ? join(userDataDirectory, 'logs') : null;
  if (!directory) {
    return { directory: null, files: [], error: '未记录隔离 userData 目录' };
  }
  const files = [];
  for (const name of ['main-crash.log', 'main-crash.prev.log']) {
    files.push({ name, ...(await readTailFile(join(directory, name))) });
  }
  return { directory, files };
}

export function collectKeychainDiagnostics(platform = process.platform) {
  if (platform !== 'darwin') {
    return { mode: 'not-applicable', launchArgs: [] };
  }
  const errors = [];
  const command = args => {
    try {
      return execFileSync('/usr/bin/security', args, {
        encoding: 'utf8',
        timeout: 3_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    } catch (error) {
      errors.push(redactDiagnosticText(
        `${args.join(' ')}：${error instanceof Error ? error.message : String(error)}`,
      ));
      return '';
    }
  };
  const defaultKeychain = redactDiagnosticText(command(['default-keychain', '-d', 'user']));
  const keychains = redactDiagnosticText(command(['list-keychains', '-d', 'user']))
    .split(/\r?\n/u)
    .map(value => value.trim())
    .filter(Boolean);
  return {
    mode: 'mock',
    launchArgs: ['--use-mock-keychain'],
    defaultKeychain: defaultKeychain || null,
    keychains,
    ...(errors.length && { errors }),
  };
}
