import React, { useMemo } from "react";
import type { WorkflowRun } from "../../types/contract";
import { workflowRecoveryPlan } from "../../../../common/workflow-recovery";

interface WorkflowRecoveryPanelProps {
  run: WorkflowRun;
  recovering?: boolean;
  compact?: boolean;
  onRecover?: () => void;
}

function previewList(values: string[], limit = 3) {
  if (!values.length) return "";
  const shown = values.slice(0, limit).join("、");
  return values.length > limit ? `${shown} 等 ${values.length} 项` : shown;
}

export const WorkflowRecoveryPanel: React.FC<WorkflowRecoveryPanelProps> = ({
  run,
  recovering = false,
  compact = false,
  onRecover
}) => {
  const plan = useMemo(() => workflowRecoveryPlan(run), [run]);
  if (!plan) return null;
  const files = previewList(plan.artifacts.files);
  const checkpoints = previewList(plan.artifacts.checkpoints.map(id => id.slice(0, 8)), 2);
  const completed = compact ? plan.completed.slice(0, 5) : plan.completed;
  const pending = compact ? plan.pending.slice(0, 5) : plan.pending;
  return (
    <section className={`workflow-recovery ${compact ? "is-compact" : ""}`} aria-label="运行中断恢复">
      <div className="workflow-recovery-head">
        <div>
          <span className="workflow-recovery-kicker">🧭 运行中断恢复</span>
          <strong>{plan.summary}</strong>
          <p>恢复前会核对实现文件与审测时的摘要。未变化的阶段和结论会复用，内容改变或无法确认时会重新执行；写入与审批仍走权限门禁。</p>
        </div>
        {onRecover && (
          <button
            type="button"
            className="btn btn-accent studio-btn-sm"
            disabled={recovering}
            onClick={onRecover}
          >
            {recovering ? "恢复中…" : `▶ ${plan.actionLabel}`}
          </button>
        )}
      </div>
      <div className="workflow-recovery-artifacts" aria-label="已保存产物">
        <span className={plan.artifacts.spec ? "is-ready" : ""}>规格书 {plan.artifacts.spec ? "已保存" : "未保存"}</span>
        <span className={plan.artifacts.tasks ? "is-ready" : ""}>任务拆解 {plan.artifacts.tasks ? "已保存" : "未保存"}</span>
        <span className={plan.artifacts.files.length ? "is-ready" : ""}>
          已落盘文件 {plan.artifacts.files.length ? `${plan.artifacts.files.length} 个 · ${files}` : "无"}
        </span>
        <span className={plan.artifacts.checkpoints.length ? "is-ready" : ""}>
          检查点 {plan.artifacts.checkpoints.length ? `${plan.artifacts.checkpoints.length} 个 · ${checkpoints}` : "无"}
        </span>
      </div>
      <div className="workflow-recovery-lists">
        <div>
          <span className="workflow-recovery-list-title">已完成 · {plan.completed.length}</span>
          {completed.length ? (
            <ul>
              {completed.map(item => (
                <li key={item.id}><i aria-hidden="true">✓</i><span><b>{item.label}</b>{item.detail}</span></li>
              ))}
            </ul>
          ) : <p className="workflow-recovery-empty">中断前尚未确认完成任何阶段。</p>}
          {compact && plan.completed.length > completed.length && (
            <p className="workflow-recovery-more">另有 {plan.completed.length - completed.length} 项已完成，可在运行抽屉「对照」中查看。</p>
          )}
        </div>
        <div>
          <span className="workflow-recovery-list-title">待执行 · {plan.pending.length}</span>
          {pending.length ? (
            <ul>
              {pending.map(item => (
                <li key={item.id}><i aria-hidden="true">→</i><span><b>{item.label}</b>{item.detail}</span></li>
              ))}
            </ul>
          ) : <p className="workflow-recovery-empty">没有待补阶段，将直接结算并交付。</p>}
          {compact && plan.pending.length > pending.length && (
            <p className="workflow-recovery-more">另有 {plan.pending.length - pending.length} 项待执行。</p>
          )}
        </div>
      </div>
      {plan.warnings.length > 0 && (
        <div className="workflow-recovery-warnings" role="note">
          {plan.warnings.map((warning, index) => <p key={index}>⚠ {warning}</p>)}
        </div>
      )}
    </section>
  );
};
