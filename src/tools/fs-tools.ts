import { opendirSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { applyPatch, parsePatch } from 'diff';
import { z } from 'zod';
import { fileInfo, hostPathProtection, isPortablePathSegment, isSystemOrHomeDirectory, resolveHostPath, within } from '../platform/paths.ts';
import { ApiError } from '../shared/errors.ts';
import type { Snapshot } from '../shared/contract.ts';
import { readFileState } from '../storage/snapshots.ts';
import type { Snapshots } from '../storage/snapshots.ts';

const path = z.string().min(1).max(4096);
const limit = z.number().int().min(1).max(300).optional();
const packageNamePattern = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;
export const fsInputs = {
  list_dir: z.object({ path: path.optional(), limit }),
  search_files: z.object({ path: path.optional(), query: z.string().min(1).max(256), limit }),
  search_text: z.object({
    query: z.string().min(1).max(256),
    path: path.optional(),
    limit: z.number().int().min(1).max(100).optional(),
    contextLines: z.number().int().min(0).max(5).optional(),
    caseSensitive: z.boolean().optional(),
  }),
  search_dependency: z.object({
    packageName: z.string().min(1).max(214).optional(),
    path: z.string().min(1).max(4096).optional(),
    query: z.string().min(1).max(256),
    limit: z.number().int().min(1).max(50).optional(),
    contextLines: z.number().int().min(0).max(3).optional(),
    caseSensitive: z.boolean().optional(),
  }).refine(input => Number(Boolean(input.packageName)) + Number(Boolean(input.path)) === 1,
    'packageName 与 path 必须且只能提供一个')
    .refine(input => !input.packageName || packageNamePattern.test(input.packageName), '依赖包名格式无效'),
  read_file: z.object({ path, startLine: z.number().int().positive().optional(), endLine: z.number().int().positive().optional() }),
  write_file: z.object({ path, content: z.string().max(2_000_000) }),
  patch_file: z.object({ path, patch: z.string().min(1).max(2_000_000) }),
};

export interface TextSearchMatch {
  path: string;
  line: number;
  lineText: string;
  before: string[];
  after: string[];
}

export interface TextSearchResult {
  query: string;
  matches: TextSearchMatch[];
  scannedFiles: number;
  scannedBytes: number;
  truncated: boolean;
  truncatedReason: 'none' | 'match_limit' | 'file_limit' | 'byte_limit' | 'aborted';
  noMatch: boolean;
}

export interface DependencySearchResult extends TextSearchResult {
  scope: {
    kind: 'package' | 'directory';
    name: string;
    path: string;
    maxFiles: number;
    maxBytes: number;
  };
}

const ignoredTextDirectories = new Set(['.git', 'target', 'node_modules', 'build', 'dist', 'out', '.idea', '.mvn', '.gradle', '.creaone']);
const maxTextFileBytes = 1024 * 1024;
const maxTextScanFiles = 5000;
const maxTextScanBytes = 64 * maxTextFileBytes;
const maxTextLineLength = 400;
const dependencyIgnoredDirectories = new Set(['.git', '.creaone', '.ssh', '.aws', '.kube', '.gnupg']);
const maxDependencyFileBytes = 512 * 1024;
const maxDependencyFiles = 4000;
const maxDependencyBytes = 16 * 1024 * 1024;

const ENV_TEMPLATE_NAMES = new Set([
  '.env.example', '.env.sample', '.env.template', '.env.dist', '.env.defaults', '.env.schema',
]);

/** 统一的工作区敏感文件分类（豁免无密钥的常见 .env 模板文件）。 */
export function isSensitiveWorkspaceFile(name: string): boolean {
  const lower = name.toLowerCase();
  if (ENV_TEMPLATE_NAMES.has(lower)) return false;
  return /^\.env(?:\.|$)/iu.test(lower)
    || /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/iu.test(lower)
    || /\.(?:pem|key|p12|pfx|jks|keystore)$/iu.test(lower)
    || /^(?:credentials(?:\.json)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials)$/iu.test(lower);
}

function sensitiveDependencyFile(name: string) {
  return isSensitiveWorkspaceFile(name);
}

function textSearchSnippet(line: string) {
  if (line.length <= maxTextLineLength) return line;
  const end = maxTextLineLength - 1;
  // 为省略号留出位置，且不截断代理对。
  const next = line.charCodeAt(end);
  return line.slice(0, next >= 0xdc00 && next <= 0xdfff ? end - 1 : end) + '…';
}

export class FileTools {
  private readonly root: string | null;
  private readonly snapshots: Snapshots;
  private readonly sessionId: string;
  private readonly turnId: string;
  private readonly snapshotCreated: (snapshot: Snapshot) => void;
  private readonly allowOutside: boolean;
  private readonly worktreeRoot?: string;
  private readonly dependencyRoot?: string;

  constructor(root: string | null, snapshots: Snapshots, sessionId: string, turnId: string,
    snapshotCreated: (snapshot: Snapshot) => void, allowOutside = false, worktreeRoot?: string,
    dependencyRoot?: string,
  ) {
    this.root = root;
    this.snapshots = snapshots;
    this.sessionId = sessionId;
    this.turnId = turnId;
    this.snapshotCreated = snapshotCreated;
    this.allowOutside = allowOutside;
    this.worktreeRoot = worktreeRoot;
    this.dependencyRoot = dependencyRoot;
  }

  forWorkspace() {
    if (this.root === null) return undefined;
    return this.allowOutside
      ? new FileTools(this.root, this.snapshots, this.sessionId, this.turnId, this.snapshotCreated, false,
        this.worktreeRoot, this.dependencyRoot)
      : this;
  }

  isOutsideWorkspace(path: string, allowMissing = false, rejectLinks = false) {
    return this.resolvePath(path, allowMissing, rejectLinks).outsideWorkspace;
  }

  inspectAccess(inputPath: string, allowMissing = false, rejectLinks = false) {
    const { target, outsideWorkspace } = this.resolvePath(inputPath, allowMissing, rejectLinks);
    const grantDirectory = fileInfo(target)?.isDirectory() ? target : dirname(target);
    return { target, outsideWorkspace, grantDirectory,
      allowDirectorySessionGrant: outsideWorkspace && !isSystemOrHomeDirectory(grantDirectory) };
  }

  private resolvePath(path: string, allowMissing = false, rejectLinks = false) {
    return resolveHostPath(this.root, path, { allowMissing, rejectLinks, allowOutside: this.allowOutside,
      protectedHome: this.snapshots.home, worktreeRoot: this.worktreeRoot });
  }

  private resolve(path: string) {
    return this.resolvePath(path).target;
  }

  private displayPath(target: string) {
    return this.root && within(this.root, target) ? relative(this.root, target) : target;
  }

  private entries(path: string) {
    const directory = this.resolve(path);
    if (!fileInfo(directory)?.isDirectory()) throw new ApiError(40001, '需要目录路径');
    try {
      return readdirSync(directory, { withFileTypes: true })
        .filter(entry => entry.isDirectory() || entry.isFile());
    } catch {
      return [];
    }
  }

  private visible(path: string, rejectLinks = false) {
    try {
      this.resolvePath(path, false, rejectLinks);
      return true;
    } catch (error) {
      if (error instanceof ApiError && (error.code === 40301 || error.code === 40401)) return false;
      throw error;
    }
  }

  list({ path = '.', limit = 100 }: z.infer<typeof fsInputs.list_dir>) {
    const directory = this.resolve(path);
    const entries = this.entries(directory).filter(entry => this.visible(join(directory, entry.name)));
    return {
      entries: entries.slice(0, limit).map(entry => ({
        name: entry.name, path: this.displayPath(join(directory, entry.name)),
        kind: entry.isDirectory() ? 'directory' : 'file',
      })),
      truncated: entries.length > limit,
    };
  }

  search({ path = '.', query, limit = 100 }: z.infer<typeof fsInputs.search_files>) {
    const start = this.resolve(path);
    const pattern = query.includes('*')
      ? new RegExp('^' + query.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('.*') + '$', 'iu')
      : null;
    const results: string[] = [];
    const queue = [start];
    const maxScanned = 10_000;
    // 硬时间预算：避免在超大目录（如 Rust target、node_modules）上长时间同步阻塞主线程，导致工具不返回、停止也卡死。
    const deadline = Date.now() + 1500;
    let scanned = 0;
    while (queue.length) {
      if (Date.now() > deadline) return { paths: results, truncated: true };
      const directory = queue.pop()!;
      for (const entry of this.entries(directory)) {
        if (++scanned > maxScanned || results.length === limit) return { paths: results, truncated: true };
        const target = join(directory, entry.name);
        if (!this.visible(target)) continue;
        if (entry.isDirectory() && !ignoredTextDirectories.has(entry.name)) queue.push(target);
        if (entry.isFile() && (pattern ? pattern.test(entry.name) : entry.name.toLowerCase().includes(query.toLowerCase()))) {
          results.push(this.displayPath(target));
        }
      }
    }
    return { paths: results, truncated: false };
  }

  async searchText({ path = '.', query, limit = 40, contextLines = 2, caseSensitive = true }: z.infer<typeof fsInputs.search_text>,
    signal?: AbortSignal): Promise<TextSearchResult> {
    const matches: TextSearchMatch[] = [];
    let scannedFiles = 0;
    let scannedBytes = 0;
    const finish = (truncatedReason: TextSearchResult['truncatedReason'] = 'none'): TextSearchResult => ({
      query, matches, scannedFiles, scannedBytes, truncated: truncatedReason !== 'none', truncatedReason, noMatch: matches.length === 0,
    });
    if (signal?.aborted) return finish('aborted');

    const { target: start, outsideWorkspace } = this.resolvePath(path, false, true);
    const startInfo = fileInfo(start);
    if (!startInfo) throw new ApiError(40401, '目标文件或目录不存在');
    if (!startInfo.isDirectory() && !startInfo.isFile()) throw new ApiError(40001, '需要目录或文件路径');
    const canonicalStart = realpathSync.native(start);
    const startDirectory = startInfo.isDirectory() ? canonicalStart : dirname(canonicalStart);
    const scanRoot = outsideWorkspace || !this.root ? parse(startDirectory).root : this.root;
    if (relative(scanRoot, startDirectory).split(sep).some(name => ignoredTextDirectories.has(name))) return finish();

    const needle = caseSensitive ? query : query.toLowerCase();
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const scanFile = (target: string): TextSearchResult['truncatedReason'] | undefined => {
      if (!this.visible(target, true)) return;
      if (isSensitiveWorkspaceFile(basename(target))) return;
      const info = fileInfo(target);
      if (!info?.isFile() || info.size > maxTextFileBytes) return;
      if (scannedFiles === maxTextScanFiles) return 'file_limit';
      const remainingBytes = maxTextScanBytes - scannedBytes;
      if (info.size > remainingBytes) return 'byte_limit';
      let state: ReturnType<typeof readFileState>;
      try {
        state = readFileState(target, Math.min(maxTextFileBytes, remainingBytes));
      } catch (error) {
        if ((error instanceof ApiError && [40001, 40301, 40901].includes(error.code)) ||
            ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
        throw error;
      }
      if (!state || state.bytes.includes(0)) return;
      let content: string;
      try {
        content = decoder.decode(state.bytes);
      } catch {
        // 解码失败的文件按二进制文件跳过。
        return;
      }
      scannedFiles++;
      scannedBytes += state.bytes.length;
      const lines = content.split(/\r\n|\n|\r/u);
      if (lines.at(-1) === '') lines.pop();
      const display = this.displayPath(target);
      for (const [index, line] of lines.entries()) {
        if (!(caseSensitive ? line : line.toLowerCase()).includes(needle)) continue;
        matches.push({
          path: display, line: index + 1, lineText: textSearchSnippet(line),
          before: lines.slice(Math.max(0, index - contextLines), index).map(textSearchSnippet),
          after: lines.slice(index + 1, index + contextLines + 1).map(textSearchSnippet),
        });
        if (matches.length === limit) return 'match_limit';
      }
    };

    if (startInfo.isFile()) return finish(scanFile(start));

    const pending = [start];
    let visited = 0;
    while (pending.length) {
      // 定期交还事件循环，让运行时能够接收入站取消请求。
      if (++visited % 16 === 0) await yieldToEventLoop();
      if (signal?.aborted) return finish('aborted');
      const directory = pending.pop()!;
      if (!this.visible(directory, true)) continue;
      const entries = opendirSync(directory);
      try {
        let entry;
        while ((entry = entries.readSync())) {
          if (++visited % 16 === 0) await yieldToEventLoop();
          if (signal?.aborted) return finish('aborted');
          if (entry.isSymbolicLink()) continue;
          const target = join(directory, entry.name);
          if (entry.isDirectory() && !ignoredTextDirectories.has(entry.name)) pending.push(target);
          if (entry.isFile()) {
            const reason = scanFile(target);
            if (reason) return finish(reason);
          }
        }
      } finally {
        entries.closeSync();
      }
    }
    return finish();
  }

  private resolveDependencyTarget({ packageName, path }: Pick<z.infer<typeof fsInputs.search_dependency>, 'packageName' | 'path'>) {
    if (!this.root) throw new ApiError(40301, '依赖源码检索只能用于绑定项目目录的工作区');
    let workspaceRoot: string;
    try { workspaceRoot = realpathSync.native(this.root); }
    catch { throw new ApiError(40301, '工作区真实路径无法验证'); }

    if (packageName) {
      if (!packageNamePattern.test(packageName)) {
        throw new ApiError(40001, '依赖包名格式无效，只能填写 npm 包名或 @scope/name');
      }
      for (const sourceRoot of [this.root, this.dependencyRoot].filter((value): value is string => Boolean(value))) {
        const modulesLink = join(sourceRoot, 'node_modules');
        if (!fileInfo(modulesLink)) continue;
        let modules: string;
        try {
          modules = realpathSync.native(modulesLink);
          const canonicalSource = realpathSync.native(sourceRoot);
          if (!within(canonicalSource, modules) || hostPathProtection(modules, this.snapshots.home, this.worktreeRoot)) {
            throw new ApiError(40301, 'node_modules 链接指向工作区之外或受保护路径');
          }
        } catch (error) {
          if (error instanceof ApiError) throw error;
          continue;
        }
        let target: string;
        try { target = realpathSync.native(join(modules, ...packageName.split('/'))); }
        catch { continue; }
        if (!within(modules, target) || hostPathProtection(target, this.snapshots.home, this.worktreeRoot)) {
          throw new ApiError(40301, '依赖包链接指向工作区依赖根之外');
        }
        if (!fileInfo(target)?.isDirectory()) continue;
        return {
          target,
          allowedRoot: modules,
          displayBase: 'node_modules/' + packageName,
          scope: { kind: 'package' as const, name: packageName, path: 'node_modules/' + packageName },
        };
      }
      throw new ApiError(40401, '未找到该依赖包，请确认 node_modules 已安装且包名正确');
    }

    if (!path || isAbsolute(path) || /^[A-Za-z]:/u.test(path) ||
        (process.platform !== 'win32' && path.includes('\\'))) {
      throw new ApiError(40301, '依赖源码目录必须是工作区内的明确相对路径');
    }
    const parts = path.split(/[\\/]/u).filter(Boolean);
    if (!parts.length || parts.some(part => !isPortablePathSegment(part))) {
      throw new ApiError(40301, '依赖源码目录必须位于工作区内且不得包含上级跳转');
    }
    const requested = resolve(workspaceRoot, ...parts);
    if (!within(workspaceRoot, requested)) throw new ApiError(40301, '依赖源码目录越界');
    let target: string;
    try { target = realpathSync.native(requested); }
    catch { throw new ApiError(40401, '依赖源码目录不存在'); }
    if (!within(workspaceRoot, target) || hostPathProtection(target, this.snapshots.home, this.worktreeRoot)) {
      throw new ApiError(40301, '目录链接指向工作区之外或受保护路径');
    }
    if (!fileInfo(target)?.isDirectory()) throw new ApiError(40001, '需要明确的依赖源码目录');
    return {
      target,
      allowedRoot: workspaceRoot,
      displayBase: parts.join('/'),
      scope: { kind: 'directory' as const, name: parts.at(-1)!, path: parts.join('/') },
    };
  }

  inspectDependency(input: Pick<z.infer<typeof fsInputs.search_dependency>, 'packageName' | 'path'>) {
    const resolved = this.resolveDependencyTarget(input);
    return { riskLevel: 'L1' as const, commandOrPath: resolved.scope.path, outsideWorkspace: false };
  }

  async searchDependency({
    packageName, path, query, limit = 30, contextLines = 2, caseSensitive = true,
  }: z.infer<typeof fsInputs.search_dependency>, signal?: AbortSignal): Promise<DependencySearchResult> {
    const resolved = this.resolveDependencyTarget({ packageName, path });
    const matches: TextSearchMatch[] = [];
    let scannedFiles = 0;
    let scannedBytes = 0;
    const finish = (truncatedReason: TextSearchResult['truncatedReason'] = 'none'): DependencySearchResult => ({
      query,
      scope: { ...resolved.scope, maxFiles: maxDependencyFiles, maxBytes: maxDependencyBytes },
      matches,
      scannedFiles,
      scannedBytes,
      truncated: truncatedReason !== 'none',
      truncatedReason,
      noMatch: matches.length === 0,
    });
    if (signal?.aborted) return finish('aborted');

    const needle = caseSensitive ? query : query.toLowerCase();
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const scanFile = (canonicalPath: string, relativePath: string): TextSearchResult['truncatedReason'] | undefined => {
      if (sensitiveDependencyFile(basename(canonicalPath))) return;
      const info = fileInfo(canonicalPath);
      if (!info?.isFile() || info.size > maxDependencyFileBytes) return;
      if (scannedFiles === maxDependencyFiles) return 'file_limit';
      const remainingBytes = maxDependencyBytes - scannedBytes;
      if (info.size > remainingBytes) return 'byte_limit';
      let state: ReturnType<typeof readFileState>;
      try { state = readFileState(canonicalPath, Math.min(maxDependencyFileBytes, remainingBytes)); }
      catch {
        // 单个依赖文件在扫描期间消失或不可读时跳过；不扩大权限，也不终止整个检索。
        return;
      }
      if (!state || state.bytes.includes(0)) return;
      let content: string;
      try { content = decoder.decode(state.bytes); }
      catch { return; }
      scannedFiles++;
      scannedBytes += state.bytes.length;
      const lines = content.split(/\r\n|\n|\r/u);
      if (lines.at(-1) === '') lines.pop();
      const display = resolved.displayBase + (relativePath ? '/' + relativePath.replaceAll(sep, '/') : '');
      for (const [index, line] of lines.entries()) {
        if (!(caseSensitive ? line : line.toLowerCase()).includes(needle)) continue;
        matches.push({
          path: display,
          line: index + 1,
          lineText: textSearchSnippet(line),
          before: lines.slice(Math.max(0, index - contextLines), index).map(textSearchSnippet),
          after: lines.slice(index + 1, index + contextLines + 1).map(textSearchSnippet),
        });
        if (matches.length === limit) return 'match_limit';
      }
    };

    const pending: Array<{ directory: string; relativePath: string }> = [{ directory: resolved.target, relativePath: '' }];
    const visited = new Set<string>([resolved.target]);
    let visitedEntries = 0;
    while (pending.length) {
      const current = pending.pop()!;
      if (++visitedEntries % 16 === 0) await yieldToEventLoop();
      if (signal?.aborted) return finish('aborted');
      const entries = opendirSync(current.directory);
      try {
        let entry;
        while ((entry = entries.readSync())) {
          if (++visitedEntries % 16 === 0) await yieldToEventLoop();
          if (signal?.aborted) return finish('aborted');
          const name = entry.name;
          const relativePath = current.relativePath ? current.relativePath + '/' + name : name;
          if (entry.isDirectory() && dependencyIgnoredDirectories.has(name)) continue;
          if (entry.isFile() && sensitiveDependencyFile(name)) continue;
          const lexicalPath = join(current.directory, name);
          let canonicalPath: string;
          try { canonicalPath = realpathSync.native(lexicalPath); }
          catch { continue; }
          if (!within(resolved.allowedRoot, canonicalPath) ||
              hostPathProtection(canonicalPath, this.snapshots.home, this.worktreeRoot)) {
            throw new ApiError(40301, '依赖目录中的链接指向批准根之外，已停止检索');
          }
          if (entry.isDirectory() || entry.isSymbolicLink() && fileInfo(canonicalPath)?.isDirectory()) {
            if (entry.isSymbolicLink() && dependencyIgnoredDirectories.has(basename(canonicalPath))) continue;
            if (!visited.has(canonicalPath)) {
              visited.add(canonicalPath);
              pending.push({ directory: canonicalPath, relativePath });
            }
            continue;
          }
          if (entry.isFile() || entry.isSymbolicLink() && fileInfo(canonicalPath)?.isFile()) {
            if (sensitiveDependencyFile(name)) continue;
            const reason = scanFile(canonicalPath, relativePath);
            if (reason) return finish(reason);
          }
        }
      } finally {
        entries.closeSync();
      }
    }
    return finish();
  }

  read({ path, startLine = 1, endLine }: z.infer<typeof fsInputs.read_file>) {
    if (endLine !== undefined && endLine < startLine) throw new ApiError(40001, '结束行不能早于起始行');
    const file = this.resolve(path);
    const content = this.text(file);
    const lines = content.split(/\r\n|\n|\r/u);
    if (lines.at(-1) === '') lines.pop();
    const end = Math.min(endLine ?? startLine + 399, startLine + 399, lines.length);
    const selected = lines.slice(startLine - 1, end).join('\n');
    return { path: this.displayPath(file), startLine, endLine: end, totalLines: lines.length,
      content: selected.slice(0, 32_000), truncated: selected.length > 32_000 || end < Math.min(lines.length, endLine ?? Infinity) };
  }

  write({ path, content }: z.infer<typeof fsInputs.write_file>) {
    return this.save(path, content);
  }

  patch({ path, patch }: z.infer<typeof fsInputs.patch_file>) {
    const content = this.text(this.resolvePath(path, false, true).target);
    let updated: string | false;
    try {
      const sections = parsePatch(patch);
      if (sections.length !== 1 || !sections[0].hunks.length) throw new Error('需要单文件补丁');
      updated = applyPatch(content, sections[0]);
    } catch {
      throw new ApiError(40001, '补丁必须是单文件 Unified Diff');
    }
    if (updated === false) throw new ApiError(40001, '补丁与当前文件不匹配');
    return this.save(path, updated, content);
  }

  private save(path: string, content: string, expected?: string) {
    if (this.root === null && !this.allowOutside) throw new ApiError(40301, '个人空间路径未授权');
    const snapshot = this.snapshots.write(this.sessionId, this.turnId, this.root, path, content, expected, this.allowOutside, this.worktreeRoot);
    if (snapshot.id) this.snapshotCreated(snapshot);
    return { path: snapshot.filePath, snapshotId: snapshot.id ?? undefined, additions: snapshot.additions, deletions: snapshot.deletions };
  }

  private text(file: string) {
    const state = readFileState(file);
    if (!state) throw new ApiError(40401, '文件不存在');
    try {
      if (state.bytes.includes(0)) throw new Error('二进制文件');
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(state.bytes);
    } catch {
      throw new ApiError(40001, '仅支持 UTF-8 文本文件');
    }
  }
}
