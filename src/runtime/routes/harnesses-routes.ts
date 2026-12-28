import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  createAcpHarnessSchema, emptyBodySchema, externalSessionHarnessSchema, schemas, updateHarnessConfigSchema,
} from '../../shared/contract.ts';
import type { CreateAcpHarnessInput, DeleteAcpHarnessResult, HarnessInstallResponse, HostBridge } from '../../shared/contract.ts';
import { ApiError } from '../../shared/errors.ts';
import type { DatabaseWriter } from '../../storage/database-writer.ts';
import type { Store, StoredAcpHarness } from '../../storage/db.ts';
import type { ExternalSessions } from '../external-sessions.ts';
import type { RuntimeDiagnosticsStore } from '../runtime-diagnostics.ts';
import { ACP_HARNESS_PRESETS } from '../harnesses/acp-adapter.ts';
import type { AcpAdapter } from '../harnesses/acp-adapter.ts';
import { installHarness } from '../harnesses/install.ts';
import type { HarnessRegistry } from '../harnesses/registry.ts';
import { checkHarnessUpdates, upgradeHarness } from '../harnesses/updates.ts';
import { badRequest, readBody, send } from '../http-helpers.ts';
import type { OrchestratorEngine } from '../orchestrator.ts';
import type { DagWorkflowEngine } from '../workflow-dag-engine.ts';
import type { WorkflowPipelineEngine } from '../workflow-pipeline.ts';

function acpHarnessId(input: CreateAcpHarnessInput, registry: HarnessRegistry, reserved = new Set<string>()) {
  if (input.id) {
    if (registry.has(input.id) || reserved.has(input.id)) throw new ApiError(40901, '引擎标识已存在或曾被已删除的实例使用');
    return input.id;
  }
  const slug = input.name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '');
  const base = slug.length >= 2 ? slug : input.presetId ?? (slug ? slug + '-agent' : 'agent');
  let id = 'acp-' + base.slice(0, 41);
  for (let index = 2; registry.has(id) || reserved.has(id); index++) {
    const suffix = '-' + index;
    id = 'acp-' + base.slice(0, 41 - suffix.length) + suffix;
  }
  return id;
}

export interface HarnessesRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  method: string | undefined;
  resource: string | undefined;
  id: string | undefined;
  action: string | undefined;
  count: number;
  store: Store;
  writer?: DatabaseWriter;
  host: HostBridge;
  registry: HarnessRegistry;
  externalSessions: ExternalSessions;
  orchestrator: OrchestratorEngine;
  pipeline: WorkflowPipelineEngine;
  dag: DagWorkflowEngine | undefined;
  shutdownSignal: AbortSignal;
  acpAdapter: (stored: StoredAcpHarness) => AcpAdapter;
  isHarnessActive: (harnessId: string) => boolean;
  diagnostics?: RuntimeDiagnosticsStore;
}

/** 处理外部会话导入/预览与多引擎（含自定义 ACP）配置、探测、安装与升级路由。 */
export async function handleHarnessesRoutes(ctx: HarnessesRouteContext): Promise<boolean> {
  const {
    req, res, url, method, resource, id, action, count,
    store, writer, host, registry, externalSessions, orchestrator, pipeline, dag,
    shutdownSignal, acpAdapter, isHarnessActive,
  } = ctx;

  if (resource === 'external-sessions') {
    if (count === 1 && method === 'GET') {
      const parsed = externalSessionHarnessSchema.safeParse(url.searchParams.get('harnessId'));
      if (!parsed.success) throw badRequest();
      const query = url.searchParams.get('q') ?? '';
      const cursor = url.searchParams.get('cursor') ?? undefined;
      const rawLimit = url.searchParams.get('limit');
      const limit = rawLimit === null ? undefined : Number(rawLimit);
      if (query.length > 512 || (cursor?.length ?? 0) > 4096 ||
          (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100))) throw badRequest();
      send(res, await externalSessions.list(parsed.data, {
        ...(query.trim() ? { query } : {}),
        ...(cursor ? { cursor } : {}),
        ...(limit !== undefined ? { limit } : {}),
      }, shutdownSignal));
      return true;
    }
    if (count === 2 && id === 'preview' && method === 'POST') {
      const input = await readBody(req, schemas.externalSessionPreview);
      send(res, await externalSessions.preview({
        harnessId: input.harnessId, profileKey: input.profileKey, externalId: input.externalId,
      }, {
        ...(input.cursor ? { cursor: input.cursor } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      }, shutdownSignal));
      return true;
    }
    if (count === 2 && id === 'import' && method === 'POST') {
      send(res, await externalSessions.import(await readBody(req, schemas.externalSessionImport), shutdownSignal));
      return true;
    }
    throw new ApiError(40401, '接口不存在');
  }

  if (resource === 'harnesses') {
    if (count === 1 && method === 'GET') {
      send(res, url.searchParams.get('refresh') === '1' ? await registry.listFresh() : await registry.list());
      return true;
    }
    if (id === 'updates' && count === 2 && method === 'GET') {
      send(res, await checkHarnessUpdates(await registry.versions(), shutdownSignal));
      return true;
    }
    if (id === 'acp' && count === 3 && action === 'presets' && method === 'GET') { send(res, ACP_HARNESS_PRESETS); return true; }
    if (id === 'acp' && count === 2 && method === 'POST') {
      const input = await readBody(req, createAcpHarnessSchema);
      const target = acpHarnessId(input, registry, new Set(store.deletedAcpHarnessIds()));
      registry.register(acpAdapter(store.saveCustomAcpHarness(target, input, host)));
      send(res, await registry.probe(target));
      return true;
    }
    if (id === 'acp' && count === 3 && action && method === 'DELETE') {
      if (!action.startsWith('acp-') || registry.get(action).kind !== 'acp') throw new ApiError(40301, '内置引擎不可删除');
      if (isHarnessActive(action) || orchestrator.usesHarness(action) || pipeline.usesHarness(action) || dag?.usesHarness(action)) {
        throw new ApiError(40301, '该引擎仍有运行中的轮次、协同任务或流水线');
      }
      store.deleteCustomAcpHarness(action);
      registry.unregister(action);
      const result: DeleteAcpHarnessResult = { deleted: true, id: action };
      send(res, result);
      return true;
    }
    if (count === 3 && id && action === 'probe' && method === 'POST') {
      await readBody(req, emptyBodySchema);
      send(res, await registry.refreshProbe(id));
      return true;
    }
    if (count === 3 && id && (action === 'install' || action === 'upgrade') && method === 'POST') {
      await readBody(req, emptyBodySchema);
      if (!registry.has(id)) throw new ApiError(40401, '引擎不存在');
      if (registry.isInstalling(id) || isHarnessActive(id) || orchestrator.usesHarness(id) || pipeline.usesHarness(id) || dag?.usesHarness(id)) {
        throw new ApiError(40301, '该引擎正在执行任务或安装更新，请稍后再试');
      }
      await registry.withInstallation(id, async () => {
        if (action === 'upgrade') {
          const current = await registry.version(id);
          const upgraded = await upgradeHarness(current, shutdownSignal, () => registry.probe(id, true), {
            onDiagnostic: record => ctx.diagnostics?.recordHarnessUpdate(record),
          });
          // 只有实际启动与目标版本都验证通过后才更新自动入口。Homebrew 等版本目录渠道
          // 保存稳定链接；缺少稳定链接时清掉旧版本钉死路径，交回自动渠道解析。
          // 手动路径优先级更高，不改写它；升级失败会在落盘前抛出，原入口和用户配置保持不变。
          if (!current.configuredPath) {
            if (writer) {
              await writer.run({
                type: 'saveInstalledHarnessExecutable',
                id,
                executablePath: upgraded.configuredExecutablePath,
              });
            } else {
              store.saveInstalledHarnessExecutable(id, upgraded.configuredExecutablePath);
            }
          }
          send(res, upgraded);
          return;
        }
        // 只有新入口验证成功后才替换。失败、取消或 npm 未产出可执行文件时，
        // 保留上次仍可能可用的自动入口，手动路径仍保持更高优先级。
        const result = await installHarness(id, shutdownSignal);
        if (result.installed && result.executablePath) {
          if (writer) await writer.run({ type: 'saveInstalledHarnessExecutable', id, executablePath: result.executablePath });
          else store.saveInstalledHarnessExecutable(id, result.executablePath);
        }
        const harness = await registry.probe(id, true);
        send(res, { result, harness } satisfies HarnessInstallResponse);
      });
      return true;
    }
    if (count === 3 && id && action === 'config' && method === 'PATCH') {
      const config = await readBody(req, updateHarnessConfigSchema);
      const adapter = registry.get(id);
      if (id.startsWith('acp-') && adapter.kind === 'acp') {
        registry.replace(acpAdapter(store.saveCustomAcpHarness(id, config, host, receiverChanged => {
          if (receiverChanged && (isHarnessActive(id) || orchestrator.usesHarness(id) || pipeline.usesHarness(id) || dag?.usesHarness(id))) {
            throw new ApiError(40301, '该 ACP 接收方仍有运行中的轮次或任务，请结束后再修改命令、参数或环境配置');
          }
        })));
      } else {
        const { name, command, args, env, ...builtin } = config;
        if (name !== undefined || command !== undefined || args !== undefined || env !== undefined) throw badRequest();
        if (writer) await writer.run({ type: 'saveHarnessConfig', id, patch: builtin });
        else store.saveHarnessConfig(id, builtin);
      }
      send(res, await registry.probe(id, true));
      return true;
    }
  }

  return false;
}
