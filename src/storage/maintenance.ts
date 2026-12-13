import { statSync } from 'node:fs';
import type { DatabaseStats } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from './db.ts';
import { largeToolFilter } from './schema.ts';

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
    cacheBytes: store.get<{ n: number }>('SELECT coalesce(sum(bytes),0) AS n FROM artifact_cache')!.n,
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
      // 兼容升级前已进入三元索引的大日志，搜索仍会检查 events 中的完整内容。
      store.run(`DELETE FROM events_fts WHERE entry_id IN (SELECT id FROM events WHERE ${largeToolFilter})`);
      store.run("INSERT INTO events_fts(events_fts) VALUES('optimize')");
    });
    store.db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE)');
  } catch {
    throw new ApiError(50001, '数据库整理未完成，请检查磁盘剩余空间并在空闲时重试');
  }
  return { before, after: databaseStats(store) };
}
