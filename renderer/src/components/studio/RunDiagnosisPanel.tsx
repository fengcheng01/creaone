import React, { useEffect, useMemo, useState } from "react";
import type { WorkflowRecoveryRecord, WorkflowRun } from "../../types/contract";
import { resolveWorkflowModeLabel, resolveWorkflowStatusMeta } from "../../utils/orchestration";
import type { Trial } from "../../../../common/workflow-routing";
import { WorkflowRecoveryPanel } from "./WorkflowRecoveryPanel";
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
  type WorkflowRuleVersionGroup
} from "../../../../common/workflow-diagnosis";

interface RunDiagnosisPanelProps {
  run: WorkflowRun;
  sessionRuns: readonly WorkflowRun[];
  onSelectRun: (id: string) => void;
  onRecoverRun?: () => void;
  recoveringRun?: boolean;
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
        <span>交付 <strong>{group.delivered}/{group.entries.length}</strong></span>
        <span>返工 <strong>{group.reworked}</strong></span>
      </div>
      <p>交付耗时中位数 {group.medianMs === null ? "—" : formatWorkflowDuration(group.medianMs)}</p>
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
          <select aria-label="选择要对比的规则版本" value={selectedVersion}
            onChange={event => setOtherVersion(event.target.value)}>
            {others.map(group => (
              <option key={group.version} value={group.version}>
                规则 {group.version} · {group.entries.length} 次 · 最近 {trendTime.format(new Date(group.entries[0].createdAt))}
              </option>
            ))}
          </select>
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
        <span>当前规则近 {trend.entries.length} 次 · 交付 {trend.delivered} · 返工 {trend.reworked}</span>
      </summary>
      <div className="run-trend-body">
        <p>
          本会话同一编排图、相同执行规则的「{resolveWorkflowModeLabel(run.mode)}」任务，
          按启动时间从新到旧排列。仅统计已结束的运行，含中止和失败。
          {trend.otherRuleRuns > 0 && ` 同图另有 ${trend.otherRuleRuns} 次运行使用不同规则，未混入本组。`}
        </p>
        <div className="diagnosis-section-head">
          <strong>交付耗时中位数</strong>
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
                {entry.reworked && <span>有返工</span>}
              </span>
              <span className="run-trend-track" aria-hidden="true"><i style={{ width: width + "%" }} /></span>
            </button>
          );
        })}
        <p>
          规则指纹 {trend.ruleVersion}。横条表示运行总耗时，含等待时间。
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

export const RunDiagnosisPanel: React.FC<RunDiagnosisPanelProps> = ({
  run,
  nowMs,
  sessionRuns,
  onSelectRun,
  onRecoverRun,
  recoveringRun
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
          <select
            aria-label="路径对照的试运行假设"
            value={diagnosis.scenario}
            onChange={event => setScenario(event.target.value as Trial)}
          >
            {scenarios.map(item => (
              <option key={item.id} value={item.id}>{item.label}</option>
            ))}
          </select>
        </label>
        <p>使用与「执行规则与试运行」相同的推演逻辑，对照当前运行冻结的快照。切换假设不会调用模型或修改运行。</p>
      </section>

      <div className="diagnosis-metrics">
        <div><span>审测轮次</span><strong>{run.round} / {run.maxRounds}</strong></div>
        <div><span>记录阶段</span><strong>{run.stages.length}</strong></div>
        <div><span>运行耗时</span><strong>{formatWorkflowDuration(diagnosis.totalDurationMs)}</strong></div>
        <div><span>路径差异</span><strong>{diagnosis.deviations}</strong></div>
      </div>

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
