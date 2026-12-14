import { readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { indexCheckpointPaths, indexFileSources } from './file-sources.ts';
import { fileInfo, isPortablePathSegment, sessionFileTarget, workspacePath } from '../platform/paths.ts';
import type { FileCatalog, SessionFile } from '../shared/contract.ts';
import type { Store } from './db.ts';

// 在数据库工作线程中按需查询，跨越对话的历史分页。只读取路径列、助手正文和小型工具摘要。
export function sessionFiles(store: Store, home: string, sessionId: string, check?: () => void): FileCatalog {
  const { rootPath } = store.workspace(store.session(sessionId).workspaceId);
  const files = new Map<string, SessionFile>();
  const deleted = new Map<string, SessionFile>();
  const base = rootPath ?? join(home, 'exports', sessionId);
  const seen = new Map<string, SessionFile | undefined>();
  const rank = { mentioned: 0, modified: 1, created: 2, export: 3 };
  let skipped = false;
  let limited = false;
  const keyOf = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
  const reverted = new Set<string>();
  const turnPath = (turnId: unknown, input: string) =>
    String(turnId) + '\0' + keyOf(resolve(rootPath!, input.replaceAll('\\', '/')));
  const add = (input: unknown, source: SessionFile['source'], turnId?: unknown, historyDate?: string, missingOnly = false) => {
    check?.();
    if (typeof input !== 'string' || !input || input.length > 4096) return;
    if (rootPath && source === 'export' && reverted.has(turnPath(turnId, input))) return;
    const previous = seen.get(input);
    if (previous && rank[source] > rank[previous.source]) previous.source = source;
    if (seen.has(input)) return;
    if (seen.size >= 5000 || files.size + deleted.size >= 2000) { limited = true; return; }
    if (!missingOnly) seen.set(input, undefined);
    try {
      const target = sessionFileTarget(rootPath, home, sessionId, input);
      const key = keyOf(target);
      const stat = fileInfo(target);
      if (!stat && historyDate && !moved.has(key) && !deleted.has(key)) {
        deleted.set(key, { path: relative(base, target), source, modified: Date.parse(historyDate), bytes: 0 });
      }
      if (missingOnly || !stat?.isFile()) return;
      const item = files.get(key) ?? {
        path: relative(base, target),
        source, modified: stat.mtimeMs, bytes: stat.size,
      };
      if (rank[source] > rank[item.source]) item.source = source;
      seen.set(input, item);
      files.set(key, item);
    } catch { /* 已移走、已撤销或未授权的文件不提供操作入口。 */ }
  };
  const moved = new Set<string>();
  for (const row of store.db.prepare('SELECT origin,destination,created_at FROM file_moves WHERE session_id=?').iterate(sessionId)) {
    check?.();
    moved.add(keyOf(resolve(base, String(row.origin))));
    add(row.destination, rootPath ? 'modified' : 'export', undefined, String(row.created_at));
  }
  if (!rootPath) {
    if (!isPortablePathSegment(sessionId)) return { files: [], deleted: [], limited };
    const folder = workspacePath(home, join('exports', sessionId), true);
    try {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (entry.isFile() && !entry.name.startsWith('.')) add(entry.name, 'export');
        if (limited) break;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  if (!limited) {
    for (const row of store.db.prepare(`SELECT file_path AS path, is_new, reverted, turn_id, created_at FROM file_snapshots
      WHERE session_id=? ORDER BY rowid DESC`).iterate(sessionId)) {
      if (row.reverted && typeof row.path === 'string') {
        check?.();
        if (reverted.size >= 5000) { limited = true; break; }
        if (rootPath) reverted.add(turnPath(row.turn_id, row.path));
      }
      add(row.path, rootPath ? (row.is_new ? 'created' : 'modified') : 'export', row.turn_id,
        String(row.created_at), Boolean(row.reverted));
      if (limited) break;
    }
    if (rootPath && !limited) indexCheckpointPaths(store, sessionId, check);
    if (rootPath && !limited) for (const row of store.db.prepare(`SELECT c.repo_root AS repo, c.created_at,
        c.reverted OR f.deleted OR f.undone AS removed, f.path, f.is_new
      FROM file_checkpoint_paths f JOIN git_checkpoints c ON c.id=f.checkpoint_id
      WHERE f.session_id=? AND c.after_tree IS NOT NULL
      ORDER BY c.rowid DESC`).iterate(sessionId)) {
      if (typeof row.path === 'string' && typeof row.repo === 'string') {
        add(join(row.repo, row.path), row.is_new ? 'created' : 'modified', undefined, String(row.created_at), Boolean(row.removed));
      }
      if (limited) break;
    }
  }
  if (rootPath && !limited) {
    indexFileSources(store, sessionId, check);
    skipped = !!store.get("SELECT 1 FROM file_sources WHERE session_id=? AND kind='skipped' LIMIT 1", sessionId);
    for (const row of store.db.prepare(`SELECT path,kind,turn_id FROM file_sources
      WHERE session_id=? AND (kind IN ('mention','export') OR (kind='snapshot' AND value='export'))
      ORDER BY seq DESC`).iterate(sessionId)) {
      add(row.path, row.kind === 'mention' ? 'mentioned' : 'export', row.turn_id);
      if (limited) break;
    }
  }
  const recent = (a: SessionFile, b: SessionFile) => b.modified - a.modified || a.path.localeCompare(b.path);
  return { files: [...files.values()].sort(recent), deleted: [...deleted.values()].sort(recent), limited: limited || skipped };
}
