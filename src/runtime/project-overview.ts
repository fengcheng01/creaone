import { open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';

/**
 * 轻量项目概览扫描器（仅用于提示词润色上下文）。
 * 设计参考：https://github.com/suntianc/formicand（MIT 许可）。
 * 约束：
 * - 个人办公空间（无 rootPath）直接跳过扫盘；
 * - 最多 2 层浅层白名单目录扫描，跳过依赖/构建产物/隐藏目录/符号链接；
 * - 清单文件读取严格限制大小（64 KB）并通过 realpath 校验不跟随指向工作区外的符号链接；
 * - 仅从常见清单提取固定技术栈枚举标签，绝不输出依赖版本号、scripts、URL 或源码内容；
 * - 60 秒 TTL + LRU 32 条内存缓存。
 */

export interface ProjectOverview {
  stack: string[];
  structure: string[];
}

const CACHE_TTL_MS = 60_000;
const CACHE_MAX_ENTRIES = 32;
const MAX_STACK_ITEMS = 12;
const MAX_STRUCTURE_ITEMS = 10;
const MAX_STRUCTURE_CHARS = 180;
export const MAX_PROJECT_MANIFEST_BYTES = 64 * 1024;

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  '.cache',
  '.idea',
  '.vscode',
  '.turbo',
  '.parcel-cache',
  'qa-tmp',
  'tmp',
]);

const PREFERRED_TOP_DIRS = new Set([
  'src',
  'app',
  'apps',
  'packages',
  'common',
  'shared',
  'renderer',
  'electron',
  'server',
  'client',
  'web',
  'api',
  'backend',
  'frontend',
  'lib',
  'core',
  'components',
  'hooks',
  'routes',
  'services',
  'storage',
  'runtime',
  'scripts',
  'docs',
  'test',
  'tests',
]);

const PACKAGE_DEP_STACK: ReadonlyArray<[string, string]> = [
  ['react', 'React'],
  ['vue', 'Vue'],
  ['svelte', 'Svelte'],
  ['next', 'Next.js'],
  ['nuxt', 'Nuxt'],
  ['electron', 'Electron'],
  ['vite', 'Vite'],
  ['typescript', 'TypeScript'],
  ['tailwindcss', 'Tailwind CSS'],
  ['express', 'Express'],
  ['fastify', 'Fastify'],
  ['zod', 'Zod'],
];

interface CacheEntry {
  expiresAt: number;
  value: ProjectOverview;
}

const overviewCache = new Map<string, CacheEntry>();

/** 清理项目概览缓存（供测试或工作空间变更时使用）。 */
export function clearProjectOverviewCache(): void {
  overviewCache.clear();
}

function addTag(list: string[], seen: Set<string>, tag: string, max: number): void {
  if (list.length >= max || seen.has(tag)) return;
  seen.add(tag);
  list.push(tag);
}

/** 校验真实路径是否严格位于工作区根目录内部（兼容 Windows 大小写不敏感对比）。 */
export function isPathInsideRoot(realRoot: string, realTarget: string): boolean {
  const normRoot = process.platform === 'win32' ? resolve(realRoot).toLowerCase() : resolve(realRoot);
  const normTarget = process.platform === 'win32' ? resolve(realTarget).toLowerCase() : resolve(realTarget);
  const rel = relative(normRoot, normTarget);
  if (!rel) return true;
  return !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * 安全读取工作区根目录下的清单文件：
 * 1. 先校验 realpath 仍在工作区真实根目录内，绝不跟随指向工作区外的符号链接；
 * 2. 打开句柄后校验 isFile() 且体积不超过 MAX_PROJECT_MANIFEST_BYTES（64 KB），超限直接跳过。
 */
async function readManifestText(realRoot: string, fileName: string): Promise<string | null> {
  const candidate = join(realRoot, fileName);
  let targetReal: string;
  try {
    targetReal = await realpath(candidate);
  } catch {
    return null;
  }
  if (!isPathInsideRoot(realRoot, targetReal)) {
    return null;
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(targetReal, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_PROJECT_MANIFEST_BYTES) {
      return null;
    }
    const content = await handle.readFile({ encoding: 'utf8' });
    return content;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function detectStack(realRoot: string, topFiles: Set<string>): Promise<string[]> {
  const stack: string[] = [];
  const seen = new Set<string>();

  if (topFiles.has('package.json')) {
    const raw = await readManifestText(realRoot, 'package.json');
    if (raw !== null) {
      addTag(stack, seen, 'Node.js', MAX_STACK_ITEMS);
      try {
        const pkg = JSON.parse(raw) as {
          dependencies?: Record<string, unknown>;
          devDependencies?: Record<string, unknown>;
        };
        const depKeys = new Set([
          ...Object.keys(pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}),
          ...Object.keys(pkg.devDependencies && typeof pkg.devDependencies === 'object' ? pkg.devDependencies : {}),
        ]);
        for (const [dep, label] of PACKAGE_DEP_STACK) {
          if (depKeys.has(dep)) addTag(stack, seen, label, MAX_STACK_ITEMS);
        }
      } catch {
        // 损坏的 package.json 仅保留基础 Node.js 标签
      }
    }
  }

  if (topFiles.has('tsconfig.json')) addTag(stack, seen, 'TypeScript', MAX_STACK_ITEMS);
  if ([...topFiles].some(f => /^vite\.config\./iu.test(f))) addTag(stack, seen, 'Vite', MAX_STACK_ITEMS);
  if ([...topFiles].some(f => /^electron-builder\./iu.test(f))) addTag(stack, seen, 'Electron', MAX_STACK_ITEMS);
  if (topFiles.has('pyproject.toml') || topFiles.has('requirements.txt')) addTag(stack, seen, 'Python', MAX_STACK_ITEMS);
  if (topFiles.has('Cargo.toml')) addTag(stack, seen, 'Rust', MAX_STACK_ITEMS);
  if (topFiles.has('go.mod')) addTag(stack, seen, 'Go', MAX_STACK_ITEMS);
  if (topFiles.has('pom.xml') || topFiles.has('build.gradle') || topFiles.has('build.gradle.kts')) {
    addTag(stack, seen, 'Java', MAX_STACK_ITEMS);
  }

  return stack;
}

function shouldKeepDirName(name: string): boolean {
  if (!name || name.startsWith('.')) return false;
  if (IGNORED_DIRS.has(name.toLowerCase())) return false;
  if (/[\r\n\0/\\]/u.test(name)) return false;
  return true;
}

function pickStructureEntries(candidates: string[]): string[] {
  const result: string[] = [];
  let totalChars = 0;
  for (const name of candidates) {
    if (result.length >= MAX_STRUCTURE_ITEMS) break;
    const cost = name.length + (result.length > 0 ? 2 : 0);
    if (totalChars + cost > MAX_STRUCTURE_CHARS) continue;
    result.push(name);
    totalChars += cost;
  }
  return result;
}

/**
 * 读取项目浅层概览（仅技术栈固定标签与最多 2 层白名单目录名）。
 * 个人办公空间（无 rootPath）直接返回 null，不执行磁盘扫描。
 */
export async function getProjectOverview(rootPath: string | null | undefined): Promise<ProjectOverview | null> {
  const normalized = typeof rootPath === 'string' ? rootPath.trim() : '';
  if (!normalized) return null;

  const now = Date.now();
  const cached = overviewCache.get(normalized);
  if (cached && cached.expiresAt > now) {
    overviewCache.delete(normalized);
    overviewCache.set(normalized, cached);
    return cached.value;
  }
  if (cached) overviewCache.delete(normalized);

  try {
    const realRoot = await realpath(normalized);
    const level1 = await readdir(realRoot, { withFileTypes: true });
    const topFiles = new Set<string>();
    const preferredDirs: string[] = [];
    const otherDirs: string[] = [];

    for (const entry of level1) {
      if (entry.isSymbolicLink()) {
        // 清单文件单独允许在 readManifestText 内做 realpath 边界核对；目录符号链接一律跳过
        if (/^(?:package\.json|tsconfig\.json|pyproject\.toml|requirements\.txt|Cargo\.toml|go\.mod|pom\.xml|build\.gradle(?:\.kts)?|vite\.config\..+|electron-builder\..+)$/iu.test(entry.name)) {
          topFiles.add(entry.name);
        }
        continue;
      }
      if (entry.isFile()) {
        topFiles.add(entry.name);
      } else if (entry.isDirectory() && shouldKeepDirName(entry.name)) {
        if (PREFERRED_TOP_DIRS.has(entry.name.toLowerCase())) preferredDirs.push(entry.name);
        else otherDirs.push(entry.name);
      }
    }

    preferredDirs.sort((a, b) => a.localeCompare(b));
    otherDirs.sort((a, b) => a.localeCompare(b));

    const stack = await detectStack(realRoot, topFiles);
    const dirCandidates: string[] = [];
    const topDirs = [...preferredDirs, ...otherDirs];

    for (const dir of topDirs) {
      dirCandidates.push(dir);
      // 仅对白名单核心目录再展开一层，严格控制在 2 层以内且校验 realpath 仍在工作区内
      if (PREFERRED_TOP_DIRS.has(dir.toLowerCase()) && dirCandidates.length < MAX_STRUCTURE_ITEMS * 2) {
        try {
          const dirReal = await realpath(join(realRoot, dir));
          if (!isPathInsideRoot(realRoot, dirReal)) continue;
          const level2 = await readdir(dirReal, { withFileTypes: true });
          const subDirs = level2
            .filter(sub => !sub.isSymbolicLink() && sub.isDirectory() && shouldKeepDirName(sub.name))
            .map(sub => sub.name)
            .sort((a, b) => a.localeCompare(b));
          for (const sub of subDirs) {
            if (PREFERRED_TOP_DIRS.has(sub.toLowerCase())) {
              dirCandidates.push(`${dir}/${sub}`);
            }
          }
        } catch {
          // 单个子目录无权限或越界时忽略
        }
      }
    }

    const value: ProjectOverview = {
      stack,
      structure: pickStructureEntries(dirCandidates),
    };

    if (overviewCache.size >= CACHE_MAX_ENTRIES) {
      const oldestKey = overviewCache.keys().next().value;
      if (oldestKey !== undefined) overviewCache.delete(oldestKey);
    }
    overviewCache.set(normalized, { expiresAt: now + CACHE_TTL_MS, value });
    return value;
  } catch {
    return null;
  }
}
