import type { WorkflowReviewIssue, WorkflowTraceEntry } from '../src/shared/contract.ts';

export type WorkflowReviewSeverity = WorkflowReviewIssue['severity'] | 'unknown';
export type WorkflowReviewOwner = WorkflowReviewIssue['owner'] | 'unknown';

export interface WorkflowReviewIssueView {
  id: string;
  severity: WorkflowReviewSeverity;
  owner: WorkflowReviewOwner;
  file?: string;
  summary: string;
  suggestion?: string;
  sourceNodeId?: string;
  sourceTitle?: string;
}

export interface WorkflowReviewOutputView {
  passed: boolean;
  summary: string;
  issues: WorkflowReviewIssueView[];
}

export interface WorkflowReviewIssueSummary {
  total: number;
  actionable: number;
  blocker: number;
  major: number;
  minor: number;
  unknown: number;
  owners: Array<{ owner: WorkflowReviewOwner; label: string; count: number }>;
}

const severities = new Set<WorkflowReviewSeverity>(['blocker', 'major', 'minor']);
const owners = new Set<WorkflowReviewOwner>(['frontend', 'backend', 'contract', 'unknown']);

export function workflowIssueSeverityLabel(value: WorkflowReviewSeverity) {
  if (value === 'blocker') return '阻断';
  if (value === 'major') return '严重';
  if (value === 'minor') return '次要';
  return '待分级';
}

export function workflowIssueOwnerLabel(value: WorkflowReviewOwner) {
  if (value === 'frontend') return '前端';
  if (value === 'backend') return '后端';
  if (value === 'contract') return '契约';
  return '未标明责任方';
}

/** 把运行时保存或模型输出的审测问题归一为同一种展示结构；无法识别责任方时明确标为未知。 */
export function toWorkflowReviewIssueView(value: Partial<WorkflowReviewIssue>): WorkflowReviewIssueView | null {
  const summary = typeof value.summary === 'string' ? value.summary.trim() : '';
  if (!summary) return null;
  const severity = value.severity && severities.has(value.severity) ? value.severity : 'unknown';
  const owner = value.owner && owners.has(value.owner) ? value.owner : 'unknown';
  const file = typeof value.file === 'string' ? value.file.trim() : '';
  const suggestion = typeof value.suggestion === 'string' ? value.suggestion.trim() : '';
  const sourceTitle = typeof value.sourceTitle === 'string' ? value.sourceTitle.trim() : '';
  return {
    id: typeof value.id === 'string' && value.id.trim() ? value.id.trim() : 'issue',
    severity,
    owner,
    summary,
    ...(file && { file }),
    ...(suggestion && { suggestion }),
    ...(value.sourceNodeId && { sourceNodeId: value.sourceNodeId }),
    ...(sourceTitle && { sourceTitle })
  };
}

function parseCandidate(candidate: string): WorkflowReviewOutputView | null {
  try {
    const parsed = JSON.parse(candidate) as {
      passed?: unknown;
      summary?: unknown;
      issues?: unknown;
    };
    if (!parsed || typeof parsed !== 'object' || typeof parsed.summary !== 'string' || !Array.isArray(parsed.issues)) {
      return null;
    }
    const issues = parsed.issues
      .filter((item): item is Partial<WorkflowReviewIssue> => Boolean(item && typeof item === 'object'))
      .map(toWorkflowReviewIssueView)
      .filter((item): item is WorkflowReviewIssueView => Boolean(item));
    return {
      passed: parsed.passed === true,
      summary: parsed.summary,
      issues
    };
  } catch {
    return null;
  }
}

/** 从审测阶段的原始输出中解析结构化结论，兼容 JSON 围栏和模型附带的前后说明。 */
export function parseWorkflowReviewOutput(raw: string): WorkflowReviewOutputView | null {
  const text = raw.trim();
  if (!text) return null;
  const candidates: string[] = [];
  const fenced = /```(?:json)?\s*\n([\s\S]*?)```/iu.exec(text);
  if (fenced?.[1]) candidates.push(fenced[1]);
  candidates.push(text);
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) candidates.push(text.slice(start, end + 1));
  for (const candidate of candidates) {
    const parsed = parseCandidate(candidate.trim());
    if (parsed) return parsed;
  }
  return null;
}

/** 汇总需处理数量、严重程度和责任方，供横幅、问题单和导出共用。 */
export function summarizeWorkflowReviewIssues(
  issues: readonly WorkflowReviewIssueView[]
): WorkflowReviewIssueSummary {
  const counts = new Map<WorkflowReviewOwner, number>();
  let blocker = 0;
  let major = 0;
  let minor = 0;
  let unknown = 0;
  for (const issue of issues) {
    if (issue.severity === 'blocker') blocker += 1;
    else if (issue.severity === 'major') major += 1;
    else if (issue.severity === 'minor') minor += 1;
    else unknown += 1;
    counts.set(issue.owner, (counts.get(issue.owner) ?? 0) + 1);
  }
  return {
    total: issues.length,
    actionable: blocker + major,
    blocker,
    major,
    minor,
    unknown,
    owners: [...counts.entries()]
      .map(([owner, count]) => ({ owner, label: workflowIssueOwnerLabel(owner), count }))
      .sort((left, right) => right.count - left.count || left.label.localeCompare(right.label, 'zh-CN'))
  };
}

/** 只用于界面分组提示测试相关失败记录，不据此改变任务状态或交付结论。 */
export function isWorkflowTestTrace(trace: Pick<WorkflowTraceEntry, 'title' | 'payload'>) {
  const text = `${trace.title}\n${trace.payload ?? ''}`;
  return /(?:^|[\s/\\])(?:npm|pnpm|yarn|bun|mvn|mvnw|gradle|gradlew|vitest|jest|pytest|playwright|cargo|dotnet|go)(?:[\s/\\]|$)/iu.test(text)
    || /surefire|junit|测试|test(?:s|ing)?\b/iu.test(text);
}
