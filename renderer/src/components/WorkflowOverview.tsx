import { useMemo } from "react";
import { ArrowUpRight, Check, ChevronRight, CircleCheck, CircleX, Clock3, FileText, LoaderCircle } from "lucide-react";
import { workflowDeliveryEvidence } from "../../../common/workflow-delivery";
import type { WorkflowRun } from "../types/contract";
import { acceptanceChecks } from "../utils/acceptanceChecks";
import {
  orchestrationRoleMeta,
  resolveWorkflowCurrentPhaseLabel,
  resolveWorkflowPhaseSteps,
  resolveWorkflowStatusMeta,
} from "../utils/orchestration";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { FileLink } from "./Deliverable";
import { useSessionCatalog } from "./FileCatalog";

function CheckList({ rows, reviewing }: { rows: ReturnType<typeof acceptanceChecks>; reviewing: boolean }) {
  return <section>
    <header><strong>验收条件</strong><small>{rows.filter(row => row.tone === "passed").length} / {rows.length} 已通过</small></header>
    {rows.map(({ id, title, tone, status, detail, result }) => {
      const active = tone === "active" || (reviewing && id === "review" && tone === "waiting");
      const Icon = active ? LoaderCircle : tone === "passed" ? CircleCheck : tone === "failed" ? CircleX : Clock3;
      const stats = result?.testStats;
      return <details className="acceptance-row" key={id} data-tone={active ? "active" : tone}>
        <summary><Icon className={active ? "spin" : undefined} size={15} /><span>{title}</span><small>{status}</small><ChevronRight size={14} /></summary>
        <div>
          {detail}
          {result?.commandPreview && <pre>{result.commandPreview}</pre>}
          {result && <small>当前候选执行 {result.runs} 次{result.exitCode != null && ` · 退出码 ${result.exitCode}`}</small>}
          {stats && <small>测试 {stats.run} · 失败 {stats.failures} · 错误 {stats.errors} · 跳过 {stats.skipped}</small>}
          {result?.executedAt && <small>{new Date(result.executedAt).toLocaleString("zh-CN")}</small>}
        </div>
      </details>;
    })}
  </section>;
}

export function ChangePath({ path, additions, deletions }: { path: string; additions: number; deletions: number }) {
  return <>
    <span className="change-path" title={path}>{path}</span>
    <span className="change-count">+{additions} <span>−{deletions}</span></span>
  </>;
}

export function WorkflowOverview({ run, title, onStudio, onTopology, approval }: {
  run: WorkflowRun; title: string; onStudio(nodeId?: string): void; onTopology(): void; approval: string;
}) {
  const evidence = useMemo(() => workflowDeliveryEvidence(run), [run]);
  const status = resolveWorkflowStatusMeta(run.status, run.haltReason);
  const diagnosticStage = [...run.stages].reverse().find(stage =>
    !stage.invalidatedAt && (stage.status === "running" || stage.status === "failed")) ??
    [...run.stages].reverse().find(stage => !stage.invalidatedAt);
  const diagnosticNodeId = diagnosticStage
    ? run.graphSnapshot?.nodes.find(node => node.id === diagnosticStage.nodeId || node.role === diagnosticStage.role)?.id
      ?? diagnosticStage.nodeId
    : undefined;
  return <>
    <section>
      <header><strong className="overview-prompt" title={run.prompt}>{title || run.prompt}</strong>
        <span className={`workflow-status-pill tone-${status.tone}`}>{status.label}</span>
      </header>
      <ol className="phase-rail">
        {resolveWorkflowPhaseSteps(run).map(({ id, label, state }, index) =>
          <li key={id} data-state={state} aria-current={state === "active" ? "step" : undefined}>
            <span>{state === "done" ? <Check size={13} /> : state === "skipped" ? "–" : index + 1}</span>{label}
          </li>)}
      </ol>
      {approval && <button type="button" className="btn draft-primary" onClick={onTopology}>{approval} · 查看审批 <ArrowUpRight size={14} /></button>}
      <details className="overview-context">
        <summary><span>本轮需求与规格</span><ChevronRight size={14} /></summary>
        <p>{run.prompt}</p>
        {run.specMd && <div className="msg-prose"><MarkdownRenderer localPreview content={run.specMd} /></div>}
      </details>
      {diagnosticStage && (
        <dl className="overview-diagnostic-target">
          <div><dt>运行</dt><dd title={run.id}>{run.id}</dd></div>
          <div><dt>阶段</dt><dd>{resolveWorkflowCurrentPhaseLabel(run.currentPhase, run.status)}</dd></div>
          <div>
            <dt>角色</dt>
            <dd>{orchestrationRoleMeta(
              diagnosticStage.role,
              run.profileSnapshot.implementationMode ?? "standard",
            ).label}</dd>
          </div>
          <div>
            <dt>尝试</dt>
            <dd title={diagnosticStage.attemptId}>{diagnosticStage.attemptId || `第 ${diagnosticStage.round} 轮`}</dd>
          </div>
        </dl>
      )}
      <header><small>{evidence.label} · {evidence.acceptance.label}</small>
        <button type="button" onClick={() => onStudio(diagnosticNodeId)}>查看运行详情 <ArrowUpRight size={14} /></button>
      </header>
    </section>
    <CheckList rows={acceptanceChecks(evidence)} reviewing={run.status === "reviewing" && evidence.review.state === "missing"} />
    {evidence.changes.map(change => {
      if (!change.files.length) return null;
      const stage = run.stages.find(item => item.id === change.stageId);
      const diffs = new Map(stage?.files?.map(file => [file.filePath, file.diffText]));
      return <section key={change.stageId}>
        <header><strong>{change.label}改动 · {change.files.length}</strong>
          <small>{change.location === "applied" ? "已写入主工作区" : change.location === "pending" ? "待合并" : "合并状态未记录"}</small>
        </header>
        {change.files.map(file => <details key={file.path}>
          <summary><ChangePath {...file} /><ChevronRight size={14} /></summary>
          <pre>{diffs.get(file.path) || "此阶段没有记录差异正文。"}</pre>
        </details>)}
      </section>;
    })}
  </>;
}

export function RelatedFiles({ sessionId, onFiles }: { sessionId: string; onFiles(): void }) {
  const { catalog, busy, error } = useSessionCatalog(sessionId);
  return <section>
    <header><strong>会话产物</strong><button type="button" onClick={onFiles}>查看全部 <ArrowUpRight size={14} /></button></header>
    {error ? <p>{error}</p> : catalog?.files.length ? catalog.files.slice(0, 4).map(file =>
      <FileLink row key={file.path} path={file.path}>
        <FileText size={15} /><span className="change-path">{file.path}</span><small>预览</small><ChevronRight size={14} />
      </FileLink>) : <p>{busy ? "正在读取…" : "暂无产物"}</p>}
  </section>;
}
