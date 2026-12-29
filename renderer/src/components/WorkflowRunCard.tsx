/**
 * 时间线多 Agent 闭环编排流水线进度与交付卡片组件
 * 展示阶段进度条、各阶段实际使用引擎、规划人工审批栏、规格书与任务拆解、
 * 各轮审测问题清单、熔断与关联 Checkpoint 说明、终审报告查看及一键导出 .md
 */

import { WorkflowIcon } from "./ui/WorkflowIcon";
import { remainingRevisions } from "../../../common/workflow-routing";

import React, { useEffect, useState } from "react";
import type {
  ApproveWorkflowInput,
  ExportWorkflowResult,
  HarnessInfo,
  ProjectActionId,
  ProjectActionPresetSummary,
  WorkflowRun
} from "../types/contract";
import { apiClient } from "../api/client";
import { UsageBadge } from "./UsageBadge";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { resolveHarnessDisplayMeta } from "../utils/harness";
import { formatWorkflowRouteBadge } from "../utils/unifiedModelSelection";
import {
  ORCHESTRATION_ROLE_META,
  resolveStageStatusMeta,
  resolveWorkflowCurrentPhaseLabel,
  resolveWorkflowHaltReasonLabel,
  resolveWorkflowIssueOwnerMeta,
  resolveWorkflowIssueSeverityMeta,
  resolveWorkflowModeLabel,
  resolveWorkflowPhaseLabel,
  resolveWorkflowPhaseSteps,
  resolveWorkflowStatusMeta
} from "../utils/orchestration";
import { isWorkflowValidationPresetAvailable } from "../utils/projectActions";

interface WorkflowRunCardProps {
  run: WorkflowRun;
  harnesses: HarnessInfo[];
  onApprove: (runId: string, input: ApproveWorkflowInput) => Promise<WorkflowRun | null>;
  onAbort: (runId: string) => Promise<boolean>;
  onExport: (runId: string) => Promise<ExportWorkflowResult | null>;
  onOpenDiffPanel: () => void;
  onOpenStudio?: () => void;
  /** 在侧边栏打开完整 md 文档（规格书/任务拆解等） */
  onOpenDoc?: (title: string, content: string) => void;
  onLinkError?: (message: string) => void;
}

export const WorkflowRunCard: React.FC<WorkflowRunCardProps> = ({
  run,
  harnesses,
  onApprove,
  onAbort,
  onExport,
  onOpenDiffPanel,
  onOpenStudio,
  onOpenDoc,
  onLinkError
}) => {
  const statusMeta = resolveWorkflowStatusMeta(run.status, run.haltReason);
  const phaseSteps = resolveWorkflowPhaseSteps(run);
  const modeLabel = resolveWorkflowModeLabel(run.mode);
  const haltReasonText = resolveWorkflowHaltReasonLabel(run.haltReason);

  const [specOpen, setSpecOpen] = useState(run.status === "awaiting_approval");
  const [stagesOpen, setStagesOpen] = useState(true);
  const [reviewsOpen, setReviewsOpen] = useState(true);
  const [reportOpen, setReportOpen] = useState(false);

  const [feedback, setFeedback] = useState("");
  const [submittingApprove, setSubmittingApprove] = useState(false);
  const [aborting, setAborting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [validationPresets, setValidationPresets] = useState<ProjectActionPresetSummary[]>([]);
  const [validationActions, setValidationActions] = useState<ProjectActionId[]>([]);

  /** 进入审批门禁时自动展开规格书，产出终审报告时自动展开报告面板 */
  useEffect(() => {
    if (run.status === "awaiting_approval") {
      setSpecOpen(true);
    }
  }, [run.status]);

  useEffect(() => {
    setValidationActions([]);
  }, [run.id, run.round, run.status]);

  useEffect(() => {
    if (run.status !== "awaiting_approval") {
      setValidationPresets([]);
      return;
    }
    let cancelled = false;
    void apiClient
      .getWorkspaceProjectActions(run.workspaceId)
      .then((response) => {
        if (!cancelled) {
          setValidationPresets(response.presets.filter((preset) =>
            isWorkflowValidationPresetAvailable(preset, response.config.trusted)));
        }
      })
      .catch(() => {
        if (!cancelled) setValidationPresets([]);
      });
    return () => {
      cancelled = true;
    };
  }, [run.status, run.workspaceId]);

  const handleDecision = async (decision: ApproveWorkflowInput["decision"]) => {
    if (submittingApprove) return;
    setSubmittingApprove(true);
    try {
      const trimmed = feedback.trim();
      const updated = await onApprove(run.id, {
        decision,
        ...(trimmed ? { feedback: trimmed } : {}),
        ...(decision === "approve" && validationActions.length
          ? { validationActions }
          : {})
      });
      if (updated) {
        setFeedback("");
      }
    } finally {
      setSubmittingApprove(false);
    }
  };

  const handleAbort = async () => {
    if (aborting) return;
    setAborting(true);
    try {
      await onAbort(run.id);
    } finally {
      setAborting(false);
    }
  };

  const handleExport = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      await onExport(run.id);
    } finally {
      setExporting(false);
    }
  };

  const hasSpecOrTasks = Boolean(run.specMd.trim() || run.tasksMd.trim());
  const canExport =
    hasSpecOrTasks || run.reviews.length > 0 || Boolean(run.finalReportMd.trim()) || !statusMeta.isActive;

  return (
    <div className="msg-row anim-in">
      <div className={`workflow-card tone-${statusMeta.tone}`}>
        {/* 1. 头部总览与全局操作 */}
        <div className="workflow-card-head">
          <div className="workflow-head-left">
            <span className="workflow-title">⚡ 多 Agent 闭环编排</span>
            <span className="source-tag">{modeLabel}</span>
            <UsageBadge turnId={run.turnId} />
            {run.maxRounds > 0 && (
              <span className="source-tag">
                审测 {run.round}/{run.maxRounds} 轮
              </span>
            )}
            <span className={`workflow-status-pill tone-${statusMeta.tone}`}>
              {statusMeta.isActive && <span className="workflow-pulse-dot" />}
              {statusMeta.label}
            </span>
          </div>

          <div className="workflow-head-actions">
            {onOpenStudio && (
              <button
                type="button"
                className="btn btn-subtle"
                style={{ padding: "4px 9px", fontSize: "var(--ui-font-detail)" }}
                onClick={onOpenStudio}
                title="切换到全屏编排指挥台观测实时拓扑、三泳道轨迹与文件 Diff"
              >
                🧭 在指挥台实时观测
              </button>
            )}
            {canExport && (
              <button
                type="button"
                className="btn btn-subtle"
                style={{ padding: "4px 9px", fontSize: "var(--ui-font-detail)" }}
                disabled={exporting}
                onClick={() => void handleExport()}
                title="在浏览器中导出完整规格书、审测记录与终审报告 .md（绝不写入目标仓库）"
              >
                {exporting ? "导出中…" : "📥 导出 .md"}
              </button>
            )}
            {statusMeta.isActive && (
              <button
                type="button"
                className="btn btn-danger"
                style={{ padding: "4px 9px", fontSize: "var(--ui-font-detail)" }}
                disabled={aborting}
                onClick={() => void handleAbort()}
              >
                {aborting ? "中止中…" : "■ 中止流水线"}
              </button>
            )}
          </div>
        </div>

        {/* 2. 需求摘要 */}
        <div className="workflow-prompt-box">
          <span className="workflow-prompt-label">编排目标：</span>
          <span className="workflow-prompt-text">{run.prompt}</span>
        </div>

        {/* 3. 阶段进度条 */}
        <div className="workflow-stepper" role="list" aria-label="流水线阶段进度">
          {phaseSteps.map((step, idx) => (
            <React.Fragment key={step.id}>
              <div className={`workflow-step state-${step.state}`} role="listitem">
                <span className="workflow-step-dot">
                  {step.state === "done"
                    ? "✓"
                    : step.state === "error"
                      ? "!"
                      : step.state === "warning"
                        ? "⚠"
                        : step.state === "skipped"
                          ? "–"
                          : idx + 1}
                </span>
                <span className="workflow-step-label">{step.label}</span>
              </div>
              {idx < phaseSteps.length - 1 && <span className="workflow-step-line" />}
            </React.Fragment>
          ))}
        </div>

        {run.currentPhase && (
          <div className="workflow-current-phase">
            <span>当前进展：</span>
            <strong>{resolveWorkflowCurrentPhaseLabel(run.currentPhase, run.status)}</strong>
          </div>
        )}

        {/* 4. 熔断或错误提示 */}
        {(haltReasonText || run.errorMessage) && (
          <div
            className={`workflow-alert ${run.status === "failed" ? "error" : "warning"}`}
          >
            {haltReasonText && <div>{haltReasonText}</div>}
            {run.errorMessage && (
              <div style={{ marginTop: haltReasonText ? 4 : 0 }}>
                详细说明：{run.errorMessage}
              </div>
            )}
          </div>
        )}

        {/* 5. 规划人工门禁审批栏 */}
        {run.status === "awaiting_approval" && (
          <div className="workflow-approval-bar">
            <div className="workflow-approval-title">
              🧭 规划与任务拆解已完成，请审阅下方规格书后确认是否进入实现阶段：
            </div>
            <div className="workflow-approval-validation">
              <span>本次运行允许读取项目，并在各自隔离 Worktree 中实现。</span>
              {validationPresets.filter((preset) => preset.enabled).map((preset) => {
                const checked = validationActions.includes(preset.id);
                return (
                  <label key={preset.id} title={preset.description}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={submittingApprove}
                      onChange={() =>
                        setValidationActions((current) =>
                          checked ? current.filter((id) => id !== preset.id) : [...current, preset.id]
                        )
                      }
                    />
                    <span style={{ display: "grid", gap: 2 }}>
                      <strong>{preset.label}</strong>
                      <small>{preset.description}</small>
                    </span>
                  </label>
                );
              })}
              <small>
                {validationPresets.some((preset) => preset.enabled)
                  ? "勾选即设为本次运行的必需验证：未通过，或验证通过后又改动文件导致结果过期时，禁止交付。同一动作在本运行及失败重跑中免重复确认；脚本、参数、目录或运行时变化，以及恢复或结束后不继承。"
                  : "未找到已信任的 Maven 预设，或项目根可用的 npm ci / build / test 预设；安装依赖、构建和测试仍会分别按需确认。"}
              </small>
              <small className="workflow-approval-validation-note">
                未勾选时，需求文字里的“必须测试”等表述不会自动成为系统强制门禁；需要强制验证请在此勾选。
              </small>
            </div>
            <input
              type="text"
              className="form-input"
              value={feedback}
              onChange={(e) => setFeedback(e.target.value)}
              disabled={submittingApprove}
              placeholder="如需调整方案，可填写补充要求或修改建议后点击「补充要求重规划」"
            />
            <div className="workflow-approval-actions">
              <button
                type="button"
                className="btn btn-accent"
                disabled={submittingApprove}
                onClick={() => void handleDecision("approve")}
              >
                ✓ 确认开始实现
              </button>
              <button
                type="button"
                className="btn btn-subtle"
                disabled={submittingApprove || remainingRevisions(run) === 0}
                onClick={() => void handleDecision("revise")}
              >
                {remainingRevisions(run) === 0 ? "修订已达上限" : "✎ 补充要求重规划"}
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={submittingApprove}
                onClick={() => void handleDecision("reject")}
              >
                ✕ 取消
              </button>
            </div>
          </div>
        )}

        {/* 6. 各阶段执行与实际引擎记录 */}
        {run.stages.length > 0 && (
          <div className="workflow-section">
            <button
              type="button"
              className="workflow-section-head"
              onClick={() => setStagesOpen((v) => !v)}
            >
              <span>
                {stagesOpen ? "▾" : "▸"} 各阶段执行记录与实际引擎（{run.stages.length}）
              </span>
              <span className="workflow-section-hint">
                {stagesOpen ? "收起" : "展开"}
              </span>
            </button>

            {stagesOpen && (
              <div className="workflow-stages-list">
                {run.stages.map((stage) => {
                  const harnessMeta = resolveHarnessDisplayMeta(stage.harnessId, harnesses);
                  const roleMeta = ORCHESTRATION_ROLE_META[stage.role];
                  const node = run.graphSnapshot?.nodes.find(n => n.id === stage.nodeId);
                  const stageStatus = resolveStageStatusMeta(stage.status);
                  return (
                    <div key={stage.id} className={`workflow-stage-row tone-${stageStatus.tone}`}>
                      <div className="workflow-stage-left">
                        <span className="workflow-stage-phase">
                          {resolveWorkflowPhaseLabel(stage.phase)}
                          {stage.round > 0 ? ` · R${stage.round}` : ""}
                        </span>
                        <span className="workflow-stage-role">
                          <WorkflowIcon role={node?.role ?? stage.role} /> {node?.title || roleMeta.shortLabel}
                        </span>
                        <span className={`harness-badge tone-${harnessMeta.badgeTone}`}>
                          {harnessMeta.shortLabel}
                        </span>
                        {stage.modelId && (
                          <span className="workflow-stage-model">{stage.modelId}</span>
                        )}
                        <span className="source-tag">
                          {formatWorkflowRouteBadge({
                            harnessId: stage.harnessId,
                            modelId: stage.modelId,
                            modelSource: stage.modelSource,
                            sharedConnectionId: stage.sharedConnectionId,
                            providerName: stage.providerName,
                            connectionName: stage.connectionName,
                          })}
                        </span>
                      </div>
                      <div className="workflow-stage-right">
                        {stage.summary && (
                          <span className="workflow-stage-summary" title={[stage.trigger, stage.summary].filter(Boolean).join("\n")}>
                            {stage.summary}
                          </span>
                        )}
                        <span className={`agent-task-status tone-${stageStatus.tone}`}>
                          {stageStatus.label}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* 7. 架构规格书与任务拆解：只显示文件名，点击在侧边栏阅读完整 md */}
        {hasSpecOrTasks && (
          <div className="workflow-section">
            <button
              type="button"
              className="workflow-section-head"
              onClick={() => setSpecOpen((v) => !v)}
            >
              <span>{specOpen ? "▾" : "▸"} 架构规格书与任务拆解</span>
              <span className="workflow-section-hint">{specOpen ? "收起" : "展开查看"}</span>
            </button>
            {specOpen && (
              <div className="workflow-doc-links">
                {run.specMd.trim() && (
                  <button
                    type="button"
                    className="workflow-doc-link"
                    onClick={() => onOpenDoc?.("架构规格书 (Spec).md", run.specMd)}
                  >
                    <span className="workflow-doc-icon">📄</span>
                    <span className="workflow-doc-name">架构规格书 (Spec).md</span>
                    <span className="workflow-doc-size">{run.specMd.length.toLocaleString()} 字符</span>
                    <span className="workflow-doc-open">在侧边栏打开 ›</span>
                  </button>
                )}
                {run.tasksMd.trim() && (
                  <button
                    type="button"
                    className="workflow-doc-link"
                    onClick={() => onOpenDoc?.("任务拆解 (Tasks).md", run.tasksMd)}
                  >
                    <span className="workflow-doc-icon">📄</span>
                    <span className="workflow-doc-name">任务拆解 (Tasks).md</span>
                    <span className="workflow-doc-size">{run.tasksMd.length.toLocaleString()} 字符</span>
                    <span className="workflow-doc-open">在侧边栏打开 ›</span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* 8. 各轮只读审测问题清单 */}
        {run.reviews.length > 0 && (
          <div className="workflow-section">
            <button
              type="button"
              className="workflow-section-head"
              onClick={() => setReviewsOpen((v) => !v)}
            >
              <span>
                {reviewsOpen ? "▾" : "▸"} 只读审测轮次与问题清单（{run.reviews.length} 轮）
              </span>
              <span className="workflow-section-hint">{reviewsOpen ? "收起" : "展开"}</span>
            </button>

            {reviewsOpen && (
              <div className="workflow-reviews-list">
                {run.reviews.map((review) => (
                  <div key={review.round} className="workflow-review-round">
                    <div className="workflow-review-round-head">
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <strong>第 {review.round} 轮审测</strong>
                        <span
                          className={`workflow-review-pass ${review.passed ? "passed" : "failed"}`}
                        >
                          {review.passed ? "✓ 审测通过" : "✕ 存在问题需处理"}
                        </span>
                      </div>
                      <span style={{ fontSize: "var(--ui-font-xs)", color: "var(--text-muted)" }}>
                        共 {review.issues.length} 条记录
                      </span>
                    </div>

                    {review.summary && (
                      <div className="workflow-review-summary">{review.summary}</div>
                    )}

                    {review.issues.length > 0 && (
                      <div className="workflow-issues-list">
                        {review.issues.map((issue) => {
                          const sev = resolveWorkflowIssueSeverityMeta(issue.severity);
                          const owner = resolveWorkflowIssueOwnerMeta(issue.owner);
                          return (
                            <div key={issue.id} className="workflow-issue-item">
                              <div className="workflow-issue-meta">
                                <span className={`workflow-sev-pill tone-${sev.tone}`}>
                                  {sev.label}
                                </span>
                                <span className={`workflow-owner-pill tone-${owner.tone}`}>
                                  {owner.label}
                                </span>
                                {issue.file && (
                                  <code className="workflow-issue-file">{issue.file}</code>
                                )}
                              </div>
                              <div className="workflow-issue-summary">{issue.sourceTitle && <strong>{issue.sourceTitle} · </strong>}{issue.summary}</div>
                              {issue.suggestion && (
                                <div className="workflow-issue-suggestion">
                                  建议：{issue.suggestion}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* 9. 关联 Git Checkpoint 说明 */}
        {run.checkpointIds.length > 0 && (
          <div className="workflow-checkpoint-bar">
            <div className="workflow-checkpoint-info">
              <span>🔖 已关联 {run.checkpointIds.length} 个 Git Checkpoint 检查点：</span>
              {run.checkpointIds.slice(0, 4).map((cpId) => (
                <code key={cpId} className="workflow-cp-chip">
                  {cpId.slice(0, 8)}
                </code>
              ))}
              {run.checkpointIds.length > 4 && (
                <span style={{ fontSize: "var(--ui-font-xs)", color: "var(--text-muted)" }}>
                  +{run.checkpointIds.length - 4}
                </span>
              )}
            </div>
            <button
              type="button"
              className="btn btn-subtle"
              style={{ padding: "3px 8px", fontSize: "var(--ui-font-detail)" }}
              onClick={onOpenDiffPanel}
            >
              查看 Diff 与回滚 →
            </button>
          </div>
        )}

        {/* 10. 终审报告：默认收起，提供「文件名」侧边栏查看，避免长报告内联挤占、看不到 */}
        {run.finalReportMd.trim() && (
          <div className="workflow-section">
            <button
              type="button"
              className="workflow-section-head"
              onClick={() => setReportOpen((v) => !v)}
            >
              <span>{reportOpen ? "▾" : "▸"} 终审交付报告</span>
              <span className="workflow-section-hint">{reportOpen ? "收起" : "展开查看"}</span>
            </button>
            <div className="workflow-doc-links" style={{ marginTop: 6 }}>
              <button
                type="button"
                className="workflow-doc-link"
                onClick={() => (onOpenDoc ? onOpenDoc("终审报告.md", run.finalReportMd) : setReportOpen(true))}
              >
                <span className="workflow-doc-icon">📄</span>
                <span className="workflow-doc-name">终审报告.md</span>
                <span className="workflow-doc-size">{run.finalReportMd.length.toLocaleString()} 字符</span>
                <span className="workflow-doc-open">在侧边栏打开 ›</span>
              </button>
            </div>
            {reportOpen && (
              <div className="workflow-markdown-body">
                <MarkdownRenderer content={run.finalReportMd} onLinkError={onLinkError} />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
