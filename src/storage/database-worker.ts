import { parentPort, workerData } from 'node:worker_threads';
import type { ArtifactPreview } from '../shared/contract.ts';
import { ApiError, apiError } from '../shared/errors.ts';
import { textPage } from './artifact-text-page.ts';
import { indexLogs } from './log-search.ts';
import { DatabaseConnection, runWithBusyRetry } from './database-connection.ts';
import type { Store } from './db.ts';
import {
  databaseStats, compactDatabase, deleteStorageEntries, deleteStorageEntry, manageStorageRetention,
  storageOverview,
} from './maintenance.ts';
import type { DatabaseJob } from './database-jobs.ts';

const port = parentPort!;
let connection: DatabaseConnection | undefined;
let store: Store | undefined;

// Windows 下加载工作台模型和校验依赖会推迟首次读盘。大文本、快照和索引
// 直接使用轻量连接，首次处理其他任务时再切换到完整 Store。
async function execute(job: DatabaseJob, check: () => void, yieldIndex: () => boolean, preview?: (value: ArtifactPreview) => void) {
  check();
  if (job.type === 'prepare' || job.type === 'index') {
    connection ??= new DatabaseConnection(workerData);
    if (job.type === 'prepare') return;
    return indexLogs(connection, check, yieldIndex);
  }
  if (job.type === 'page' && job.kind !== 'table' && !store) {
    connection ??= new DatabaseConnection(workerData);
    const page = textPage(connection, job.sessionId, job.kind, job.id, new URLSearchParams(job.query), check, preview);
    if (page) return page;
  }
  if (!store) {
    const { Store } = await import('./db.ts');
    check();
    connection?.close();
    connection = undefined;
    store = new Store(workerData, true);
    connection = store;
  }
  switch (job.type) {
    case 'history': return store.historyPage(job.sessionId, job.before, job.compact, undefined, check);
    case 'turnActivity': return store.turnActivityPage(job.sessionId, job.turnId, job.offset, job.limit, check);
    case 'sourceTurn': return store.sourceTurn(job.sessionId, job.turnId, check);
    case 'sourceIndex': {
      const { indexFileSources } = await import('./file-sources.ts');
      let pending = false;
      indexFileSources(store, job.sessionId, check, scanned => {
        pending = scanned >= 512 || yieldIndex();
        return pending;
      });
      return { pending };
    }
    case 'versionStorage': {
      const { versionStorage } = await import('./version-storage.ts');
      return versionStorage(store, workerData, job.sessionId, job.input, check);
    }
    case 'versionMove': {
      const { versionMove } = await import('./file-moves.ts');
      return versionMove(store, workerData, job.sessionId, job.input, check);
    }
    case 'versions': {
      const { fileVersions } = await import('./file-versions.ts');
      return fileVersions(store, workerData, job.sessionId, job.path, check);
    }
    case 'compare':
    case 'diffCsv':
    case 'diffCopy':
    case 'versionBytes': {
      const { compareVersion, exportVersionDiffCsv, readVersion } = await import('./file-versions.ts');
      check();
      if (job.type === 'compare') {
        return compareVersion(store, workerData, job.sessionId, job.path, job.version, job.base, check, job);
      }
      if (job.type === 'diffCsv' || job.type === 'diffCopy') {
        const result = await exportVersionDiffCsv(store, workerData, job.sessionId, job.path, job.version,
          job.base, job, check, {
          sheet: job.sheet, query: job.query, fields: job.fields, kinds: job.kinds,
          ...(job.type === 'diffCopy' ? { maxBytes: 1024 * 1024 } : {}),
        });
        return job.type === 'diffCopy'
          ? { text: result.csv.replace(/^\uFEFF/u, ''), rows: result.rows, truncated: result.truncated }
          : result;
      }
      return readVersion(store, workerData, job.sessionId, job.path, job.version);
    }
    case 'files': {
      const { sessionFiles } = await import('./session-files.ts');
      return sessionFiles(store, workerData, job.sessionId, check);
    }
    case 'deliverableLookup': {
      const { sessionFiles } = await import('./session-files.ts');
      const { lookupSessionFileDetailed } = await import('./session-file-lookup.ts');
      return lookupSessionFileDetailed(sessionFiles(store, workerData, job.sessionId, check), job.input);
    }
    case 'search': return store.sessions(job.workspaceId, job.query, check);
    case 'page': {
      const { artifactPage } = await import('./artifact-blocks.ts');
      check();
      return artifactPage(store, job.sessionId, job.kind, job.id, new URLSearchParams(job.query), check, preview);
    }
    case 'stats': return databaseStats(store);
    case 'compact': return compactDatabase(store);
    case 'storageOverview': return storageOverview(store, workerData, check);
    case 'storageDelete': return deleteStorageEntry(store, workerData, job, check);
    case 'storageDeleteBatch': return deleteStorageEntries(store, workerData, job, check);
    case 'storageRetention': return manageStorageRetention(store, workerData, job.input, check);
    case 'storageReminder': {
      const { versionStorageReminder } = await import('./version-storage.ts');
      const { storageRetentionReminder } = await import('./maintenance.ts');
      const retention = storageRetentionReminder(store);
      return retention.needed
        ? { ...retention, notify: true }
        : versionStorageReminder(store, workerData, check);
    }
    case 'storageReminderRecord': {
      const { recordVersionReminder } = await import('./version-storage.ts');
      const { recordStorageRetentionReminder, storageRetentionReminder } = await import('./maintenance.ts');
      const retention = storageRetentionReminder(store, true);
      return retention.needed && retention.signature === job.signature
        ? recordStorageRetentionReminder(store, job)
        : recordVersionReminder(store, workerData, job, check);
    }
  }
}

const WRITE_JOB_TYPES = new Set<DatabaseJob['type']>([
  'index', 'sourceIndex', 'compact', 'storageDelete', 'storageDeleteBatch',
  'storageRetention', 'storageReminderRecord', 'versionStorage', 'versionMove',
]);

port.on('message', async (request: { job: DatabaseJob; flag?: Int32Array; progressive?: boolean } | null) => {
  if (!request) {
    connection?.close();
    port.close();
    return;
  }
  const { job, flag } = request;
  const check = () => {
    if (flag && Atomics.load(flag, 0)) throw new ApiError(40901, '请求已取消');
  };
  const defer = Symbol();
  try {
    const preview = request.progressive ? (value: ArtifactPreview) => {
      const waiting = flag && Atomics.load(flag, 1);
      port.postMessage({ preview: value });
      // 此时已返回第一页或末尾片段，尚未写缓存。退出迭代器释放读游标，再排队完成分页。
      if (waiting) throw defer;
    } : undefined;
    const runJob = () => execute(job, check, () => !!flag && Atomics.load(flag, 1) !== 0, preview);
    const result = WRITE_JOB_TYPES.has(job.type) ? await runWithBusyRetry(runJob, { maxWaitMs: 10_000 }) : await runJob();
    port.postMessage({ result });
  } catch (cause) {
    if (cause === defer) return port.postMessage({ deferred: true });
    const { code, message } = apiError(cause);
    port.postMessage({ error: { code, message } });
  }
});
