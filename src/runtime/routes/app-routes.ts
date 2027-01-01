import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  agentConfigPatchSchema, costDisplayConfigPatchSchema, desktopConfigPatchSchema, emptyBodySchema,
  sceneCreateSchema, sceneUpdateSchema, schemas, updateCheckSchema, updatePatchSchema,
} from '../../shared/contract.ts';
import type { ExchangeRateService } from '../exchange-rate-service.ts';
import { ApiError } from '../../shared/errors.ts';
import type { DatabaseJobs } from '../../storage/database-jobs.ts';
import type { Store } from '../../storage/db.ts';
import type { DatabaseWriter } from '../../storage/database-writer.ts';
import type { AgentLoop } from '../agent-loop.ts';
import type { FastshRuntime } from '../fastsh.ts';
import type { RuntimeDiagnosticsStore } from '../runtime-diagnostics.ts';
import type { BrowserManager } from '../browser-manager.ts';
import { readBody, send } from '../http-helpers.ts';
import type { OrchestratorEngine } from '../orchestrator.ts';
import type { FileConflictConfirmation, UpdateCheckResult } from '../../shared/contract.ts';
import type { DagWorkflowEngine } from '../workflow-dag-engine.ts';
import type { WorkflowPipelineEngine } from '../workflow-pipeline.ts';

export interface StorageRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  method: string | undefined;
  resource: string | undefined;
  id: string | undefined;
  action: string | undefined;
  count: number;
  store: Store;
  jobs: DatabaseJobs;
  orchestrator: OrchestratorEngine;
  pipeline: WorkflowPipelineEngine;
  dag: DagWorkflowEngine | undefined;
  updatingVersions: Set<string>;
  getCompacting: () => boolean;
  setCompacting: (value: boolean) => void;
  getStorageCleanupPending: () => boolean;
  setStorageCleanupPending: (value: boolean) => void;
  getMutations: () => number;
  storageCleanupExclusive: () => boolean;
  storageWorkBusy: () => boolean;
  isSessionActive: (sessionId: string) => boolean;
  scheduleStorageRetention: () => void;
}

/** 处理 app/storage 空间统计、保留策略、批量清理与数据库整理路由。 */
export async function handleStorageRoutes(ctx: StorageRouteContext): Promise<boolean> {
  const {
    req, res, method, resource, id, action, count,
    store, jobs, orchestrator, pipeline, dag, updatingVersions,
    getCompacting, setCompacting, getStorageCleanupPending, setStorageCleanupPending,
    getMutations, storageCleanupExclusive, storageWorkBusy, isSessionActive, scheduleStorageRetention,
  } = ctx;

  if (resource !== 'app' || id !== 'storage') return false;
  if (count === 2 && method === 'GET') {
    send(res, await jobs.run({ type: 'stats' }));
    return true;
  }
  if (count === 3 && action === 'overview' && method === 'GET') {
    if (getStorageCleanupPending() || updatingVersions.size) throw new ApiError(40901, '正在更新存储记录，请稍后刷新');
    send(res, await jobs.run({ type: 'storageOverview' }));
    return true;
  }
  if (count === 3 && action === 'retention' && method === 'GET') {
    if (storageCleanupExclusive()) throw new ApiError(40901, '正在整理存储空间，请稍后刷新');
    send(res, await jobs.run({ type: 'storageRetention', input: { action: 'preview' } }));
    return true;
  }
  if (count === 3 && action === 'retention' && method === 'POST') {
    const input = await readBody(req, schemas.storageRetention);
    if (input.action === 'preview') {
      if (storageCleanupExclusive()) throw new ApiError(40901, '正在整理存储空间，请稍后重试');
      send(res, await jobs.run({ type: 'storageRetention', input }));
      return true;
    }
    if (getMutations() > 1 || storageCleanupExclusive() || storageWorkBusy()) {
      throw new ApiError(40901, '请等待当前任务或写入结束后再调整文件保留策略');
    }
    setStorageCleanupPending(true);
    try {
      send(res, await jobs.run({ type: 'storageRetention', input }));
      return true;
    } finally {
      setStorageCleanupPending(false);
      scheduleStorageRetention();
    }
  }
  if (count === 3 && action === 'delete' && method === 'POST') {
    const input = await readBody(req, schemas.storageDelete);
    if (getMutations() > 1 || storageCleanupExclusive() || storageWorkBusy()) {
      throw new ApiError(40901, '请等待当前任务或写入结束后再删除存储文件');
    }
    setStorageCleanupPending(true);
    try {
      send(res, await jobs.run({ type: 'storageDelete', ...input }));
      return true;
    } finally {
      setStorageCleanupPending(false);
    }
  }
  if (count === 3 && action === 'delete-batch' && method === 'POST') {
    const input = await readBody(req, schemas.storageDeleteBatch);
    if (getMutations() > 1 || storageCleanupExclusive() || storageWorkBusy()) {
      throw new ApiError(40901, '请等待当前任务或写入结束后再删除存储文件');
    }
    setStorageCleanupPending(true);
    try {
      send(res, await jobs.run({ type: 'storageDeleteBatch', ...input }));
      return true;
    } finally {
      setStorageCleanupPending(false);
    }
  }
  if (count === 3 && action === 'reminder' && method === 'GET') {
    send(res, await jobs.run({ type: 'storageReminder' }));
    return true;
  }
  if (count === 3 && action === 'reminders' && method === 'POST') {
    const input = await readBody(req, schemas.versionReminderRecord);
    send(res, await jobs.run({ type: 'storageReminderRecord', ...input }));
    return true;
  }
  if (count === 3 && action === 'compact' && method === 'POST') {
    await readBody(req, emptyBodySchema);
    if (getCompacting() || getMutations() > 1 || store.sessions().some(s =>
      isSessionActive(s.id) || pipeline.hasActiveRun(s.id) || dag?.hasActiveRun(s.id) || orchestrator.hasActiveTasks(s.id))) {
      throw new ApiError(40901, '请等待当前任务或写入完成后再整理数据库');
    }
    setCompacting(true);
    try {
      send(res, await jobs.run({ type: 'compact' }));
      return true;
    } finally {
      setCompacting(false);
    }
  }
  return false;
}

export interface SystemRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  method: string | undefined;
  resource: string | undefined;
  id: string | undefined;
  action: string | undefined;
  count: number;
  store: Store;
  writer?: DatabaseWriter;
  agent: {
    gate: { resolve: AgentLoop['gate']['resolve'] };
    revertSnapshot: (
      snapshotId: string, force: boolean, confirmation?: FileConflictConfirmation,
    ) => Promise<unknown>;
  };
  browser: BrowserManager;
  checkAppUpdate: (feedUrl?: string) => Promise<UpdateCheckResult>;
  onUpdateConfigChanged: (feedChanged: boolean) => void;
  disableBackgroundSummaries?: () => void;
  fastsh?: FastshRuntime;
  diagnostics?: RuntimeDiagnosticsStore;
  exchangeRates?: ExchangeRateService;
}

/** 处理场景、应用配置、更新检查、审批裁决与快照撤销路由。 */
export async function handleSystemRoutes(ctx: SystemRouteContext): Promise<boolean> {
  const {
    req, res, method, resource, id, action, count,
    store, writer, agent, browser, checkAppUpdate, onUpdateConfigChanged, disableBackgroundSummaries,
  } = ctx;

  if (resource === 'scenes') {
    if (count === 1 && method === 'GET') { send(res, store.scenes()); return true; }
    if (count === 1 && method === 'POST') {
      const input = await readBody(req, sceneCreateSchema);
      send(res, writer ? await writer.run({ type: 'createScene', input }) : store.createScene(input));
      return true;
    }
    if (count === 2 && method === 'PATCH' && id) {
      const input = await readBody(req, sceneUpdateSchema);
      send(res, writer ? await writer.run({ type: 'updateScene', id, input }) : store.updateScene(id, input));
      return true;
    }
    if (count === 2 && method === 'DELETE' && id) {
      if (writer) await writer.run({ type: 'deleteScene', id });
      else store.deleteScene(id);
      send(res, { deleted: true });
      return true;
    }
  }
  if (resource === 'app' && count === 3 && id === 'agent' && action === 'config') {
    if (method === 'GET') { send(res, store.agentConfig()); return true; }
    if (method === 'PATCH') {
      const updated = store.patchAgentConfig(await readBody(req, agentConfigPatchSchema));
      if (updated.backgroundSummaryEnabled !== true) {
        disableBackgroundSummaries?.();
      }
      send(res, updated);
      return true;
    }
  }
  if (resource === 'app' && count === 3 && id === 'fastsh' && action === 'status' && method === 'GET') {
    send(res, ctx.fastsh?.status() ?? { supported: false, enabled: false, state: 'unsupported' });
    return true;
  }
  if (resource === 'app' && id === 'diagnostics' && action === 'runtime' && method === 'GET') {
    const report = ctx.diagnostics?.exportReport() ?? {
      generatedAt: new Date().toISOString(),
      appVersion: 'unknown',
      platform: process.platform,
      arch: process.arch,
      retentionDays: 14,
      turns: [],
      harnessUpdates: [],
    };
    if (count === 4 && ctx.req.url?.includes('/export')) {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="creaone-runtime-diagnostics.json"',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(JSON.stringify(report, null, 2));
      return true;
    }
    if (count === 3) {
      send(res, report);
      return true;
    }
  }
  if (resource === 'browser' && count === 3 && id === 'work' && action === 'clear' && method === 'POST') {
    await readBody(req, emptyBodySchema);
    send(res, await browser.clearWorkStorage());
    return true;
  }
  if (resource === 'app' && count === 3 && id === 'update') {
    if (action === 'config' && method === 'GET') { send(res, store.updateConfig()); return true; }
    if (action === 'config' && method === 'PATCH') {
      const patch = await readBody(req, updatePatchSchema);
      const previous = store.updateConfig();
      const config = store.patchUpdateConfig(patch);
      onUpdateConfigChanged(previous.feedUrl !== config.feedUrl);
      send(res, config);
      return true;
    }
    if (action === 'check' && method === 'POST') {
      const { feedUrl } = await readBody(req, updateCheckSchema);
      send(res, await checkAppUpdate(feedUrl));
      return true;
    }
  }
  if (resource === 'app' && count === 3 && id === 'currency') {
    if (action === 'config' && method === 'GET') {
      const config = store.costDisplayConfig();
      const exchangeRateStatus = ctx.exchangeRates?.getStatus(config) ?? {
        mode: config.exchangeRateMode,
        source: 'unavailable' as const,
        updatedAt: null,
        effectiveDate: null,
        stale: false,
        unavailable: true,
        rates: [],
      };
      send(res, { config, exchangeRateStatus });
      return true;
    }
    if (action === 'config' && method === 'PATCH') {
      const config = store.patchCostDisplayConfig(await readBody(req, costDisplayConfigPatchSchema));
      if (config.exchangeRateMode === 'auto') {
        void ctx.exchangeRates?.refresh(false).catch(() => undefined);
      }
      const exchangeRateStatus = ctx.exchangeRates?.getStatus(config) ?? {
        mode: config.exchangeRateMode,
        source: 'unavailable' as const,
        updatedAt: null,
        effectiveDate: null,
        stale: false,
        unavailable: true,
        rates: [],
      };
      send(res, { config, exchangeRateStatus });
      return true;
    }
    if (action === 'refresh' && method === 'POST') {
      await ctx.exchangeRates?.refresh(true);
      const config = store.costDisplayConfig();
      const exchangeRateStatus = ctx.exchangeRates?.getStatus(config) ?? {
        mode: config.exchangeRateMode,
        source: 'unavailable' as const,
        updatedAt: null,
        effectiveDate: null,
        stale: false,
        unavailable: true,
        rates: [],
      };
      send(res, { config, exchangeRateStatus });
      return true;
    }
  }
  if (resource === 'app' && count === 3 && id === 'desktop' && action === 'config') {
    if (method === 'GET') { send(res, store.desktopConfig()); return true; }
    if (method === 'PATCH') { send(res, store.patchDesktopConfig(await readBody(req, desktopConfigPatchSchema))); return true; }
  }
  if (resource === 'approvals' && count === 3 && id && action === 'resolve' && method === 'POST') {
    const { decision, reason } = await readBody(req, schemas.approval);
    send(res, agent.gate.resolve(id, decision, reason));
    return true;
  }
  if (resource === 'snapshots' && count === 3 && id && action === 'revert' && method === 'POST') {
    const { force, confirmation } = await readBody(req, schemas.revert);
    send(res, await agent.revertSnapshot(id, force === true, confirmation));
    return true;
  }

  return false;
}
