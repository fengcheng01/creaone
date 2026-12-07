import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { formatPatch, structuredPatch } from 'diff';
import { fileInfo, resolveHostPath, within } from '../platform/paths.ts';
import type { Snapshot } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from './db.ts';

type FileState = { bytes: Buffer; mode: number } | null;
type SnapshotRow = Omit<Snapshot, 'isNew' | 'reverted'> & {
  isNew: number; reverted: number; sessionId: string; snapshotPath: string | null; mode: number | null;
};
const columns = 'id,session_id AS sessionId,turn_id AS turnId,file_path AS filePath,is_new AS isNew,before_hash AS beforeHash,after_hash AS afterHash,snapshot_path AS snapshotPath,mode,additions,deletions,diff_text AS diffText,reverted,created_at AS createdAt';
const hash = (file: FileState) => file ? createHash('sha256').update(file.bytes).digest('hex') : '';
const conflict = () => new ApiError(40901, '文件已被外部修改，是否确认覆盖回滚？');
const maxFileBytes = 2 * 1024 * 1024;

function publicSnapshot(row: SnapshotRow): Snapshot {
  const { id, turnId, filePath, isNew, beforeHash, afterHash, additions, deletions, diffText, reverted, createdAt } = row;
  return { id, turnId, filePath, isNew: Boolean(isNew), beforeHash, afterHash, additions, deletions, diffText, reverted: Boolean(reverted), createdAt };
}

export function readFileState(file: string, limit = maxFileBytes): FileState {
  const info = fileInfo(file);
  if (!info) return null;
  if (!info.isFile() || info.nlink > 1) throw new ApiError(40301, '仅允许操作没有硬链接的普通文件');
  if (info.size > limit) throw new ApiError(40001, '文件超过大小限制');
  const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const fd = openSync(file, flags);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink > 1 || opened.ino !== info.ino || opened.dev !== info.dev) {
      throw new ApiError(40301, '文件在读取前发生变化');
    }
    if (opened.size > limit) throw new ApiError(40001, '文件超过大小限制');
    const buffer = Buffer.allocUnsafe(opened.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (!read) break;
      length += read;
    }
    if (length !== opened.size || fstatSync(fd).mtimeMs !== opened.mtimeMs) {
      throw new ApiError(40901, '文件在读取期间发生变化');
    }
    return { bytes: buffer.subarray(0, length), mode: opened.mode & 0o777 };
  } finally {
    closeSync(fd);
  }
}

export function replaceFile(path: string, next: FileState): void {
  if (!next) {
    rmSync(path, { force: true });
    return;
  }
  const staging = join(dirname(path), '.creaone-' + randomUUID() + '.tmp');
  try {
    writeFileSync(staging, next.bytes, { flag: 'wx', mode: next.mode });
    renameSync(staging, path);
  } finally {
    rmSync(staging, { force: true });
  }
}

export class Snapshots {
  readonly home: string;
  private readonly store: Store;
  private readonly checkpointPaths = new Map<string, (path: string) => boolean>();

  constructor(store: Store, home: string) {
    this.store = store;
    this.home = home;
  }

  list(sessionId: string): Snapshot[] {
    this.store.session(sessionId);
    return this.store.all<SnapshotRow>('SELECT ' + columns + ' FROM file_snapshots WHERE session_id=? ORDER BY rowid DESC', sessionId)
      .map(publicSnapshot);
  }

  trackCheckpoint(turnId: string, covers: (path: string) => boolean) {
    this.checkpointPaths.set(turnId, covers);
    return () => { this.checkpointPaths.delete(turnId); };
  }

  private insert(row: SnapshotRow) {
    this.store.run('INSERT INTO file_snapshots VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      row.id, row.sessionId, row.turnId, row.filePath, row.isNew, row.beforeHash, row.afterHash, row.snapshotPath, row.mode,
      row.additions, row.deletions, row.diffText, row.reverted, row.createdAt);
  }

  watchExternal(sessionId: string, turnId: string, root: string | null, input: string) {
    if (this.store.workspace(this.store.session(sessionId).workspaceId).rootPath !== root) {
      throw new ApiError(40301, '无权修改该工作空间');
    }
    const options = { allowMissing: true, allowOutside: true, protectedHome: this.home, rejectLinks: true };
    const { target: path, outsideWorkspace } = resolveHostPath(root, input, options);
    const filePath = root && !outsideWorkspace ? relative(root, path) : path;
    const limit = 20 * 1024 * 1024;
    const before = readFileState(path, limit);
    return () => {
      if (resolveHostPath(root, input, options).target !== path) throw conflict();
      const after = readFileState(path, limit);
      const beforeHash = hash(before);
      const afterHash = hash(after);
      if (beforeHash === afterHash && before?.mode === after?.mode) return;
      const id = randomUUID();
      const backup = before ? join(this.home, 'snapshots', sessionId, turnId, id + '.bak') : null;
      const label = filePath.replaceAll('\\', '/').replace(/[\r\n\t]/gu, ' ');
      const binary = before?.bytes.includes(0) || after?.bytes.includes(0) ||
        (before?.bytes.length ?? 0) > maxFileBytes || (after?.bytes.length ?? 0) > maxFileBytes;
      const patch = binary ? undefined : structuredPatch(before ? 'a/' + label : '/dev/null', after ? 'b/' + label : '/dev/null',
        before?.bytes.toString('utf8') ?? '', after?.bytes.toString('utf8') ?? '', undefined, undefined, { timeout: 500 });
      const changes = patch?.hunks.flatMap(hunk => hunk.lines) ?? [];
      const preview = patch && formatPatch(patch);
      const row: SnapshotRow = {
        id, sessionId, turnId, filePath, isNew: Number(!before), beforeHash, afterHash, snapshotPath: backup, mode: before?.mode ?? null,
        additions: changes.filter(line => line.startsWith('+')).length, deletions: changes.filter(line => line.startsWith('-')).length,
        diffText: preview ? preview.length > 16_000 ? preview.slice(0, 16_000) + '\n… 差异已截断' : preview : '已保存可回滚的文件快照',
        reverted: 0, createdAt: new Date().toISOString(),
      };
      try {
        if (before && backup) {
          mkdirSync(dirname(backup), { recursive: true, mode: 0o700 });
          writeFileSync(backup, before.bytes, { flag: 'wx', mode: 0o600, flush: true });
        }
        this.insert(row);
      } catch (error) {
        if (backup) rmSync(backup, { force: true });
        throw error;
      }
      return publicSnapshot(row);
    };
  }

  write(sessionId: string, turnId: string, root: string | null, input: string, content: string | Buffer,
    expected?: string, allowOutside = false, worktreeRoot?: string):
    Snapshot | { id: null; filePath: string; additions: number; deletions: number } {
    const session = this.store.session(sessionId);
    const sessionRoot = this.store.workspace(session.workspaceId).rootPath;
    const isolated = worktreeRoot && root && within(join(this.home, 'worktrees', sessionId), worktreeRoot) && within(worktreeRoot, root);
    if (!isolated && sessionRoot !== root) throw new ApiError(40301, '无权修改该工作空间');
    const options = { allowMissing: true, allowOutside: root === null || allowOutside, protectedHome: this.home, rejectLinks: true, worktreeRoot };
    const { target: path, outsideWorkspace } = resolveHostPath(root, input, options);
    if (!fileInfo(dirname(path))?.isDirectory()) throw new ApiError(40401, '文件的上级目录不存在');
    const limit = typeof content === 'string' ? maxFileBytes : 20 * 1024 * 1024;
    const before = readFileState(path, limit);
    if (expected !== undefined && !before?.bytes.equals(Buffer.from(expected))) throw conflict();
    const after = { bytes: Buffer.from(content), mode: before?.mode ?? 0o644 };
    if (after.bytes.length > limit) throw new ApiError(40001, '文件超过大小限制');
    const filePath = !root || outsideWorkspace ? path : relative(root, path);
    const label = filePath.replaceAll('\\', '/').replace(/[\r\n\t]/gu, ' ');
    const patch = typeof content === 'string' ? structuredPatch(before ? 'a/' + label : '/dev/null', 'b/' + label,
      before?.bytes.toString('utf8') ?? '', content, undefined, undefined, { timeout: 1000 }) : undefined;
    if (typeof content === 'string' && !patch) throw new ApiError(40001, '文件改动过大，无法生成差异');
    const changes = patch?.hunks.flatMap(hunk => hunk.lines) ?? [];
    const additions = changes.filter(line => line.startsWith('+')).length;
    const deletions = changes.filter(line => line.startsWith('-')).length;
    const check = () => {
      const checked = resolveHostPath(root, input, options);
      if (checked.target !== path || hash(readFileState(path, limit)) !== hash(before)) throw conflict();
    };
    if ((isolated && !outsideWorkspace) || this.checkpointPaths.get(turnId)?.(path)) {
      check();
      replaceFile(path, after);
      return { id: null, filePath, additions, deletions };
    }
    const id = randomUUID();
    const backupDirectory = join(this.home, 'snapshots', sessionId, turnId);
    const row = {
      id, sessionId, turnId, filePath, isNew: Number(!before), beforeHash: hash(before), afterHash: hash(after),
      snapshotPath: before ? join(backupDirectory, id + '.bak') : null, mode: before?.mode ?? null,
      additions, deletions,
      diffText: patch ? formatPatch(patch) : '二进制文件，已保存可回滚快照', reverted: 0, createdAt: new Date().toISOString(),
    };
    let changed = false;
    try {
      if (before && row.snapshotPath) {
        mkdirSync(backupDirectory, { recursive: true, mode: 0o700 });
        writeFileSync(row.snapshotPath, before.bytes, { flag: 'wx', mode: 0o600, flush: true });
      }
      this.store.transaction(() => {
        check();
        this.insert(row);
        replaceFile(path, after);
        changed = true;
      });
    } catch (error) {
      if (changed) replaceFile(path, before);
      if (row.snapshotPath) rmSync(row.snapshotPath, { force: true });
      throw error;
    }
    return publicSnapshot(row);
  }

  revert(id: string, force: boolean) {
    const row = this.store.get<SnapshotRow>('SELECT ' + columns + ' FROM file_snapshots WHERE id=?', id);
    if (!row) throw new ApiError(40401, '快照不存在');
    this.restore(row.sessionId, row.reverted ? [] : [row], force);
    return { reverted: true, snapshotId: id };
  }

  revertTurn(sessionId: string, turnId: string, force: boolean) {
    this.store.session(sessionId);
    const rows = this.store.all<SnapshotRow>('SELECT ' + columns + ' FROM file_snapshots WHERE session_id=? AND turn_id=? ORDER BY rowid DESC', sessionId, turnId);
    if (!rows.length) throw new ApiError(40401, '该轮次没有快照');
    const active = rows.filter(row => !row.reverted);
    this.restore(sessionId, active, force);
    return { reverted: true, turnId, revertedIds: active.map(row => row.id) };
  }

  private restore(sessionId: string, rows: SnapshotRow[], force: boolean): void {
    const root = this.store.workspace(this.store.session(sessionId).workspaceId).rootPath;
    const plans = new Map<string, { original: FileState; next: FileState }>();
    const resolvePath = (path: string, allowOutside: boolean) => resolveHostPath(root, path, {
      allowMissing: true, allowOutside, protectedHome: this.home, rejectLinks: true,
    }).target;
    // 先模拟每一步回滚，确保后续文件冲突时尚未改变磁盘。
    for (const row of rows) {
      const path = resolvePath(row.filePath, root === null || isAbsolute(row.filePath));
      const plan = plans.get(path) ?? (() => {
        const current = readFileState(path, 20 * 1024 * 1024);
        return { original: current, next: current };
      })();
      if (!force && hash(plan.next) !== row.afterHash) throw conflict();
      plan.next = row.snapshotPath ? { bytes: readFileSync(row.snapshotPath), mode: row.mode ?? 0o644 } : null;
      if (hash(plan.next) !== row.beforeHash) throw new ApiError(50001, '快照内容损坏');
      if (plan.next && !fileInfo(dirname(path))?.isDirectory()) throw new ApiError(40401, '文件的上级目录不存在');
      plans.set(path, plan);
    }
    const applied: string[] = [];
    try {
      this.store.transaction(() => {
        for (const [path, plan] of plans) {
          const checked = resolvePath(path, true);
          if (hash(readFileState(checked, 20 * 1024 * 1024)) !== hash(plan.original)) throw conflict();
          replaceFile(checked, plan.next);
          applied.push(checked);
        }
        for (const row of rows) this.store.run('UPDATE file_snapshots SET reverted=1 WHERE id=?', row.id);
      });
    } catch (error) {
      for (const path of applied.reverse()) {
        const plan = plans.get(path)!;
        // 外部进程此时写入的新内容应保留。
        if (hash(readFileState(resolvePath(path, true), 20 * 1024 * 1024)) === hash(plan.next)) replaceFile(path, plan.original);
      }
      throw error;
    }
  }
}
