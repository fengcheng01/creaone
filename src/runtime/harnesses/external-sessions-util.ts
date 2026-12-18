import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ExternalSessionHarness, ExternalSessionMessage } from '../../shared/contract.ts';

export interface ExternalProfileIdentity {
  profileKey: string;
  profileLabel: string;
}

/** 只把规范化后的配置目录哈希交给 Renderer，不暴露原始日志目录或文件路径。 */
export function externalProfileIdentity(
  harnessId: ExternalSessionHarness,
  env: NodeJS.ProcessEnv = process.env,
): ExternalProfileIdentity {
  const variable = harnessId === 'claude-code' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME';
  const name = harnessId === 'claude-code' ? 'Claude Code' : 'Codex';
  const configured = env[variable]?.trim();
  const raw = resolve(configured || join(homedir(), harnessId === 'claude-code' ? '.claude' : '.codex'));
  let canonical = raw;
  try {
    canonical = realpathSync.native(raw);
  } catch {
    // 尚未创建配置目录时仍使用规范化绝对路径，不把探测失败变成“没有历史”。
  }
  const profileKey = createHash('sha256')
    .update(harnessId)
    .update('\0')
    .update(canonical)
    .digest('hex')
    .slice(0, 32);
  return {
    profileKey,
    profileLabel: configured ? `${name}（自定义配置）` : `${name}（默认配置）`,
  };
}

export function externalCwdAvailable(cwd: string | undefined) {
  if (!cwd) return false;
  try {
    return statSync(cwd).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 本地转录文件的可变元数据指纹。大小、mtime、ctime、inode 任意变化都会产生
 * 新值；仅返回摘要，不把来源文件路径写入扫描缓存。
 */
export function externalHistoryRevision(path: string | undefined) {
  if (!path) return undefined;
  try {
    const stat = statSync(path, { bigint: true });
    if (!stat.isFile()) return undefined;
    return createHash('sha256').update(JSON.stringify([
      stat.dev.toString(),
      stat.ino.toString(),
      stat.size.toString(),
      stat.mtimeNs.toString(),
      stat.ctimeNs.toString(),
      stat.birthtimeNs.toString(),
    ])).digest('hex');
  } catch {
    return undefined;
  }
}

export function externalIsoTime(value: unknown, unit: 'seconds' | 'milliseconds' = 'milliseconds') {
  const number = typeof value === 'number' && Number.isFinite(value)
    ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
  if (Number.isFinite(number) && number > 0) {
    const ms = unit === 'seconds' ? number * 1000 : number;
    const date = new Date(ms);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  return undefined;
}

export function externalTextBlocks(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  const text: string[] = [];
  let image = false;
  let other = false;
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const block = entry as Record<string, unknown>;
    if (block.type === 'text' && typeof block.text === 'string') text.push(block.text);
    else if (block.type === 'image' || block.type === 'localImage') image = true;
    else if (['audio', 'localAudio', 'skill', 'mention', 'document', 'file'].includes(String(block.type))) other = true;
  }
  if (image) text.push('[图片附件未导入]');
  if (other) text.push('[其他附件未导入]');
  return text.filter(Boolean).join('\n');
}

export function externalMessageKey(...parts: Array<string | number | undefined>) {
  return parts.filter(part => part !== undefined && part !== '').map(String).join(':');
}

export function normalizeExternalMessages(messages: ExternalSessionMessage[]) {
  const seen = new Set<string>();
  const result: ExternalSessionMessage[] = [];
  for (const message of messages) {
    const id = message.id.trim();
    const content = message.content.trim();
    if (!id || !content || seen.has(id)) continue;
    seen.add(id);
    result.push({ ...message, id, content });
  }
  return result;
}
