import { parentPort, workerData } from 'node:worker_threads';
import type { ArtifactPreview } from '../shared/contract.ts';
import { ApiError, apiError } from '../shared/errors.ts';
import { artifactPage } from './artifact-blocks.ts';
import { indexLogs } from './log-search.ts';
import { Store } from './db.ts';
import { databaseStats, compactDatabase } from './maintenance.ts';
import type { DatabaseJob } from './database-jobs.ts';

const port = parentPort!;
const store = new Store(workerData, true);

function execute(job: DatabaseJob, check: () => void, yieldIndex: () => boolean, preview?: (value: ArtifactPreview) => void) {
  check();
  switch (job.type) {
    case 'index': return indexLogs(store, check, yieldIndex);
    case 'search': return store.sessions(job.workspaceId, job.query, check);
    case 'page': return artifactPage(store, job.sessionId, job.kind, job.id, new URLSearchParams(job.query), check, preview);
    case 'stats': return databaseStats(store);
    case 'compact': return compactDatabase(store);
  }
}

port.on('message', (request: { job: DatabaseJob; flag?: Int32Array; progressive?: boolean } | null) => {
  if (!request) {
    store.close();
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
    port.postMessage({ result: execute(job, check, () => !!flag && Atomics.load(flag, 1) !== 0, preview) });
  } catch (cause) {
    if (cause === defer) return port.postMessage({ deferred: true });
    const { code, message } = apiError(cause);
    port.postMessage({ error: { code, message } });
  }
});
