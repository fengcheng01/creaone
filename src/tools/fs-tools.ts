import { opendirSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, parse, relative, sep } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { applyPatch, parsePatch } from 'diff';
import { z } from 'zod';
import { fileInfo, isSystemOrHomeDirectory, resolveHostPath, within } from '../platform/paths.ts';
import { ApiError } from '../shared/errors.ts';
import type { Snapshot } from '../shared/contract.ts';
import { readFileState } from '../storage/snapshots.ts';
import type { Snapshots } from '../storage/snapshots.ts';

const path = z.string().min(1).max(4096);
const limit = z.number().int().min(1).max(300).optional();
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

const ignoredTextDirectories = new Set(['.git', 'target', 'node_modules', 'build', 'dist', 'out', '.idea', '.mvn', '.gradle', '.creaone']);
const maxTextFileBytes = 1024 * 1024;
const maxTextScanFiles = 5000;
const maxTextScanBytes = 64 * maxTextFileBytes;
const maxTextLineLength = 400;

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

  constructor(root: string | null, snapshots: Snapshots, sessionId: string, turnId: string,
    snapshotCreated: (snapshot: Snapshot) => void, allowOutside = false, worktreeRoot?: string,
  ) {
    this.root = root;
    this.snapshots = snapshots;
    this.sessionId = sessionId;
    this.turnId = turnId;
    this.snapshotCreated = snapshotCreated;
    this.allowOutside = allowOutside;
    this.worktreeRoot = worktreeRoot;
  }

  forWorkspace() {
    if (this.root === null) return undefined;
    return this.allowOutside ? new FileTools(this.root, this.snapshots, this.sessionId, this.turnId, this.snapshotCreated, false, this.worktreeRoot) : this;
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
