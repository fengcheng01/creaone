import React from "react";
import type { WorkflowStageRecord, WorkflowTraceEntry } from "../../types/contract";
import {
  workflowOperationGroups,
  workflowTraceOperationKind
} from "../../../../common/workflow-review";

interface StageFailureEvidenceProps {
  stage?: WorkflowStageRecord | null;
  traces: readonly WorkflowTraceEntry[];
}

function traceTime(value?: string) {
  if (!value) return "";
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp)
    ? new Date(timestamp).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })
    : "";
}

function TraceDetail({ trace, open = false }: { trace: WorkflowTraceEntry; open?: boolean }) {
  const summary = trace.errorSummary
    ?? trace.payload
    ?? "工具返回了失败状态，但未附带可展示的摘要。";
  const extra = trace.payload && trace.payload !== summary ? trace.payload : "";
  return (
    <article className="stage-failure-trace">
      <div className="stage-failure-trace-head">
        <span>{trace.title}</span>
        <time dateTime={trace.startedAt}>{traceTime(trace.finishedAt ?? trace.startedAt)}</time>
      </div>
      <p className="stage-failure-error-summary">{summary}</p>
      {extra && (
        <details open={open}>
          <summary>查看工具记录</summary>
          <pre>{extra}</pre>
        </details>
      )}
    </article>
  );
}

/** 把阶段失败和失败工具轨迹按执行器保存的真实操作类型分组，避免从日志文本猜类型。 */
export const StageFailureEvidence: React.FC<StageFailureEvidenceProps> = ({ stage, traces }) => {
  const failures = traces
    .filter(trace => trace.status === "error" && !trace.approvalAudit)
    .reverse();
  const groups = workflowOperationGroups
    .map(group => ({
      ...group,
      traces: failures.filter(trace => workflowTraceOperationKind(trace) === group.kind)
    }))
    .filter(group => group.traces.length > 0);
  const stageFailed = stage?.status === "failed" || stage?.status === "cancelled";
  if (!stageFailed && failures.length === 0) return null;
  return (
    <section className="stage-failure-evidence" aria-label="执行问题与测试输出" data-runtime-section="failures">
      <div className="stage-failure-head">
        <div>
          <strong>执行问题与测试输出</strong>
          <span>
            {stageFailed ? "阶段未完成" : "阶段已继续"}
            {failures.length ? ` · ${failures.length} 条失败工具记录` : ""}
          </span>
        </div>
        <span className="stage-failure-count">{failures.length + (stageFailed ? 1 : 0)}</span>
      </div>
      {stageFailed && stage && (
        <article className="stage-failure-summary">
          <strong>{stage.status === "cancelled" ? "阶段已中止" : "阶段失败原因"}</strong>
          <p>{stage.summary || "阶段未返回明确原因，请查看下方原始输出与轨迹。"}</p>
        </article>
      )}
      {groups.map(group => (
        <div key={group.kind} className={`stage-failure-group kind-${group.kind}`}>
          <strong>{group.label} {group.traces.length} 条</strong>
          {group.traces.map((trace, index) => (
            <TraceDetail key={`${trace.id}-${trace.startedAt}-${index}`} trace={trace} />
          ))}
        </div>
      ))}
    </section>
  );
};
