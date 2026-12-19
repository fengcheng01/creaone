import React from "react";
import {
  summarizeWorkflowReviewIssues,
  workflowIssueBlockingLabel,
  workflowIssueImpactLabel,
  workflowIssueLocation,
  workflowIssueOwnerLabel,
  workflowIssueSeverityLabel,
  type WorkflowReviewIssueView
} from "../../../../common/workflow-review";

interface WorkflowIssueListProps {
  issues: readonly WorkflowReviewIssueView[];
  passed?: boolean;
  summary?: string;
  title?: string;
  emptyText?: string;
}

const severityOrder = { blocker: 0, major: 1, minor: 2, unknown: 3 } as const;

export const WorkflowIssueList: React.FC<WorkflowIssueListProps> = ({
  issues,
  passed,
  summary,
  title = "审测问题单",
  emptyText
}) => {
  const counts = summarizeWorkflowReviewIssues(issues);
  const ordered = issues
    .map((issue, index) => ({ issue, index }))
    .sort((left, right) => severityOrder[left.issue.severity] - severityOrder[right.issue.severity]
      || left.index - right.index)
    .map(item => item.issue);
  const verdictPassed = passed === true && counts.actionable === 0;
  return (
    <section className={`workflow-issue-panel ${verdictPassed ? "is-pass" : "is-open"}`} aria-label={title}>
      <div className="workflow-issue-panel-head">
        <div>
          <strong>{title}</strong>
          <span>
            {counts.total
              ? `${counts.total} 项 · ${counts.actionable} 项需处理`
              : passed
                ? "没有待处理问题"
                : "尚未产生结构化问题"}
          </span>
        </div>
        {passed !== undefined && (
          <span className={`workflow-issue-verdict ${verdictPassed ? "pass" : "fail"}`}>
            {verdictPassed ? "通过" : "未通过"}
          </span>
        )}
      </div>
      {summary && <p className="workflow-issue-summary">{summary}</p>}
      {counts.owners.length > 0 && (
        <div className="workflow-issue-owners" aria-label="问题责任分布">
          <span className="is-actionable">需处理 {counts.actionable}</span>
          {counts.blocker > 0 && <span className="is-blocker">阻断 {counts.blocker}</span>}
          {counts.major > 0 && <span className="is-major">严重 {counts.major}</span>}
          {counts.minor > 0 && <span>次要 {counts.minor}</span>}
          {counts.unknown > 0 && <span>待分级 {counts.unknown}</span>}
          {counts.owners.map(item => (
            <span key={item.owner}>{item.label} {item.count}</span>
          ))}
        </div>
      )}
      {ordered.length > 0 ? (
        <ol className="workflow-issue-cards">
          {ordered.map((issue, index) => (
            <li key={`${issue.id}-${index}`} className={`workflow-issue-card sev-${issue.severity}`}>
              <div className="workflow-issue-card-head">
                <span className={`workflow-issue-severity sev-${issue.severity}`}>
                  {workflowIssueSeverityLabel(issue.severity)}
                </span>
                <span className="workflow-issue-owner">{workflowIssueOwnerLabel(issue.owner)}</span>
                {issue.sourceTitle && <span className="workflow-issue-source">{issue.sourceTitle}</span>}
              </div>
              <div className="workflow-issue-facts">
                <span className={`workflow-issue-fact is-${issue.severity}`} title="是否阻塞交付">
                  {workflowIssueBlockingLabel(issue.severity)}
                </span>
                <span className="workflow-issue-fact">{workflowIssueImpactLabel(issue.impact)}</span>
                <span className="workflow-issue-fact is-location" title={issue.file}>
                  {issue.file || issue.line ? `位置 ${workflowIssueLocation(issue)}` : "位置未标明"}
                </span>
              </div>
              <p>{issue.summary}</p>
              {issue.evidence && (
                <div className="workflow-issue-evidence">
                  <strong>证据</strong>
                  <pre>{issue.evidence}</pre>
                </div>
              )}
              {issue.suggestion && (
                <div className="workflow-issue-suggestion">
                  <strong>修复建议</strong>
                  <span>{issue.suggestion}</span>
                </div>
              )}
            </li>
          ))}
        </ol>
      ) : (
        <p className="workflow-issue-empty">
          {emptyText ?? (passed ? "本轮审测未报告问题，可以继续查看输出或交付记录。" : "审测尚未返回问题条目。")}
        </p>
      )}
    </section>
  );
};
