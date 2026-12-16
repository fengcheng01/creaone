import React from "react";
import type { WorkflowStageRecord, WorkflowTraceEntry } from "../../types/contract";
import { isWorkflowTestTrace } from "../../../../common/workflow-review";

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
  return (
    <details className="stage-failure-trace" open={open}>
      <summary>
        <span>{trace.title}</span>
        <time dateTime={trace.startedAt}>{traceTime(trace.finishedAt ?? trace.startedAt)}</time>
      </summary>
      {trace.payload ? <pre>{trace.payload}</pre> : <p>工具返回了失败状态，但未附带可展示的摘要。</p>}
    </details>
  );
}

/** 把阶段失败和失败工具轨迹从普通回复中提出来，避免测试问题淹没在长输出里。 */
export const StageFailureEvidence: React.FC<StageFailureEvidenceProps> = ({ stage, traces }) => {
  const failures = traces
    .filter(trace => trace.status === "error" && !trace.approvalAudit)
    .reverse();
  const testFailures = failures.filter(isWorkflowTestTrace);
  const otherFailures = failures.filter(trace => !isWorkflowTestTrace(trace));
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
      {testFailures.length > 0 && (
        <div className="stage-test-failures">
          <strong>测试相关失败 {testFailures.length} 条</strong>
          {testFailures.map((trace, index) => (
            <TraceDetail key={`${trace.id}-${trace.startedAt}-${index}`} trace={trace} open={index < 2} />
          ))}
        </div>
      )}
      {otherFailures.length > 0 && (
        <div className="stage-other-failures">
          <strong>其他工具失败 {otherFailures.length} 条</strong>
          {otherFailures.map((trace, index) => (
            <TraceDetail key={`${trace.id}-${trace.startedAt}-${index}`} trace={trace} />
          ))}
        </div>
      )}
    </section>
  );
};
