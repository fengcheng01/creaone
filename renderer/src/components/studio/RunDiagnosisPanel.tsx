import React, { useEffect, useMemo, useState } from "react";
import type { WorkflowRun } from "../../types/contract";
import type { Trial } from "../../../../common/workflow-routing";
import {
  availableTrialScenarios,
  diagnoseWorkflowRun,
  formatWorkflowDuration,
  type WorkflowCheckResult,
  type WorkflowPathStatus
} from "../../../../common/workflow-diagnosis";

interface RunDiagnosisPanelProps {
  run: WorkflowRun;
  nowMs?: number;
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
    default: return "待执行";
  }
}

export const RunDiagnosisPanel: React.FC<RunDiagnosisPanelProps> = ({ run, nowMs }) => {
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
