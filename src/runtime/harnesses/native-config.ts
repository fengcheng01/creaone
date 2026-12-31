import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { lstat, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { HarnessId } from '../../shared/contract.ts';
import { withFsTimeout } from '../../platform/process.ts';

const configurationStampVersion = 1;
const maximumReferenceFileBytes = 1024 * 1024;

function stamp(path: string): string {
  try {
    const link = lstatSync(path, { bigint: true });
    let target = '';
    if (link.isSymbolicLink()) {
      try {
        const value = statSync(path, { bigint: true });
        target = [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(':');
      } catch {
        target = 'missing';
      }
    }
    return [link.dev, link.ino, link.mode, link.size, link.mtimeNs, link.ctimeNs, target].join(':');
  } catch {
    return 'missing';
  }
}

function digest(stamps: string[]) {
  return createHash('sha256')
    .update(`native-config:${configurationStampVersion}\0`)
    .update(stamps.join('\n'))
    .digest('hex');
}

function readSmallText(path: string) {
  try {
    const info = statSync(path);
    if (!info.isFile() || info.size > maximumReferenceFileBytes) return '';
    return readFileSync(path, 'utf8').replace(/^\uFEFF/u, '');
  } catch {
    return '';
  }
}

function claudeConfigDirectory(env: NodeJS.ProcessEnv) {
  return resolve(env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude'));
}

function codexConfigDirectory(env: NodeJS.ProcessEnv) {
  return resolve(env.CODEX_HOME?.trim() || join(homedir(), '.codex'));
}

function openCodeConfigFiles(env: NodeJS.ProcessEnv) {
  const configHome = resolve(env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config'));
  const configured = env.OPENCODE_CONFIG?.trim();
  return [
    ...(configured ? [resolve(configured)] : []),
    join(configHome, 'opencode', 'opencode.json'),
    join(configHome, 'opencode', 'opencode.jsonc'),
  ];
}

function ompConfigDirectory(env: NodeJS.ProcessEnv) {
  return resolve(env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), '.omp', 'agent'));
}

const ompConfigFiles = ['settings.json', 'models.json', 'models.yml', 'config.yml', 'auth.json'] as const;

function referencedCodexModelFiles(configPath: string, configDirectory: string) {
  const source = readSmallText(configPath);
  if (!source) return [];
  const paths: string[] = [];
  for (const line of source.split(/\r?\n/u)) {
    const match = /^\s*(?:model_catalog_json|model_catalog_path)\s*=\s*["']([^"']+)["']/u.exec(line);
    if (!match?.[1]) continue;
    const referenced = isAbsolute(match[1]) ? resolve(match[1]) : resolve(configDirectory, match[1]);
    if (referenced !== configPath) paths.push(referenced);
  }
  return [...new Set(paths)];
}

/**
 * 原生 Agent 配置版本只由文件元数据摘要组成。CC Switch 常用“写临时文件再替换”，
 * inode/ctime 会随之变化；内容和密钥既不返回，也不进入持久化缓存。
 */
export function nativeConfigRevision(id: HarnessId, env: NodeJS.ProcessEnv = process.env): string {
  if (id === 'claude-code') {
    const directory = claudeConfigDirectory(env);
    return digest([
      'claude-code',
      join(directory, 'settings.json'),
      stamp(join(directory, 'settings.json')),
      join(directory, 'settings.local.json'),
      stamp(join(directory, 'settings.local.json')),
    ]);
  }
  if (id === 'codex') {
    const directory = codexConfigDirectory(env);
    const configPath = join(directory, 'config.toml');
    const references = referencedCodexModelFiles(configPath, directory);
    return digest([
      'codex',
      configPath,
      stamp(configPath),
      ...references.flatMap(path => [path, stamp(path)]),
    ]);
  }
  if (id === 'pi') {
    const dir = resolve(env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), '.pi', 'agent'));
    return digest(['pi', dir, ...['settings.json', 'models.json', 'auth.json'].map(file => stamp(join(dir, file)))]);
  }
  if (id === 'opencode') {
    const files = openCodeConfigFiles(env);
    return digest([
      'opencode',
      ...files.flatMap(path => [path, stamp(path)]),
    ]);
  }
  if (id === 'omp') {
    const directory = ompConfigDirectory(env);
    return digest([
      'omp',
      directory,
      ...ompConfigFiles.flatMap(file => [join(directory, file), stamp(join(directory, file))]),
    ]);
  }
  return '';
}

async function stampAsync(path: string, timeoutMs: number): Promise<string> {
  try {
    const link = await withFsTimeout(lstat(path, { bigint: true }), timeoutMs);
    let target = '';
    if (link.isSymbolicLink()) {
      try {
        const value = await withFsTimeout(stat(path, { bigint: true }), timeoutMs);
        target = [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(':');
      } catch {
        target = 'missing';
      }
    }
    return [link.dev, link.ino, link.mode, link.size, link.mtimeNs, link.ctimeNs, target].join(':');
  } catch {
    return 'missing';
  }
}

async function readSmallTextAsync(path: string, timeoutMs: number): Promise<string> {
  try {
    const info = await withFsTimeout(stat(path), timeoutMs);
    if (!info.isFile() || info.size > maximumReferenceFileBytes) return '';
    return (await withFsTimeout(readFile(path, 'utf8'), timeoutMs)).replace(/^\uFEFF/u, '');
  } catch {
    return '';
  }
}

async function referencedCodexModelFilesAsync(configPath: string, configDirectory: string, timeoutMs: number) {
  const source = await readSmallTextAsync(configPath, timeoutMs);
  if (!source) return [];
  const paths: string[] = [];
  for (const line of source.split(/\r?\n/u)) {
    const match = /^\s*(?:model_catalog_json|model_catalog_path)\s*=\s*["']([^"']+)["']/u.exec(line);
    if (!match?.[1]) continue;
    const referenced = isAbsolute(match[1]) ? resolve(match[1]) : resolve(configDirectory, match[1]);
    if (referenced !== configPath) paths.push(referenced);
  }
  return [...new Set(paths)];
}

/** 异步限时计算原生 Agent 配置元数据摘要（与同步版本摘要格式完全一致）。 */
export async function nativeConfigRevisionAsync(
  id: HarnessId,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 1_500,
): Promise<string> {
  if (id === 'claude-code') {
    const directory = claudeConfigDirectory(env);
    const settings = join(directory, 'settings.json');
    const local = join(directory, 'settings.local.json');
    const [s1, s2] = await Promise.all([stampAsync(settings, timeoutMs), stampAsync(local, timeoutMs)]);
    return digest(['claude-code', settings, s1, local, s2]);
  }
  if (id === 'codex') {
    const directory = codexConfigDirectory(env);
    const configPath = join(directory, 'config.toml');
    const [configStamp, references] = await Promise.all([
      stampAsync(configPath, timeoutMs),
      referencedCodexModelFilesAsync(configPath, directory, timeoutMs),
    ]);
    const refStamps = await Promise.all(references.map(async path => [path, await stampAsync(path, timeoutMs)] as const));
    return digest(['codex', configPath, configStamp, ...refStamps.flat()]);
  }
  if (id === 'pi') {
    const dir = resolve(env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), '.pi', 'agent'));
    const stamps = await Promise.all(['settings.json', 'models.json', 'auth.json'].map(file => stampAsync(join(dir, file), timeoutMs)));
    return digest(['pi', dir, ...stamps]);
  }
  if (id === 'opencode') {
    const files = openCodeConfigFiles(env);
    const pairs = await Promise.all(files.map(async path => [path, await stampAsync(path, timeoutMs)] as const));
    return digest(['opencode', ...pairs.flat()]);
  }
  if (id === 'omp') {
    const directory = ompConfigDirectory(env);
    const pairs = await Promise.all(ompConfigFiles.map(async file => {
      const path = join(directory, file);
      return [path, await stampAsync(path, timeoutMs)] as const;
    }));
    return digest(['omp', directory, ...pairs.flat()]);
  }
  return '';
}
/** 仅供展示和默认值探测，实际发送仍由 Agent 自己读取原生配置。 */
export function nativeConfiguredDefaultModel(id: HarnessId, env: NodeJS.ProcessEnv = process.env): string {
  if (id === 'claude-code') {
    const source = readSmallText(join(claudeConfigDirectory(env), 'settings.json'));
    if (!source) return '';
    try {
      const parsed = JSON.parse(source) as Record<string, unknown>;
      const values = parsed.env && typeof parsed.env === 'object' ? parsed.env as Record<string, unknown> : {};
      const model = values.ANTHROPIC_MODEL ?? parsed.model;
      return typeof model === 'string' ? model.trim() : '';
    } catch {
      return '';
    }
  }
  if (id === 'codex') {
    const source = readSmallText(join(codexConfigDirectory(env), 'config.toml'));
    if (!source) return '';
    let section = '';
    for (const rawLine of source.split(/\r?\n/u)) {
      const line = rawLine.trim();
      const header = /^\[([^\]]+)\]/u.exec(line);
      if (header) {
        section = header[1]?.trim() ?? '';
        continue;
      }
      if (section) continue;
      const model = /^model\s*=\s*["']([^"']+)["']/u.exec(line);
      if (model?.[1]?.trim()) return model[1].trim();
    }
  }
  return '';
}
