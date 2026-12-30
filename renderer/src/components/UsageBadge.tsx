import { useContext, useEffect, useRef, useState } from "react";
import { Download, Gauge, PlusCircle, X } from "lucide-react";
import type { TaskBudgetBreakdownItem, TaskUsage, UsageSource } from "../types/contract";
import { apiClient } from "../api/client";
import { UsageContext } from "../stores/usage";
import {
  formatDisplayAmount,
  formatMultiCurrencyCostSummary,
  hasCostSummaryData,
  type CostDisplayContext,
} from "../utils/costFormat";
import { useCostDisplay } from "../hooks/useCostDisplay";
import "../styles/usage.css";

const labels: Record<UsageSource, string> = {
  main: "主对话", subagent: "只读子代理", worker: "协同与编排", compaction: "自动压缩", external: "外部引擎"
};

const phaseLabels: Record<TaskBudgetBreakdownItem["phase"], string> = {
  planning: "规划",
  implementing: "实现",
  fixing: "返工",
  reviewing: "审测",
  followup: "续发",
  compaction: "上下文压缩",
  failed_attempt: "失败尝试",
  main: "主对话",
  other: "其他",
};

function duration(ms: number) {
  const sec = Math.floor(ms / 1000);
  if (ms < 1000) return "<1 秒";
  return sec < 60 ? sec + " 秒" : Math.floor(sec / 60) + " 分 " + sec % 60 + " 秒";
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
  const costDisplay = useCostDisplay();
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) dialog.current?.showModal();
  }, [open]);
  const [now, setNow] = useState(Date.now);
  const [stopElapsed, setStopElapsed] = useState<number | null>(null);
  const stopping = Boolean(row?.stopping || stopRequested);
  const live = row?.running && !row.waiting && !stopping;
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
  const total = row.inputTokens + row.outputTokens;
  const elapsed = row.stopping
    ? row.elapsedMs
    : stopping || stopElapsed !== null
      ? stopElapsed ?? row.elapsedMs
      : row.elapsedMs + (live ? Math.max(0, now - row.receivedAt) : 0);
  const budget = row.budget;
  const isPaused = budget?.status === "paused";
  const tokens = stopping
    ? "正在停止"
    : isPaused
      ? "预算已暂停"
      : total
        ? total.toLocaleString() + " tok"
        : row.running
          ? "统计中"
          : row.partialCalls
            ? "用量未上报"
            : "0 tok";

  const handleIncreaseBudget = async () => {
    if (!row.logicalTaskId || busy) return;
    setBusy(true);
    setActionMessage(null);
    try {
      await apiClient.increaseTaskBudget(row.logicalTaskId, {
        addedRequests: 40,
        addedInputTokens: 6_000_000,
        addedUncachedInputTokens: 1_500_000,
        reason: "用户在用量面板手动增加预算",
      });
      setActionMessage("已增加预算额度，请点击「继续」从检查点恢复执行。");
    } catch (error) {
      setActionMessage(error instanceof Error ? error.message : "增加预算失败");
    } finally {
      setBusy(false);
    }
  };

  const handleExportDiagnostics = async () => {
    if (!row.logicalTaskId || busy) return;
    setBusy(true);
    setActionMessage(null);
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
      setActionMessage("已导出脱敏诊断报告。");
    } catch (error) {
      setActionMessage(error instanceof Error ? error.message : "导出诊断失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button type="button" className="usage-badge" title="查看本任务的用量与预算"
        aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <Gauge size={13} /> {tokens} · {duration(elapsed)}
      </button>
      {open && <dialog onClose={() => setOpen(false)} className="usage-dialog" ref={dialog} aria-label="任务用量"
        onClick={e => { if (e.target === dialog.current) dialog.current.close(); }}>
        <div>
          <header>
            <h2>任务用量与预算</h2>
            <button className="icon-btn" type="button" aria-label="关闭用量" onClick={() => dialog.current?.close()}><X size={16} /></button>
          </header>
          <div className="usage-metrics">
            <div>已记录 Token<strong>{total.toLocaleString()}</strong></div>
            <div>未命中输入<strong>{(budget?.used.uncachedInputTokens ?? row.uncachedInputTokens ?? 0).toLocaleString()}</strong></div>
            <div>加权缓存命中率<strong>{formatCacheHitRate(row)}</strong></div>
            <div>{formatCostLabel(row)}<strong>{hasCostSummaryData(budget?.used.costSummary ?? row.costSummary) ? formatMultiCurrencyCostSummary(budget?.used.costSummary ?? row.costSummary, costDisplay) : formatKnownCost(row, costDisplay)}</strong></div>
            <div>{stopping ? "已冻结执行耗时" : "执行耗时"}<strong>{duration(elapsed)}</strong></div>
          </div>
          {budget && (
            <div className="usage-note" data-testid="usage-budget-summary">
              <div>
                Agent 执行次数：<strong>{budget.used.agentExecutions}</strong> 次 · 真实 API 生成请求：<strong>{budget.used.generationRequests}</strong> / {budget.limits.maxGenerationRequests} 次
                （剩余 {budget.remaining.generationRequests} 次）
              </div>
              <div>
                控制模式：{budget.controlMode === "enforced_pre_request" ? "逐请求发送前硬保护" : "流式事后预警（原生直连）"}
                {budget.hardCostGuaranteed
                  ? ""
                  : budget.used.costStatus === "unknown"
                    ? "（单价未知，不保证硬费用上限）"
                    : "（参考估算保护，非账单级硬费用保证）"}
                {" · "}输入剩余 {budget.remaining.totalInputTokens.toLocaleString()} tok
                {" · "}未命中剩余 {budget.remaining.uncachedInputTokens.toLocaleString()} tok
              </div>
              {budget.pauseReason && <div>暂停原因：{budget.pauseReason}</div>}
              <div className="usage-meta-note">
                缓存说明：命中率仅统计上游真实上报字段；导出诊断可查看每轮会话连续性（延续/恢复/压缩/回退）与前缀失效归因。
              </div>
            </div>
          )}
          <table>
            <thead><tr><th>来源</th><th>调用</th><th>输入</th><th>输出</th></tr></thead>
            <tbody>{(Object.keys(labels) as UsageSource[]).map(key => {
              const part = row.sources[key];
              if (!part) return null;
              return <tr key={key}>
                <td>{labels[key]}</td><td>{part.calls}</td>
                <td>{part.partialCalls === part.calls && !part.inputTokens ? "—" : part.inputTokens.toLocaleString()}</td>
                <td>{part.partialCalls === part.calls && !part.outputTokens ? "—" : part.outputTokens.toLocaleString()}</td>
              </tr>;
            })}</tbody>
          </table>
          {row.breakdowns && row.breakdowns.length > 0 && (
            <>
              <h3>阶段与尝试明细</h3>
              <table>
                <thead><tr><th>阶段</th><th>模型</th><th>Agent/API</th><th>输入</th><th>未命中</th><th>缓存率</th><th>费用</th></tr></thead>
                <tbody>{row.breakdowns.map(item => (
                  <tr key={item.key}>
                    <td>{phaseLabels[item.phase] ?? item.phase}{item.attempt && item.attempt > 1 ? ` #${item.attempt}` : ""}</td>
                    <td>{item.modelId || "—"}</td>
                    <td>{item.agentExecutions} / {item.generationRequests}</td>
                    <td>{item.inputTokens.toLocaleString()}</td>
                    <td>{item.uncachedInputTokens.toLocaleString()}</td>
                    <td>{item.cacheHitRate === null ? "未上报" : `${item.cacheHitRate.toFixed(1)}%`}</td>
                    <td>{hasCostSummaryData(item.costSummary)
                      ? formatMultiCurrencyCostSummary(item.costSummary, costDisplay)
                      : (item.knownCostUsd !== null ? formatDisplayAmount(item.knownCostUsd, "USD", costDisplay) : "未知")}</td>
                  </tr>
                ))}</tbody>
              </table>
            </>
          )}
          {row.logicalTaskId && (
            <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
              {isPaused && (
                <button type="button" className="btn-secondary" disabled={busy} onClick={() => void handleIncreaseBudget()}>
                  <PlusCircle size={14} /> 增加预算并准备继续
                </button>
              )}
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={() => void (async () => {
                  setBusy(true);
                  try {
                    await apiClient.startNewSessionTask(row.sessionId);
                    setActionMessage("已开启新任务边界，下一条消息将建立独立预算账本（当前账本保留存档）。");
                  } catch (error) {
                    setActionMessage(error instanceof Error ? error.message : "开启新任务失败");
                  } finally {
                    setBusy(false);
                  }
                })()}
              >
                <PlusCircle size={14} /> 开启新任务
              </button>
              <button type="button" className="btn-secondary" disabled={busy} onClick={() => void handleExportDiagnostics()}>
                <Download size={14} /> 导出脱敏诊断
              </button>
            </div>
          )}
          {actionMessage && <p className="usage-note">{actionMessage}</p>}
          {row.partialCalls > 0 && <p className="usage-note">{row.partialCalls} 次调用正在执行或缺少完整用量，合计仅含已报告的 Token。</p>}
          <p>同一任务的返工与续发计入累计账本，并行耗时只计一次。导出诊断不包含 API Key、鉴权头或源码正文。</p>
        </div>
      </dialog>}
    </>
  );
}
