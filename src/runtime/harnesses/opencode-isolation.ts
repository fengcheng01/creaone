import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  statSync, writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

const excludedDirectories = new Set(['node_modules', '.git', 'plugin', 'plugins']);
const maxCopiedFiles = 500;
const maxCopiedFileBytes = 2 * 1024 * 1024;
const maxCopiedTotalBytes = 16 * 1024 * 1024;
const configNames = ['config.json', 'opencode.json', 'opencode.jsonc'];

type RuntimeEnvironment = {
  env: NodeJS.ProcessEnv;
  dispose: () => Promise<void>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * OpenCode 接受 JSONC 配置。这里只移除注释和尾逗号，保留字符串中的 URL、转义和
 * `{env:...}`/`{file:...}` 占位符，供托管进程安全地重新写出配置。
 */
function jsoncSource(source: string): string {
  let compact = '';
  let inString = false;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let index = 0; index < source.length; index++) {
    const current = source[index];
    const next = source[index + 1];
    if (lineComment) {
      if (current === '\n' || current === '\r') {
        lineComment = false;
        compact += current;
      }
      continue;
    }
    if (blockComment) {
      if (current === '*' && next === '/') {
        blockComment = false;
        index++;
      } else if (current === '\n' || current === '\r') {
        compact += current;
      }
      continue;
    }
    if (inString) {
      compact += current;
      if (escaped) escaped = false;
      else if (current === '\\') escaped = true;
      else if (current === '"') inString = false;
      continue;
    }
    if (current === '"') {
      inString = true;
      compact += current;
      continue;
    }
    if (current === '/' && next === '/') {
      lineComment = true;
      index++;
      continue;
    }
    if (current === '/' && next === '*') {
      blockComment = true;
      index++;
      continue;
    }
    compact += current;
  }

  let withoutTrailingCommas = '';
  inString = false;
  escaped = false;
  for (let index = 0; index < compact.length; index++) {
    const current = compact[index];
    if (inString) {
      withoutTrailingCommas += current;
      if (escaped) escaped = false;
      else if (current === '\\') escaped = true;
      else if (current === '"') inString = false;
      continue;
    }
    if (current === '"') {
      inString = true;
      withoutTrailingCommas += current;
      continue;
    }
    if (current === ',') {
      let lookahead = index + 1;
      while (lookahead < compact.length && /\s/u.test(compact[lookahead])) lookahead++;
      if (compact[lookahead] === '}' || compact[lookahead] === ']') continue;
    }
    withoutTrailingCommas += current;
  }
  return withoutTrailingCommas.replace(/^\uFEFF/u, '').trim();
}

export function parseOpenCodeConfig(source: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(jsoncSource(source));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function sanitizeOpenCodeConfig(source: string): Record<string, unknown> {
  const parsed = parseOpenCodeConfig(source);
  if (!parsed) return {};
  const safe = { ...parsed };
  delete safe.plugin;
  return safe;
}

function regularFile(path: string) {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

function copySafeDirectory(source: string, destination: string) {
  if (!existsSync(source)) return;
  try {
    if (!statSync(source).isDirectory()) return;
  } catch {
    return;
  }
  let copiedFiles = 0;
  let copiedBytes = 0;
  const copy = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (copiedFiles >= maxCopiedFiles || copiedBytes >= maxCopiedTotalBytes) return;
      if (excludedDirectories.has(entry.name)) continue;
      const from = join(current, entry.name);
      const rel = relative(source, from);
      const to = join(destination, rel);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        mkdirSync(to, { recursive: true });
        copy(from);
      } else if (entry.isFile()) {
        let size = 0;
        try {
          size = statSync(from).size;
        } catch {
          continue;
        }
        if (size > maxCopiedFileBytes || copiedBytes + size > maxCopiedTotalBytes) continue;
        mkdirSync(dirname(to), { recursive: true });
        copyFileSync(from, to);
        copiedFiles += 1;
        copiedBytes += size;
      }
    }
  };
  copy(source);
}

function sourceConfigDirectory(env: NodeJS.ProcessEnv, cwd: string) {
  const configured = env.OPENCODE_CONFIG_DIR?.trim();
  if (configured) return isAbsolute(configured) ? resolve(configured) : resolve(cwd, configured);
  const home = env.XDG_CONFIG_HOME?.trim() || join(env.HOME?.trim() || env.USERPROFILE?.trim() || homedir(), '.config');
  return join(home, 'opencode');
}

function sanitizeConfigFiles(directory: string) {
  for (const name of configNames) {
    const path = join(directory, name);
    if (!regularFile(path)) continue;
    try {
      const safe = sanitizeOpenCodeConfig(readFileSync(path, 'utf8'));
      writeFileSync(path, JSON.stringify(safe));
    } catch {
      rmSync(path, { force: true });
    }
  }
}

function configDeclaresPlugin(path: string) {
  try {
    if (!statSync(path).isFile()) return false;
  } catch {
    return false;
  }
  try {
    const parsed = parseOpenCodeConfig(readFileSync(path, 'utf8'));
    const plugin = parsed?.plugin;
    return (Array.isArray(plugin) && plugin.length > 0) || (typeof plugin === 'string' && plugin.trim().length > 0);
  } catch {
    return false;
  }
}

function hasProjectPlugins(cwd: string) {
  let current = resolve(cwd);
  while (true) {
    for (const directory of ['.opencode/plugin', '.opencode/plugins']) {
      try {
        if (readdirSync(resolve(current, directory)).length > 0) return true;
      } catch {
        // 目录不存在或不可读时无需拦截项目配置。
      }
    }
    for (const file of ['opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc']) {
      if (configDeclaresPlugin(resolve(current, file))) return true;
    }
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * OpenCode 会自动执行用户/项目插件，而仓库里不少通知插件会在宿主统一提醒之外再弹一次。
 * 仅对 CreaOne 托管的 OpenCode 子进程建立一份无插件配置副本；认证仍在原 XDG_DATA_HOME，
 * 供应商、模型、Agent 等非执行性配置继续保留。
 */
export function prepareOpenCodeNotificationIsolation(
  baseEnv: NodeJS.ProcessEnv,
  cwd: string,
): RuntimeEnvironment {
  const root = mkdtempSync(join(tmpdir(), 'creaone-opencode-'));
  const isolatedConfigRoot = join(root, 'config');
  const isolatedConfigDirectory = join(isolatedConfigRoot, 'opencode');
  mkdirSync(isolatedConfigDirectory, { recursive: true });

  try {
    copySafeDirectory(sourceConfigDirectory(baseEnv, cwd), isolatedConfigDirectory);
    sanitizeConfigFiles(isolatedConfigDirectory);

    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      XDG_CONFIG_HOME: isolatedConfigRoot,
      OPENCODE_CONFIG_DIR: isolatedConfigDirectory,
      OPENCODE_PURE: '1',
      OPENCODE_DISABLE_PROJECT_CONFIG: hasProjectPlugins(cwd) ? '1' : baseEnv.OPENCODE_DISABLE_PROJECT_CONFIG ?? '',
    };

    const explicit = baseEnv.OPENCODE_CONFIG?.trim();
    if (explicit) {
      const source = isAbsolute(explicit) ? resolve(explicit) : resolve(cwd, explicit);
      let safe: Record<string, unknown> = {};
      if (regularFile(source)) {
        try {
          safe = sanitizeOpenCodeConfig(readFileSync(source, 'utf8'));
        } catch {
          safe = {};
        }
      }
      const destination = join(isolatedConfigRoot, 'opencode-custom.json');
      writeFileSync(destination, JSON.stringify(safe));
      env.OPENCODE_CONFIG = destination;
    } else {
      delete env.OPENCODE_CONFIG;
    }

    return {
      env,
      dispose: async () => {
        await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
      },
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
