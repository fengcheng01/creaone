import { lstatSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseStats, StorageOverview } from '../shared/contract.ts';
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

function scanDirectory(root: string, budget: ScanBudget, depth = 0): StorageOverview['attachments'] {
  if (depth > 8) return { bytes: 0, files: 0, incomplete: true };
  if (!budget.remaining) {
    budget.limited = true;
    return { bytes: 0, files: 0, incomplete: false };
  }
  const rootInfo = lstatSync(root, { throwIfNoEntry: false });
  if (!rootInfo) return { bytes: 0, files: 0, incomplete: false };
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return { bytes: 0, files: 0, incomplete: true };
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return { bytes: 0, files: 0, incomplete: true };
  }
  const result = { bytes: 0, files: 0, incomplete: false };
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
      const child = scanDirectory(path, budget, depth + 1);
      result.bytes += child.bytes;
      result.files += child.files;
      result.incomplete ||= child.incomplete;
    } else if (info.isFile() && info.nlink === 1) {
      result.bytes += info.size;
      result.files++;
    } else {
      result.incomplete = true;
    }
  }
  return result;
}

export function storageOverview(store: Store, home: string, check?: () => void): StorageOverview {
  check?.();
  const database = databaseStats(store);
  const sessions = store.sessions();
  const history = sessions.length
    ? versionStorage(store, home, sessions[0].id, { action: 'preview', scope: 'all' }, check)
    : undefined;
  const budget: ScanBudget = { remaining: 200_000, limited: false };
  const attachments = scanDirectory(join(home, 'attachments'), budget);
  const exports = scanDirectory(join(home, 'exports'), budget);
  check?.();
  const historyBytes = history ? history.backups + history.contents : 0;
  const rankedSessions = history
    ? history.sessions.filter(session => session.bytes > 0)
      .sort((a, b) => b.bytes - a.bytes || a.title.localeCompare(b.title))
    : [];
  const topSessions = rankedSessions.slice(0, 8);
  return {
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
      incomplete: history?.incomplete ?? false,
    },
    attachments,
    exports,
    limited: budget.limited,
    scannedAt: new Date().toISOString(),
  };
}
