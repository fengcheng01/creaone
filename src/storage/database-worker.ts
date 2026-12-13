import { parentPort, workerData } from 'node:worker_threads';
import { ApiError, apiError } from '../shared/errors.ts';
import { artifactPage } from './artifact-blocks.ts';
import { indexLogs } from './log-search.ts';
import { Store } from './db.ts';
import { databaseStats, compactDatabase } from './maintenance.ts';
import type { DatabaseJob } from './database-jobs.ts';

const port = parentPort!;
const store = new Store(workerData, true);

function execute(job: DatabaseJob, check: () => void) {
  check();
  switch (job.type) {
    case 'index': return indexLogs(store);
    case 'search': return store.sessions(job.workspaceId, job.query, check);
    case 'page': return artifactPage(store, job.sessionId, job.kind, job.id, new URLSearchParams(job.query), check);
    case 'stats': return databaseStats(store);
    case 'compact': return compactDatabase(store);
  }
}

port.on('message', (request: { job: DatabaseJob; flag?: Int32Array } | null) => {
  if (!request) {
    store.close();
    port.close();
    return;
  }
  const { job, flag } = request;
  const check = () => {
    if (flag && Atomics.load(flag, 0)) throw new ApiError(40901, '请求已取消');
  };
  try {
    port.postMessage({ result: execute(job, check) });
  } catch (cause) {
    const { code, message } = apiError(cause);
    port.postMessage({ error: { code, message } });
  }
});
