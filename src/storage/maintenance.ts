import { lstatSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileInfo, workspacePath } from '../platform/paths.ts';
import type {
  DatabaseStats, Input, StorageBatchDeletion, StorageDeletion, StorageFileEntry, StorageOverview,
  StorageUsagePoint,
} from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from './db.ts';
import { versionStorage } from './version-storage.ts';

export function databaseStats(store: Store): DatabaseStats {
  const path = store.db.location()!;
  const { pages, free, pageSize } = store.get<{ pages: number; free: number; pageSize: number }>(
    'SELECT page_count AS pages, freelist_count AS free, page_size AS pageSize FROM pragma_page_count, pragma_freelist_count, pragma_page_size')!;
  const walBytes = statSync(path + '-wal', { throwIfNoEntry: false })?.size ?? 0;
  return {
    // 未做 checkpoint 时，逻辑页可能还在 WAL 中，释放量应按两个实际文件的大小计算。
    diskBytes: statSync(path).size + walBytes,
    databaseBytes: pages * pageSize,
    freeBytes: free * pageSize,
    cacheBytes: store.get<{ n: number }>(`SELECT
      (SELECT coalesce(sum(bytes),0) FROM artifact_cache) +
      (SELECT coalesce(sum(bytes),0) FROM version_excel_diff) AS n`)!.n,
    walBytes,
  };
}

// 仅由用户在空闲时发起。缓存可由原始事件和快照重建，历史与附件始终保留。
export function compactDatabase(store: Store) {
  const before = databaseStats(store);
  try {
    store.transaction(() => {
      store.run('DELETE FROM artifact_blocks');
      store.run('DELETE FROM artifact_cache');
      store.run('DELETE FROM version_excel_diff');
      // 兼容升级前已进入三元索引的大日志，搜索仍会检查 events 中的完整内容。
      store.run('DELETE FROM events_fts WHERE entry_id IN (SELECT event_id FROM log_search)');
      store.run("INSERT INTO events_fts(events_fts) VALUES('optimize')");
    });
    store.db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE)');
  } catch {
    throw new ApiError(50001, '数据库整理未完成，请检查磁盘剩余空间并在空闲时重试');
  }
  return { before, after: databaseStats(store) };
}

type ScanBudget = { remaining: number; limited: boolean };
type ScanItem = { path: string; bytes: number; modifiedAt: string };
type ScanResult = { bytes: number; files: number; incomplete: boolean; items: ScanItem[]; itemsLimited: boolean };

const maxStorageItems = 12;
const attachmentIdPattern = /^[a-f0-9]{24}$/u;
const attachmentMetaPattern = /^[a-f0-9]{24}\.json$/u;
const trendWindow = 60;
const trendRetention = 180;
const trendInterval = 6 * 60 * 60 * 1000;

function addLargest(items: ScanItem[], incoming: ScanItem[]) {
  items.push(...incoming);
  items.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
  if (items.length > maxStorageItems) items.length = maxStorageItems;
}

function scanDirectory(root: string, budget: ScanBudget, depth = 0, prefix = '',
  attachmentSidecars = false): ScanResult {
  if (depth > 8) return { bytes: 0, files: 0, incomplete: true, items: [], itemsLimited: false };
  if (!budget.remaining) {
    budget.limited = true;
    return { bytes: 0, files: 0, incomplete: false, items: [], itemsLimited: false };
  }
  const rootInfo = lstatSync(root, { throwIfNoEntry: false });
  if (!rootInfo) return { bytes: 0, files: 0, incomplete: false, items: [], itemsLimited: false };
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    return { bytes: 0, files: 0, incomplete: true, items: [], itemsLimited: false };
  }
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return { bytes: 0, files: 0, incomplete: true, items: [], itemsLimited: false };
  }
  const result: ScanResult = { bytes: 0, files: 0, incomplete: false, items: [], itemsLimited: false };
  for (const entry of entries) {
    if (!budget.remaining) {
      budget.limited = true;
      break;
    }
    budget.remaining--;
    if (entry.isSymbolicLink()) {
      result.incomplete = true;
      continue;
    }
    const path = join(root, entry.name);
    let info;
    try {
      info = lstatSync(path, { throwIfNoEntry: false });
    } catch {
      result.incomplete = true;
      continue;
    }
    if (!info || info.isSymbolicLink()) {
      result.incomplete = true;
      continue;
    }
    if (info.isDirectory()) {
      const child = scanDirectory(path, budget, depth + 1, prefix ? prefix + '/' + entry.name : entry.name,
        attachmentSidecars);
      result.bytes += child.bytes;
      result.files += child.files;
      result.incomplete ||= child.incomplete;
      addLargest(result.items, child.items);
    } else if (info.isFile() && info.nlink === 1) {
      if (attachmentSidecars && attachmentMetaPattern.test(entry.name)) {
        const companion = fileInfo(join(root, entry.name.slice(0, -5)));
        if (companion?.isFile() && companion.nlink === 1) {
          result.bytes += info.size;
          continue;
        }
      }
      result.bytes += info.size;
      result.files++;
      addLargest(result.items, [{
        path: prefix ? prefix + '/' + entry.name : entry.name,
        bytes: info.size,
        modifiedAt: new Date(info.mtimeMs).toISOString(),
      }]);
    } else {
      result.incomplete = true;
    }
  }
  result.itemsLimited = result.files > result.items.length;
  return result;
}

function attachmentName(home: string, path: string): string {
  const id = basename(path);
  if (!attachmentIdPattern.test(id)) return id;
  const metaPath = join(home, 'attachments', path) + '.json';
  const info = fileInfo(metaPath);
  if (!info?.isFile() || info.nlink !== 1 || info.size > 4096) return id;
  try {
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { name?: unknown };
    return typeof meta.name === 'string' && meta.name.trim() && meta.name.length <= 255 ? meta.name : id;
  } catch {
    return id;
  }
}

function storageItems(scan: ScanResult, area: 'attachments' | 'exports', home: string,
  titles: Map<string, string>, store: Store, sent: Map<string, Set<string>>): StorageFileEntry[] {
  return scan.items.map(item => {
    const separator = item.path.indexOf('/');
    const sessionId = separator > 0 ? item.path.slice(0, separator) : '';
    let referenced = false;
    if (area === 'attachments' && sessionId) {
      let ids = sent.get(sessionId);
      if (!ids) {
        ids = store.sentAttachmentIds(sessionId);
        sent.set(sessionId, ids);
      }
      const parts = item.path.split('/');
      referenced = parts.length === 2 && attachmentIdPattern.test(parts[1]) && ids.has(parts[1]);
    } else if (area === 'exports' && item.path) {
      const absolute = join(home, 'exports', item.path);
      referenced = Boolean(store.get('SELECT 1 AS found FROM file_snapshots WHERE file_path=? LIMIT 1', absolute) ||
        store.get('SELECT 1 AS found FROM file_moves WHERE destination=? LIMIT 1', absolute));
    }
    return {
      ...item, area, sessionId, name: area === 'attachments' ? attachmentName(home, item.path) : basename(item.path),
      sessionTitle: titles.get(sessionId) ?? (sessionId ? '未找到会话' : '未关联会话'),
      referenced,
    };
  });
}

type StorageUsageRow = {
  recordedAt: string; totalBytes: number; databaseBytes: number; historyBytes: number;
  attachmentBytes: number; exportBytes: number;
};

function readStorageTrend(store: Store): StorageUsagePoint[] {
  return store.all<StorageUsageRow>(`SELECT recorded_at AS recordedAt,total_bytes AS totalBytes,
    database_bytes AS databaseBytes,history_bytes AS historyBytes,
    attachment_bytes AS attachmentBytes,export_bytes AS exportBytes
    FROM (SELECT * FROM storage_usage_history ORDER BY recorded_at DESC,id DESC LIMIT ?)
    ORDER BY recorded_at ASC,id ASC`, trendWindow).map(row => ({
    at: row.recordedAt, totalBytes: row.totalBytes, databaseBytes: row.databaseBytes,
    historyBytes: row.historyBytes, attachmentBytes: row.attachmentBytes, exportBytes: row.exportBytes,
  }));
}

function recordStorageUsage(store: Store, overview: StorageOverview, at: number) {
  const current = {
    totalBytes: overview.totalBytes,
    databaseBytes: overview.database.diskBytes,
    historyBytes: overview.history.bytes,
    attachmentBytes: overview.attachments.bytes,
    exportBytes: overview.exports.bytes,
  };
  const last = store.get<StorageUsageRow>(`SELECT recorded_at AS recordedAt,total_bytes AS totalBytes,
    database_bytes AS databaseBytes,history_bytes AS historyBytes,
    attachment_bytes AS attachmentBytes,export_bytes AS exportBytes
    FROM storage_usage_history ORDER BY recorded_at DESC,id DESC LIMIT 1`);
  // 趋势表自身写入会带来少量 WAL 波动，数据库差异达到 256 KiB 才作为一次独立变化。
  const changed = !last || Math.abs(last.databaseBytes - current.databaseBytes) >= 256 * 1024 ||
    last.historyBytes !== current.historyBytes || last.attachmentBytes !== current.attachmentBytes ||
    last.exportBytes !== current.exportBytes;
  const elapsed = last ? at - Date.parse(last.recordedAt) : Number.POSITIVE_INFINITY;
  if (!changed && elapsed < trendInterval) return;
  store.run(`INSERT INTO storage_usage_history(recorded_at,total_bytes,database_bytes,history_bytes,
    attachment_bytes,export_bytes) VALUES(?,?,?,?,?,?)`,
  new Date(at).toISOString(), current.totalBytes, current.databaseBytes, current.historyBytes,
  current.attachmentBytes, current.exportBytes);
  store.run(`DELETE FROM storage_usage_history WHERE id NOT IN (
    SELECT id FROM storage_usage_history ORDER BY recorded_at DESC,id DESC LIMIT ?)`, trendRetention);
}

export function storageOverview(store: Store, home: string, check?: () => void): StorageOverview {
  check?.();
  const startedAt = Date.now();
  const database = databaseStats(store);
  const sessions = store.sessions();
  const history = sessions.length
    ? versionStorage(store, home, sessions[0].id, { action: 'preview', scope: 'all' }, check)
    : undefined;
  const budget: ScanBudget = { remaining: 200_000, limited: false };
  const attachments = scanDirectory(join(home, 'attachments'), budget, 0, '', true);
  const exports = scanDirectory(join(home, 'exports'), budget);
  const sessionTitles = new Map(sessions.map(session => [session.id, session.title || '未命名会话']));
  const sent = new Map<string, Set<string>>();
  check?.();
  const historyBytes = history ? history.backups + history.contents : 0;
  const rankedSessions = history
    ? history.sessions.filter(session => session.bytes > 0)
      .sort((a, b) => b.bytes - a.bytes || a.title.localeCompare(b.title))
    : [];
  const topSessions = rankedSessions.slice(0, 8);
  const actionableFiles = history
    ? history.files.filter(file => file.eligible > 0 && file.reclaimable > 0)
      .sort((a, b) => b.reclaimable - a.reclaimable || b.bytes - a.bytes ||
        a.sessionTitle.localeCompare(b.sessionTitle) || a.path.localeCompare(b.path))
    : [];
  const cleanupFiles = actionableFiles.slice(0, 8);
  const overview: StorageOverview = {
    totalBytes: database.diskBytes + historyBytes + attachments.bytes + exports.bytes,
    database,
    history: {
      bytes: historyBytes,
      backups: history?.backups ?? 0,
      contents: history?.contents ?? 0,
      count: history?.count ?? 0,
      protectedBytes: history?.protectedBytes ?? 0,
      reclaimable: history?.reclaimable ?? 0,
      sessions: topSessions,
      sessionsLimited: rankedSessions.length > topSessions.length,
      files: cleanupFiles,
      filesLimited: Boolean(history?.filesLimited || actionableFiles.length > cleanupFiles.length),
      incomplete: history?.incomplete ?? false,
    },
    attachments: {
      bytes: attachments.bytes, files: attachments.files, incomplete: attachments.incomplete,
      items: storageItems(attachments, 'attachments', home, sessionTitles, store, sent),
      itemsLimited: attachments.itemsLimited,
    },
    exports: {
      bytes: exports.bytes, files: exports.files, incomplete: exports.incomplete,
      items: storageItems(exports, 'exports', home, sessionTitles, store, sent),
      itemsLimited: exports.itemsLimited,
    },
    limited: budget.limited,
    scannedAt: new Date(startedAt).toISOString(),
    trend: [],
  };
  recordStorageUsage(store, overview, startedAt);
  overview.trend = readStorageTrend(store);
  return overview;
}

const staleStorage = () => new ApiError(40901, '存储文件已变化，请刷新后重新确认');

type StorageDeleteItem = Input<'storageDelete'>;
type PlannedDeletion = { path: string; identity: string; bytes: number };

function storageIdentity(stat: NonNullable<ReturnType<typeof fileInfo>>) {
  return [stat.dev, stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs].join(':');
}

function assertStorageIdentity(target: PlannedDeletion) {
  const stat = fileInfo(target.path);
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
      storageIdentity(stat) !== target.identity) throw staleStorage();
}

function planStorageDeletions(home: string, items: StorageDeleteItem[]): {
  entries: number;
  files: Map<string, PlannedDeletion>;
} {
  if (!items.length || items.length > 100) throw new ApiError(40001, '每次可删除 1 至 100 个存储文件');
  const selected = new Set<string>();
  const files = new Map<string, PlannedDeletion>();
  for (const item of items) {
    const root = join(home, item.area);
    const target = workspacePath(root, item.path, false);
    const stat = fileInfo(target);
    if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
        stat.size !== item.expectedBytes ||
        new Date(stat.mtimeMs).toISOString() !== item.expectedModifiedAt) throw staleStorage();
    selected.add(target);
    files.set(target, { path: target, identity: storageIdentity(stat), bytes: stat.size });
    if (item.area === 'attachments' && attachmentIdPattern.test(basename(target))) {
      const candidate = target + '.json';
      const meta = fileInfo(candidate);
      if (!meta) continue;
      if (!meta.isFile() || meta.isSymbolicLink() || meta.nlink !== 1) throw staleStorage();
      const sidecar: PlannedDeletion = {
        path: candidate, identity: storageIdentity(meta), bytes: meta.size,
      };
      const existing = files.get(candidate);
      if (existing && existing.identity !== sidecar.identity) throw staleStorage();
      files.set(candidate, sidecar);
    }
  }
  return { entries: selected.size, files };
}

function deleteStorageItems(store: Store, home: string, items: StorageDeleteItem[],
  check?: () => void): StorageBatchDeletion {
  check?.();
  const plan = planStorageDeletions(home, items);
  for (const target of plan.files.values()) assertStorageIdentity(target);
  check?.();
  let removedFiles = 0;
  let removedBytes = 0;
  for (const target of plan.files.values()) {
    assertStorageIdentity(target);
    unlinkSync(target.path);
    removedFiles++;
    removedBytes += target.bytes;
  }
  return {
    overview: storageOverview(store, home, check),
    removedBytes,
    removedFiles,
    removedEntries: plan.entries,
  };
}

export function deleteStorageEntry(store: Store, home: string, input: Input<'storageDelete'>,
  check?: () => void): StorageDeletion {
  const { removedEntries: _removedEntries, ...deletion } = deleteStorageItems(store, home, [input], check);
  return deletion;
}

export function deleteStorageEntries(store: Store, home: string, input: Input<'storageDeleteBatch'>,
  check?: () => void): StorageBatchDeletion {
  return deleteStorageItems(store, home, input.items, check);
}
