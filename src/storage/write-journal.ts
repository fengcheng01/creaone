import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import { fileInfo, resolveHostPath } from '../platform/paths.ts';
import { activeWorkflowStatuses } from '../shared/contract.ts';
import type { WriteRecovery } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from './db.ts';
import { hash, readFileState } from './file-state.ts';
import type { FileState } from './file-state.ts';

type Entry = Pick<WriteRecovery, 'id' | 'turnId' | 'filePath' | 'beforeHash' | 'afterHash' | 'source' | 'createdAt'> & {
  beforeMode: number | null; afterMode: number | null; status: 'prepared' | 'applied';
  hasProposal: number; backup: string | null; preview: string | null; superseded: number;
};
export interface WriteOwnershipEvidence {
  filePath: string;
  writes: Array<{
    beforeHash: string;
    afterHash: string;
    beforeMode: number | null;
    afterMode: number | null;
  }>;
}
const columns = `w.id,w.turn_id AS turnId,w.file_path AS filePath,w.created_at AS createdAt,w.source,
  w.before_hash AS beforeHash,w.after_hash AS afterHash,w.before_mode AS beforeMode,w.after_mode AS afterMode,
  w.snapshot_json ->> 'snapshotPath' AS backup, w.status,w.proposed IS NOT NULL AS hasProposal,substr(w.snapshot_json ->> 'diffText',1,16000) AS preview,
  EXISTS (SELECT 1 FROM file_writes n JOIN sessions s ON s.id=n.session_id
    WHERE s.workspace_id=(SELECT workspace_id FROM sessions WHERE id=w.session_id) AND n.file_path=w.file_path
    AND n.rowid>w.rowid AND n.status IN ('prepared','applied')) AS superseded`;

// 先独立提交意图，再由调用方把完成状态和快照/合并结果一起提交。
// 成功时清除临时正文。重启只标记待核对项，不遍历、改写项目文件。
export class WriteJournal {
  private readonly store: Store;
  private readonly home: string;

  constructor(store: Store, home: string) {
    this.store = store;
    this.home = home;
  }

  prepare(sessionId: string, turnId: string, filePath: string, before: FileState, after: FileState,
    snapshot?: { id: string; json: string; checkpoint: boolean }) {
    const id = snapshot?.id ?? randomUUID();
    this.store.run(`INSERT INTO file_writes
      (id,session_id,turn_id,file_path,source,before_hash,after_hash,before_mode,after_mode,status,proposed,snapshot_json,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,'prepared',?,?,?)`,
    id, sessionId, turnId, filePath, snapshot ? snapshot.checkpoint ? 'checkpoint' : 'file' : 'merge',
    hash(before), hash(after), before?.mode ?? null,
    after ? before ? after.mode : after.mode & ~process.umask() : null,
    snapshot && !isAbsolute(filePath) && after ? after.bytes : null, snapshot?.json ?? null, new Date().toISOString());
    return id;
  }

  finish(id: string, result: 'applied' | 'kept' | 'failed', waitForCheckpoint = false) {
    this.store.run(`UPDATE file_writes SET status=?, needs_review=0, proposed=NULL,
      snapshot_json=CASE WHEN ? THEN snapshot_json ELSE NULL END WHERE id=?`, result, Number(waitForCheckpoint), id);
  }

  /** 返回完整写入链，供检查点证明轮前、逐次写入间和最终内容都没有断点。 */
  ownership(ids: readonly string[]): WriteOwnershipEvidence[] {
    if (!ids.length) return [];
    const rows = this.store.all<{
      filePath: string; beforeHash: string; afterHash: string;
      beforeMode: number | null; afterMode: number | null;
    }>(`SELECT file_path AS filePath,before_hash AS beforeHash,after_hash AS afterHash,
      before_mode AS beforeMode,after_mode AS afterMode
      FROM file_writes WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY rowid`, ...ids);
    const grouped = new Map<string, WriteOwnershipEvidence['writes']>();
    for (const row of rows) {
      const writes = grouped.get(row.filePath) ?? [];
      writes.push({
        beforeHash: row.beforeHash,
        afterHash: row.afterHash,
        beforeMode: row.beforeMode,
        afterMode: row.afterMode,
      });
      grouped.set(row.filePath, writes);
    }
    return [...grouped].map(([filePath, writes]) => ({ filePath, writes }));
  }

  private markInterruptedTurn(sessionId: string, turnId: string) {
    // 同一轮连续编辑同一文件，只需核对最后一次写入。
    this.store.run(`UPDATE file_writes SET needs_review=1 WHERE rowid IN (
      SELECT max(rowid) FROM file_writes WHERE session_id=? AND turn_id=? AND status IN ('prepared','applied')
      GROUP BY file_path)`, sessionId, turnId);
  }

  recover() {
    this.store.transaction(() => {
      this.store.run("UPDATE file_writes SET needs_review=1 WHERE status='prepared'");
      const active = this.store.all<{ sessionId: string; turnId: string }>(`
        SELECT session_id AS sessionId,turn_id AS turnId FROM workflow_runs WHERE status IN (${activeWorkflowStatuses.map(() => '?').join(',')})
        UNION SELECT session_id,turn_id FROM dag_workflow_runs WHERE status IN ('running','awaiting_approval')
        UNION SELECT session_id,parent_turn_id FROM agent_tasks WHERE status IN ('queued','running')`, ...activeWorkflowStatuses);
      for (const row of [...this.store.unfinishedTurns(), ...active]) this.markInterruptedTurn(row.sessionId, row.turnId);
    });
  }

  private inspect(sessionId: string, root: string | null, row: Entry): WriteRecovery {
    const { id, turnId, filePath, beforeHash, afterHash, source, createdAt } = row;
    const result: WriteRecovery = { id, turnId, filePath, source, createdAt, beforeHash, afterHash,
      state: 'unavailable', observedHash: null, canApply: false };
    // 旧的工作区外授权不跨重启复用，连读取都不自动执行。
    if (!root || isAbsolute(filePath)) return result;
    try {
      if (row.status === 'prepared' && row.source !== 'merge' && beforeHash) {
        const backup = join(this.home, 'snapshots', sessionId, turnId, id + '.bak');
        if (row.backup !== backup || hash(readFileState(backup, 20 * 1024 * 1024)) !== beforeHash) return result;
      }
      const { target } = resolveHostPath(root, filePath, { protectedHome: this.home, allowMissing: true, rejectLinks: true });
      const current = readFileState(target, 20 * 1024 * 1024);
      result.observedHash = hash(current);
      const sameMode = (mode: number | null) => process.platform === 'win32' || (current?.mode ?? null) === mode;
      if (result.observedHash === afterHash && sameMode(row.afterMode)) {
        result.state = 'applied';
      } else if (row.status === 'prepared' && result.observedHash === beforeHash && sameMode(row.beforeMode)) {
        result.state = 'unchanged';
        result.canApply = Boolean(row.hasProposal && !row.superseded && fileInfo(dirname(target))?.isDirectory());
      } else result.state = 'conflict';
      if (row.preview) result.preview = row.preview;
    } catch {
      result.state = 'unavailable';
      result.canApply = false;
    }
    return result;
  }

  list(sessionId: string) {
    const root = this.store.workspace(this.store.session(sessionId).workspaceId).rootPath;
    return this.store.all<Entry>(`SELECT ${columns} FROM file_writes w
      WHERE w.session_id=? AND w.needs_review=1 ORDER BY w.rowid DESC`, sessionId).map(row => this.inspect(sessionId, root, row));
  }

  lookup(sessionId: string, id: string) {
    const root = this.store.workspace(this.store.session(sessionId).workspaceId).rootPath;
    const row = this.store.get<Entry & { proposed: Uint8Array | null; snapshot: string | null }>(
      `SELECT ${columns}, w.proposed, w.snapshot_json AS snapshot FROM file_writes w
       WHERE w.session_id=? AND w.id=? AND w.needs_review=1`, sessionId, id);
    if (!row) throw new ApiError(40401, '写入记录不存在或已经处理');
    return { root, row, review: this.inspect(sessionId, root, row) };
  }
}
