import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { formatPatch, structuredPatch } from 'diff';
import { fileInfo, isPortablePathSegment, resolveHostPath, within, workspacePath } from '../platform/paths.ts';
import type {
  FileConflictConfirmation, FileConflictPreview, FileConflictPreviewData, Input, RevertSkippedDetail, RevertSkippedFile, Snapshot,
} from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from './db.ts';
import { hash, maxFileBytes, readFileState, replaceFile } from './file-state.ts';
import type { FileState } from './file-state.ts';
import { retainContent } from './version-content.ts';
import { WriteJournal } from './write-journal.ts';
import {
  conflictPreview, fileConflictConfirmationCovers, fileConflictConfirmationMatches,
} from './file-conflict-preview.ts';
export { readFileState, replaceFile } from './file-state.ts';

type SnapshotRow = Omit<Snapshot, 'isNew' | 'reverted'> & {
  isNew: number; reverted: number; sessionId: string; snapshotPath: string | null;
  mode: number | null; afterMode: number | null;
};
const columns = 'id,session_id AS sessionId,turn_id AS turnId,file_path AS filePath,is_new AS isNew,before_hash AS beforeHash,after_hash AS afterHash,snapshot_path AS snapshotPath,mode,additions,deletions,diff_text AS diffText,reverted,created_at AS createdAt,after_mode AS afterMode';
function conflictPreviewData(files: FileConflictPreview[]): FileConflictPreviewData {
  return {
    kind: 'rollback',
    currentLabel: '当前磁盘内容',
    incomingLabel: '确认回滚后将写入',
    files,
  };
}
const conflict = (files: FileConflictPreview[] = []) => new ApiError(
  40901,
  '文件已被外部修改，是否确认覆盖回滚？',
  undefined,
  files.length ? conflictPreviewData(files) : undefined,
);
const sameFileState = (left: FileState, right: FileState) => hash(left) === hash(right) &&
  (process.platform === 'win32' ? Boolean(left) === Boolean(right) : left?.mode === right?.mode);

function publicSnapshot(row: SnapshotRow): Snapshot {
  const { id, turnId, filePath, isNew, beforeHash, afterHash, additions, deletions, diffText, reverted, createdAt } = row;
  return { id, turnId, filePath, isNew: Boolean(isNew), beforeHash, afterHash, additions, deletions, diffText, reverted: Boolean(reverted), createdAt };
}

export class Snapshots {
  readonly home: string;
  readonly journal: WriteJournal;
  private readonly store: Store;
  private readonly checkpointPaths = new Map<string, (path: string) => boolean>();

  constructor(store: Store, home: string) {
    this.store = store;
    this.home = home;
    this.journal = new WriteJournal(store, home);
  }

  list(sessionId: string, compact = false): Snapshot[] {
    this.store.session(sessionId);
    const fields = compact ? columns.replace('diff_text AS diffText', "'' AS diffText") : columns;
    return this.store.all<SnapshotRow>('SELECT ' + fields + ' FROM file_snapshots WHERE session_id=? ORDER BY rowid DESC', sessionId)
      .map(publicSnapshot);
  }

  snapshotSession(id: string) {
    const row = this.store.get<{ sessionId: string }>(
      'SELECT session_id AS sessionId FROM file_snapshots WHERE id=?', id);
    if (!row) throw new ApiError(40401, '快照不存在');
    return row.sessionId;
  }

  /** 返回恢复会实际改写的目标；有工作区时由路由层使用工作区锁，无工作区时逐目标加锁。 */
  restoreTargets(sessionId: string, selector: { snapshotId?: string; turnId?: string }) {
    const session = this.store.session(sessionId);
    const root = this.store.workspace(session.workspaceId).rootPath;
    const rows = selector.snapshotId !== undefined
      ? this.store.all<SnapshotRow>('SELECT ' + columns + ' FROM file_snapshots WHERE id=? AND session_id=?',
        selector.snapshotId, sessionId)
      : selector.turnId !== undefined
        ? this.store.all<SnapshotRow>('SELECT ' + columns +
          ' FROM file_snapshots WHERE session_id=? AND turn_id=? AND reverted=0 ORDER BY rowid DESC', sessionId, selector.turnId)
        : [];
    return rows.map(row => root
      ? resolveHostPath(root, row.filePath, {
        allowMissing: true, allowOutside: isAbsolute(row.filePath), protectedHome: this.home, rejectLinks: true,
      }).target
      : !root && within(join(this.home, 'exports', sessionId), row.filePath)
        ? this.exportPath(sessionId, row.filePath)
        : resolveHostPath(root, row.filePath, {
          allowMissing: true, allowOutside: true, protectedHome: this.home, rejectLinks: true,
        }).target);
  }

  trackCheckpoint(turnId: string, covers: (path: string) => boolean) {
    this.checkpointPaths.set(turnId, covers);
    return () => { this.checkpointPaths.delete(turnId); };
  }

  // Git 检查点生成前先保留逐文件备份。若进程在这一窗口中退出，改用普通快照撤销。
  settleCheckpoint(sessionId: string, turnId: string, completed: boolean) {
    const backups = this.store.transaction(() => {
      const rows = this.store.all<{ json: string }>(`SELECT snapshot_json AS json FROM file_writes
        WHERE session_id=? AND turn_id=? AND status='applied' AND source='checkpoint'
        AND snapshot_json IS NOT NULL ORDER BY rowid`, sessionId, turnId);
      const files: string[] = [];
      for (const entry of rows) {
        const row = JSON.parse(entry.json) as SnapshotRow;
        if (!completed) this.insert(row);
        else if (row.snapshotPath && row.snapshotPath === join(this.home, 'snapshots', sessionId, turnId, row.id + '.bak')) {
          files.push(row.snapshotPath);
        }
        this.journal.finish(row.id, 'applied');
      }
      return files;
    });
    for (const path of backups) {
      try { rmSync(path, { force: true }); } catch { /* 会话删除时再次清理 */ }
    }
  }

  recover() {
    const pending = this.store.all<{ sessionId: string; turnId: string }>(`SELECT DISTINCT session_id AS sessionId,
      turn_id AS turnId FROM file_writes WHERE source='checkpoint' AND status='applied' AND snapshot_json IS NOT NULL`);
    for (const { sessionId, turnId } of pending) {
      this.settleCheckpoint(sessionId, turnId, Boolean(this.store.turnCheckpoint(sessionId, turnId)));
    }
    this.journal.recover();
  }

  private insert(row: SnapshotRow) {
    this.store.run('INSERT INTO file_snapshots VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      row.id, row.sessionId, row.turnId, row.filePath, row.isNew, row.beforeHash, row.afterHash, row.snapshotPath, row.mode,
      row.additions, row.deletions, row.diffText, row.reverted, row.createdAt, row.afterMode ?? null);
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
        reverted: 0, createdAt: new Date().toISOString(), afterMode: after?.mode ?? null,
      };
      try {
        if (before && backup) {
          mkdirSync(dirname(backup), { recursive: true, mode: 0o700 });
          writeFileSync(backup, before.bytes, { flag: 'wx', mode: 0o600, flush: true });
        }
        if (after && !outsideWorkspace && (!patch || (preview?.length ?? 0) > 16000)) {
          retainContent(this.home, sessionId, afterHash, after.bytes);
        }
        this.store.transaction(() => this.insert(row));
      } catch (error) {
        if (backup) rmSync(backup, { force: true });
        throw error;
      }
      return publicSnapshot(row);
    };
  }

  private exportPath(sessionId: string, input: string) {
    if (!isPortablePathSegment(sessionId) || !isPortablePathSegment(basename(input)) || !/\.(xlsx|docx)$/iu.test(input)) {
      throw new ApiError(40301, '无效的导出文件');
    }
    const folder = workspacePath(this.home, join('exports', sessionId));
    const target = workspacePath(folder, input, true);
    if (dirname(target) !== folder) throw new ApiError(40301, '无权访问其他导出目录');
    return target;
  }

  write(sessionId: string, turnId: string, root: string | null, input: string, content: string | Buffer,
    expected?: string, allowOutside = false, worktreeRoot?: string,
    version?: { personalExport: boolean; currentHash?: string }):
    Snapshot | { id: null; filePath: string; additions: number; deletions: number } {
    const session = this.store.session(sessionId);
    const sessionRoot = this.store.workspace(session.workspaceId).rootPath;
    const isolated = worktreeRoot && root && within(join(this.home, 'worktrees', sessionId), worktreeRoot) && within(worktreeRoot, root);
    if (!isolated && sessionRoot !== root) throw new ApiError(40301, '无权修改该工作空间');
    const options = { allowMissing: true, allowOutside: root === null || allowOutside, protectedHome: this.home, rejectLinks: true, worktreeRoot };
    const personal = !root && version?.personalExport;
    const resolveTarget = () => personal
      ? { target: this.exportPath(sessionId, input), outsideWorkspace: true }
      : resolveHostPath(root, input, options);
    const { target: path, outsideWorkspace } = resolveTarget();
    if (!fileInfo(dirname(path))?.isDirectory()) throw new ApiError(40401, '文件的上级目录不存在');
    const limit = typeof content === 'string' ? maxFileBytes : 20 * 1024 * 1024;
    const before = readFileState(path, limit);
    if (version?.currentHash !== undefined && hash(before) !== version.currentHash) {
      throw new ApiError(40901, '文件已变化，请重新比较版本');
    }
    if (expected !== undefined && !before?.bytes.equals(Buffer.from(expected))) throw conflict();
    const after = { bytes: Buffer.from(content), mode: before?.mode ?? (personal ? 0o600 : 0o644) };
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
      const checked = resolveTarget();
      const current = readFileState(checked.target, limit);
      if (checked.target !== path || hash(current) !== hash(before) || current?.mode !== before?.mode) throw conflict();
    };
    // 隔离工作树的内容仅在采纳时进入主项目，按合并计划统一登记。
    if (isolated && !outsideWorkspace) {
      replaceFile(path, after, check);
      return { id: null, filePath, additions, deletions };
    }
    const id = randomUUID();
    const backupDirectory = join(this.home, 'snapshots', sessionId, turnId);
    const row = {
      id, sessionId, turnId, filePath, isNew: Number(!before), beforeHash: hash(before), afterHash: hash(after),
      snapshotPath: before ? join(backupDirectory, id + '.bak') : null, mode: before?.mode ?? null,
      additions, deletions,
      diffText: patch ? formatPatch(patch) : '二进制文件，已保存可回滚快照', reverted: 0, createdAt: new Date().toISOString(),
      afterMode: before ? after.mode : after.mode & ~process.umask(),
    };
    const checkpoint = Boolean(this.checkpointPaths.get(turnId)?.(path));
    let changed = false;
    try {
      if (before && row.snapshotPath) {
        mkdirSync(backupDirectory, { recursive: true, mode: 0o700 });
        writeFileSync(row.snapshotPath, before.bytes, { flag: 'wx', mode: 0o600, flush: true });
      }
      if (!patch && !checkpoint && (personal || !outsideWorkspace)) {
        retainContent(this.home, sessionId, row.afterHash, after.bytes);
      }
      this.journal.prepare(sessionId, turnId, filePath, before, after, { id, json: JSON.stringify(row), checkpoint });
      this.store.transaction(() => {
        if (!checkpoint) this.insert(row);
        replaceFile(path, after, check, { exclusive: version?.currentHash === '' });
        changed = true;
        this.journal.finish(id, 'applied', checkpoint);
      });
    } catch (error) {
      if (changed) {
        // 磁盘已改而数据库未提交时保留写入意图，避免覆盖随后发生的外部改动。
        this.store.run('UPDATE file_writes SET needs_review=1 WHERE id=?', id);
      } else {
        this.journal.finish(id, 'failed');
        if (row.snapshotPath) rmSync(row.snapshotPath, { force: true });
      }
      throw error;
    }
    if (checkpoint) return { id: null, filePath, additions, deletions };
    return publicSnapshot(row);
  }

  resolveWrite(sessionId: string, id: string, input: Input<'recoverWrite'>) {
    let discardedBackup: string | undefined;
    const result = this.store.transaction(() => {
      const { row, review, root } = this.journal.lookup(sessionId, id);
      const stale = () => new ApiError(40901, '文件状态已变化，请重新核对');
      if (review.observedHash !== input.observedHash) throw stale();
      const apply = input.decision === 'apply';
      if (apply && !review.canApply) throw stale();
      const applied = apply || review.state === 'applied';
      let snapshot: Snapshot | undefined;
      if (applied && row.snapshot) {
        const saved = JSON.parse(row.snapshot) as SnapshotRow;
        if (saved.id !== row.id || saved.sessionId !== sessionId || saved.filePath !== row.filePath ||
            saved.afterHash !== row.afterHash || saved.beforeHash !== row.beforeHash) throw stale();
        this.insert(saved);
        snapshot = publicSnapshot(saved);
        if (apply) {
          if (!root || !row.proposed || row.afterMode === null) throw stale();
          const next = { bytes: Buffer.from(row.proposed), mode: row.afterMode };
          if (hash(next) !== row.afterHash) throw stale();
          const resolvePath = () => resolveHostPath(root, row.filePath, {
            protectedHome: this.home, allowMissing: true, rejectLinks: true,
          }).target;
          const path = resolvePath();
          replaceFile(path, next, () => {
            if (resolvePath() !== path) throw stale();
            const current = readFileState(path, 20 * 1024 * 1024);
            if (hash(current) !== row.beforeHash || (current?.mode ?? null) !== row.beforeMode) throw stale();
          });
        }
      } else if (apply) throw stale();
      else if (!applied && row.snapshot && row.beforeHash) {
        discardedBackup = join(this.home, 'snapshots', sessionId, row.turnId, id + '.bak');
      }
      this.journal.finish(id, applied ? 'applied' : 'kept');
      this.store.append(sessionId, 'system', 'write_recovered', {
        turnId: row.turnId, writeId: id, filePath: row.filePath, decision: input.decision, state: review.state,
      });
      return { applied, snapshot };
    });
    if (discardedBackup) {
      try { rmSync(discardedBackup, { force: true }); } catch { /* 会话删除时再次清理 */ }
    }
    return result;
  }

  revert(id: string, force: boolean, confirmation?: FileConflictConfirmation) {
    const row = this.store.get<SnapshotRow>('SELECT ' + columns + ' FROM file_snapshots WHERE id=?', id);
    if (!row) throw new ApiError(40401, '快照不存在');
    const result = this.restore(row.sessionId, row.reverted ? [] : [row], force, confirmation);
    return { ...result, reverted: Boolean(row.reverted || result.reverted), snapshotId: id };
  }

  revertTurn(sessionId: string, turnId: string, force: boolean, confirmation?: FileConflictConfirmation) {
    this.store.session(sessionId);
    const rows = this.store.all<SnapshotRow>('SELECT ' + columns + ' FROM file_snapshots WHERE session_id=? AND turn_id=? ORDER BY rowid DESC', sessionId, turnId);
    if (!rows.length) throw new ApiError(40401, '该轮次没有快照');
    const active = rows.filter(row => !row.reverted);
    const result = this.restore(sessionId, active, force, confirmation);
    return { ...result, reverted: active.length === 0 || result.reverted, turnId };
  }

  private planRestore(row: SnapshotRow, current: FileState, path: string):
    | { kind: 'apply'; next: FileState; conflict: boolean }
    | { kind: 'skip'; reason: 'changed' | 'unverified'; detail: RevertSkippedDetail } {
    const expectedFile = row.afterHash !== '';
    // 新快照能证明写后权限。用户之后只改了权限也属于后续修改，不能用整轮 force 静默覆盖。
    if (expectedFile && process.platform !== 'win32' && typeof row.afterMode === 'number' &&
        (!current || current.mode !== row.afterMode)) {
      return { kind: 'skip', reason: 'changed', detail: 'permission_changed' };
    }
    const legacyMode = expectedFile && typeof row.afterMode !== 'number';
    if (legacyMode && row.snapshotPath && !current) {
      return { kind: 'skip', reason: 'unverified', detail: 'legacy_snapshot_lacks_permission' };
    }
    const conflict = hash(current) !== row.afterHash;
    const mode = legacyMode ? current?.mode : row.mode ?? current?.mode ?? 0o644;
    const backup = this.restoredState(row, mode ?? 0o644);
    if (backup && !fileInfo(dirname(path))?.isDirectory()) throw new ApiError(40401, '文件的上级目录不存在');
    return { kind: 'apply', next: backup, conflict };
  }

  private restoredState(row: SnapshotRow, mode: number): FileState {
    const backup = row.snapshotPath ? { bytes: readFileSync(row.snapshotPath), mode } : null;
    if (hash(backup) !== row.beforeHash) throw new ApiError(50001, '快照内容损坏');
    return backup;
  }

  /**
   * 为同轮 Git 检查点与普通快照的统一回滚准备普通快照部分。
   * prepare 阶段只做读取和冲突分类；apply/rollback/commit 由统一回滚协调器调用，
   * 这样 Git 检查点失败时可以恢复已经写出的普通文件，而不是留下半轮回滚。
   */
  prepareTurnRestore(sessionId: string, turnId: string, force: boolean, collectConflicts: boolean,
    excludePaths: readonly string[] = [], confirmation?: FileConflictConfirmation) {
    this.store.session(sessionId);
    const root = this.store.workspace(this.store.session(sessionId).workspaceId).rootPath;
    const excluded = new Set(excludePaths.map(path => path.replaceAll('\\', '/')));
    const rows = this.store.all<SnapshotRow>('SELECT ' + columns +
      ' FROM file_snapshots WHERE session_id=? AND turn_id=? AND reverted=0 ORDER BY rowid DESC', sessionId, turnId);
    const candidates = rows.filter(row => !excluded.has(row.filePath.replaceAll('\\', '/')));
    const resolvePath = (path: string, allowOutside: boolean) => {
      if (!root && within(join(this.home, 'exports', sessionId), path)) return this.exportPath(sessionId, path);
      return resolveHostPath(root, path, {
        allowMissing: true, allowOutside, protectedHome: this.home, rejectLinks: true,
      }).target;
    };
    const plans = new Map<string, {
      original: FileState; next: FileState; rows: SnapshotRow[]; label: string;
    }>();
    const skipped = new Map<string, RevertSkippedFile>();
    const conflictPaths = new Set<string>();
    for (const row of candidates) {
      const path = resolvePath(row.filePath, root === null || isAbsolute(row.filePath));
      if (skipped.has(path)) continue;
      const currentPlan = plans.get(path) ?? {
        original: readFileState(path, 20 * 1024 * 1024), next: readFileState(path, 20 * 1024 * 1024),
        rows: [] as SnapshotRow[], label: row.filePath,
      };
      plans.set(path, currentPlan);
      const outcome = this.planRestore(row, currentPlan.next, path);
      if (outcome.kind === 'skip') {
        skipped.set(path, { filePath: row.filePath, reason: outcome.reason, detail: outcome.detail });
        continue;
      }
      if (outcome.conflict) conflictPaths.add(path);
      currentPlan.next = outcome.next;
      currentPlan.rows.push(row);
    }
    for (const path of skipped.keys()) plans.delete(path);
    const conflictsByPath = new Map([...plans.entries()].flatMap(([path, plan]) => conflictPaths.has(path)
      ? [[path, conflictPreview(plan.label, plan.original, plan.next)] as const] : []));
    const conflicts = [...conflictsByPath.values()];
    if (conflicts.length && (!force || !fileConflictConfirmationCovers(confirmation, conflicts))) {
      if (!collectConflicts || force) throw conflict(conflicts);
      for (const [path, preview] of conflictsByPath) {
        const plan = plans.get(path);
        if (!plan) continue;
        skipped.set(path, {
          filePath: plan.label, reason: 'conflict', detail: 'content_changed', conflict: preview,
        });
        plans.delete(path);
      }
    }
    const skippedFiles = [...skipped.values()];
    const revertedFiles = [...plans.values()].map(plan => plan.label);
    const revertedIds = [...plans.values()].flatMap(plan => plan.rows.map(row => row.id));
    const store = this.store;
    const applied: string[] = [];
    let finished = false;
    return {
      revertedFiles,
      skippedFiles,
      revertedIds,
      apply() {
        if (!plans.size) return;
        try {
          for (const [path, plan] of plans) {
            const checked = resolvePath(path, true);
            if (!sameFileState(readFileState(checked, 20 * 1024 * 1024), plan.original)) {
              throw new ApiError(40901, '文件已被外部修改，是否确认覆盖回滚？' + plan.label);
            }
            replaceFile(checked, plan.next, undefined, { preserveMode: true });
            applied.push(path);
          }
        } catch (error) {
          for (const path of applied.reverse()) {
            const plan = plans.get(path)!;
            if (sameFileState(readFileState(resolvePath(path, true), 20 * 1024 * 1024), plan.next)) {
              replaceFile(resolvePath(path, true), plan.original, undefined, { preserveMode: true });
            }
          }
          applied.length = 0;
          throw error;
        }
      },
      rollback() {
        for (const path of applied.reverse()) {
          const plan = plans.get(path)!;
          if (sameFileState(readFileState(resolvePath(path, true), 20 * 1024 * 1024), plan.next)) {
            replaceFile(resolvePath(path, true), plan.original, undefined, { preserveMode: true });
          }
        }
        applied.length = 0;
      },
      commit() {
        if (finished) return;
        for (const plan of plans.values()) {
          for (const row of plan.rows) store.run('UPDATE file_snapshots SET reverted=1 WHERE id=?', row.id);
        }
        finished = true;
      },
    };
  }

  private restore(sessionId: string, rows: SnapshotRow[], force: boolean,
    confirmation?: FileConflictConfirmation) {
    const root = this.store.workspace(this.store.session(sessionId).workspaceId).rootPath;
    const plans = new Map<string, { original: FileState; next: FileState; rows: SnapshotRow[]; label: string }>();
    const skipped = new Map<string, RevertSkippedFile>();
    const conflictPaths = new Set<string>();
    const resolvePath = (path: string, allowOutside: boolean) => {
      if (!root && within(join(this.home, 'exports', sessionId), path)) return this.exportPath(sessionId, path);
      return resolveHostPath(root, path, {
        allowMissing: true, allowOutside, protectedHome: this.home, rejectLinks: true,
      }).target;
    };
    // 先模拟每一步回滚，确保后续文件冲突时尚未改变磁盘。
    for (const row of rows) {
      const path = resolvePath(row.filePath, root === null || isAbsolute(row.filePath));
      if (skipped.has(path)) continue;
      const plan = plans.get(path) ?? {
        original: readFileState(path, 20 * 1024 * 1024), next: readFileState(path, 20 * 1024 * 1024),
        rows: [] as SnapshotRow[], label: row.filePath,
      };
      const outcome = this.planRestore(row, plan.next, path);
      if (outcome.kind === 'skip') {
        skipped.set(path, { filePath: row.filePath, reason: outcome.reason, detail: outcome.detail });
        continue;
      }
      if (outcome.conflict) conflictPaths.add(path);
      plan.next = outcome.next;
      plan.rows.push(row);
      plans.set(path, plan);
    }
    for (const path of skipped.keys()) plans.delete(path);
    const conflicts = [...plans.entries()].flatMap(([path, plan]) => conflictPaths.has(path)
      ? [conflictPreview(plan.label, plan.original, plan.next)] : []);
    if (conflicts.length && (!force || !fileConflictConfirmationMatches(confirmation, conflicts))) {
      throw conflict(conflicts);
    }
    const applied: string[] = [];
    try {
      this.store.transaction(() => {
        for (const [path, plan] of plans) {
          const checked = resolvePath(path, true);
          if (!sameFileState(readFileState(checked, 20 * 1024 * 1024), plan.original)) throw conflict();
          replaceFile(checked, plan.next, undefined, { preserveMode: true });
          applied.push(checked);
        }
        for (const plan of plans.values()) {
          for (const row of plan.rows) this.store.run('UPDATE file_snapshots SET reverted=1 WHERE id=?', row.id);
        }
      });
    } catch (error) {
      for (const path of applied.reverse()) {
        const plan = plans.get(path)!;
        // 外部进程此时写入的新内容应保留。
        if (sameFileState(readFileState(resolvePath(path, true), 20 * 1024 * 1024), plan.next)) {
          replaceFile(path, plan.original, undefined, { preserveMode: true });
        }
      }
      throw error;
    }
    const skippedFiles = [...skipped.values()];
    return {
      reverted: plans.size > 0,
      revertedFiles: [...plans.values()].map(plan => plan.label),
      revertedIds: [...plans.values()].flatMap(plan => plan.rows.map(row => row.id)),
      ...(skippedFiles.length ? { skippedFiles, partial: true } : {}),
    };
  }
}
