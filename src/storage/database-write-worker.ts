import { parentPort, workerData } from 'node:worker_threads';
import type { SQLInputValue } from 'node:sqlite';
import { apiError } from '../shared/errors.ts';
import type {
  CreateWorkflowGraphInput, HarnessId, Input, MemoryPatch, Role,
  SaveWorkspaceProjectActionsInput, SceneCreateInput, SceneUpdateInput,
  UpdateHarnessConfigInput, UpdateWorkflowGraphInput,
} from '../shared/contract.ts';
import { runWithBusyRetry } from './database-connection.ts';
import type { StoredHarnessProbe } from './db.ts';
import { Store } from './db.ts';

export type DatabaseWriteOp =
  | { type: 'saveHarnessProbes'; records: Record<string, StoredHarnessProbe> }
  | { type: 'createSession'; input: Input<'session'> }
  | { type: 'updateSession'; id: string; input: Input<'sessionUpdate'> }
  | { type: 'deleteSession'; id: string }
  | { type: 'appendEvent'; sessionId: string; role: Role; eventType: string; payload: object }
  | { type: 'editReview'; sessionId: string; input: Input<'reviewEdit'> }
  | { type: 'createWorkspace'; input: Input<'workspace'> }
  | { type: 'saveWorkspaceProjectActions'; id: string; input: SaveWorkspaceProjectActionsInput }
  | { type: 'createScene'; input: SceneCreateInput }
  | { type: 'updateScene'; id: string; input: SceneUpdateInput }
  | { type: 'deleteScene'; id: string }
  | { type: 'saveHarnessConfig'; id: HarnessId; patch: Pick<UpdateHarnessConfigInput, 'executablePath' | 'defaultModel' | 'sharedConnectionId' | 'sharedModelId'> }
  | { type: 'saveInstalledHarnessExecutable'; id: HarnessId; executablePath: string }
  | { type: 'saveSkill'; input: Input<'skill'> }
  | { type: 'setSkillEnabled'; id: string; enabled?: boolean; scene?: string }
  | { type: 'createMemory'; input: Input<'memory'> }
  | { type: 'updateMemory'; id: string; input: MemoryPatch }
  | { type: 'deleteMemory'; id: string }
  | { type: 'createWorkflowGraph'; input: CreateWorkflowGraphInput }
  | { type: 'updateWorkflowGraph'; id: string; input: UpdateWorkflowGraphInput }
  | { type: 'deleteWorkflowGraph'; id: string }
  | { type: 'execTransaction'; statements: Array<{ sql: string; values?: SQLInputValue[] }> };

const port = parentPort!;
const { home, busyTimeoutMs = 50, maxWaitMs = 10_000 } = workerData as {
  home: string;
  busyTimeoutMs?: number;
  maxWaitMs?: number;
};
let store: Store | undefined;

function getStore(): Store {
  // 写入 Worker 始终使用 short busy_timeout + 异步指数退避，既不丢写也不阻塞主进程。
  store ??= new Store(home, true, { busyTimeoutMs });
  return store;
}

function executeWrite(db: Store, op: DatabaseWriteOp): unknown {
  switch (op.type) {
    case 'saveHarnessProbes':
      db.saveHarnessProbes(op.records);
      return true;
    case 'createSession':
      return db.createSession(op.input);
    case 'updateSession':
      return db.updateSession(op.id, op.input);
    case 'deleteSession':
      db.deleteSession(op.id);
      return true;
    case 'appendEvent':
      return db.append(op.sessionId, op.role, op.eventType, op.payload);
    case 'editReview':
      return db.editReview(op.sessionId, op.input);
    case 'createWorkspace':
      return db.createWorkspace(op.input);
    case 'saveWorkspaceProjectActions':
      db.saveWorkspaceProjectActions(op.id, op.input);
      return true;
    case 'createScene':
      return db.createScene(op.input);
    case 'updateScene':
      return db.updateScene(op.id, op.input);
    case 'deleteScene':
      db.deleteScene(op.id);
      return true;
    case 'saveHarnessConfig':
      return db.saveHarnessConfig(op.id, op.patch);
    case 'saveInstalledHarnessExecutable':
      return db.saveInstalledHarnessExecutable(op.id, op.executablePath);
    case 'saveSkill':
      return db.saveSkill(op.input);
    case 'setSkillEnabled':
      return db.setSkillEnabled(op.id, op.enabled, op.scene);
    case 'createMemory':
      return db.createMemory(op.input);
    case 'updateMemory':
      return db.updateMemory(op.id, op.input);
    case 'deleteMemory':
      db.deleteMemory(op.id);
      return true;
    case 'createWorkflowGraph':
      return db.createWorkflowGraph(op.input);
    case 'updateWorkflowGraph':
      return db.updateWorkflowGraph(op.id, op.input);
    case 'deleteWorkflowGraph':
      return db.deleteWorkflowGraph(op.id);
    case 'execTransaction':
      return db.transaction(() => {
        const results: Array<{ changes: number; lastInsertRowid: number | bigint }> = [];
        for (const stmt of op.statements) {
          const res = db.run(stmt.sql, ...(stmt.values ?? []));
          results.push({ changes: Number(res.changes), lastInsertRowid: res.lastInsertRowid });
        }
        return results;
      });
  }
}

port.on('message', async (request: { id: number; op: DatabaseWriteOp } | null) => {
  if (!request) {
    store?.close();
    store = undefined;
    port.close();
    return;
  }
  try {
    const db = getStore();
    const result = await runWithBusyRetry(() => executeWrite(db, request.op), { maxWaitMs });
    port.postMessage({ id: request.id, result });
  } catch (cause) {
    const { code, message } = apiError(cause);
    port.postMessage({ id: request.id, error: { code, message } });
  }
});
