import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { applyPatch, parsePatch } from 'diff';
import { z } from 'zod';
import { fileInfo, resolveHostPath, within } from '../platform/paths.ts';
import { ApiError } from '../shared/errors.ts';
import type { Snapshot } from '../shared/contract.ts';
import { readFileState } from '../storage/snapshots.ts';
import type { Snapshots } from '../storage/snapshots.ts';

const path = z.string().min(1).max(4096);
const limit = z.number().int().min(1).max(300).optional();
export const fsInputs = {
  list_dir: z.object({ path: path.optional(), limit }),
  search_files: z.object({ path: path.optional(), query: z.string().min(1).max(256), limit }),
  read_file: z.object({ path, startLine: z.number().int().positive().optional(), endLine: z.number().int().positive().optional() }),
  write_file: z.object({ path, content: z.string().max(2_000_000) }),
  patch_file: z.object({ path, patch: z.string().min(1).max(2_000_000) }),
};

export class FileTools {
  private readonly root: string;
  private readonly snapshots: Snapshots;
  private readonly sessionId: string;
  private readonly turnId: string;
  private readonly snapshotCreated: (snapshot: Snapshot) => void;
  private readonly allowOutside: boolean;

  constructor(root: string, snapshots: Snapshots, sessionId: string, turnId: string,
    snapshotCreated: (snapshot: Snapshot) => void, allowOutside = false,
  ) {
    this.root = root;
    this.snapshots = snapshots;
    this.sessionId = sessionId;
    this.turnId = turnId;
    this.snapshotCreated = snapshotCreated;
    this.allowOutside = allowOutside;
  }

  forWorkspace() {
    return this.allowOutside ? new FileTools(this.root, this.snapshots, this.sessionId, this.turnId, this.snapshotCreated) : this;
  }

  isOutsideWorkspace(path: string, allowMissing = false, rejectLinks = false) {
    return this.resolvePath(path, allowMissing, rejectLinks).outsideWorkspace;
  }

  private resolvePath(path: string, allowMissing = false, rejectLinks = false) {
    return resolveHostPath(this.root, path, { allowMissing, rejectLinks, allowOutside: this.allowOutside, protectedHome: this.snapshots.home });
  }

  private resolve(path: string) {
    return this.resolvePath(path).target;
  }

  private displayPath(target: string) {
    return within(this.root, target) ? relative(this.root, target) : target;
  }

  private entries(path: string) {
    const directory = this.resolve(path);
    if (!fileInfo(directory)?.isDirectory()) throw new ApiError(40001, '需要目录路径');
    return readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isDirectory() || entry.isFile());
  }

  private visible(path: string) {
    try {
      this.resolve(path);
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
    let scanned = 0;
    while (queue.length) {
      const directory = queue.pop()!;
      for (const entry of this.entries(directory)) {
        if (++scanned > maxScanned || results.length === limit) return { paths: results, truncated: true };
        const target = join(directory, entry.name);
        if (!this.visible(target)) continue;
        if (entry.isDirectory() && entry.name !== '.git' && entry.name !== 'node_modules') queue.push(target);
        if (entry.isFile() && (pattern ? pattern.test(entry.name) : entry.name.toLowerCase().includes(query.toLowerCase()))) {
          results.push(this.displayPath(target));
        }
      }
    }
    return { paths: results, truncated: false };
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
    const snapshot = this.snapshots.write(this.sessionId, this.turnId, this.root, path, content, expected, this.allowOutside);
    this.snapshotCreated(snapshot);
    return { path: snapshot.filePath, snapshotId: snapshot.id, additions: snapshot.additions, deletions: snapshot.deletions };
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
