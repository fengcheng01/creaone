import { createHash, randomUUID } from 'node:crypto';
import { opendirSync, unlinkSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { fileInfo, isPortablePathSegment, workspacePath } from '../platform/paths.ts';
import type {
  Input, VersionCleanupRecord, VersionStorage, VersionStorageFile, VersionStorageSession,
} from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from './db.ts';

type Candidate = {
  sessionId: string;
  path: string;
  bytes: number;
  identity: string;
  files: string[];
};
type Bucket = Omit<VersionStorageFile, 'sessionId' | 'sessionTitle'>;
type SessionScan = {
  id: string;
  title: string;
  keep: number;
  days: number;
  backups: number;
  contents: number;
  protectedBytes: number;
  count: number;
  candidates: Candidate[];
  files: Map<string, Bucket>;
  incomplete: boolean;
};

const stale = () => new ApiError(40901, '版本或清理范围已变化，请刷新后重新确认');
const selectedKey = (sessionId: string, path: string) => sessionId + '\u0000' + path;

function addBucket(files: Map<string, Bucket>, path: string, bytes: number, protectedBytes: number,
  eligible: number, reclaimable: number) {
  const bucket = files.get(path) ?? { path, copies: 0, bytes: 0, protectedBytes: 0, eligible: 0, reclaimable: 0 };
  bucket.copies++;
  bucket.bytes += bytes;
  bucket.protectedBytes += protectedBytes;
  bucket.eligible += eligible;
  bucket.reclaimable += reclaimable;
  files.set(path, bucket);
}

// 仅统计运行时维护的两类副本。数据库补丁、Git 对象、工作空间和用户导出的文件均不在清理范围。
function collectSession(store: Store, home: string, sid: string, title: string, keep: number, days: number,
  check?: () => void): SessionScan {
  const root = store.workspace(store.session(sid).workspaceId).rootPath;
  if (!isPortablePathSegment(sid)) throw stale();
  const cutoff = Date.now() - days * 86400000;
  const scan: SessionScan = {
    id: sid, title, keep, days, backups: 0, contents: 0, protectedBytes: 0, count: 0,
    candidates: [], files: new Map(), incomplete: false,
  };
  const references = new Map<string, Set<string>>();
  const protectedKeys = new Set<string>();
  const reference = (key: string, needed: boolean, path: string) => {
    const name = root && !isAbsolute(path) ? path : basename(path);
    const paths = references.get(key) ?? new Set<string>();
    paths.add(name);
    references.set(key, paths);
    if (needed) protectedKeys.add(key);
  };
  const snapshots = store.db.prepare(`SELECT s.id, s.turn_id, s.after_hash, s.before_hash, s.reverted, s.created_at,
    coalesce(m.destination,s.file_path) AS path,
    row_number() OVER (PARTITION BY coalesce(m.destination,s.file_path) ORDER BY s.rowid DESC) AS position
    FROM file_snapshots s LEFT JOIN file_moves m ON m.session_id=s.session_id AND m.origin=s.file_path
    AND s.created_at<=m.created_at WHERE s.session_id=?`);
  for (const row of snapshots.iterate(sid)) {
    check?.();
    const recent = !keep || Number(row.position) <= keep || !(Date.parse(String(row.created_at)) < cutoff);
    if (row.after_hash) reference(String(row.after_hash) + '.bin', recent, String(row.path));
    // 写前备份还用于整轮撤销和文本补丁重建，未撤销的永不回收。
    if (row.before_hash) reference(join(String(row.turn_id), row.id + '.bak'), recent || !row.reverted, String(row.path));
  }
  for (const row of store.db.prepare(`SELECT id,turn_id,after_hash FROM file_writes WHERE session_id=?
      AND (needs_review=1 OR status='prepared' OR snapshot_json IS NOT NULL)`).iterate(sid)) {
    protectedKeys.add(join(String(row.turn_id), row.id + '.bak'));
    protectedKeys.add(row.after_hash + '.bin');
  }

  function inspect(path: string) {
    if (workspacePath(home, path) !== path) throw stale();
    const stat = fileInfo(path);
    if (!stat?.isFile() || stat.nlink !== 1) throw stale();
    return { path, bytes: stat.size, identity: [stat.dev, stat.ino, stat.size, stat.ctimeMs].join(':') };
  }
  function scanDirectory(kind: 'backups' | 'contents', folder: string, turn?: string) {
    if (!fileInfo(workspacePath(home, folder, true))) return;
    const dir = opendirSync(folder);
    try {
      for (let entry; (entry = dir.readSync());) {
        check?.();
        const { name } = entry;
        if (!isPortablePathSegment(name) || entry.isSymbolicLink()) { scan.incomplete = true; continue; }
        const path = join(folder, name);
        if (kind === 'backups' && !turn && entry.isDirectory()) { scanDirectory(kind, path, name); continue; }
        if (!entry.isFile() || !(kind === 'contents' ? /^[a-f0-9]{64}\.bin$/u : /\.bak$/u).test(name)) continue;
        const key = turn ? join(turn, name) : name;
        let file: { path: string; bytes: number; identity: string };
        try { file = inspect(path); } catch { scan.incomplete = true; continue; }
        scan[kind] += file.bytes;
        const paths = references.get(key);
        const eligible = !!paths?.size && !protectedKeys.has(key);
        const owner = eligible ? [...paths!].sort()[0] : undefined;
        for (const filePath of paths ?? []) {
          addBucket(scan.files, filePath, file.bytes, eligible ? 0 : file.bytes, eligible ? 1 : 0,
            eligible && filePath === owner ? file.bytes : 0);
        }
        scan.count++;
        if (eligible) scan.candidates.push({
          sessionId: sid, path: file.path, bytes: file.bytes, identity: file.identity, files: [...paths!],
        });
        else scan.protectedBytes += file.bytes;
      }
    } finally { dir.closeSync(); }
  }
  scanDirectory('backups', join(home, 'snapshots', sid));
  scanDirectory('contents', join(home, 'version-content', sid));
  return scan;
}

function cleanupHistory(store: Store, scope: 'session' | 'all', sid: string): VersionCleanupRecord[] {
  const fields = `id,session_id,session_title,scope,files_json,copies,released,keep_count,days,quota_bytes,created_at`;
  const rows = scope === 'all'
    ? store.all<Record<string, unknown>>(`SELECT ${fields} FROM version_cleanup ORDER BY created_at DESC,id DESC LIMIT 20`)
    : store.all<Record<string, unknown>>(`SELECT ${fields} FROM version_cleanup
        WHERE scope='session' AND session_id=? ORDER BY created_at DESC,id DESC LIMIT 20`, sid);
  return rows.map(row => ({
    id: String(row.id), sessionId: String(row.session_id), sessionTitle: String(row.session_title),
    scope: row.scope === 'all' ? 'all' : 'session', files: JSON.parse(String(row.files_json)) as string[],
    copies: Number(row.copies), released: Number(row.released), keep: Number(row.keep_count), days: Number(row.days),
    quotaBytes: Number(row.quota_bytes), createdAt: String(row.created_at),
  }));
}

export function versionStorage(store: Store, home: string, sid: string, input: Input<'versionStorage'>,
  check?: () => void): VersionStorage {
  const scope = input.scope ?? 'session';
  const current = store.session(sid);
  const saved = store.get<{ keep: number; days: number }>(
    'SELECT keep_count AS keep, days FROM version_retention WHERE session_id=?', sid);
  const savedQuota = store.get<{ quota: number }>('SELECT quota_bytes AS quota FROM version_space WHERE id=1')?.quota ?? 0;
  const keep = scope === 'session' ? input.keep ?? saved?.keep ?? 0 : 0;
  const days = scope === 'session' ? input.days ?? saved?.days ?? 0 : 0;
  const quotaBytes = input.quotaBytes ?? savedQuota;
  const targets = scope === 'all' ? store.sessions().map(session => ({ id: session.id, title: session.title }))
    : [{ id: sid, title: current.title }];
  const scans = targets.map(target => {
    const policy = target.id === sid && scope === 'session'
      ? { keep, days }
      : store.get<{ keep: number; days: number }>(
        'SELECT keep_count AS keep, days FROM version_retention WHERE session_id=?', target.id) ?? { keep: 0, days: 0 };
    return collectSession(store, home, target.id, target.title, policy.keep, policy.days, check);
  });
  const selection = input.selection ?? [];
  const selected = new Set(selection.map(item => selectedKey(item.sessionId, item.path)));
  const allCandidates = scans.flatMap(scan => scan.candidates);
  const candidates = input.selection
    ? allCandidates.filter(candidate => candidate.files.every(file => selected.has(selectedKey(candidate.sessionId, file))))
    : allCandidates;
  const affected = new Set(candidates.flatMap(candidate => candidate.files.map(file => selectedKey(candidate.sessionId, file))));
  const stats: VersionStorage = {
    scope, keep, days, quotaBytes, plan: '', backups: 0, contents: 0, protectedBytes: 0,
    affected: [], affectedCount: affected.size, count: 0, eligible: 0, reclaimable: 0, removed: 0, released: 0,
    incomplete: scans.some(scan => scan.incomplete), files: [], sessions: [], cleanup: cleanupHistory(store, scope, sid),
    selection, filesLimited: false,
  };
  const allFiles: VersionStorageFile[] = [];
  for (const scan of scans) {
    stats.backups += scan.backups;
    stats.contents += scan.contents;
    stats.protectedBytes += scan.protectedBytes;
    stats.count += scan.count;
    const eligible = scan.candidates.reduce((sum, item) => sum + item.bytes, 0);
    const session: VersionStorageSession = {
      id: scan.id, title: scan.title, copies: scan.count, bytes: scan.backups + scan.contents,
      protectedBytes: scan.protectedBytes, eligible: scan.candidates.length, reclaimable: eligible,
    };
    stats.sessions.push(session);
    for (const bucket of scan.files.values()) allFiles.push({ ...bucket, sessionId: scan.id, sessionTitle: scan.title });
  }
  allFiles.sort((a, b) => b.reclaimable - a.reclaimable || a.sessionTitle.localeCompare(b.sessionTitle) ||
    a.path.localeCompare(b.path));
  stats.files = allFiles.slice(0, 200);
  stats.filesLimited = allFiles.length > stats.files.length;
  stats.eligible = candidates.length;
  stats.reclaimable = candidates.reduce((sum, item) => sum + item.bytes, 0);
  const affectedLabels = [...affected].map(key => {
    const cut = key.indexOf('\u0000');
    const path = key.slice(cut + 1);
    if (scope === 'session') return path;
    const scan = scans.find(item => item.id === key.slice(0, cut));
    return (scan?.title ?? '会话') + ' / ' + path;
  }).sort();
  stats.affected = affectedLabels.slice(0, 8);
  stats.affectedCount = affectedLabels.length;
  const plan = {
    scope, quotaBytes, selection,
    policies: scans.map(scan => [scan.id, scan.keep, scan.days]),
    candidates: candidates.map(item => [item.sessionId, item.path, item.identity, item.bytes])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])) || String(a[1]).localeCompare(String(b[1]))),
    files: affectedLabels,
  };
  stats.plan = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  check?.();
  if (input.action === 'clean') {
    if (stats.incomplete || (scope === 'session' && !keep) || stats.plan !== input.plan) throw stale();
    for (const candidate of candidates) {
      if (inspectCandidate(home, candidate).identity !== candidate.identity) throw stale();
    }
    for (const candidate of candidates) {
      unlinkSync(candidate.path);
      stats.removed++;
      stats.released += candidate.bytes;
    }
  }
  if (input.action === 'clean' || input.action === 'save') {
    if (scope === 'session') store.run('INSERT OR REPLACE INTO version_retention VALUES(?,?,?)', sid, keep, days);
    else store.run('UPDATE version_space SET quota_bytes=?,updated_at=? WHERE id=1', quotaBytes, new Date().toISOString());
    if (input.action === 'clean' && stats.removed) {
      store.run(`INSERT INTO version_cleanup(id,session_id,session_title,scope,files_json,copies,released,
        keep_count,days,quota_bytes,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      randomUUID(), sid, current.title, scope, JSON.stringify(affectedLabels.slice(0, 200)), stats.removed, stats.released,
      keep, days, quotaBytes, new Date().toISOString());
    }
    const next = versionStorage(store, home, sid, {
      action: 'preview', scope, keep: scope === 'session' ? keep : undefined,
      days: scope === 'session' ? days : undefined, quotaBytes,
      ...(input.action !== 'clean' && input.selection ? { selection: input.selection } : {}),
    }, check);
    return { ...next, removed: stats.removed, released: stats.released };
  }
  return stats;
}

function inspectCandidate(home: string, candidate: Candidate) {
  if (workspacePath(home, candidate.path) !== candidate.path) throw stale();
  const stat = fileInfo(candidate.path);
  if (!stat?.isFile() || stat.nlink !== 1) throw stale();
  return { identity: [stat.dev, stat.ino, stat.size, stat.ctimeMs].join(':') };
}
