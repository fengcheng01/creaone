import { useContext, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronRight,
  Download,
  Gauge,
  Info,
  PlusCircle,
  X,
} from "lucide-react";
import type { TaskBudgetSnapshot, TaskUsage } from "../types/contract";
import { apiClient } from "../api/client";
import { UsageActionsContext, UsageContext } from "../stores/usage";
import {
  formatDisplayAmount,
  type CostDisplayContext,
} from "../utils/costFormat";
import {
  buildUsagePanelViewModel,
} from "../utils/usagePanel";
import { useCostDisplay } from "../hooks/useCostDisplay";
import "../styles/usage.css";

interface ActionFeedback {
  tone: "success" | "error";
  text: string;
}

/** 格式化加权缓存命中率：严格区分真实 0%、部分可观测和未上报。 */
export function formatCacheHitRate(row: Pick<TaskUsage, "cacheHitRate" | "budget">): string {
  const rate = row.budget?.used.cacheHitRate ?? row.cacheHitRate;
  const coverage = row.budget?.used.cacheCoverage;
  if (rate === null || rate === undefined || coverage === "unknown") return "未上报";
  if (coverage === "partial") return `${rate.toFixed(1)}%（部分可观测）`;
  return `${rate.toFixed(1)}%`;
}

/** 根据费用状态返回准确的指标标签：仅已确认费率显示「已确认费用」，其余一律明确为「估算费用」。 */
export function formatCostLabel(row: Pick<TaskUsage, "costStatus" | "budget">): string {
  const status = row.budget?.used.costStatus ?? row.costStatus ?? "unknown";
  return status === "exact" ? "已确认费用" : "估算费用";
}

/** 格式化费用金额：单价未知时明确显示「未知」，参考单价明确标注为估算，绝不冒充精确账单。 */
export function formatKnownCost(
  row: Pick<TaskUsage, "knownCostUsd" | "costStatus" | "budget">,
  displayContext?: CostDisplayContext,
): string {
  const status = row.budget?.used.costStatus ?? row.costStatus ?? "unknown";
  const usd = row.budget?.used.knownCostUsd ?? row.knownCostUsd;
  if (status === "unknown" || usd === null || usd === undefined) return "未知";
  const formatted = formatDisplayAmount(usd, "USD", displayContext);
  if (status === "partial") return `约 ${formatted}（部分估算）`;
  if (status === "estimated") return `约 ${formatted}（参考单价）`;
  return formatted;
}

export function UsageBadge({ turnId, stopping: stopRequested = false }: { turnId: string; stopping?: boolean }) {
  const row = useContext(UsageContext).get(turnId);
  const { patchBudgetSnapshot, refreshSessionUsage } = useContext(UsageActionsContext);
  const costDisplay = useCostDisplay();
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [actionFeedback, setActionFeedback] = useState<ActionFeedback | null>(null);
  const [localBudgetOverride, setLocalBudgetOverride] = useState<TaskBudgetSnapshot | null>(null);
  const [costBudgetDraft, setCostBudgetDraft] = useState("");
  const [editingCostBudget, setEditingCostBudget] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) dialog.current?.showModal();
  }, [open]);

  const logicalTaskId = row?.logicalTaskId;
  useEffect(() => {
    setLocalBudgetOverride(null);
    setActionFeedback(null);
    setEditingCostBudget(false);
    setCostBudgetDraft("");
  }, [logicalTaskId]);

  const [now, setNow] = useState(Date.now);
  const [stopElapsed, setStopElapsed] = useState<number | null>(null);
  const stopping = Boolean(row?.stopping || stopRequested);
  const live = Boolean(row?.running && !row.waiting && !stopping);

  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live]);

  useEffect(() => {
    if (!row) return;
    if (!stopping) {
      setStopElapsed(null);
    } else if (row.stopping) {
      setStopElapsed(row.elapsedMs);
    } else {
      setStopElapsed(current => current ?? row.elapsedMs + Math.max(0, Date.now() - row.receivedAt));
    }
  }, [row, row?.elapsedMs, row?.receivedAt, row?.stopping, stopping]);

  if (!row) return null;

  const elapsed = row.stopping
    ? row.elapsedMs
    : stopping || stopElapsed !== null
      ? stopElapsed ?? row.elapsedMs
      : row.elapsedMs + (live ? Math.max(0, now - row.receivedAt) : 0);

  const vm = buildUsagePanelViewModel(row, {
    elapsedMs: elapsed,
    stopping,
    costDisplay,
    budgetOverride: localBudgetOverride,
  });

  const usdToCnyRate = costDisplay.rates.find(r => r.from === "USD" && r.to === "CNY" && r.rate > 0)?.rate;
  const activeCostCurrency = costDisplay.displayCurrency === "CNY" && usdToCnyRate ? "CNY" : "USD";
  const activeCurrencySymbol = activeCostCurrency === "CNY" ? "¥" : "$";

  const handleSaveCostBudget = async (clear = false) => {
    if (!row.logicalTaskId || busy) return;
    let maxCostUsd: number | null = null;
    if (!clear) {
      const parsed = Number(costBudgetDraft.trim());
      if (!Number.isFinite(parsed) || parsed <= 0) {
        setActionFeedback({ tone: "error", text: "请输入大于 0 的费用预算金额。" });
        return;
      }
      maxCostUsd = activeCostCurrency === "CNY" && usdToCnyRate
        ? Math.round((parsed / usdToCnyRate) * 1_000_000) / 1_000_000
        : Math.round(parsed * 1_000_000) / 1_000_000;
    }
    setBusy(true);
    setActionFeedback(null);
    try {
      const updated = await apiClient.updateTaskBudgetLimits(row.logicalTaskId, {
        maxCostUsd,
        reason: clear ? "用户在用量面板清除费用预算" : "用户在用量面板设置费用预算",
      });
      setLocalBudgetOverride(updated);
      patchBudgetSnapshot(row.logicalTaskId, updated);
      void refreshSessionUsage(row.sessionId);
      setEditingCostBudget(false);
      setCostBudgetDraft("");
      setActionFeedback({
        tone: "success",
        text: clear
          ? "已清除费用预算上限，当前仅统计用量、成本与异常预警。"
          : `已设置费用预算上限为 ${formatDisplayAmount(maxCostUsd!, "USD", costDisplay)}。`,
      });
    } catch (error) {
      setActionFeedback({
        tone: "error",
        text: error instanceof Error ? error.message : "保存费用预算失败",
      });
    } finally {
      setBusy(false);
    }
  };

  const handleIncreaseBudget = async () => {
    if (!row.logicalTaskId || busy) return;
    setBusy(true);
    setActionFeedback(null);
    try {
      const isCostPause = row.budget?.pauseDimension === "cost_usd" || localBudgetOverride?.pauseDimension === "cost_usd";
      const updated = await apiClient.increaseTaskBudget(row.logicalTaskId, isCostPause
        ? { addedCostUsd: 5, reason: "用户在用量面板手动追加费用预算" }
        : {
            addedInputTokens: 6_000_000,
            addedUncachedInputTokens: 1_500_000,
            reason: "用户在用量面板手动增加预算",
          });
      setLocalBudgetOverride(updated);
      patchBudgetSnapshot(row.logicalTaskId, updated);
      void refreshSessionUsage(row.sessionId);
      if (updated.status === "paused") {
        setActionFeedback({
          tone: "error",
          text: updated.pauseReason ?? "已增加预算，但仍超出上限，请继续追加对应额度。",
        });
      } else {
        setActionFeedback({
          tone: "success",
          text: "已增加预算额度，请点击「继续」从检查点恢复执行。",
        });
      }
    } catch (error) {
      setActionFeedback({
        tone: "error",
        text: error instanceof Error ? error.message : "增加预算失败",
      });
    } finally {
      setBusy(false);
    }
  };

  const handleStartNewTask = async () => {
    if (!row.logicalTaskId || busy) return;
    setBusy(true);
    setActionFeedback(null);
    try {
      await apiClient.startNewSessionTask(row.sessionId);
      setActionFeedback({
        tone: "success",
        text: "新任务边界已建立，下条消息使用独立预算账本（当前账本保留存档）。",
      });
    } catch (error) {
      setActionFeedback({
        tone: "error",
        text: error instanceof Error ? error.message : "开启新任务失败",
      });
    } finally {
      setBusy(false);
    }
  };

  const handleExportDiagnostics = async () => {
    if (!row.logicalTaskId || busy) return;
    setBusy(true);
    setActionFeedback(null);
    try {
      const report = await apiClient.exportTaskBudgetDiagnostics(row.logicalTaskId);
      const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `creaone-task-diagnostics-${row.logicalTaskId.replace(/[^A-Za-z0-9._-]+/gu, "_").slice(0, 64)}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setActionFeedback({
        tone: "success",
        text: "脱敏诊断报告已导出。",
      });
    } catch (error) {
      setActionFeedback({
        tone: "error",
        text: error instanceof Error ? error.message : "导出诊断失败",
      });
    } finally {
      setBusy(false);
    }
  };

  const badgeClass = vm.badge.tone === "paused"
    ? "usage-badge is-paused"
    : vm.badge.tone === "warning"
      ? "usage-badge is-warning"
      : "usage-badge";

  return (
    <>
      <button
        type="button"
        className={badgeClass}
        title={vm.badge.tooltip}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <Gauge size={13} aria-hidden="true" />
        <span>{vm.badge.text} · {vm.badge.durationText}</span>
      </button>

      {open && (
        <dialog
          onClose={() => setOpen(false)}
          className="usage-dialog"
          ref={dialog}
          aria-label="任务用量与预算"
          onClick={e => { if (e.target === dialog.current) dialog.current.close(); }}
        >
          <div className="usage-dialog-shell">
            <header className="usage-head">
              <div className="usage-head-text">
                <h2>任务用量与预算</h2>
                <p className="usage-subtitle">{vm.subtitle}</p>
              </div>
              <button
                className="icon-btn usage-close-btn"
                type="button"
                aria-label="关闭用量"
                onClick={() => dialog.current?.close()}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </header>

            <div className="usage-scroll">
              <section className="usage-section" data-testid="usage-cumulative-summary">
                <div className="usage-metrics">
                  <div className="usage-metric">
                    <span className="usage-label">{vm.scope === "task_ledger" ? "累计输入 Token" : "本轮输入 Token"}</span>
                    <strong className="usage-num" title={vm.summary.inputTooltip}>
                      {vm.summary.inputParts.num}
                      {vm.summary.inputParts.unit && <small>{vm.summary.inputParts.unit}</small>}
                    </strong>
                  </div>

                  <div className="usage-metric">
                    <span className="usage-label">
                      缓存命中率
                      {vm.summary.cache.partial && <span className="usage-inline-tag">部分</span>}
                    </span>
                    <strong
                      className={`usage-num usage-cache-${vm.summary.cache.tone}`}
                      title={vm.summary.cache.tooltip}
                    >
                      {vm.summary.cache.num}
                      {vm.summary.cache.unit && <small>{vm.summary.cache.unit}</small>}
                    </strong>
                  </div>

                  <div className="usage-metric">
                    <span className="usage-label">{vm.summary.cost.label}</span>
                    <strong
                      className={`usage-num usage-cost${vm.summary.cost.isUnknown ? " is-unknown" : ""}`}
                      title={vm.summary.cost.tooltip}
                    >
                      {vm.summary.cost.primaryText}
                    </strong>
                    {vm.summary.cost.qualifier && (
                      <span className="usage-metric-sub" title={vm.summary.cost.tooltip}>
                        {vm.summary.cost.qualifier}
                      </span>
                    )}
                  </div>
                </div>

                <div className="usage-minor">
                  <span title={vm.summary.uncachedTooltip}>
                    未命中 <b>{vm.summary.uncachedText}</b>
                  </span>
                  <span className="usage-dot" aria-hidden="true" />
                  <span title={`输出 ${vm.summary.outputTokens.toLocaleString()} tok · 合计 ${vm.summary.totalTokens.toLocaleString()} tok`}>
                    输出 <b>{vm.summary.outputTokens.toLocaleString()}</b>
                  </span>
                  <span className="usage-dot" aria-hidden="true" />
                  <span title={`${vm.summary.durationLabel}：${vm.summary.durationVerbose}（并行任务共享时钟只计一次）`}>
                    {stopping ? "本轮已冻结" : "本轮耗时"} <b>{vm.summary.durationCompact}</b>
                  </span>
                  {vm.summary.agentExecutions !== null && (
                    <>
                      <span className="usage-dot" aria-hidden="true" />
                      <span>Agent <b>{vm.summary.agentExecutions} 次</b></span>
                    </>
                  )}
                  {vm.summary.generationRequests !== null && (
                    <>
                      <span className="usage-dot" aria-hidden="true" />
                      <span title={`任务累计真实 API 生成请求：${vm.summary.generationRequests.toLocaleString()} 次（已去重，仅用于用量统计与诊断，不设固定次数上限）`}>
                        API <b>{vm.summary.generationRequests.toLocaleString()} 次</b>
                      </span>
                    </>
                  )}
                </div>
              </section>

              {(vm.scope === "task_ledger" || vm.budgetBars.length > 0 || vm.riskNotices.length > 0) && (
                <section className="usage-section" data-testid="usage-budget-summary">
                  <div className="usage-section-title">
                    <h3>预算使用</h3>
                    <div className="usage-budget-head-actions">
                      {vm.controlModeBadge && (
                        <span
                          className={`usage-mode-badge is-${vm.controlModeBadge.tone}`}
                          title={vm.controlModeBadge.tooltip}
                        >
                          {vm.controlModeBadge.text}
                        </span>
                      )}
                      {row.logicalTaskId && !editingCostBudget && (
                        <button
                          type="button"
                          className="usage-link-btn"
                          onClick={() => {
                            if (vm.maxCostUsd !== null) {
                              const draftVal = activeCostCurrency === "CNY" && usdToCnyRate
                                ? (vm.maxCostUsd * usdToCnyRate).toFixed(2)
                                : vm.maxCostUsd.toFixed(2);
                              setCostBudgetDraft(draftVal);
                            } else {
                              setCostBudgetDraft("");
                            }
                            setEditingCostBudget(true);
                          }}
                        >
                          {vm.maxCostUsd !== null ? "修改预算" : "设置费用预算"}
                        </button>
                      )}
                    </div>
                  </div>

                  {!vm.limitsConfigured && vm.budgetBars.length === 0 && (
                    <p className="usage-budget-unset" data-testid="usage-budget-unset">
                      未设置预算 — 仅统计用量、成本、缓存命中率与异常消耗预警，不会自动暂停任务。
                    </p>
                  )}

                  {vm.budgetBars.length > 0 && (
                    <div className="usage-budget-list">
                      {vm.budgetBars.map(bar => (
                        <div key={bar.dimension} className={`usage-budget-row is-${bar.status}`} data-budget-dimension={bar.dimension}>
                          <span className="usage-budget-name">{bar.label}</span>
                          <span className="usage-budget-value" title={bar.tooltip}>
                            <b>{bar.usedText}</b> / {bar.limitText} · 剩 {bar.remainingText}
                          </span>
                          <div
                            className="usage-track"
                            role="progressbar"
                            aria-label={bar.label}
                            aria-valuemin={0}
                            aria-valuemax={bar.ariaValueMax}
                            aria-valuenow={bar.ariaValueNow}
                          >
                            <div
                              className={`usage-fill is-${bar.fillTone}`}
                              style={{ width: `${bar.percent.toFixed(2)}%` }}
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {editingCostBudget && row.logicalTaskId && (
                    <div className="usage-budget-editor" data-testid="usage-cost-budget-editor">
                      <label className="usage-budget-editor-label" htmlFor="usage-cost-budget-input">
                        费用上限（{activeCostCurrency} {activeCurrencySymbol}）
                      </label>
                      <div className="usage-budget-editor-row">
                        <input
                          id="usage-cost-budget-input"
                          type="number"
                          min="0.01"
                          step="0.1"
                          placeholder={activeCostCurrency === "CNY" ? "例如 50" : "例如 10"}
                          value={costBudgetDraft}
                          onChange={e => setCostBudgetDraft(e.target.value)}
                          disabled={busy}
                        />
                        <button type="button" className="usage-btn is-primary" disabled={busy} onClick={() => void handleSaveCostBudget(false)}>
                          保存
                        </button>
                        {vm.maxCostUsd !== null && (
                          <button type="button" className="usage-btn" disabled={busy} onClick={() => void handleSaveCostBudget(true)}>
                            清除
                          </button>
                        )}
                        <button type="button" className="usage-btn is-secondary" disabled={busy} onClick={() => setEditingCostBudget(false)}>
                          取消
                        </button>
                      </div>
                      {costDisplay.displayCurrency === "CNY" && !usdToCnyRate && (
                        <p className="usage-meta-note">当前暂无可用 USD→CNY 汇率，请输入美元（USD）金额。</p>
                      )}
                    </div>
                  )}

                  {vm.riskNotices.length > 0 && (
                    <div className="usage-risk-list">
                      {vm.riskNotices.map(notice => (
                        <div key={notice.key} className={`usage-risk-note is-${notice.severity}`} role={notice.severity === "danger" ? "alert" : undefined}>
                          {notice.severity === "danger"
                            ? <AlertTriangle size={13} className="usage-risk-icon" aria-hidden="true" />
                            : <Info size={13} className="usage-risk-icon" aria-hidden="true" />}
                          <span>
                            {notice.lead && <strong>{notice.lead}，</strong>}
                            {notice.text}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              )}

              {vm.phases.length > 0 && (
                <details className="usage-details" data-testid="usage-phases-details">
                  <summary>
                    <ChevronRight size={14} className="usage-chev" aria-hidden="true" />
                    <span>阶段与尝试明细</span>
                    <span className="usage-summary-end">{vm.phases.length} 个阶段</span>
                  </summary>
                  <div className="usage-details-body">
                    {vm.phases.map(phase => (
                      <div key={phase.key} className="usage-phase-item">
                        <div className="usage-phase-top">
                          <span className="usage-phase-title">{phase.phaseTitle}</span>
                          <span className="usage-phase-model" title={phase.modelTitle}>{phase.modelDisplay}</span>
                        </div>
                        <div className="usage-phase-grid">
                          <div className="usage-phase-cell">
                            <span className="usage-cell-label">Agent / API</span>
                            <b>{phase.agentApi}</b>
                          </div>
                          <div className="usage-phase-cell">
                            <span className="usage-cell-label">输入</span>
                            <b title={phase.inputTitle}>{phase.inputCompact}</b>
                          </div>
                          <div className="usage-phase-cell">
                            <span className="usage-cell-label">未命中</span>
                            <b title={phase.uncachedTitle}>{phase.uncachedCompact}</b>
                          </div>
                          <div className="usage-phase-cell">
                            <span className="usage-cell-label">缓存率</span>
                            <b className={`usage-cache-${phase.cacheTone}`} title={phase.cacheTooltip}>
                              {phase.cacheDisplay}
                              {phase.cachePartial && <span className="usage-inline-tag">部分</span>}
                            </b>
                          </div>
                        </div>
                        <div className="usage-phase-foot">
                          <span className={phase.costIsUnknown ? "is-muted" : undefined} title={phase.costTooltip}>
                            费用：{phase.costText}
                          </span>
                          <span title={phase.outputTitle}>输出：{phase.outputCompact}</span>
                          {phase.incomplete && <span className="usage-inline-tag is-warn">部分统计</span>}
                        </div>
                      </div>
                    ))}
                  </div>
                </details>
              )}

              <details className="usage-details" data-testid="usage-turn-details">
                <summary>
                  <ChevronRight size={14} className="usage-chev" aria-hidden="true" />
                  <span>本轮用量与来源</span>
                  <span className="usage-summary-end">{vm.currentTurn.summaryEnd}</span>
                </summary>
                <div className="usage-details-body">
                  <p className="usage-meta-note usage-scope-hint">{vm.currentTurn.scopeHint}</p>
                  <div className="usage-diag-grid">
                    <span>本轮已记录 Token</span>
                    <b>{vm.currentTurn.totalTokens.toLocaleString()}</b>
                    <span>本轮输入 / 输出</span>
                    <b>{vm.currentTurn.inputTokens.toLocaleString()} / {vm.currentTurn.outputTokens.toLocaleString()}</b>
                    <span>本轮调用次数</span>
                    <b>{vm.currentTurn.calls}</b>
                    {vm.controlModeLabel && (
                      <>
                        <span>控制模式</span>
                        <b>{vm.controlModeLabel}</b>
                      </>
                    )}
                  </div>

                  {vm.currentTurn.sources.length > 0 && (
                    <div className="usage-source-list" aria-label="本轮来源明细">
                      <div className="usage-source-head">
                        <span>来源</span>
                        <span>调用</span>
                        <span>输入</span>
                        <span>输出</span>
                      </div>
                      {vm.currentTurn.sources.map(src => (
                        <div key={src.key} className="usage-source-row">
                          <span className="usage-source-name">
                            {src.label}
                            {src.partial && <span className="usage-inline-tag">部分</span>}
                          </span>
                          <span>{src.calls}</span>
                          <span>{src.inputText}</span>
                          <span>{src.outputText}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  <p className="usage-meta-note">
                    缓存率仅统计上游真实上报字段；同一任务的返工与续发计入累计账本，并行耗时只计一次。诊断导出包含会话连续性及前缀失效归因，不含 API Key、鉴权头或源码正文。
                  </p>
                </div>
              </details>
            </div>

            <footer className="usage-foot">
              {row.logicalTaskId && (
                <div className="usage-actions">
                  {vm.isPaused && (
                    <button
                      type="button"
                      className="usage-btn is-primary"
                      disabled={busy}
                      onClick={() => void handleIncreaseBudget()}
                    >
                      <PlusCircle size={14} aria-hidden="true" />
                      <span>增加预算并准备继续</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="usage-btn"
                    disabled={busy}
                    onClick={() => void handleStartNewTask()}
                  >
                    <PlusCircle size={14} aria-hidden="true" />
                    <span>开启新任务</span>
                  </button>
                  <button
                    type="button"
                    className="usage-btn is-secondary"
                    disabled={busy}
                    onClick={() => void handleExportDiagnostics()}
                  >
                    <Download size={14} aria-hidden="true" />
                    <span>导出脱敏诊断</span>
                  </button>
                </div>
              )}

              {actionFeedback && (
                <div
                  className={`usage-feedback is-${actionFeedback.tone}`}
                  role={actionFeedback.tone === "error" ? "alert" : "status"}
                  aria-live="polite"
                >
                  {actionFeedback.tone === "success"
                    ? <Check size={13} aria-hidden="true" />
                    : <AlertCircle size={13} aria-hidden="true" />}
                  <span>{actionFeedback.text}</span>
                </div>
              )}

              {row.partialCalls > 0 && (
                <p className="usage-meta-note usage-partial-note">
                  本轮有 {row.partialCalls} 次调用正在执行或缺少完整用量，合计仅含已上报 Token。
                </p>
              )}
            </footer>
          </div>
        </dialog>
      )}
    </>
  );
}
