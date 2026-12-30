import { Select } from "../ui/Select";
import React, { useEffect, useMemo, useState } from "react";
import type { WorkflowRecoveryRecord, WorkflowRun } from "../../types/contract";
import { resolveWorkflowModeLabel, resolveWorkflowStatusMeta } from "../../utils/orchestration";
import type { Trial } from "../../../../common/workflow-routing";
import { WorkflowRecoveryPanel } from "./WorkflowRecoveryPanel";
import { WorkflowIssueList } from "./WorkflowIssueList";
import {
  workflowRecoveryDecisionLabel,
  workflowRecoveryOutcomeLabel
} from "../../../../common/workflow-recovery";
import {
  availableTrialScenarios,
  compareWorkflowRuleVersions,
  diagnoseWorkflowRun,
  formatWorkflowDuration,
  recentWorkflowTrend,
  workflowRuleVersionGroups,
  type WorkflowCheckResult,
  type WorkflowPathStatus,
  type WorkflowRuleVersionGroup,
  type WorkflowRunTiming
} from "../../../../common/workflow-diagnosis";
import {
  type WorkflowAcceptanceState,
  type WorkflowDeliveryEvidence,
  type WorkflowDeliveryEvidenceState,
  type WorkflowPlanEvidence,
  type WorkflowReviewEvidence,
  type WorkflowRoleEvidence,
  type WorkflowValidationEvidence
} from "../../../../common/workflow-delivery";

interface RunDiagnosisPanelProps {
  run: WorkflowRun;
  sessionRuns: readonly WorkflowRun[];
  onSelectRun: (id: string) => void;
  onRecoverRun?: () => void;
  recoveringRun?: boolean;
  onInspectOutput?: (nodeId?: string) => void;
  nowMs?: number;
}

const trendTime = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
});

function RuleVersionCard({ group, label }: { group: WorkflowRuleVersionGroup; label: string }) {
  return (
    <article className="run-compare-card">
      <div className="run-compare-card-head">
        <span>{label}</span>
        <code>{group.version}</code>
      </div>
      <div className="run-compare-card-metrics">
        <span>样本 <strong>{group.entries.length}</strong></span>
        <span>已核验交付 <strong>{group.verifiedDeliveries}</strong></span>
        <span>历史未核验 <strong>{group.legacyUnverified}</strong></span>
        <span>返工 <strong>{group.reworked}</strong></span>
      </div>
      <p>已核验交付耗时中位数 {group.medianMs === null ? "—" : formatWorkflowDuration(group.medianMs)}</p>
    </article>
  );
}

function RunRuleComparison({ run, sessionRuns }: Pick<RunDiagnosisPanelProps, "run" | "sessionRuns">) {
  const groups = useMemo(() => workflowRuleVersionGroups(run, sessionRuns), [run, sessionRuns]);
  const others = useMemo(() => groups.filter(group => !group.current), [groups]);
  const [otherVersion, setOtherVersion] = useState("");
  const selectedVersion = others.some(group => group.version === otherVersion)
    ? otherVersion : others[0]?.version ?? "";
  useEffect(() => {
    if (others.length && selectedVersion !== otherVersion) setOtherVersion(selectedVersion);
  }, [otherVersion, others.length, selectedVersion]);
  const comparison = useMemo(
    () => compareWorkflowRuleVersions(run, sessionRuns, selectedVersion || undefined),
    [run, selectedVersion, sessionRuns]
  );
  if (!others.length || !comparison) return null;
  return (
    <details className="run-compare">
      <summary>
        <strong>跨规则版本对比</strong>
        <span>{others.length} 个其他版本</span>
      </summary>
      <div className="run-compare-body">
        <label className="run-compare-select">
          <span>对比规则</span>
          <Select aria-label="选择要对比的规则版本" value={selectedVersion}
            onChange={event => setOtherVersion(event.target.value)}>
            {others.map(group => (
              <Select.Option key={group.version} value={group.version}>
                规则 {group.version} · {group.entries.length} 次 · 最近 {trendTime.format(new Date(group.entries[0].createdAt))}
              </Select.Option>
            ))}
          </Select>
        </label>
        <div className="run-compare-cards">
          <RuleVersionCard group={comparison.current} label="当前规则" />
          <RuleVersionCard group={comparison.other} label="对比规则" />
        </div>
        <div className="run-compare-diff-head">
          <strong>冻结配置差异</strong>
          <span>{comparison.differences.length} 项</span>
        </div>
        {comparison.differences.length ? (
          <ul className="run-compare-diffs" aria-label="冻结配置差异">
            {comparison.differences.map((item, index) => (
              <li key={index}>
                <strong>{item.label}</strong>
                <div><span>当前</span><p>{item.current}</p></div>
                <div><span>对比</span><p>{item.other}</p></div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="run-compare-same">两份冻结快照的执行规则一致，仅时间与运行结果不同。</p>
        )}
      </div>
    </details>
  );
}

function RunTrend({ run, sessionRuns, onSelectRun }: RunDiagnosisPanelProps) {
  const trend = useMemo(() => recentWorkflowTrend(run, sessionRuns), [run, sessionRuns]);
  if (!trend) return null;
  return (
    <details className="run-trend">
      <summary>
        <strong>近期趋势</strong>
        <span>
          当前规则近 {trend.entries.length} 次 · 已核验交付 {trend.verifiedDeliveries}
          {" "}· 历史未核验 {trend.legacyUnverified} · 返工 {trend.reworked}
        </span>
      </summary>
      <div className="run-trend-body">
        <p>
          本会话同一编排图、相同执行规则的「{resolveWorkflowModeLabel(run.mode)}」任务，
          按启动时间从新到旧排列。仅统计已结束的运行，含中止和失败。
          {trend.otherRuleRuns > 0 && ` 同图另有 ${trend.otherRuleRuns} 次运行使用不同规则，未混入本组。`}
        </p>
        <div className="diagnosis-section-head">
          <strong>已核验交付耗时中位数</strong>
          <strong>{trend.medianMs === null ? "—" : formatWorkflowDuration(trend.medianMs)}</strong>
        </div>
        <RunRuleComparison run={run} sessionRuns={sessionRuns} />
        {trend.entries.map(entry => {
          const meta = resolveWorkflowStatusMeta(entry.status, entry.haltReason);
          const width = trend.longestMs && entry.durationMs ? entry.durationMs / trend.longestMs * 100 : 0;
          return (
            <button type="button" key={entry.id} className="run-trend-row"
              aria-current={entry.id === run.id ? "true" : undefined}
              title={entry.prompt} onClick={event => {
                const details = event.currentTarget.closest("details");
                if (details) {
                  details.open = false;
                  details.querySelector("summary")?.focus({ preventScroll: true });
                  details.scrollIntoView({ block: "nearest" });
                }
                onSelectRun(entry.id);
              }}>
              <span className="run-trend-prompt">{entry.prompt || "未填写需求"}</span>
              <strong>{entry.durationMs === null ? "—" : formatWorkflowDuration(entry.durationMs)}</strong>
              <span className="run-trend-meta">
                <time dateTime={entry.createdAt}>{trendTime.format(new Date(entry.createdAt))}</time>
                <span className={`workflow-status-pill tone-${meta.tone}`}>{meta.label}</span>
                {entry.status === "completed" && entry.deliveryState === "blocked" && (
                  <span
                    className="run-trend-delivery-gap"
                    title="运行状态已结束，但计划、角色或审测依据不完整；该记录不计入交付数。"
                  >
                    依据有缺口
                  </span>
                )}
                {entry.legacyUnverified && (
                  <span
                    className="run-trend-delivery-gap"
                    title="这条旧版完成记录没有审测、批准或文件证据可供核验；保留在历史中，但不计入已核验交付数或耗时中位数。"
                  >
                    历史未核验
                  </span>
                )}
                {entry.reworked && <span>有返工</span>}
              </span>
              <span className="run-trend-track" aria-hidden="true"><i style={{ width: width + "%" }} /></span>
            </button>
          );
        })}
        <p>
          规则指纹 {trend.ruleVersion}。横条表示运行总耗时，含等待时间。
          已核验交付与历史未核验分开统计，交付耗时中位数只使用已核验交付。
          返工按发生过返工的任务计数。点击记录可查看该次运行的路径。
          {trend.otherRuleRuns > 0 && " 其他规则版本可在上方展开对比。"}
        </p>
      </div>
    </details>
  );
}

function pathStatusLabel(status: WorkflowPathStatus) {
  switch (status) {
    case "matched": return "已匹配";
    case "extra": return "实际新增";
    case "missing": return "基准有但未发生";
    default: return "尚未执行";
  }
}

function checkResultLabel(result: WorkflowCheckResult) {
  switch (result) {
    case "passed": return "通过";
    case "failed": return "未通过";
    case "running": return "执行中";
    case "invalidated": return "结论作废";
    default: return "待执行";
  }
}

function recoveryTime(value: string) {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? trendTime.format(new Date(timestamp)) : value;
}

function deliveryStateLabel(state: WorkflowDeliveryEvidenceState) {
  switch (state) {
    case "ready": return "可核对";
    case "in-progress": return "形成中";
    default: return "有缺口";
  }
}

function roleEvidenceLabel(role: WorkflowRoleEvidence) {
  if (role.legacy) return "历史未记录";
  switch (role.state) {
    case "delivered": return "已交付";
    case "reviewed-no-change": return "复核无需变更";
    case "running": return "执行中";
    default: return "待补齐";
  }
}

function validationEvidenceLabel(item: WorkflowValidationEvidence) {
  switch (item.state) {
    case "passed": return "通过（当前内容）";
    case "failed":
      if (item.status === "rejected") return "未获批准";
      if (item.status === "approval_timeout") return "审批超时";
      if (item.status === "aborted") return "已取消";
      if (item.status === "dependencies_missing") return "依赖未准备";
      if (item.status === "env_error") return "环境异常";
      if (item.status === "timed_out") return "执行超时";
      return item.status === "no_tests" ? "未实际执行测试" : "未通过";
    case "missing": return "待验证";
    case "stale": return "旧候选结果";
    case "unrecorded": return "历史未记录";
    case "expired": return "验证已过期";
    case "insufficient-scope": return "核验范围不足";
    default: return "待确认";
  }
}

const acceptanceTone: Record<WorkflowAcceptanceState, string> = {
  none: "neutral",
  implementing: "info",
  "review-only": "neutral",
  unverified: "warn",
  implemented: "success",
  "pending-merge": "info",
  merging: "info",
  "partially-merged": "warn",
  merged: "success"
};

const changeLocationLabels = { applied: "已在主工作区", pending: "待合并", unknown: "未记录" } as const;
const maxListedChangeFiles = 8;

function formatTestStats(stats: { run: number; failures: number; errors: number; skipped: number }) {
  return `用例 ${stats.run} · 失败 ${stats.failures} · 错误 ${stats.errors} · 跳过 ${stats.skipped}`;
}

function planEvidenceDetail(plan: WorkflowPlanEvidence) {
  if (plan.state === "approved") {
    const digest = plan.digest ? ` · 凭证 ${plan.digest.slice(0, 8)}` : "";
    const approvedAt = plan.approvedAt ? ` · ${recoveryTime(plan.approvedAt)}` : "";
    return `当前第 ${plan.version} 版${digest}${approvedAt}`;
  }
  if (plan.state === "pending") {
    return plan.approvedVersion !== undefined
      ? `批准凭证仍对应第 ${plan.approvedVersion} 版，当前为第 ${plan.version} 版`
      : `当前为第 ${plan.version} 版，等待人工确认`;
  }
  return plan.version ? `当前第 ${plan.version} 版按规则直接生效` : "当前计划无需人工批准";
}

function reviewEvidenceDetail(review: WorkflowReviewEvidence) {
  if (review.round === undefined) return review.summary;
  const plan = review.planVersion === undefined ? "计划版本未记录" : `计划 v${review.planVersion}`;
  const summary = review.summary.trim().slice(0, 180);
  return `第 ${review.round} 轮 · ${plan}${summary ? ` · ${summary}` : ""}`;
}

function DeliveryEvidence({
  evidence,
  onInspectOutput
}: Pick<RunDiagnosisPanelProps, "onInspectOutput"> & { evidence: WorkflowDeliveryEvidence }) {
  const inspect = (nodeId?: string) => {
    if (nodeId && onInspectOutput) onInspectOutput(nodeId);
  };
  return (
    <section className={`delivery-evidence is-${evidence.state}`} aria-label="当前交付依据">
      <div className="diagnosis-section-head">
        <strong>交付依据</strong>
        <span className={`delivery-state is-${evidence.state}`}>{deliveryStateLabel(evidence.state)}</span>
      </div>
      <div className="delivery-evidence-summary">
        <strong>{evidence.label}</strong>
        <p>{evidence.summary}</p>
      </div>
      <div className={`delivery-acceptance is-${acceptanceTone[evidence.acceptance.state]}`} data-testid="delivery-acceptance">
        <div className="delivery-acceptance-head">
          <span>验收状态</span>
          <strong className={`delivery-acceptance-state is-${evidence.acceptance.state}`}>{evidence.acceptance.label}</strong>
          <span className="delivery-acceptance-merge">
            合并：{evidence.acceptance.merge.label}
            {evidence.acceptance.merge.total > 0 ? ` ${evidence.acceptance.merge.completed}/${evidence.acceptance.merge.total}` : ""}
          </span>
          <span className="delivery-acceptance-verification">{evidence.acceptance.verification.label}</span>
        </div>
        <p>{evidence.acceptance.detail}</p>
      </div>
      {evidence.changes.length > 0 ? (
        <div className="delivery-changes" aria-label="候选变更">
          <strong>候选变更</strong>
          {evidence.changes.map(change => (
            <article key={change.stageId} className={`delivery-change-row is-${change.location}`}>
              <div>
                <span>{change.label} · {change.files.length} 个文件</span>
                <em>+{change.additions} / -{change.deletions}</em>
                <span className={`delivery-change-location is-${change.location}`}>{changeLocationLabels[change.location]}</span>
              </div>
              {change.files.length > 0 && (
                <ul>
                  {change.files.slice(0, maxListedChangeFiles).map(file => (
                    <li key={file.path}>
                      <code title={file.path}>{file.path}</code>
                      <span>+{file.additions} / -{file.deletions}</span>
                    </li>
                  ))}
                  {change.files.length > maxListedChangeFiles && (
                    <li className="delivery-change-more">另有 {change.files.length - maxListedChangeFiles} 个文件</li>
                  )}
                </ul>
              )}
            </article>
          ))}
        </div>
      ) : (
        <p className="delivery-validation-note">当前候选没有记录到文件改动。</p>
      )}
      <div className="delivery-evidence-grid">
        <article className={`delivery-evidence-card is-${evidence.plan.state}`}>
          <div>
            <span>实施计划</span>
            <em>{evidence.plan.state === "approved" ? "已批准" : evidence.plan.state === "pending" ? "待确认" : "免确认"}</em>
          </div>
          <strong>{evidence.plan.label}</strong>
          <p>{planEvidenceDetail(evidence.plan)}</p>
          {evidence.plan.state === "pending" && evidence.plan.nodeId && onInspectOutput && (
            <button type="button" onClick={() => inspect(evidence.plan.nodeId)}>查看规划 →</button>
          )}
        </article>
        <article className={`delivery-evidence-card is-${evidence.review.state}`}>
          <div>
            <span>有效审测</span>
            <em>{evidence.review.state === "passed" ? "通过" : evidence.review.label}</em>
          </div>
          <strong>{evidence.review.label}</strong>
          <p>{reviewEvidenceDetail(evidence.review)}</p>
          {evidence.review.state !== "passed" && evidence.review.nodeId && onInspectOutput && (
            <button type="button" onClick={() => inspect(evidence.review.nodeId)}>查看审测 →</button>
          )}
        </article>
      </div>
      {evidence.roles.length > 0 && (
        <div className="delivery-role-list" aria-label="必要角色交付证据">
          {evidence.roles.map(role => (
            <article key={role.role} className={`delivery-role-row is-${role.legacy ? "legacy" : role.state}`}>
              <span className="delivery-role-state">{roleEvidenceLabel(role)}</span>
              <div>
                <strong>{role.label}</strong>
                <p>{role.reason}</p>
              </div>
              {role.nodeId && onInspectOutput && (
                <button type="button" onClick={() => inspect(role.nodeId)} aria-label={`查看${role.label}阶段`}>详情</button>
              )}
            </article>
          ))}
        </div>
      )}
      {evidence.unmerged.length > 0 && (
        <div className="delivery-unmerged">
          <strong>尚未合入的改动</strong>
          {evidence.unmerged.map(item => (
            <article key={item.role}>
              <div>
                <span>{item.label} · {item.files} 个文件</span>
                <p>{item.summary.slice(0, 160)}</p>
              </div>
              {item.nodeId && onInspectOutput && (
                <button type="button" onClick={() => inspect(item.nodeId)}>查看</button>
              )}
            </article>
          ))}
        </div>
      )}
      {evidence.validations.length > 0 ? (
        <div className="delivery-validation-list" aria-label="必需验证结果">
          <div className="delivery-validation-head">
            <strong>必需验证</strong>
            <span>
              {evidence.plan.approvedVersion !== undefined
                ? `批准第 ${evidence.plan.approvedVersion} 版计划时选定 · `
                : ""}
              当前候选共执行 {evidence.execution.runs} 次 · 其中通过 {evidence.execution.passedRuns} 次、未通过 {evidence.execution.failedRuns} 次
            </span>
            <span data-testid="delivery-test-stats">
              {evidence.execution.tests ? formatTestStats(evidence.execution.tests) : "未解析到测试统计"}
            </span>
          </div>
          {evidence.validations.map(item => (
            <article key={item.actionId} className={`delivery-validation-row is-${item.state}`}>
              <span className="delivery-validation-state">{validationEvidenceLabel(item)}</span>
              <div>
                <strong>{item.label}</strong>
                {item.commandPreview && <code className="delivery-validation-command">{item.commandPreview}</code>}
                <p className="delivery-validation-stats">
                  {item.runs > 0
                    ? [
                        item.exitCode !== undefined ? `退出码 ${item.exitCode}` : "退出码未记录",
                        item.testStats ? formatTestStats(item.testStats) : "无测试统计",
                        `候选上第 ${item.runs} 次执行`
                      ].join(" · ")
                    : "当前候选上尚未执行"}
                </p>
                <p>{item.summary}</p>
              </div>
            </article>
          ))}
        </div>
      ) : (
        <p className="delivery-validation-note">
          本次运行未在审批时勾选必需验证；需求文字里的“必须测试”等表述不会自动成为系统强制门禁。
        </p>
      )}
      {evidence.blockers.length > 0 && evidence.state !== "ready" && (
        <ul className="delivery-blockers" aria-label="交付依据缺口">
          {evidence.blockers.map(blocker => <li key={blocker}>{blocker}</li>)}
        </ul>
      )}
    </section>
  );
}

function RecoveryChecks({ record }: { record: WorkflowRecoveryRecord }) {
  if (!record.checks.length) {
    return <p className="recovery-record-empty">正在核对已保存阶段与工作区，决策会随恢复进度记录。</p>;
  }
  return (
    <ul className="recovery-record-checks" aria-label="恢复决策明细">
      {record.checks.map(check => (
        <li key={check.id} className={`is-${check.decision}`}>
          <span>{workflowRecoveryDecisionLabel(check.decision)}</span>
          <div>
            <strong>{check.label}</strong>
            <p>{check.detail}</p>
          </div>
        </li>
      ))}
    </ul>
  );
}

function RecoveryRecordBody({ record }: { record: WorkflowRecoveryRecord }) {
  const reused = record.checks.filter(check => check.decision === "reused").length;
  const rerun = record.checks.filter(check => check.decision === "rerun").length;
  const approvals = record.checks.filter(check => check.decision === "approval").length;
  return (
    <>
      <div className="recovery-record-meta">
        {reused > 0 && <span>复用 {reused}</span>}
        {rerun > 0 && <span>重跑 {rerun}</span>}
        {approvals > 0 && <span>重新确认 {approvals}</span>}
        {!reused && !rerun && !approvals && <span>等待执行</span>}
      </div>
      <RecoveryChecks record={record} />
      {record.warnings.length > 0 && (
        <div className="recovery-record-warnings">
          {record.warnings.map((warning, index) => <p key={index}>⚠ {warning}</p>)}
        </div>
      )}
    </>
  );
}

function RecoveryHistory({ run }: { run: WorkflowRun }) {
  const records = run.recoveryRecords ?? [];
  if (!records.length) return null;
  const latest = records[records.length - 1];
  const older = records.slice(0, -1).reverse();
  return (
    <section className="diagnosis-section recovery-history" aria-label="恢复记录">
      <div className="diagnosis-section-head">
        <strong>最近一次恢复</strong>
        <span>{recoveryTime(latest.startedAt)} · {workflowRecoveryOutcomeLabel(latest)}</span>
      </div>
      <article className={`recovery-record is-${latest.outcome ?? "running"}`}>
        <div className="recovery-record-head">
          <strong>{latest.actionLabel}</strong>
          <span>中断于{latest.sourcePhaseLabel}</span>
        </div>
        <p>{latest.summary}</p>
        <RecoveryRecordBody record={latest} />
      </article>
      {older.length > 0 && (
        <div className="recovery-record-history">
          <span className="recovery-record-history-title">更早的恢复 · {older.length}</span>
          {older.map(record => (
            <details key={record.id} className="recovery-record-old">
              <summary>
                <span>{recoveryTime(record.startedAt)}</span>
                <strong>{record.actionLabel}</strong>
                <em>{workflowRecoveryOutcomeLabel(record)}</em>
              </summary>
              <p>{record.summary}</p>
              <RecoveryRecordBody record={record} />
            </details>
          ))}
        </div>
      )}
    </section>
  );
}

function timingAdvice(timing: WorkflowRunTiming) {
  const dominant = [...timing.phases].sort((left, right) => right.coveredMs - left.coveredMs)[0];
  if (timing.unattributedMs > timing.coveredMs && timing.unattributedMs > 2_000) {
    return "阶段外耗时超过阶段覆盖，先检查人工确认等待、合并冲突、队列暂停或运行时调度间隔。";
  }
  if (!dominant) return "阶段刚开始，产生更多时间戳后会给出耗时占比。";
  if (dominant.phase === "reviewing") {
    return "审测是当前最长的阶段类型。优先减少不必要的再审测轮次，并让审测只聚焦本轮改动与未解决问题。";
  }
  if (dominant.phase === "implementing" || dominant.phase === "fixing") {
    return "实现或返工占用最多。优先复用 Worker 的原生会话与仓库上下文，减少每阶段冷启动和重复阅读。";
  }
  return "规划占用最多。可优先复用已有规格与任务拆解，避免每次重试重新生成完整方案。";
}

function TimingBreakdown({ timing }: { timing: WorkflowRunTiming }) {
  if (timing.totalMs <= 0) return null;
  const maxPhase = Math.max(1, ...timing.phases.map(item => item.coveredMs));
  const maxTrace = Math.max(1, timing.traces.inputMs, timing.traces.modelMs, timing.traces.toolMs);
  const traceRows: Array<[string, number]> = [
    ["输入与准备", timing.traces.inputMs],
    ["模型", timing.traces.modelMs],
    ["工具", timing.traces.toolMs]
  ];
  return (
    <section className="diagnosis-section timing-section" aria-label="运行耗时拆解">
      <div className="diagnosis-section-head">
        <strong>耗时拆解</strong>
        <span>墙钟与累计轨迹分开统计</span>
      </div>
      <div className="timing-metrics">
        <div><span>运行总耗时</span><strong>{formatWorkflowDuration(timing.totalMs)}</strong></div>
        <div><span>阶段覆盖</span><strong>{formatWorkflowDuration(timing.coveredMs)}</strong></div>
        <div><span>阶段外</span><strong>{formatWorkflowDuration(timing.unattributedMs)}</strong></div>
        <div><span>轨迹累计</span><strong>{formatWorkflowDuration(timing.traces.cumulativeMs)}</strong></div>
      </div>
      {timing.phases.length > 0 && (
        <div className="timing-phase-list" aria-label="各阶段覆盖耗时">
          {timing.phases.map(phase => (
            <div key={phase.phase} className="timing-phase-row">
              <span>{phase.label}</span>
              <i aria-hidden="true"><b style={{ width: `${phase.coveredMs / maxPhase * 100}%` }} /></i>
              <strong>{formatWorkflowDuration(phase.coveredMs)}</strong>
              <small>{phase.stageCount} 个阶段</small>
            </div>
          ))}
        </div>
      )}
      <div className="timing-trace-list" aria-label="轨迹累计耗时">
        {traceRows.map(([label, value]) => (
          <div key={label} className="timing-trace-row">
            <span>{label}</span>
            <i aria-hidden="true"><b style={{ width: `${value / maxTrace * 100}%` }} /></i>
            <strong>{formatWorkflowDuration(value)}</strong>
          </div>
        ))}
      </div>
      {timing.slowestStages.length > 0 && (
        <div className="timing-slowest">
          <div className="timing-subhead">
            <strong>最慢阶段</strong>
            <span>前 {Math.min(4, timing.slowestStages.length)} 个</span>
          </div>
          {timing.slowestStages.slice(0, 4).map(stage => (
            <div key={stage.id} className="timing-slowest-row">
              <div>
                <strong>{stage.label}</strong>
                <span>第 {stage.round} 轮 · {stage.status === "running" ? "执行中" : stage.status === "failed" ? "失败" : stage.status === "cancelled" ? "已中止" : "已完成"}</span>
              </div>
              <strong>{formatWorkflowDuration(stage.durationMs)}</strong>
            </div>
          ))}
        </div>
      )}
      <p className="timing-advice">{timingAdvice(timing)}</p>
      <p className="timing-note">
        阶段外包含人工确认、合并、排队与调度；轨迹累计可能因并行 Worker 或模型与工具重叠而高于墙钟。
        未上报的进程启动与模型等待只计入阶段墙钟。并行重叠 {formatWorkflowDuration(timing.overlapMs)}。
      </p>
    </section>
  );
}

export const RunDiagnosisPanel: React.FC<RunDiagnosisPanelProps> = ({
  run,
  nowMs,
  sessionRuns,
  onSelectRun,
  onRecoverRun,
  recoveringRun,
  onInspectOutput
}) => {
  const [scenario, setScenario] = useState<Trial>("pass");
  const scenarios = useMemo(() => availableTrialScenarios(run), [run]);

  useEffect(() => {
    setScenario("pass");
  }, [run.id]);

  useEffect(() => {
    if (!scenarios.some(item => item.id === scenario)) setScenario("pass");
  }, [scenario, scenarios]);

  const diagnosis = useMemo(
    () => diagnoseWorkflowRun(run, { scenario, nowMs }),
    [nowMs, run, scenario]
  );

  return (
    <div className="workflow-diagnosis">
      <WorkflowRecoveryPanel run={run} recovering={recoveringRun} onRecover={onRecoverRun} />
      <RecoveryHistory run={run} />
      <section className="diagnosis-head-card">
        <label>
          <span>试运行假设</span>
          <Select
            aria-label="路径对照的试运行假设"
            value={diagnosis.scenario}
            onChange={event => setScenario(event.target.value as Trial)}
          >
            {scenarios.map(item => (
              <Select.Option key={item.id} value={item.id}>{item.label}</Select.Option>
            ))}
          </Select>
        </label>
        <p>使用与「执行规则与试运行」相同的推演逻辑，对照当前运行冻结的快照。切换假设不会调用模型或修改运行。</p>
      </section>

      <div className="diagnosis-metrics">
        <div><span>审测轮次</span><strong>{run.round} / {run.maxRounds}</strong></div>
        <div><span>记录阶段</span><strong>{run.stages.length}</strong></div>
        <div><span>运行耗时</span><strong>{formatWorkflowDuration(diagnosis.totalDurationMs)}</strong></div>
        <div><span>路径差异</span><strong>{diagnosis.deviations}</strong></div>
      </div>

      <DeliveryEvidence evidence={diagnosis.delivery} onInspectOutput={onInspectOutput} />

      {diagnosis.latestReview && (
        <section className="diagnosis-section" data-runtime-section="issues" aria-label="最近一轮审测问题">
          <div className="diagnosis-section-head">
            <strong>审测问题优先</strong>
            {onInspectOutput && (
              <button
                type="button"
                className="diagnosis-inline-action"
                onClick={() => onInspectOutput()}
              >
                打开完整输出 →
              </button>
            )}
          </div>
          <WorkflowIssueList
            title={`第 ${diagnosis.latestReview.round} 轮审测问题单`}
            passed={diagnosis.latestReview.passed}
            summary={diagnosis.latestReview.summary}
            issues={diagnosis.latestReview.issues}
          />
        </section>
      )}

      <TimingBreakdown timing={diagnosis.timing} />

      <RunTrend run={run} sessionRuns={sessionRuns} onSelectRun={onSelectRun} />

      {diagnosis.expectedSteps.length > 0 ? (
        <div className="diagnosis-path-grid" aria-label="试运行与实际路径对照">
          <section>
            <div className="diagnosis-path-title">
              <strong>试运行预测</strong>
              <span>{diagnosis.scenarioLabel}</span>
            </div>
            <ol className="diagnosis-step-list">
              {diagnosis.expectedSteps.map((step, index) => (
                <li
                  key={`${index}-${step.label}`}
                  className={`is-${step.status}`}
                  aria-label={`${index + 1}. ${step.label}，${pathStatusLabel(step.status)}`}
                  title={pathStatusLabel(step.status)}
                >
                  <i>{index + 1}</i><span>{step.label}</span>
                </li>
              ))}
            </ol>
          </section>
          <section>
            <div className="diagnosis-path-title">
              <strong>实际执行</strong>
              <span>{diagnosis.outcome || "进行中"}</span>
            </div>
            <ol className="diagnosis-step-list">
              {diagnosis.actualSteps.map((step, index) => (
                <li
                  key={`${index}-${step.label}`}
                  className={`is-${step.status}`}
                  aria-label={`${index + 1}. ${step.label}，${pathStatusLabel(step.status)}`}
                  title={pathStatusLabel(step.status)}
                >
                  <i>{index + 1}</i><span>{step.label}</span>
                </li>
              ))}
            </ol>
          </section>
        </div>
      ) : (
        <div className="diagnosis-empty">该历史运行缺少完整编排图快照，暂无法生成试运行基准。</div>
      )}

      {diagnosis.expectedSteps.length > 0 && (
        <div className="diagnosis-legend" aria-hidden="true">
          <span><i className="matched" />匹配</span>
          <span><i className="extra" />实际新增</span>
          <span><i className="missing" />基准未发生</span>
          {!diagnosis.outcome && <span><i className="pending" />待执行</span>}
        </div>
      )}

      <section className="diagnosis-section">
        <div className="diagnosis-section-head">
          <strong>偏差与执行解释</strong>
          <span>{diagnosis.retryCount} 次自动重试 · {diagnosis.manualRerunCount} 次手动重跑</span>
        </div>
        <div className="diagnosis-notes">
          {diagnosis.notes.map((note, index) => (
            <article key={`${index}-${note.title}`} className={`diagnosis-note tone-${note.tone}`}>
              <strong>{note.title}</strong>
              <p>{note.detail}</p>
            </article>
          ))}
        </div>
      </section>

      {diagnosis.approvalSummary.total > 0 && (
        <section className="diagnosis-section" aria-label="审批与自动处理">
          <div className="diagnosis-section-head">
            <strong>审批与自动处理</strong>
            <span>
              {diagnosis.approvalSummary.manual} 次人工 · {diagnosis.approvalSummary.automated} 次自动
            </span>
          </div>
          <div className="diagnosis-notes">
            <article className="diagnosis-note tone-info">
              <strong>
                自动拦截 {diagnosis.approvalSummary.denied} 次 · 工具改写引导 {diagnosis.approvalSummary.guided} 次
              </strong>
              <p>仅记录需要解释的审批和本次计划授权的验证动作，普通只读工具不会重复写入轨迹。</p>
            </article>
            {diagnosis.approvalSummary.reasons.map(item => (
              <article key={item.reason} className="diagnosis-note tone-warn">
                <strong>{item.count} 次</strong>
                <p>{item.reason}</p>
              </article>
            ))}
          </div>
        </section>
      )}

      <section className="diagnosis-section">
        <div className="diagnosis-section-head">
          <strong>专项审查汇总</strong>
          <span>{diagnosis.checks.length ? `${diagnosis.checks.length} 项` : "未配置"}</span>
        </div>
        {diagnosis.checks.length > 0 ? (
          <div className="diagnosis-checks">
            {diagnosis.checks.map(check => (
              <article key={check.nodeId} className="diagnosis-check">
                <div className="diagnosis-check-head">
                  <strong>{check.title}</strong>
                  <span className={`diagnosis-check-result is-${check.result}`}>{checkResultLabel(check.result)}</span>
                </div>
                <div className="diagnosis-check-meta">
                  <span>{check.executions} 次执行</span>
                  <span>{formatWorkflowDuration(check.durationMs)}</span>
                  <span>{check.rounds.length ? `轮次 ${check.rounds.map(round => "R" + round).join(" / ")}` : "尚未运行"}</span>
                </div>
                {check.latestSummary && <p>{check.latestSummary}</p>}
              </article>
            ))}
          </div>
        ) : (
          <p className="diagnosis-empty">本次运行使用的编排图没有专项审查节点。</p>
        )}
      </section>
    </div>
  );
};
