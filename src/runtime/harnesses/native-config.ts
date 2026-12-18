import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { HarnessId } from '../../shared/contract.ts';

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
