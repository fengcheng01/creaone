import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { fileInfo, workspacePath } from '../platform/paths.ts';
import type {
  DatabaseStats, Input, StorageBatchDeletion, StorageDeletion, StorageDeletionItemResult,
  StorageFileEntry, StorageOverview,
  StorageRetentionArea, StorageRetentionAreaState, StorageRetentionFile, StorageRetentionPolicy,
  StorageRetentionPolicyInput, StorageRetentionReason, StorageRetentionRule, StorageRetentionRun,
  StorageRetentionRunResult, StorageRetentionState, StorageTimelineEntry, StorageUsagePoint,
  VersionReminderHistoryEntry, VersionStorageReminder,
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
  attachmentSidecars = false, collected?: ScanItem[]): ScanResult {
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
        attachmentSidecars, collected);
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
      const item = {
        path: prefix ? prefix + '/' + entry.name : entry.name,
        bytes: info.size,
        modifiedAt: new Date(info.mtimeMs).toISOString(),
      };
      if (collected) collected.push(item);
      else addLargest(result.items, [item]);
    } else {
      result.incomplete = true;
    }
  }
  result.itemsLimited = !collected && result.files > result.items.length;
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
type PlannedDeletionEntry = { area: StorageDeleteItem['area']; path: string; files: PlannedDeletion[] };

function storageIdentity(stat: NonNullable<ReturnType<typeof fileInfo>>) {
  return [stat.dev, stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs].join(':');
}

function assertStorageIdentity(target: PlannedDeletion) {
  const stat = fileInfo(target.path);
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
      storageIdentity(stat) !== target.identity) throw staleStorage();
}

function planStorageDeletions(home: string, items: StorageDeleteItem[], maxItems = 100): {
  entries: PlannedDeletionEntry[];
  files: Map<string, PlannedDeletion>;
} {
  if (!items.length || items.length > maxItems) {
    throw new ApiError(40001, '每次可删除 1 至 ' + maxItems + ' 个存储文件');
  }
  const selected = new Set<string>();
  const files = new Map<string, PlannedDeletion>();
  const entries: PlannedDeletionEntry[] = [];
  for (const item of items) {
    const root = join(home, item.area);
    const target = workspacePath(root, item.path, false);
    const stat = fileInfo(target);
    if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
        stat.size !== item.expectedBytes ||
        new Date(stat.mtimeMs).toISOString() !== item.expectedModifiedAt) throw staleStorage();
    // 同一个目标可能已被前一条附件的元数据计划占用，不能再作为独立条目重复计数。
    if (selected.has(target) || files.has(target)) continue;
    selected.add(target);
    const primary = { path: target, identity: storageIdentity(stat), bytes: stat.size };
    const entry: PlannedDeletionEntry = { area: item.area, path: item.path, files: [primary] };
    files.set(target, primary);
    if (item.area === 'attachments' && attachmentIdPattern.test(basename(target))) {
      const candidate = target + '.json';
      const meta = fileInfo(candidate);
      if (meta) {
        if (!meta.isFile() || meta.isSymbolicLink() || meta.nlink !== 1) throw staleStorage();
        const sidecar: PlannedDeletion = {
          path: candidate, identity: storageIdentity(meta), bytes: meta.size,
        };
        const existing = files.get(candidate);
        if (existing && existing.identity !== sidecar.identity) throw staleStorage();
        files.set(candidate, sidecar);
        if (!existing) entry.files.push(sidecar);
      }
    }
    entries.push(entry);
  }
  return { entries, files };
}

function storageDeletionFailure(error: unknown) {
  if (error instanceof ApiError) return error.message;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'EACCES' || code === 'EPERM') return '权限不足，无法删除';
  if (code === 'EBUSY') return '文件正在被占用，无法删除';
  if (code === 'ENOENT') return '文件已不存在，可能已被其他操作删除';
  return '删除文件失败';
}

// 总览只是删除后的展示刷新。它失败时仍必须保留已经完成的删除结算。
function storageOverviewOrNull(store: Store, home: string): StorageOverview | null {
  try {
    return storageOverview(store, home);
  } catch {
    return null;
  }
}

type StorageDeletionSummary = Omit<StorageBatchDeletion, 'overview'>;

function deleteStorageItems(home: string, items: StorageDeleteItem[],
  check?: () => void, maxItems = 100): StorageDeletionSummary {
  check?.();
  const plan = planStorageDeletions(home, items, maxItems);
  for (const target of plan.files.values()) assertStorageIdentity(target);
  check?.();
  const results: StorageDeletionItemResult[] = [];
  for (const entry of plan.entries) {
    let removedFiles = 0;
    let removedBytes = 0;
    let error: string | null = null;
    for (const target of entry.files) {
      try {
        assertStorageIdentity(target);
        unlinkSync(target.path);
        removedFiles++;
        removedBytes += target.bytes;
      } catch (failure) {
        error = storageDeletionFailure(failure);
        break;
      }
    }
    results.push({
      area: entry.area,
      path: entry.path,
      status: error ? 'failed' : 'removed',
      removedFiles,
      removedBytes,
      error,
    });
  }
  const removedEntries = results.filter(item => item.status === 'removed').length;
  const failedEntries = results.length - removedEntries;
  const removedFiles = results.reduce((sum, item) => sum + item.removedFiles, 0);
  const removedBytes = results.reduce((sum, item) => sum + item.removedBytes, 0);
  return {
    removedBytes,
    removedFiles,
    removedEntries,
    failedEntries,
    status: !failedEntries ? 'completed' : removedFiles > 0 ? 'partial' : 'failed',
    items: results,
  };
}

export function deleteStorageEntry(store: Store, home: string, input: Input<'storageDelete'>,
  check?: () => void): StorageDeletion {
  const deletion = deleteStorageItems(home, [input], check);
  const failed = deletion.items.find(item => item.status === 'failed');
  if (failed) throw new ApiError(50001, failed.error ?? '删除文件失败');
  const {
    removedEntries: _removedEntries, failedEntries: _failedEntries, status: _status, items: _items,
    ...result
  } = deletion;
  return { ...result, overview: storageOverviewOrNull(store, home) };
}

export function deleteStorageEntries(store: Store, home: string, input: Input<'storageDeleteBatch'>,
  check?: () => void): StorageBatchDeletion {
  const deletion = deleteStorageItems(home, input.items, check);
  return { ...deletion, overview: storageOverviewOrNull(store, home) };
}

const retentionSettingKey = 'storage_retention';
const retentionHistoryLimit = 40;
const retentionPreviewLimit = 10;
const retentionDeleteLimit = 5000;
const retentionScanBudget = 200_000;
const retentionHour = 60 * 60 * 1000;
const retentionMinute = 60 * 1000;
export const storageRetentionMaxRetries = 3;
const retentionRetryDelays = [retentionMinute, 5 * retentionMinute, 15 * retentionMinute] as const;
type StoredStorageRetentionPolicy = Omit<StorageRetentionPolicy, 'history'>;
type RetentionCandidate = {
  file: StorageRetentionFile;
  reclaimableBytes: number;
  modifiedMs: number;
  reasons: Set<StorageRetentionReason>;
};

const defaultStoredRetentionPolicy = (): StoredStorageRetentionPolicy => ({
  attachments: { enabled: false, maxAgeDays: 30, maxBytes: 1024 ** 3 },
  exports: { enabled: false, maxAgeDays: 90, maxBytes: 2 * 1024 ** 3 },
  autoEnabled: false,
  intervalHours: 24,
  totalMaxBytes: 0,
  retryCount: 0,
  retryScheduledFor: null,
  nextRetryAt: null,
  maxRetries: storageRetentionMaxRetries,
  nextRunAt: null,
  lastRunAt: null,
  lastResult: null,
});

export function storageRetentionRetryDelay(attempt: number): number {
  return retentionRetryDelays[
    Math.min(retentionRetryDelays.length, Math.max(1, Math.trunc(attempt))) - 1
  ];
}

function clampInteger(value: unknown, fallback: number, min: number, max: number) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.trunc(value))) : fallback;
}

function readRetentionRule(value: unknown, fallback: StorageRetentionRule): StorageRetentionRule {
  const input = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : fallback.enabled,
    maxAgeDays: clampInteger(input.maxAgeDays, fallback.maxAgeDays, 0, 3650),
    maxBytes: clampInteger(input.maxBytes, fallback.maxBytes, 0, 1024 ** 4),
  };
}

function readRetentionItems(value: unknown): StorageDeletionItemResult[] {
  let source = value;
  if (typeof source === 'string') {
    try {
      source = JSON.parse(source);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(source)) return [];
  return source.slice(0, retentionDeleteLimit).flatMap(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    const input = value as Record<string, unknown>;
    if ((input.area !== 'attachments' && input.area !== 'exports') ||
        typeof input.path !== 'string' || !input.path ||
        (input.status !== 'removed' && input.status !== 'failed')) return [];
    return [{
      area: input.area,
      path: input.path.slice(0, 4096),
      status: input.status,
      removedFiles: Math.max(0, Math.trunc(Number(input.removedFiles) || 0)),
      removedBytes: Math.max(0, Math.trunc(Number(input.removedBytes) || 0)),
      error: typeof input.error === 'string' && input.error ? input.error.slice(0, 240) : null,
    }];
  });
}

function readRetentionRun(value: unknown): StorageRetentionRun | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (typeof input.at !== 'string' || !Number.isFinite(Date.parse(input.at)) ||
      !['manual', 'schedule', 'retry'].includes(String(input.trigger ?? '')) ||
      !['cleaned', 'partial', 'empty', 'blocked', 'failed'].includes(String(input.status ?? '')) ||
      typeof input.message !== 'string') return null;
  const items = readRetentionItems(input.items ?? input.itemsJson);
  const at = input.at;
  const scheduledFor = typeof input.scheduledFor === 'string' && Number.isFinite(Date.parse(input.scheduledFor))
    ? new Date(Date.parse(input.scheduledFor)).toISOString() : null;
  const nextRetryAt = typeof input.nextRetryAt === 'string' && Number.isFinite(Date.parse(input.nextRetryAt))
    ? new Date(Date.parse(input.nextRetryAt)).toISOString() : null;
  return {
    id: typeof input.id === 'string' && input.id ? input.id
      : createHash('sha256').update(JSON.stringify([input.at, input.trigger, input.status])).digest('hex'),
    at,
    trigger: input.trigger as StorageRetentionRun['trigger'],
    status: input.status as StorageRetentionRun['status'],
    removedEntries: Math.max(0, Number(input.removedEntries) || 0),
    failedEntries: Math.max(0, Number(input.failedEntries) ||
      items.filter(item => item.status === 'failed').length),
    removedFiles: Math.max(0, Number(input.removedFiles) || 0),
    removedBytes: Math.max(0, Number(input.removedBytes) || 0),
    items,
    message: input.message,
    scheduledFor,
    catchUp: input.catchUp === true,
    missedCount: Math.max(0, Math.min(100, Math.trunc(Number(input.missedCount) || 0))),
    retryAttempt: Math.max(0, Math.min(storageRetentionMaxRetries,
      Math.trunc(Number(input.retryAttempt) || 0))),
    nextRetryAt,
  };
}

function readStoredRetentionPolicy(store: Store): StoredStorageRetentionPolicy {
  const defaults = defaultStoredRetentionPolicy();
  const row = store.get<{ value: string }>('SELECT value_json AS value FROM app_settings WHERE key=?', retentionSettingKey);
  if (!row) return defaults;
  try {
    const parsed = JSON.parse(row.value) as Record<string, unknown>;
    const attachments = readRetentionRule(parsed.attachments, defaults.attachments);
    const exports = readRetentionRule(parsed.exports, defaults.exports);
    const autoEnabled = parsed.autoEnabled === true;
    const intervalHours = clampInteger(parsed.intervalHours, defaults.intervalHours, 1, 720);
    const totalMaxBytes = clampInteger(parsed.totalMaxBytes, defaults.totalMaxBytes, 0, 1024 ** 4);
    const retryCount = clampInteger(parsed.retryCount, 0, 0, storageRetentionMaxRetries);
    const retryScheduledFor = typeof parsed.retryScheduledFor === 'string' &&
      Number.isFinite(Date.parse(parsed.retryScheduledFor))
      ? new Date(Date.parse(parsed.retryScheduledFor)).toISOString() : null;
    const nextRetryAt = typeof parsed.nextRetryAt === 'string' && Number.isFinite(Date.parse(parsed.nextRetryAt))
      ? new Date(Date.parse(parsed.nextRetryAt)).toISOString() : null;
    const nextRunAt = typeof parsed.nextRunAt === 'string' && Number.isFinite(Date.parse(parsed.nextRunAt))
      ? new Date(Date.parse(parsed.nextRunAt)).toISOString() : null;
    const lastRunAt = typeof parsed.lastRunAt === 'string' && Number.isFinite(Date.parse(parsed.lastRunAt))
      ? new Date(Date.parse(parsed.lastRunAt)).toISOString() : null;
    return {
      attachments, exports, autoEnabled, intervalHours, totalMaxBytes, retryCount,
      retryScheduledFor: retryCount ? retryScheduledFor : null,
      nextRetryAt: retryCount ? nextRetryAt : null,
      maxRetries: storageRetentionMaxRetries,
      nextRunAt: autoEnabled && (attachments.enabled || exports.enabled || totalMaxBytes > 0) ? nextRunAt : null,
      lastRunAt,
      lastResult: readRetentionRun(parsed.lastResult),
    };
  } catch {
    return defaults;
  }
}

function readStorageRetentionHistory(store: Store): StorageRetentionRun[] {
  return store.all<Record<string, unknown>>(`SELECT id,started_at AS at,trigger,status,
    removed_entries AS removedEntries,failed_entries AS failedEntries,
    removed_files AS removedFiles,removed_bytes AS removedBytes,items_json AS itemsJson,message,
    scheduled_for AS scheduledFor,catch_up AS catchUp,missed_count AS missedCount,
    retry_attempt AS retryAttempt,next_retry_at AS nextRetryAt
    FROM storage_retention_history ORDER BY started_at DESC,rowid DESC LIMIT ?`, retentionHistoryLimit)
    .flatMap(row => {
      const run = readRetentionRun(row);
      return run ? [run] : [];
    });
}

function readStorageTimeline(store: Store): StorageTimelineEntry[] {
  const runs = readStorageRetentionHistory(store).map(run => ({
    id: 'run:' + run.id, at: run.at, kind: 'run' as const, run, usage: null,
  }));
  const usage = readStorageTrend(store).map((point, index) => ({
    id: 'usage:' + point.at + ':' + index, at: point.at, kind: 'usage' as const, run: null, usage: point,
  }));
  return [...runs, ...usage]
    .sort((left, right) => Date.parse(right.at) - Date.parse(left.at) || right.id.localeCompare(left.id))
    .slice(0, 60);
}

export function storageRetentionPolicy(store: Store): StorageRetentionPolicy {
  return { ...readStoredRetentionPolicy(store), history: readStorageRetentionHistory(store) };
}

function retentionPolicyActive(
  policy: Pick<StorageRetentionPolicyInput, 'attachments' | 'exports' | 'totalMaxBytes'>,
) {
  return policy.attachments.enabled || policy.exports.enabled || policy.totalMaxBytes > 0;
}

function validateRetentionPolicyInput(input: StorageRetentionPolicyInput): StorageRetentionPolicyInput {
  const normalizeRule = (rule: StorageRetentionRule, label: string): StorageRetentionRule => {
    if (!Number.isInteger(rule.maxAgeDays) || rule.maxAgeDays < 0 || rule.maxAgeDays > 3650 ||
        !Number.isInteger(rule.maxBytes) || rule.maxBytes < 0 || rule.maxBytes > 1024 ** 4) {
      throw new ApiError(40001, label + '保留策略超出允许范围');
    }
    if (rule.enabled && !rule.maxAgeDays && !rule.maxBytes) {
      throw new ApiError(40001, label + '已启用，请至少设置保留天数或目录上限');
    }
    return { enabled: rule.enabled, maxAgeDays: rule.maxAgeDays, maxBytes: rule.maxBytes };
  };
  if (!Number.isInteger(input.intervalHours) || input.intervalHours < 1 || input.intervalHours > 720) {
    throw new ApiError(40001, '自动清理间隔超出允许范围');
  }
  const policy: StorageRetentionPolicyInput = {
    attachments: normalizeRule(input.attachments, '会话附件'),
    exports: normalizeRule(input.exports, '个人空间导出'),
    autoEnabled: input.autoEnabled,
    intervalHours: input.intervalHours,
    totalMaxBytes: input.totalMaxBytes === undefined ? 0
      : Number.isInteger(input.totalMaxBytes) && input.totalMaxBytes >= 0 &&
        input.totalMaxBytes <= 1024 ** 4 ? input.totalMaxBytes : -1,
  };
  if (policy.totalMaxBytes < 0) throw new ApiError(40001, '受管文件总预算超出允许范围');
  if (policy.autoEnabled && !retentionPolicyActive(policy)) {
    throw new ApiError(40001, '开启自动清理前至少启用一个清理范围');
  }
  return policy;
}

function resolveRetentionPolicy(current: StoredStorageRetentionPolicy,
  input: StorageRetentionPolicyInput | undefined, now: number): StoredStorageRetentionPolicy {
  if (!input) return current;
  const next = validateRetentionPolicyInput(input);
  const active = retentionPolicyActive(next);
  const scheduleChanged = current.autoEnabled !== next.autoEnabled ||
    current.intervalHours !== next.intervalHours ||
    current.attachments.enabled !== next.attachments.enabled ||
    current.attachments.maxAgeDays !== next.attachments.maxAgeDays ||
    current.attachments.maxBytes !== next.attachments.maxBytes ||
    current.exports.enabled !== next.exports.enabled ||
    current.exports.maxAgeDays !== next.exports.maxAgeDays ||
    current.exports.maxBytes !== next.exports.maxBytes ||
    current.totalMaxBytes !== next.totalMaxBytes;
  const keepCurrent = current.autoEnabled && next.autoEnabled && !scheduleChanged && current.nextRunAt;
  return {
    ...next,
    nextRunAt: next.autoEnabled && active
      ? (keepCurrent ? current.nextRunAt : new Date(now + next.intervalHours * retentionHour).toISOString())
      : null,
    retryCount: !scheduleChanged && next.autoEnabled ? current.retryCount : 0,
    retryScheduledFor: !scheduleChanged && next.autoEnabled ? current.retryScheduledFor : null,
    nextRetryAt: !scheduleChanged && next.autoEnabled ? current.nextRetryAt : null,
    maxRetries: storageRetentionMaxRetries,
    lastRunAt: current.lastRunAt,
    lastResult: current.lastResult,
  };
}

function writeStoredRetentionPolicy(store: Store, policy: StoredStorageRetentionPolicy) {
  store.run(`INSERT INTO app_settings(key,value_json) VALUES(?,?)
    ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json`,
  retentionSettingKey, JSON.stringify(policy));
}

function attachmentCompanionBytes(home: string, path: string) {
  if (!attachmentIdPattern.test(basename(path))) return 0;
  const meta = fileInfo(join(home, 'attachments', path) + '.json');
  return meta?.isFile() && !meta.isSymbolicLink() && meta.nlink === 1 ? meta.size : 0;
}

function exportReferences(store: Store, home: string): Set<string> {
  const prefix = join(home, 'exports') + sep;
  const upper = prefix + '\uffff';
  return new Set(store.all<{ path: string }>(`
    SELECT file_path AS path FROM file_snapshots WHERE file_path>=? AND file_path<?
    UNION
    SELECT destination AS path FROM file_moves WHERE destination>=? AND destination<?`, prefix, upper, prefix, upper)
    .map(row => row.path));
}

function scanRetentionArea(store: Store, home: string, area: StorageRetentionArea,
  rule: StorageRetentionRule, now: number, check?: () => void): {
    state: StorageRetentionAreaState;
    selections: RetentionCandidate[];
    unprotected: RetentionCandidate[];
    truncated: boolean;
  } {
  check?.();
  const budget: ScanBudget = { remaining: retentionScanBudget, limited: false };
  const collected: ScanItem[] = [];
  const scan = scanDirectory(join(home, area), budget, 0, '', area === 'attachments', collected);
  const sessions = store.sessions();
  const titles = new Map(sessions.map(session => [session.id, session.title || '未命名会话']));
  const sent = new Map<string, Set<string>>();
  const references = area === 'exports' ? exportReferences(store, home) : new Set<string>();
  const entries = collected.map(item => {
    check?.();
    const cut = item.path.indexOf('/');
    const sessionId = cut > 0 ? item.path.slice(0, cut) : '';
    let referenced: boolean;
    if (area === 'attachments' && sessionId) {
      let ids = sent.get(sessionId);
      if (!ids) {
        ids = store.sentAttachmentIds(sessionId);
        sent.set(sessionId, ids);
      }
      const parts = item.path.split('/');
      referenced = parts.length === 2 && attachmentIdPattern.test(parts[1]) && ids.has(parts[1]);
    } else if (area === 'exports') {
      referenced = references.has(join(home, 'exports', item.path));
    } else {
      referenced = false;
    }
    const file: StorageFileEntry = {
      ...item, area, sessionId,
      name: area === 'attachments' ? attachmentName(home, item.path) : basename(item.path),
      sessionTitle: titles.get(sessionId) ?? (sessionId ? '未找到会话' : '未关联会话'),
      referenced,
    };
    return {
      file,
      reclaimableBytes: item.bytes + (area === 'attachments' ? attachmentCompanionBytes(home, item.path) : 0),
      modifiedMs: Date.parse(item.modifiedAt),
    };
  });
  const protectedEntries = entries.filter(entry => entry.file.referenced);
  const unprotected = entries.filter(entry => !entry.file.referenced);
  const selections: RetentionCandidate[] = [];
  const selectedKeys = new Set<string>();
  const select = (entry: typeof entries[number], reason: StorageRetentionReason) => {
    if (selections.length >= retentionDeleteLimit || selectedKeys.has(entry.file.path)) return false;
    selectedKeys.add(entry.file.path);
    selections.push({
      file: { ...entry.file, reclaimableBytes: entry.reclaimableBytes, reasons: [reason] },
      reclaimableBytes: entry.reclaimableBytes,
      modifiedMs: entry.modifiedMs,
      reasons: new Set([reason]),
    });
    return true;
  };
  let truncated = false;
  if (rule.enabled) {
    const ageCutoff = rule.maxAgeDays ? now - rule.maxAgeDays * 86400000 : Number.NEGATIVE_INFINITY;
    const ageCandidates = unprotected
      .filter(entry => rule.maxAgeDays > 0 && entry.modifiedMs < ageCutoff)
      .sort((a, b) => a.modifiedMs - b.modifiedMs || a.file.path.localeCompare(b.file.path));
    for (const entry of ageCandidates) {
      if (!select(entry, 'age')) {
        truncated = true;
        break;
      }
    }
  }
  let remainingBytes = scan.bytes - selections.reduce((sum, entry) => sum + entry.reclaimableBytes, 0);
  if (rule.enabled && !truncated && rule.maxBytes > 0 && remainingBytes > rule.maxBytes) {
    for (const entry of unprotected
      .filter(entry => !selectedKeys.has(entry.file.path))
      .sort((a, b) => a.modifiedMs - b.modifiedMs || a.file.path.localeCompare(b.file.path))) {
      if (remainingBytes <= rule.maxBytes) break;
      if (!select(entry, 'size')) {
        truncated = true;
        break;
      }
      remainingBytes -= entry.reclaimableBytes;
    }
  }
  selections.sort((a, b) => a.modifiedMs - b.modifiedMs || a.file.path.localeCompare(b.file.path));
  const preview = selections.slice(0, retentionPreviewLimit).map(selection => ({
    ...selection.file,
    reclaimableBytes: selection.reclaimableBytes,
    reasons: [...selection.reasons],
  }));
  return {
    state: {
      area, scanned: true,
      bytes: scan.bytes, files: scan.files,
      protectedBytes: protectedEntries.reduce((sum, entry) => sum + entry.reclaimableBytes, 0),
      protectedFiles: protectedEntries.length,
      incomplete: scan.incomplete || budget.limited,
      eligibleFiles: selections.length,
      eligibleBytes: selections.reduce((sum, entry) => sum + entry.reclaimableBytes, 0),
      remainingBytes,
      overLimitBytes: rule.enabled && rule.maxBytes ? Math.max(0, scan.bytes - rule.maxBytes) : 0,
      preview, previewLimited: selections.length > preview.length,
    },
    selections,
    unprotected: unprotected.map(entry => ({
      file: {
        ...entry.file,
        reclaimableBytes: entry.reclaimableBytes,
        reasons: selectedKeys.has(entry.file.path)
          ? selections.find(selection => selection.file.path === entry.file.path)?.file.reasons ?? []
          : [],
      },
      reclaimableBytes: entry.reclaimableBytes,
      modifiedMs: entry.modifiedMs,
      reasons: new Set<StorageRetentionReason>(),
    })),
    truncated,
  };
}

function analyzeStorageRetention(store: Store, home: string, policy: StorageRetentionPolicy,
  check?: () => void, now = Date.now()) {
  const attachments = scanRetentionArea(store, home, 'attachments', policy.attachments, now, check);
  const exports = scanRetentionArea(store, home, 'exports', policy.exports, now, check);
  let selections = [...attachments.selections, ...exports.selections]
    .sort((a, b) => a.file.area.localeCompare(b.file.area) || a.file.path.localeCompare(b.file.path));
  const totalBytes = attachments.state.bytes + exports.state.bytes;
  const plannedBytes = selections.reduce((sum, entry) => sum + entry.reclaimableBytes, 0);
  let truncated = attachments.truncated || exports.truncated || selections.length > retentionDeleteLimit;
  if (policy.totalMaxBytes > 0 && totalBytes - plannedBytes > policy.totalMaxBytes) {
    const selected = new Set(selections.map(entry => entry.file.area + '\u0000' + entry.file.path));
    const scanned = new Map<StorageRetentionArea, ReturnType<typeof scanRetentionArea>>([
      ['attachments', attachments],
      ['exports', exports],
    ]);
    let projectedBytes = totalBytes - plannedBytes;
    const candidates = [...attachments.unprotected, ...exports.unprotected]
      .sort((left, right) => left.modifiedMs - right.modifiedMs ||
        left.file.area.localeCompare(right.file.area) || left.file.path.localeCompare(right.file.path));
    for (const candidate of candidates) {
      if (projectedBytes <= policy.totalMaxBytes) break;
      const key = candidate.file.area + '\u0000' + candidate.file.path;
      if (selected.has(key)) continue;
      if (selections.length >= retentionDeleteLimit) {
        truncated = true;
        break;
      }
      selected.add(key);
      const area = scanned.get(candidate.file.area)!;
      const file: StorageRetentionFile = {
        ...candidate.file,
        reclaimableBytes: candidate.reclaimableBytes,
        reasons: ['budget'],
      };
      selections.push({
        ...candidate,
        file,
        reasons: new Set<StorageRetentionReason>(['budget']),
      });
      const state = area.state;
      state.eligibleFiles++;
      state.eligibleBytes += candidate.reclaimableBytes;
      state.remainingBytes -= candidate.reclaimableBytes;
      if (state.preview.length < retentionPreviewLimit) state.preview.push(file);
      if (state.preview.length >= retentionPreviewLimit) state.previewLimited = true;
      projectedBytes -= candidate.reclaimableBytes;
    }
    selections.sort((a, b) => a.file.area.localeCompare(b.file.area) || a.file.path.localeCompare(b.file.path));
    if (selections.length > retentionDeleteLimit) truncated = true;
  }
  const plan = createHash('sha256').update(JSON.stringify({
    attachments: policy.attachments,
    exports: policy.exports,
    totalMaxBytes: policy.totalMaxBytes,
    items: selections.map(entry => [
      entry.file.area, entry.file.path, entry.file.bytes, entry.file.modifiedAt,
    ]),
  })).digest('hex');
  const state: StorageRetentionState = {
    policy,
    areas: { attachments: attachments.state, exports: exports.state },
    totalBytes,
    totalMaxBytes: policy.totalMaxBytes,
    totalOverLimitBytes: policy.totalMaxBytes ? Math.max(0, totalBytes - policy.totalMaxBytes) : 0,
    plan,
    incomplete: attachments.state.incomplete || exports.state.incomplete,
    truncated,
    timeline: readStorageTimeline(store),
  };
  return { state, selections };
}

export function recordStorageRetentionRun(store: Store, trigger: StorageRetentionRun['trigger'],
  status: StorageRetentionRun['status'], details: {
    removedEntries?: number; failedEntries?: number; removedFiles?: number; removedBytes?: number;
    items?: StorageDeletionItemResult[]; message: string;
  }, now = Date.now()): StorageRetentionRun {
  const current = readStoredRetentionPolicy(store);
  const active = current.autoEnabled && retentionPolicyActive(current);
  const normalNextRunAt = active ? new Date(now + current.intervalHours * retentionHour).toISOString() : null;
  const scheduledFor = trigger === 'manual' ? null
    : current.retryScheduledFor ?? current.nextRunAt;
  const due = scheduledFor && Number.isFinite(Date.parse(scheduledFor)) ? Date.parse(scheduledFor) : null;
  const missedCount = trigger === 'schedule' && due !== null && due <= now
    ? Math.min(100, Math.floor((now - due) / (current.intervalHours * retentionHour)) + 1) : 0;
  const retryAttempt = trigger === 'retry'
    ? current.retryCount
    : trigger === 'schedule' && current.retryScheduledFor ? current.retryCount : 0;
  const retryableFailure = (status === 'failed' || status === 'partial') &&
    (trigger === 'schedule' || trigger === 'retry');
  let retryCount = 0;
  let retryScheduledFor: string | null = null;
  let nextRetryAt: string | null = null;
  let nextRunAt = normalNextRunAt;
  if (retryableFailure && retryAttempt < storageRetentionMaxRetries) {
    const nextAttempt = retryAttempt + 1;
    retryCount = nextAttempt;
    retryScheduledFor = scheduledFor ?? new Date(now).toISOString();
    nextRetryAt = new Date(now + storageRetentionRetryDelay(nextAttempt)).toISOString();
    if (!normalNextRunAt || Date.parse(nextRetryAt) < Date.parse(normalNextRunAt)) nextRunAt = nextRetryAt;
  }
  const items = readRetentionItems(details.items ?? []);
  const run: StorageRetentionRun = {
    id: randomUUID(),
    at: new Date(now).toISOString(),
    trigger,
    status,
    removedEntries: Math.max(0, details.removedEntries ?? 0),
    failedEntries: Math.max(0, details.failedEntries ?? items.filter(item => item.status === 'failed').length),
    removedFiles: Math.max(0, details.removedFiles ?? 0),
    removedBytes: Math.max(0, details.removedBytes ?? 0),
    items,
    message: details.message,
    scheduledFor: scheduledFor && Number.isFinite(Date.parse(scheduledFor))
      ? new Date(Date.parse(scheduledFor)).toISOString() : null,
    catchUp: due !== null && trigger === 'schedule' && now - due > 60_000,
    missedCount,
    retryAttempt,
    nextRetryAt,
  };
  writeStoredRetentionPolicy(store, {
    ...current,
    retryCount,
    retryScheduledFor,
    nextRetryAt,
    maxRetries: storageRetentionMaxRetries,
    nextRunAt,
    lastRunAt: run.at,
    lastResult: run,
  });
  store.run(`INSERT INTO storage_retention_history(id,started_at,trigger,status,
    removed_entries,failed_entries,removed_files,removed_bytes,items_json,message,scheduled_for,catch_up,missed_count,
    retry_attempt,next_retry_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  run.id, run.at, run.trigger, run.status, run.removedEntries, run.failedEntries,
  run.removedFiles, run.removedBytes, JSON.stringify(run.items), run.message,
  run.scheduledFor, run.catchUp ? 1 : 0, run.missedCount, run.retryAttempt, run.nextRetryAt);
  store.run(`DELETE FROM storage_retention_history WHERE id NOT IN (
    SELECT id FROM storage_retention_history ORDER BY started_at DESC,rowid DESC LIMIT ?)`, retentionHistoryLimit);
  return run;
}

export function storageRetentionPreview(store: Store, home: string, input: Input<'storageRetention'>,
  check?: () => void, now = Date.now()): StorageRetentionState {
  const current = readStoredRetentionPolicy(store);
  const policy = { ...resolveRetentionPolicy(current, input.policy, now), history: readStorageRetentionHistory(store) };
  return analyzeStorageRetention(store, home, policy, check, now).state;
}

export function saveStorageRetentionPolicy(store: Store, home: string, input: Input<'storageRetention'>,
  check?: () => void, now = Date.now()): StorageRetentionState {
  if (!input.policy) throw new ApiError(40001, '缺少文件保留策略');
  const current = readStoredRetentionPolicy(store);
  const policy = resolveRetentionPolicy(current, input.policy, now);
  writeStoredRetentionPolicy(store, policy);
  const analyzed = analyzeStorageRetention(store, home,
    { ...policy, history: readStorageRetentionHistory(store) }, check, now).state;
  const eligible = analyzed.areas.attachments.eligibleFiles + analyzed.areas.exports.eligibleFiles;
  if (policy.autoEnabled && analyzed.totalMaxBytes > 0 && analyzed.totalOverLimitBytes > 0 &&
      eligible > 0 && !analyzed.incomplete && !analyzed.truncated) {
    const budgetDue = new Date(now + 1_000).toISOString();
    const currentNext = policy.nextRunAt ? Date.parse(policy.nextRunAt) : Number.POSITIVE_INFINITY;
    if (Date.parse(budgetDue) < currentNext) {
      const urgent = { ...policy, nextRunAt: budgetDue };
      writeStoredRetentionPolicy(store, urgent);
      return { ...analyzed, policy: { ...urgent, history: readStorageRetentionHistory(store) } };
    }
  }
  return analyzed;
}

export function runStorageRetentionPolicy(store: Store, home: string, input: Input<'storageRetention'>,
  check?: () => void, now = Date.now()): StorageRetentionRunResult {
  const trigger = input.trigger ?? 'manual';
  const stored = readStoredRetentionPolicy(store);
  const policy: StorageRetentionPolicy = { ...stored, history: readStorageRetentionHistory(store) };
  if ((trigger === 'schedule' || trigger === 'retry') &&
      (!policy.autoEnabled || !retentionPolicyActive(policy))) {
    throw staleStorage();
  }
  if (trigger === 'retry' && (policy.retryCount < 1 || !policy.retryScheduledFor)) throw staleStorage();
  const analysis = analyzeStorageRetention(store, home, policy, check, now);
  if (trigger === 'manual' && input.plan !== analysis.state.plan) throw staleStorage();
  const finish = (run: StorageRetentionRun): StorageRetentionRunResult => ({
    state: {
      ...analysis.state,
      policy: storageRetentionPolicy(store),
      timeline: readStorageTimeline(store),
    },
    overview: storageOverviewOrNull(store, home),
    run,
  });
  if (analysis.state.incomplete || analysis.state.truncated) {
    return finish(recordStorageRetentionRun(store, trigger, 'blocked', {
      message: analysis.state.incomplete
        ? '部分目录无法安全核对或超过扫描上限，本次未删除任何文件'
        : '符合策略的文件超过 ' + retentionDeleteLimit + ' 项，本次未删除任何文件',
    }, now));
  }
  if (!analysis.selections.length) {
    return finish(recordStorageRetentionRun(store, trigger, 'empty', {
      message: '没有符合文件保留策略的可清理项',
    }, now));
  }
  const plannedItems: StorageDeleteItem[] = analysis.selections.map(entry => ({
    area: entry.file.area,
    path: entry.file.path,
    expectedBytes: entry.file.bytes,
    expectedModifiedAt: entry.file.modifiedAt,
  }));
  let removed: StorageDeletionSummary;
  try {
    removed = deleteStorageItems(home, plannedItems, check, retentionDeleteLimit);
  } catch (error) {
    const message = error instanceof ApiError ? error.message : '文件保留策略执行失败';
    recordStorageRetentionRun(store, trigger, 'failed', {
      failedEntries: plannedItems.length,
      items: plannedItems.map(item => ({
        area: item.area,
        path: item.path,
        status: 'failed',
        removedFiles: 0,
        removedBytes: 0,
        error: message,
      })),
      message: '清理失败：' + message,
    }, now);
    throw error;
  }
  const failedItems = removed.items.filter(item => item.status === 'failed');
  if (removed.status === 'failed') {
    const message = '清理失败：' + removed.failedEntries + ' 项均未删除' +
      (failedItems[0]?.error ? '；' + failedItems[0].error : '');
    recordStorageRetentionRun(store, trigger, 'failed', {
      removedEntries: removed.removedEntries,
      failedEntries: removed.failedEntries,
      removedFiles: removed.removedFiles,
      removedBytes: removed.removedBytes,
      items: removed.items,
      message,
    }, now);
    throw new ApiError(50001, message);
  }
  const partial = removed.status === 'partial';
  const run = recordStorageRetentionRun(store, trigger, partial ? 'partial' : 'cleaned', {
    removedEntries: removed.removedEntries,
    failedEntries: removed.failedEntries,
    removedFiles: removed.removedFiles,
    removedBytes: removed.removedBytes,
    items: removed.items,
    message: partial
      ? '部分完成：已清理 ' + removed.removedEntries + ' 项，' + removed.failedEntries +
        ' 项失败并保留在磁盘中' + (failedItems[0]?.error ? '；' + failedItems[0].error : '')
      : '已清理 ' + removed.removedEntries + ' 项未被历史引用的文件',
  }, now);
  const next = analyzeStorageRetention(store, home, storageRetentionPolicy(store), check, now).state;
  return {
    state: { ...next, timeline: readStorageTimeline(store) },
    overview: storageOverviewOrNull(store, home),
    run,
  };
}

export function manageStorageRetention(store: Store, home: string, input: Input<'storageRetention'>,
  check?: () => void): StorageRetentionState | StorageRetentionRunResult {
  if (input.action === 'save') return saveStorageRetentionPolicy(store, home, input, check);
  if (input.action === 'run') return runStorageRetentionPolicy(store, home, input, check);
  return storageRetentionPreview(store, home, input, check);
}

export function storageRetentionReminder(
  store: Store,
  includeRecorded = false,
): VersionStorageReminder {
  const policy = readStoredRetentionPolicy(store);
  const last = policy.lastResult;
  if (!last || last.trigger === 'manual' ||
      (last.status !== 'failed' && last.status !== 'partial' && last.status !== 'blocked') ||
      !policy.autoEnabled || !retentionPolicyActive(policy)) {
    return { needed: false, kind: null, message: '', signature: '' };
  }
  const pendingRetry = policy.retryCount > 0 && !!policy.nextRetryAt;
  const kind: VersionStorageReminder['kind'] = last.status === 'blocked'
    ? 'retention-blocked' : 'retention-failed';
  const label = last.status === 'blocked' ? '已暂停' : last.status === 'partial' ? '部分完成' : '执行失败';
  const message = pendingRetry
    ? `文件保留策略${label}：${last.message}；` +
      `已安排第 ${policy.retryCount}/${policy.maxRetries} 次自动重试`
    : `文件保留策略${label}：${last.message}；` +
      '自动重试已结束，请在存储设置中立即重试';
  const signature = createHash('sha256').update(JSON.stringify([
    kind, last.id, last.at, last.trigger, last.message, last.retryAttempt,
    policy.retryCount, policy.retryScheduledFor, policy.nextRetryAt, policy.nextRunAt,
  ])).digest('hex');
  if (!includeRecorded && store.get('SELECT 1 AS found FROM version_reminder_history WHERE signature=? LIMIT 1',
    signature)) {
    return { needed: false, kind: null, message: '', signature };
  }
  return { needed: true, kind, message, signature };
}

export function recordStorageRetentionReminder(
  store: Store,
  input: Input<'versionReminderRecord'>,
): VersionReminderHistoryEntry {
  const current = storageRetentionReminder(store, true);
  if (!current.needed || !current.kind || current.signature !== input.signature) throw staleStorage();
  const existing = store.get<{
    id: string; createdAt: string; kind: VersionReminderHistoryEntry['kind'];
    message: string; channel: VersionReminderHistoryEntry['channel']; signature: string;
  }>(`SELECT id,created_at AS createdAt,kind,message,channel,signature
    FROM version_reminder_history WHERE signature=? LIMIT 1`, current.signature);
  if (existing) return existing;
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  store.run(`INSERT INTO version_reminder_history(id,signature,kind,message,channel,created_at)
    VALUES(?,?,?,?,?,?)`, id, current.signature, current.kind, current.message, input.channel, createdAt);
  store.run(`DELETE FROM version_reminder_history WHERE id NOT IN (
    SELECT id FROM version_reminder_history ORDER BY created_at DESC,rowid DESC LIMIT 40)`);
  return {
    id, createdAt, kind: current.kind, message: current.message, channel: input.channel,
    signature: current.signature,
  };
}
