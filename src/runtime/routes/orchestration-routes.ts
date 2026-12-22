import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  createWorkflowGraphSchema, emptyBodySchema, orchestrationPreflightSchema, orchestrationProfilePatchSchema,
  updateWorkflowGraphSchema, workflowApproveSchema, workflowContinueSchema, workflowRetryStageSchema,
} from '../../shared/contract.ts';
import { ApiError } from '../../shared/errors.ts';
import {
  dagDecisionSchema, dagModuleSchema, dagRolePresetSchema, dagTriggerCheckSchema, dagWorkflowDraftSchema,
  dagWorkflowSchema, startDagWorkflowSchema,
} from '../../shared/workflow-dag.ts';
import type { DatabaseWriter } from '../../storage/database-writer.ts';
import type { Store } from '../../storage/db.ts';
import { badRequest, readBody, send } from '../http-helpers.ts';
import type { DagWorkflowEngine } from '../workflow-dag-engine.ts';
import { ORCHESTRATION_PRESETS } from '../workflow-pipeline.ts';
import type { WorkflowPipelineEngine } from '../workflow-pipeline.ts';

export interface OrchestrationRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  method: string | undefined;
  resource: string | undefined;
  id: string | undefined;
  action: string | undefined;
  nested: string | undefined;
  operation: string | undefined;
  count: number;
  store: Store;
  writer?: DatabaseWriter;
  pipeline: WorkflowPipelineEngine;
  dag: DagWorkflowEngine | undefined;
  dagTriggersInFlight: Set<string>;
  enqueueDag: (
    sessionId: string,
    input: ReturnType<typeof startDagWorkflowSchema.parse>,
    beforeCommit?: (runId: string) => void,
  ) => Promise<{ run: ReturnType<DagWorkflowEngine['run']> }>;
}

/** 处理编排预设、自由编排 DAG 模板/触发/运行及旧版流水线控制路由。 */
export async function handleOrchestrationRoutes(ctx: OrchestrationRouteContext): Promise<boolean> {
  const {
    req, res, url, method, resource, id, action, nested, operation, count,
    store, writer, pipeline, dag, dagTriggersInFlight, enqueueDag,
  } = ctx;

  if (resource === 'orchestration' && count === 2) {
    if (id === 'presets' && method === 'GET') { send(res, ORCHESTRATION_PRESETS); return true; }
    if (id === 'profile' && method === 'GET') { send(res, store.orchestrationProfile()); return true; }
    if (id === 'profile' && method === 'PATCH') {
      send(res, store.patchOrchestrationProfile(await readBody(req, orchestrationProfilePatchSchema)));
      return true;
    }
    if (id === 'preflight' && method === 'POST') {
      send(res, await pipeline.preflight(await readBody(req, orchestrationPreflightSchema)));
      return true;
    }
  }
  if (resource === 'orchestration' && id === 'graphs') {
    if (count === 2 && method === 'GET') { send(res, store.workflowGraphs()); return true; }
    if (count === 2 && method === 'POST') {
      const input = await readBody(req, createWorkflowGraphSchema);
      send(res, writer ? await writer.run({ type: 'createWorkflowGraph', input }) : store.createWorkflowGraph(input));
      return true;
    }
    if (count === 3 && action && method === 'PATCH') {
      const input = await readBody(req, updateWorkflowGraphSchema);
      send(res, writer ? await writer.run({ type: 'updateWorkflowGraph', id: action, input }) : store.updateWorkflowGraph(action, input));
      return true;
    }
    if (count === 3 && action && method === 'DELETE') {
      send(res, writer ? await writer.run({ type: 'deleteWorkflowGraph', id: action }) : store.deleteWorkflowGraph(action));
      return true;
    }
    if (count === 4 && action && method === 'POST' && (nested === 'activate' || nested === 'reset')) {
      await readBody(req, emptyBodySchema);
      send(res, nested === 'activate' ? store.activateWorkflowGraph(action) : store.resetWorkflowGraph(action));
      return true;
    }
  }
  if (resource === 'orchestration' && id === 'roles') {
    if (count === 2 && method === 'GET') { send(res, dag!.roles()); return true; }
    if (count === 3 && action && (method === 'PUT' || method === 'PATCH')) {
      const input = await readBody(req, dagRolePresetSchema.omit({ roleId: true, revision: true, origin: true }).strip());
      send(res, dag!.saveRole({ ...input, roleId: action }));
      return true;
    }
    if (count === 3 && action && method === 'DELETE') { send(res, dag!.deleteRole(action)); return true; }
    if (count === 4 && action && nested === 'reset' && method === 'POST') {
      await readBody(req, emptyBodySchema);
      send(res, dag!.resetRole(action));
      return true;
    }
  }
  if (resource === 'orchestration' && id === 'modules') {
    if (count === 2 && method === 'GET') { send(res, dag!.modules()); return true; }
    if (count === 3 && action && (method === 'PUT' || method === 'PATCH')) {
      const input = await readBody(req, dagModuleSchema.omit({ moduleId: true, revision: true, origin: true }).strip());
      send(res, dag!.saveModule({ ...input, moduleId: action }));
      return true;
    }
    if (count === 3 && action && method === 'DELETE') { send(res, dag!.deleteModule(action)); return true; }
  }
  if (resource === 'orchestration' && id === 'dags') {
    if (count === 2 && method === 'GET') { send(res, dag!.templates()); return true; }
    if (count === 2 && method === 'POST') {
      send(res, dag!.createTemplate(await readBody(req, dagWorkflowSchema)));
      return true;
    }
    if (count === 3 && action && method === 'GET') {
      const revision = url.searchParams.has('revision') ? Number(url.searchParams.get('revision')) : undefined;
      if (revision !== undefined && (!Number.isInteger(revision) || revision < 1)) throw badRequest();
      send(res, dag!.template(action, revision));
      return true;
    }
    if (count === 3 && action && method === 'PUT') {
      const input = await readBody(req, z.strictObject({
        expectedRevision: z.number().int().min(1), workflow: dagWorkflowSchema,
      }));
      send(res, dag!.updateTemplate(action, input.expectedRevision, input.workflow));
      return true;
    }
    if (count === 3 && action && method === 'DELETE') { send(res, dag!.deleteTemplate(action)); return true; }
    if (count === 3 && action === 'preview' && method === 'POST') {
      const input = await readBody(req, z.union([
        z.strictObject({
          workflow: dagWorkflowDraftSchema,
          prompt: z.string().max(24_000).default(''),
          sessionId: z.string().min(1).max(256).optional(),
        }),
        dagWorkflowDraftSchema,
      ]));
      const workflow = 'workflow' in input ? input.workflow : input;
      const prompt = 'workflow' in input ? input.prompt : '';
      const sessionId = 'workflow' in input && 'sessionId' in input ? input.sessionId ?? '' : '';
      const normalized = dagWorkflowSchema.parse(workflow);
      send(res, { ...await dag!.preflight(normalized, prompt, sessionId), workflow: normalized });
      return true;
    }
    if (count === 3 && action === 'trigger' && method === 'POST') {
      const input = await readBody(req, dagTriggerCheckSchema);
      const session = store.session(input.sessionId);
      const existing = dag!.triggerClaim(input.sessionId, input.messageId);
      if (existing) { send(res, { action: 'already_claimed', run: existing, candidates: [] }); return true; }
      if (input.confirmedGraphId || input.confirmedRevision) {
        if (!input.confirmedGraphId || !input.confirmedRevision) throw badRequest();
        const record = dag!.template(input.confirmedGraphId, input.confirmedRevision);
        if (record.workflow.trigger.mode !== 'recommend') {
          throw new ApiError(40001, '只有智能推荐模板需要二次确认');
        }
        const startInput = {
          graphId: record.graphId, revision: record.revision, prompt: input.text,
          triggerSource: 'recommend_confirmed' as const, triggerReason: '用户确认了智能推荐',
        };
        const key = input.sessionId + '\u0000' + input.messageId;
        if (dagTriggersInFlight.has(key)) { send(res, { action: 'in_progress', candidates: [] }); return true; }
        dagTriggersInFlight.add(key);
        try {
          let run;
          try {
            run = await dag!.start(input.sessionId, startInput,
              runId => { dag!.claimTrigger(input.sessionId, input.messageId, runId); });
          } catch (error) {
            if (!(error instanceof ApiError) || error.code !== 40301 ||
                !['进行中', '活跃', '协同任务'].some(text => error.message.includes(text))) throw error;
            run = (await enqueueDag(input.sessionId, startInput,
              runId => { dag!.claimTrigger(input.sessionId, input.messageId, runId); })).run;
          }
          send(res, { action: 'started', run, candidates: [] });
          return true;
        } finally { dagTriggersInFlight.delete(key); }
      }
      const matches = dag!.triggerMatches(input.text, session.workspaceId);
      if (!matches.length) { send(res, { action: 'none', candidates: [] }); return true; }
      const summary = matches.map(match => ({
        graphId: match.record.graphId, revision: match.record.revision, name: match.record.workflow.name,
        mode: match.mode, reason: match.reason, explicit: match.explicit,
        nodes: match.record.workflow.nodes.map(node => ({ id: node.id, title: node.title, kind: node.kind, access: node.access })),
      }));
      if (matches.length !== 1 || matches[0].mode !== 'auto') {
        send(res, { action: 'confirm', candidates: summary });
        return true;
      }
      const key = input.sessionId + '\u0000' + input.messageId;
      if (dagTriggersInFlight.has(key)) { send(res, { action: 'in_progress', candidates: summary }); return true; }
      dagTriggersInFlight.add(key);
      try {
        const match = matches[0];
        const startInput = {
          graphId: match.record.graphId, revision: match.record.revision, prompt: input.text,
          triggerSource: 'auto' as const, triggerReason: match.reason,
        };
        let run;
        try {
          run = await dag!.start(input.sessionId, startInput,
            runId => { dag!.claimTrigger(input.sessionId, input.messageId, runId); });
        } catch (error) {
          if (!(error instanceof ApiError) || error.code !== 40301 ||
              !['进行中', '活跃', '协同任务'].some(text => error.message.includes(text))) throw error;
          run = (await enqueueDag(input.sessionId, startInput,
            runId => { dag!.claimTrigger(input.sessionId, input.messageId, runId); })).run;
        }
        send(res, { action: 'started', run, candidates: summary });
        return true;
      } finally { dagTriggersInFlight.delete(key); }
    }
  }
  if (resource === 'dag-runs') {
    if (count === 1 && method === 'GET') { send(res, dag!.runs()); return true; }
    if (count === 2 && id && method === 'GET') { send(res, dag!.run(id)); return true; }
    if (count === 3 && id && action === 'recovery' && method === 'GET') {
      send(res, dag!.recoveryPreview(id));
      return true;
    }
    if (count === 3 && id && action === 'evidence' && method === 'GET') {
      send(res, dag!.runEvidence(id));
      return true;
    }
    if (count === 3 && id && action === 'decision' && method === 'POST') {
      send(res, dag!.decide(id, await readBody(req, dagDecisionSchema)));
      return true;
    }
    if (count === 3 && id && action === 'retry' && method === 'POST') {
      const input = await readBody(req, z.strictObject({
        nodeId: z.string().min(1), expectedRevision: z.number().int().min(1),
        feedback: z.string().max(8000).optional(),
      }));
      send(res, dag!.retry(id, input.nodeId, input.expectedRevision, input.feedback));
      return true;
    }
    if (count === 3 && id && action === 'abort' && method === 'POST') {
      await readBody(req, emptyBodySchema);
      send(res, await dag!.abort(id));
      return true;
    }
  }
  if (resource === 'workflows' && id && count === 3) {
    if (action === 'approve' && method === 'POST') { send(res, await pipeline.approve(id, await readBody(req, workflowApproveSchema))); return true; }
    if (action === 'abort' && method === 'POST') {
      await readBody(req, emptyBodySchema);
      send(res, await pipeline.abort(id));
      return true;
    }
    if (action === 'recover' && method === 'POST') {
      await readBody(req, emptyBodySchema);
      send(res, await pipeline.resumeInterrupted(id));
      return true;
    }
    if (action === 'export' && method === 'GET') { send(res, pipeline.exportMarkdown(id)); return true; }
    if (action === 'continue' && method === 'POST') {
      const input = await readBody(req, workflowContinueSchema);
      send(res, await pipeline.continueRun(id, input.extraRounds ?? 0));
      return true;
    }
  }
  if (resource === 'workflows' && id && count === 5 && action === 'stages' && nested && operation === 'retry' && method === 'POST') {
    send(res, await pipeline.retryStage(id, nested as Parameters<typeof pipeline.retryStage>[1], await readBody(req, workflowRetryStageSchema)));
    return true;
  }

  return false;
}
