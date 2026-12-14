import { resolve } from 'node:path';
import { deliverablePath } from '../../common/deliverable.ts';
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

export function sourcePath(root: string | null, input: string) {
  const name = input.replaceAll('\\', '/');
  const target = root ? resolve(root, name) : name;
  return target;
}

type Source = [seq: number, kind: string, path: string, turn: string, ref: string, value: string, created: string];

// 检查点可在完成或撤销时改变。解析只保留文件名与状态，用队列标识避免写回过期结果。
export function indexCheckpointPaths(store: Store, sid: string, check?: () => void) {
  const pending = store.db.prepare('SELECT checkpoint_id,token FROM file_checkpoint_pending WHERE session_id=? LIMIT 1');
  const paths = store.db.prepare(`SELECT f.value ->> 'filePath' AS path,coalesce(f.value ->> 'isNew',0) AS is_new,
    coalesce(f.value ->> 'isDeleted',0) AS deleted,coalesce(f.value ->> 'reverted',0) AS undone
    FROM git_checkpoints c,json_each(c.files_json) f WHERE c.id=? AND c.after_tree IS NOT NULL`);
  const insert = store.db.prepare('INSERT OR REPLACE INTO file_checkpoint_paths VALUES(?,?,?,?,?,?)');
  let count = 0;
  for (;;) {
    check?.();
    const job = pending.get(sid);
    if (!job) return count;
    const rows = paths.all(job.checkpoint_id);
    check?.();
    store.transaction(() => {
      if (!store.run('DELETE FROM file_checkpoint_pending WHERE checkpoint_id=? AND token=?', job.checkpoint_id, job.token).changes) return;
      store.run('DELETE FROM file_checkpoint_paths WHERE checkpoint_id=?', job.checkpoint_id);
      for (const row of rows) {
        check?.();
        insert.run(job.checkpoint_id, sid, row.path, row.is_new, row.deleted, row.undone);
      }
      count++;
    });
  }
}

// 在工作线程按需或空闲时补齐索引，解析正文期间不持有写锁。取消后从最后一批继续。
export function indexFileSources(store: Store, sid: string, check?: () => void, pause?: (scanned: number) => boolean) {
  const root = store.workspace(store.session(sid).workspaceId).rootPath;
  const position = () => store.get<{ seq: number }>('SELECT seq FROM file_source_progress WHERE session_id=?', sid)?.seq ?? 0;
  const end = store.get<{ seq: number }>('SELECT coalesce(max(seq),0) AS seq FROM events WHERE session_id=?', sid)!.seq;
  let cursor = position();
  if (cursor >= end) return 0;
  const revision = () => store.get<{ version: number }>('SELECT version FROM artifact_revision WHERE id=1')!.version;
  const scan = store.db.prepare(`SELECT e.seq,e.type,e.created_at,e.id,
    CASE WHEN e.type IN ('user_message','assistant_message','snapshot_created','tool_result') THEN
      CASE WHEN octet_length(s.summary)<=1048576 THEN s.summary
           WHEN octet_length(e.payload_json)<=1048576 THEN e.payload_json END END AS body
    FROM events e LEFT JOIN event_summaries s ON s.event_id=e.id
    WHERE e.session_id=? AND e.seq>? AND e.seq<=? ORDER BY e.seq LIMIT 128`);
  const insert = store.db.prepare('INSERT INTO file_sources VALUES(?,?,?,?,?,?,?,?)');
  let scanned = 0;
  while (cursor < end && !pause?.(scanned)) {
    check?.();
    const rev = revision();
    const batch: Source[] = [];
    let next = cursor;
    for (const row of scan.iterate(sid, cursor, end)) {
      check?.();
      next = Number(row.seq);
      scanned++;
      const created = String(row.created_at);
      if (typeof row.body !== 'string') {
        if (row.type === 'assistant_message') batch.push([next, 'skipped', '', '', '', '', created]);
        continue;
      }
      const data = JSON.parse(row.body);
      const turn = typeof data?.turnId === 'string' ? data.turnId : '';
      const add = (kind: string, path = '', ref = '', value = '') => {
        if (typeof path !== 'string' || path.length > 4096 || typeof ref !== 'string' || typeof value !== 'string') return;
        if (path && (path.split(/[\\/]/u).includes('..') || /^[\\/]{2}/u.test(path))) return;
        batch.push([next, kind, path ? sourcePath(root, path) : '', turn, ref, value, created]);
      };
      if (row.type === 'user_message' && turn) {
        add('task', '', turn, typeof data.content === 'string' ? data.content.trim().slice(0, 100) : '');
      } else if (row.type === 'assistant_message' && typeof data?.content === 'string') {
        const unique = new Set<string>();
        for (const path of mentionedFiles(data.content)) {
          if (unique.size >= 5000) { add('skipped'); break; }
          if (!unique.has(path)) add('mention', path, String(row.id));
          unique.add(path);
        }
      } else if (row.type === 'snapshot_created' && (data?.source === 'export' || data?.source === 'restore' || data?.source === 'copy')) {
        add('snapshot', data.snapshot?.filePath, data.snapshot?.id, data.source);
      } else if (row.type === 'tool_result' && data?.ok) {
        if (typeof data.output?.snapshotId === 'string') add('call', '', data.output.snapshotId, data.callId);
        if (['office_export_word','office_export_spreadsheet'].includes(data.toolName)) {
          add('export', data.output?.filePath ?? data.output?.path, turn, data.callId);
        }
      }
      if (batch.length >= 512) break;
    }
    if (next === cursor) break;
    check?.();
    cursor = store.transaction(() => {
      const latest = position();
      if (revision() !== rev || latest !== cursor) return latest;
      store.run('DELETE FROM file_sources WHERE session_id=? AND seq>? AND seq<=?', sid, cursor, next);
      for (const values of batch) insert.run(sid, ...values);
      store.run(`INSERT INTO file_source_progress VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET seq=excluded.seq`, sid, next);
      return next;
    });
  }
  return scanned;
}
