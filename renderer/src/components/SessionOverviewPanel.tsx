import type { OverviewStatusTone, SessionOverviewTaskCounts } from "../utils/sessionOverview";
import "../styles/workbench-stage2.css";

export interface SessionOverviewPanelProps {
  status: string;
  tone: OverviewStatusTone;
  /** 失败/已中断时直达对话区错误原因的入口文案，如「查看原因」。 */
  failureActionLabel?: string;
  onFailure?: () => void;
  harnessLabel: string;
  modelLabel: string;
  workspaceName: string;
  permissionLabel: string;
  synced: boolean;
  context?: { used: number; window: number; estimated: boolean };
  steps: number;
  rounds: number;
  changedFiles: number;
  cost: string;
  queueCount: number;
  queuePaused: boolean;
  approvalCount: number;
  recoveryCount: number;
  handoff: boolean;
  tasks: SessionOverviewTaskCounts;
  onApprovals: () => void;
  onRecheckApprovals?: () => void;
  onReview: () => void;
  onBrowser: () => void;
  onOrchestration: () => void;
  onDiff: () => void;
  onFiles: () => void;
}

export function SessionOverviewPanel({
  status, tone, failureActionLabel, onFailure, harnessLabel, modelLabel, workspaceName,
  permissionLabel, synced, context, steps, rounds, changedFiles, cost, queueCount,
  queuePaused, approvalCount, recoveryCount, handoff, tasks, onApprovals,
  onRecheckApprovals, onReview, onBrowser, onOrchestration, onDiff, onFiles,
}: SessionOverviewPanelProps) {
  const contextRatio = context && context.window > 0
    ? Math.max(0, Math.min(100, Math.round(context.used / context.window * 100)))
    : null;
  return (
    <section className="session-overview-page" aria-label="当前会话概览">
      <header className="overview-hero">
        <div>
          <span className="overview-eyebrow">当前会话</span>
          <div className={`overview-status-pill live-status-pill is-${tone}${status === "运行中" ? " is-thinking" : ""}`}>
            <span className={"overview-status-dot is-" + tone} aria-hidden="true" />
            <h3>{status}</h3>
          </div>
        </div>
      </header>

      {(onRecheckApprovals || recoveryCount > 0 || (synced && approvalCount > 0) || handoff || queueCount > 0 || queuePaused || failureActionLabel) && (
        <section className="overview-attention" aria-label="需要处理">
          <h4>现在需要处理</h4>
          {failureActionLabel && onFailure && <button type="button" className="overview-action-primary" onClick={onFailure}>{failureActionLabel} <span>在对话区查看</span></button>}
          {recoveryCount > 0 && <button type="button" className="overview-action-primary" onClick={onDiff}>核对写入 <span>{recoveryCount} 项</span></button>}
          {onRecheckApprovals
            ? <button type="button" className="overview-action-primary" onClick={onRecheckApprovals}>重新核对审批状态 <span>待同步</span></button>
            : synced && approvalCount > 0 && <button type="button" className="overview-action-primary" onClick={onApprovals}>查看待审批操作 <span>{approvalCount} 项</span></button>}
          {handoff && <button type="button" className="overview-action-primary" onClick={onBrowser}>接管工作浏览器 <span>等待人工操作</span></button>}
          {queueCount > 0
            ? <p>{queuePaused ? "队列已暂停" : "等待发送"} · {queueCount} 条</p>
            : queuePaused && <p>队列已暂停 · 当前没有等待发送的消息</p>}
        </section>
      )}

      {(tasks.queued + tasks.running + tasks.completed + tasks.failed) > 0 && (
        <section className="overview-section">
          <h4>协作任务</h4>
          <div className="overview-task-counts">
            <span>运行 {tasks.running}</span><span>排队 {tasks.queued}</span>
            <span>已完成 {tasks.completed}</span>
            {tasks.failed > 0 && <span className="is-failed">失败 {tasks.failed}</span>}
          </div>
        </section>
      )}
      <div className="overview-identity">
        <strong title={modelLabel || "默认模型"}>{modelLabel || "默认模型"}</strong>
        <span title={harnessLabel + " · " + workspaceName}>{harnessLabel} · {workspaceName}</span>
      </div>

      <dl className="overview-facts">
        <div><dt>已记录步骤</dt><dd>{steps}<small>{rounds > 0 ? " · " + rounds + " 轮" : ""}</small></dd></div>
        <div><dt>会话变更</dt><dd>{changedFiles}<small> 个文件</small></dd></div>
        <div><dt>{synced ? "会话费用" : "费用待同步"}</dt>
          <dd className="overview-cost" title={synced ? cost : "费用待同步"}>{synced ? cost : "待同步"}</dd></div>
      </dl>

      <div className="overview-detail-row">
        <span>权限</span><strong>{permissionLabel}</strong>
      </div>
      {context ? (
        <div className="overview-context">
          <div><span>上下文</span><strong>{context.estimated ? "约 " : ""}{context.used.toLocaleString()} / {context.window.toLocaleString()}</strong></div>
          <div className="overview-context-track" role="progressbar" aria-label="上下文占用" aria-valuemin={0} aria-valuemax={100} aria-valuenow={contextRatio ?? 0}>
            <span style={{ width: (contextRatio ?? 0) + "%" }} />
          </div>
        </div>
      ) : (
        <div className="overview-detail-row"><span>上下文</span><strong>{synced ? "尚未上报" : "待同步"}</strong></div>
      )}

      <section className="overview-section">
        <h4>会话工具</h4>
        <div className="overview-links">
          <button type="button" onClick={onDiff}>查看变更 <span>→</span></button>
          <button type="button" onClick={onFiles}>打开产物 <span>→</span></button>
          <button type="button" onClick={onReview}>评审清单 <span>→</span></button>
          <button type="button" onClick={onOrchestration}>编排与诊断 <span>→</span></button>
        </div>
      </section>

    </section>
  );
}
