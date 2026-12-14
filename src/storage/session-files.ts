import { readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { deliverablePath } from '../../common/deliverable.ts';
import { isPortablePathSegment, resolveSessionFile, workspacePath } from '../platform/paths.ts';
import type { FileCatalog, SessionFile } from '../shared/contract.ts';
import type { Store } from './db.ts';

// 只提取回复里独立的行内代码、链接目标和表格单元格。命令示例不代表实际文件。
export function* mentionedFiles(content: string) {
  let fence = '';
  for (const line of content.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = '';
      continue;
    }
    if (fence || line.length > 16384) continue;
    const rest = line.replace(/\[[^\[\]\n]*\]\(([^)\n]*)\)/gu, '');
    for (const match of line.matchAll(/\[[^\[\]\n]*\]\(([^)\n]*)\)/gu)) {
      const path = deliverablePath(match[1].replace(/^<|>$/gu, ''), true);
      if (path) yield path;
    }
    for (const match of rest.matchAll(/`([^`]+)`/gu)) {
      const path = deliverablePath(match[1]);
      if (path) yield path;
    }
    if (rest.includes('|')) {
      for (const cell of rest.split('|')) {
        const path = deliverablePath(cell);
        if (path) yield path;
      }
    }
  }
}

// 在数据库工作线程中按需查询，跨越对话的历史分页。只读取路径列、助手正文和小型工具摘要。
export function sessionFiles(store: Store, home: string, sessionId: string, check?: () => void): FileCatalog {
  const { rootPath } = store.workspace(store.session(sessionId).workspaceId);
  const files = new Map<string, SessionFile>();
  const seen = new Map<string, SessionFile | undefined>();
  const rank = { mentioned: 0, modified: 1, created: 2, export: 3 };
  let skipped = false;
  let limited = false;
  const keyOf = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
  const reverted = new Set<string>();
  const turnPath = (turnId: unknown, input: string) =>
    String(turnId) + '\0' + keyOf(resolve(rootPath!, input.replaceAll('\\', '/')));
  const add = (input: unknown, source: SessionFile['source'], turnId?: unknown) => {
    check?.();
    if (typeof input !== 'string' || !input || input.length > 4096) return;
    if (rootPath && source === 'export' && reverted.has(turnPath(turnId, input))) return;
    const previous = seen.get(input);
    if (previous && rank[source] > rank[previous.source]) previous.source = source;
    if (seen.has(input)) return;
    if (seen.size >= 5000 || files.size >= 2000) { limited = true; return; }
    seen.set(input, undefined);
    try {
      const { target, stat } = resolveSessionFile(rootPath, home, sessionId, input);
      const key = keyOf(target);
      const item = files.get(key) ?? {
        path: relative(rootPath ?? join(home, 'exports', sessionId), target),
        source, modified: stat.mtimeMs, bytes: stat.size,
      };
      if (rank[source] > rank[item.source]) item.source = source;
      seen.set(input, item);
      files.set(key, item);
    } catch { /* 已移走、已撤销或未授权的文件不提供操作入口。 */ }
  };
  if (!rootPath) {
    if (!isPortablePathSegment(sessionId)) return { files: [], limited };
    const folder = workspacePath(home, join('exports', sessionId), true);
    try {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (entry.isFile() && !entry.name.startsWith('.')) add(entry.name, 'export');
        if (limited) break;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  } else {
    for (const row of store.db.prepare(`SELECT file_path AS path, is_new, reverted, turn_id FROM file_snapshots
      WHERE session_id=? ORDER BY rowid DESC`).iterate(sessionId)) {
      if (row.reverted && typeof row.path === 'string') {
        check?.();
        if (reverted.size >= 5000) { limited = true; break; }
        reverted.add(turnPath(row.turn_id, row.path));
        continue;
      }
      add(row.path, row.is_new ? 'created' : 'modified');
      if (limited) break;
    }
    // 避免将检查点的整份差异传给渲染进程。
    if (!limited) for (const row of store.db.prepare(`SELECT c.repo_root AS repo, f.value ->> 'filePath' AS path, f.value ->> 'isNew' AS is_new
      FROM git_checkpoints AS c, json_each(c.files_json) AS f
      WHERE c.session_id=? AND c.after_tree IS NOT NULL AND c.reverted=0
      AND NOT coalesce(f.value ->> 'isDeleted',0) AND NOT coalesce(f.value ->> 'reverted',0)
      ORDER BY c.rowid DESC`).iterate(sessionId)) {
      if (typeof row.path === 'string' && typeof row.repo === 'string') {
        add(join(row.repo, row.path), row.is_new ? 'created' : 'modified');
      }
      if (limited) break;
    }
    if (!limited) for (const row of store.db.prepare(`SELECT e.type, CASE WHEN octet_length(s.summary) <= 1048576 THEN s.summary
        WHEN octet_length(e.payload_json) <= 1048576 THEN e.payload_json END AS body
      FROM events e LEFT JOIN event_summaries s ON s.event_id=e.id
      WHERE e.session_id=? AND e.type IN ('assistant_message','tool_result','snapshot_created') ORDER BY e.seq DESC`).iterate(sessionId)) {
      check?.();
      if (typeof row.body !== 'string') {
        if (row.type === 'assistant_message') skipped = true;
        continue;
      }
      const payload = JSON.parse(row.body);
      if (row.type === 'assistant_message' && typeof payload?.content === 'string') {
        for (const path of mentionedFiles(payload.content)) {
          add(path, 'mentioned');
          if (limited) break;
        }
      } else if (row.type === 'snapshot_created' && payload?.source === 'export') {
        add(payload.snapshot?.filePath, 'export', payload.turnId);
      } else if (row.type === 'tool_result' && payload?.ok && ['office_export_word', 'office_export_spreadsheet'].includes(payload.toolName)) {
        add(payload.output?.filePath ?? payload.output?.path, 'export', payload.turnId);
      }
      if (limited) break;
    }
  }
  return { files: [...files.values()].sort((a, b) => b.modified - a.modified || a.path.localeCompare(b.path)), limited: limited || skipped };
}
