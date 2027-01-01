import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, extname, join, relative } from 'node:path';
import { fileInfo, isPortablePathSegment, resolveHostPath, sessionFileTarget, workspacePath } from '../../platform/paths.ts';
import { revertCheckpointSchema, schemas } from '../../shared/contract.ts';
import type { ArtifactPreview, FileConflictConfirmation } from '../../shared/contract.ts';
import { ApiError } from '../../shared/errors.ts';
import { cachedTableExport } from '../../storage/artifact-blocks.ts';
import type { DatabaseJob } from '../../storage/database-jobs.ts';
import type { DatabaseWriter } from '../../storage/database-writer.ts';
import type { Store } from '../../storage/db.ts';
import { hash } from '../../storage/file-state.ts';
import type { Snapshots } from '../../storage/snapshots.ts';
import { exportExcelToWorkspace, exportWordToWorkspace, officeExportName } from '../../tools/office-tools.ts';
import type { AgentLoop } from '../agent-loop.ts';
import { badRequest, readBody, send } from '../http-helpers.ts';
import type { MessageQueues } from '../message-queue.ts';
import type { OrchestratorEngine } from '../orchestrator.ts';
import type { DagWorkflowEngine } from '../workflow-dag-engine.ts';
import type { WorkflowPipelineEngine } from '../workflow-pipeline.ts';

export interface SessionFilesRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  method: string | undefined;
  id: string | undefined;
  action: string | undefined;
  nested: string | undefined;
  operation: string | undefined;
  count: number;
  home: string;
  store: Store;
  writer?: DatabaseWriter;
  snapshots: Snapshots;
  queues: MessageQueues;
  orchestrator: OrchestratorEngine;
  pipeline: WorkflowPipelineEngine;
  dag: DagWorkflowEngine | undefined;
  updatingVersions: Set<string>;
  shutdownSignal: AbortSignal;
  getMutations: () => number;
  isSessionActive: (sessionId: string) => boolean;
  recordSnapshot: AgentLoop['recordSnapshot'];
  withFileTargetLock: <T>(sessionId: string, target: string, fn: () => Promise<T>) => Promise<T>;
  revertTurn: (
    sessionId: string, turnId: string, force: boolean, confirmation?: FileConflictConfirmation,
  ) => Promise<unknown>;
  revertCheckpoint: (
    sessionId: string,
    checkpointId: string,
    input: ReturnType<typeof revertCheckpointSchema.parse>,
  ) => Promise<unknown>;
  assertSessionAvailable: (sessionId: string) => void;
  assertSessionNotDeleting: (sessionId: string, workspaceId: string) => void;
  queryDatabase: (res: ServerResponse, job: DatabaseJob, preview?: (value: ArtifactPreview) => void) => Promise<unknown>;
  scheduleVersionCleanup: () => void;
}

/** 处理会话下的办公导出、版本管理/比较/恢复、写入核对与整轮/检查点撤销路由。 */
export async function handleSessionFilesRoutes(ctx: SessionFilesRouteContext): Promise<boolean> {
  const {
    req, res, method, id, action, nested, operation, count,
    home, store, snapshots, queues, orchestrator, pipeline, dag,
    updatingVersions, shutdownSignal, getMutations, isSessionActive,
    recordSnapshot, withFileTargetLock, revertTurn, revertCheckpoint,
    assertSessionAvailable, assertSessionNotDeleting, queryDatabase, scheduleVersionCleanup,
  } = ctx;

  if (count === 4 && id && action === 'export' && method === 'POST' && (nested === 'excel' || nested === 'word' || nested === 'table')) {
    const session = store.session(id);
    assertSessionNotDeleting(id, session.workspaceId);
    const root = store.workspace(session.workspaceId).rootPath;
    const turnId = randomUUID();
    const context = {
      sessionId: id, turnId, snapshots, signal: shutdownSignal,
      // 生成文档期间会话可能被并发删除：落盘前再次确认会话仍在且未处于删除中，避免留下孤儿快照。
      beforeSave: () => assertSessionNotDeleting(id, store.session(id).workspaceId),
      onSnapshot: (snapshot: Parameters<AgentLoop['recordSnapshot']>[2]) => recordSnapshot(id, turnId, snapshot, 'export'),
    };
    const target = (name: string) => root
      ? resolveHostPath(root, name, { allowMissing: true, protectedHome: home }).target
      : workspacePath(home, join('exports', id, name), true);
    if (nested === 'table') {
      const { eventId, indices } = await readBody(req, schemas.exportTableRows);
      let table = cachedTableExport(store, id, eventId, indices);
      if (!table) {
        await queryDatabase(res, { type: 'page', kind: 'table', sessionId: id, id: eventId, query: 'page=0' });
        table = cachedTableExport(store, id, eventId, indices);
        if (!table) throw new ApiError(40901, '表格缓存已更新，请重试');
      }
      const name = officeExportName(table.title, '.xlsx');
      send(res, await withFileTargetLock(id, target(name), () =>
        exportExcelToWorkspace(root, table!, context)));
      return true;
    }
    let result;
    if (nested === 'excel') {
      const payload = await readBody(req, schemas.exportExcel);
      const name = officeExportName(payload.title, '.xlsx', payload.fileName);
      result = await withFileTargetLock(id, target(name), () =>
        exportExcelToWorkspace(root, payload, context));
    } else {
      const payload = await readBody(req, schemas.exportWord);
      const name = officeExportName(payload.title, '.docx', payload.fileName);
      result = await withFileTargetLock(id, target(name), () =>
        exportWordToWorkspace(root, payload, context));
    }
    send(res, result);
    return true;
  }
  if (count === 4 && id && action === 'versions' && method === 'POST' && (nested === 'storage' || nested === 'move')) {
    const job: DatabaseJob = nested === 'storage'
      ? { type: 'versionStorage', sessionId: id, input: await readBody(req, schemas.versionStorage) }
      : { type: 'versionMove', sessionId: id, input: await readBody(req, schemas.versionMove) };
    const { workspaceId } = store.session(id);
    assertSessionNotDeleting(id, workspaceId);
    const clean = job.type === 'versionStorage' && (job.input.action === 'clean' || job.input.action === 'run');
    const cleanSessions = clean && job.type === 'versionStorage' &&
      (job.input.action === 'run' || job.input.scope === 'all')
      ? store.sessions().map(session => session.id) : [id];
    const batch = job.input.action === 'linkBatch';
    if (clean || batch || job.input.action === 'link' || job.input.action === 'unlink') {
      if (cleanSessions.some(sessionId => isSessionActive(sessionId) || orchestrator.hasActiveTasks(sessionId) ||
          pipeline.hasActiveRun(sessionId) || dag?.hasActiveRun(sessionId)) ||
          ((clean || batch) && (getMutations() > 1 || cleanSessions.some(sessionId => queues.get(sessionId).items.length)))) {
        throw new ApiError(40901, '请在任务及文件操作结束后重试');
      }
    }
    if (clean || batch) for (const sessionId of cleanSessions) updatingVersions.add(sessionId);
    try {
      const result = await queryDatabase(res, job);
      store.session(id);
      send(res, result);
      return true;
    } finally {
      if (clean || batch) for (const sessionId of cleanSessions) updatingVersions.delete(sessionId);
      if (job.type === 'versionStorage' && (job.input.action === 'schedule' || job.input.action === 'run')) {
        scheduleVersionCleanup();
      }
    }
  }
  if (count === 4 && id && action === 'versions' && method === 'POST' && nested === 'compare') {
    const input = await readBody(req, schemas.versionFile);
    store.session(id);
    const comparison = await queryDatabase(res, { type: 'compare', sessionId: id, ...input });
    store.session(id);
    send(res, comparison);
    return true;
  }
  if (count === 4 && id && action === 'versions' && method === 'POST' && nested === 'copy-diff') {
    const input = await readBody(req, schemas.versionCopyDiff);
    store.session(id);
    const copied = await queryDatabase(res, { type: 'diffCopy', sessionId: id, ...input });
    store.session(id);
    send(res, copied);
    return true;
  }
  if (count === 4 && id && action === 'versions' && method === 'POST' && (nested === 'restore' || nested === 'create')) {
    const input = nested === 'restore' ? await readBody(req, schemas.restoreVersion) : await readBody(req, schemas.createVersion);
    const { path, version, versionHash } = input;
    const currentHash = 'currentHash' in input ? input.currentHash : '';
    const destination = 'destination' in input ? input.destination : undefined;
    assertSessionAvailable(id);
    if (versionHash === currentHash) throw badRequest();
    const saved = await queryDatabase(res, { type: 'versionBytes', sessionId: id, path, version }) as {
      target: string; bytes: Uint8Array;
    };
    if (res.destroyed) return true;
    assertSessionAvailable(id);
    const { workspaceId } = store.session(id);
    if (store.sessions(workspaceId).some(s =>
      isSessionActive(s.id) || orchestrator.hasActiveTasks(s.id) || pipeline.hasActiveRun(s.id) || dag?.hasActiveRun(s.id))) {
      throw new ApiError(40301, '工作空间有运行中的任务，请结束后再恢复版本');
    }
    const root = store.workspace(workspaceId).rootPath;
    const source = sessionFileTarget(root, home, id, path);
    const bytes = Buffer.from(saved.bytes);
    if (source !== saved.target || hash({ bytes, mode: 0 }) !== versionHash) {
      throw new ApiError(40901, '文件或历史副本已变化，请重新比较');
    }
    const base = root ?? join(home, 'exports', id);
    if (destination) {
      const parts = destination.split(/[\\/]/u);
      if ((!root && parts.length !== 1) || parts.some(part => !isPortablePathSegment(part) || /^\.git$/iu.test(part)) ||
          extname(destination).toLowerCase() !== extname(source).toLowerCase()) {
        throw new ApiError(40301, '请输入当前工作空间内的相对路径，保留原文件扩展名');
      }
    }
    const target = destination ? sessionFileTarget(root, home, id, destination) : source;
    if (nested === 'create') {
      if (fileInfo(target)) throw new ApiError(40901, '目标已存在，请更换文件名或刷新列表');
      if (relative(base, target).split(/[\\/]/u).some(part => /^\.git$/iu.test(part))) throw badRequest();
      if (!fileInfo(dirname(target))) {
        if (destination) throw new ApiError(40401, '另存目录不存在，请选择已有目录');
        mkdirSync(dirname(target), { recursive: true });
        if (sessionFileTarget(root, home, id, path) !== target) throw badRequest();
      }
    }
    const turnId = randomUUID();
    const snapshot = snapshots.write(id, turnId, root, target,
      bytes, undefined, false, undefined, { personalExport: !root, currentHash });
    if (snapshot.id) recordSnapshot(id, turnId, snapshot, destination ? 'copy' : 'restore');
    send(res, { restored: true, path: relative(base, target) });
    return true;
  }
  if (count === 4 && id && action === 'write-recovery' && nested && method === 'POST') {
    const input = await readBody(req, schemas.recoverWrite);
    assertSessionAvailable(id);
    const { workspaceId } = store.session(id);
    const busy = store.sessions(workspaceId).some(s =>
      isSessionActive(s.id) || orchestrator.hasActiveTasks(s.id) || pipeline.hasActiveRun(s.id) || dag?.hasActiveRun(s.id));
    if (busy) throw new ApiError(40301, '工作空间有运行中的任务，请结束后再核对写入');
    const result = snapshots.resolveWrite(id, nested, input);
    if (result.snapshot) recordSnapshot(id, result.snapshot.turnId, result.snapshot);
    send(res, { applied: result.applied });
    return true;
  }
  if (count === 5 && id && action === 'turns' && nested && operation === 'revert' && method === 'POST') {
    const { force, confirmation } = await readBody(req, schemas.revert);
    assertSessionAvailable(id);
    send(res, await revertTurn(id, nested, force === true, confirmation));
    return true;
  }
  if (count === 5 && id && action === 'checkpoints' && nested && operation === 'revert' && method === 'POST') {
    const input = await readBody(req, revertCheckpointSchema);
    assertSessionAvailable(id);
    send(res, await revertCheckpoint(id, nested, input));
    return true;
  }

  return false;
}
