import { parentPort, workerData } from 'node:worker_threads';
import { apiError } from '../shared/errors.ts';
import { artifactPage } from './artifact-blocks.ts';
import { Store } from './db.ts';
import { databaseStats, compactDatabase } from './maintenance.ts';
import type { DatabaseJob } from './database-jobs.ts';

const port = parentPort!;
const store = new Store(workerData, true);

function execute(job: DatabaseJob) {
  switch (job.type) {
    case 'search': return store.sessions(job.workspaceId, job.query);
    case 'page': return artifactPage(store, job.sessionId, job.kind, job.id, new URLSearchParams(job.query));
    case 'stats': return databaseStats(store);
    case 'compact': return compactDatabase(store);
  }
}

port.on('message', (request: { id: number; job: DatabaseJob } | null) => {
  if (!request) {
    store.close();
    port.close();
    return;
  }
  const { id, job } = request;
  try {
    port.postMessage({ id, result: execute(job) });
  } catch (cause) {
    const { code, message } = apiError(cause);
    port.postMessage({ id, error: { code, message } });
  }
});
