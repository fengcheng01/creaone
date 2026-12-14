import { createHash } from 'node:crypto';
import { opendirSync, unlinkSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { fileInfo, isPortablePathSegment, workspacePath } from '../platform/paths.ts';
import type { Input, VersionStorage } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from './db.ts';

type Candidate = { path: string; bytes: number; identity: string };
const stale = () => new ApiError(40901, '版本或清理范围已变化，请刷新后重新确认');

// 仅统计运行时维护的两类副本。数据库补丁、Git 对象、工作空间和用户导出的文件均不在清理范围。
export function versionStorage(store: Store, home: string, sid: string, input: Input<'versionStorage'>,
  check?: () => void): VersionStorage {
  const root = store.workspace(store.session(sid).workspaceId).rootPath;
  if (!isPortablePathSegment(sid)) throw stale();
  const saved = store.get<{ keep: number; days: number }>(
    'SELECT keep_count AS keep, days FROM version_retention WHERE session_id=?', sid);
  const keep = input.keep ?? saved?.keep ?? 0;
  const days = input.days ?? saved?.days ?? 0;
  const cutoff = Date.now() - days * 86400000;
  const stats: VersionStorage = { keep, days, affected: [], affectedCount: 0, plan: '', backups: 0, contents: 0, protectedBytes: 0,
    count: 0, eligible: 0, reclaimable: 0, removed: 0, released: 0, incomplete: false };
  const cleanable = new Map<string, Set<string>>();
  const affected = new Set<string>();
  const protectedFiles = new Set<string>();
  const protect = (key: string, needed: boolean, path: string) => {
    if (needed) protectedFiles.add(key);
    else {
      const paths = cleanable.get(key) ?? new Set<string>();
      paths.add(root && !isAbsolute(path) ? path : basename(path));
      cleanable.set(key, paths);
    }
  };
  const snapshots = store.db.prepare(`SELECT s.id, s.turn_id, s.after_hash, s.before_hash, s.reverted, s.created_at,
    coalesce(m.destination,s.file_path) AS path,
    row_number() OVER (PARTITION BY coalesce(m.destination,s.file_path) ORDER BY s.rowid DESC) AS position
    FROM file_snapshots s LEFT JOIN file_moves m ON m.session_id=s.session_id AND m.origin=s.file_path
    AND s.created_at<=m.created_at WHERE s.session_id=?`);
  for (const row of snapshots.iterate(sid)) {
    check?.();
    const recent = !keep || Number(row.position) <= keep || !(Date.parse(String(row.created_at)) < cutoff);
    if (row.after_hash) protect(String(row.after_hash) + '.bin', recent, String(row.path));
    // 写前备份还用于整轮撤销和文本补丁重建，未撤销的永不回收。
    if (row.before_hash) protect(join(String(row.turn_id), row.id + '.bak'), recent || !row.reverted, String(row.path));
  }
  for (const row of store.db.prepare(`SELECT id,turn_id,after_hash FROM file_writes WHERE session_id=?
      AND (needs_review=1 OR status='prepared' OR snapshot_json IS NOT NULL)`).iterate(sid)) {
    protectedFiles.add(join(String(row.turn_id), row.id + '.bak'));
    protectedFiles.add(row.after_hash + '.bin');
  }

  const candidates: Candidate[] = [];
  function inspect(path: string) {
    if (workspacePath(home, path) !== path) throw stale();
    const stat = fileInfo(path);
    if (!stat?.isFile() || stat.nlink !== 1) throw stale();
    return { path, bytes: stat.size, identity: [stat.dev, stat.ino, stat.size, stat.ctimeMs].join(':') };
  }
  function scan(kind: 'backups' | 'contents', folder: string, turn?: string) {
    if (!fileInfo(workspacePath(home, folder, true))) return;
    const dir = opendirSync(folder);
    try {
      for (let entry; (entry = dir.readSync());) {
        check?.();
        const { name } = entry;
        if (!isPortablePathSegment(name) || entry.isSymbolicLink()) { stats.incomplete = true; continue; }
        const path = join(folder, name);
        if (kind === 'backups' && !turn && entry.isDirectory()) { scan(kind, path, name); continue; }
        if (!entry.isFile() || !(kind === 'contents' ? /^[a-f0-9]{64}\.bin$/u : /\.bak$/u).test(name)) continue;
        const key = turn ? join(turn, name) : name;
        let file: Candidate;
        try { file = inspect(path); } catch { stats.incomplete = true; continue; }
        stats[kind] += file.bytes;
        stats.count++;
        if (protectedFiles.has(key) || !cleanable.has(key)) stats.protectedBytes += file.bytes;
        else {
          for (const name of cleanable.get(key)!) affected.add(name);
          candidates.push(file);
          stats.reclaimable += file.bytes;
          stats.eligible++;
        }
      }
    } finally { dir.closeSync(); }
  }
  scan('backups', join(home, 'snapshots', sid));
  scan('contents', join(home, 'version-content', sid));
  candidates.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const files = [...affected].sort();
  stats.affected = files.slice(0, 8);
  stats.affectedCount = files.length;
  stats.plan = createHash('sha256').update(JSON.stringify([sid, keep, days, candidates, files])).digest('hex');
  check?.();
  if (input.action === 'clean') {
    if (stats.incomplete || !keep || stats.plan !== input.plan) throw stale();
    for (const file of candidates) {
      if (inspect(file.path).identity !== file.identity) throw stale();
      unlinkSync(file.path);
      stats.removed++;
      stats.released += file.bytes;
    }
  }
  if (input.action !== 'preview') {
    store.run('INSERT OR REPLACE INTO version_retention VALUES(?,?,?)', sid, keep, days);
  }
  if (stats.removed) return { ...versionStorage(store, home, sid, { action: 'preview' }),
    removed: stats.removed, released: stats.released };
  return stats;
}
