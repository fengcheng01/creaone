import React, { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CircleCheck, CircleAlert, CirclePause, LoaderCircle, ChevronDown, ShieldAlert } from "lucide-react";
import { ToolDetail } from "../ArtifactDetail";
import { FileLink } from "../Deliverable";
import { MarkdownRenderer } from "../MarkdownRenderer";
import { Elapsed } from "./Elapsed";
import { useHistoryState } from "./HistoryState";
import type { ChatEntry, DeliverableContext } from "../../types/contract";
import {
  formatResolvedApprovalsSummary, resolveApprovalStatusLabel, summarizeTrace, recoveryDraft,
  formatStepTime, toolAction, summarizeToolArgs, type PartitionedApprovals
} from "../../utils/chatUi";
import { shouldFollowChatBottom } from "../../utils/chatScroll";
import { activityRows, latestActivity } from "../../utils/turnActivity";

interface Props {
  id: string;
  sessionId?: string;
  sourceCall?: string;
  harnessId?: string;
  trace: ReturnType<typeof summarizeTrace>;
  progress: string;
  reasoning?: string;
  points: ChatEntry["activity"];
  approvals: PartitionedApprovals;
  start?: string;
  end?: string;
  live: boolean;
  failed: boolean;
  stopping: boolean;
  answering: boolean;
  fileContext: DeliverableContext;
  onLinkError: (message: string) => void;
  onDraftRecovery?: (text: string) => void;
}

const pageSize = 40;

// 跟随时仅挂载最新一页。上滚后锁定起点，追加活动也不会把正在阅读的记录移出窗口。
function useLiveWindow(enabled: boolean, rows: ReturnType<typeof activityRows>) {
  const panel = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ node: Element; top: number } | null>(null);
  const [count, setCount] = useState(pageSize);
  const [pausedAt, setPausedAt] = useState<number | null>(null);
  const first = Math.min(pausedAt ?? Infinity, Math.max(0, rows.length - count));

  useLayoutEffect(() => {
    const previous = anchor.current;
    anchor.current = null;
    const node = panel.current;
    if (!enabled || !node) return;
    if (previous && node.contains(previous.node)) {
      node.scrollTop += previous.node.getBoundingClientRect().top - node.getBoundingClientRect().top - previous.top;
    } else if (pausedAt === null) {
      node.scrollTop = node.scrollHeight;
    }
  }, [enabled, rows, pausedAt, count]);

  const onScroll = (event: React.UIEvent<HTMLDivElement>) => {
    const node = event.currentTarget;
    const bottom = shouldFollowChatBottom(node.scrollHeight - node.scrollTop - node.clientHeight);
    setPausedAt(bottom ? null : first);
  };
  const earlier = (event: React.MouseEvent<HTMLButtonElement>) => {
    const node = event.currentTarget.nextElementSibling;
    if (node && panel.current) {
      anchor.current = { node, top: node.getBoundingClientRect().top - panel.current.getBoundingClientRect().top };
    }
    const added = Math.min(pageSize, first);
    setPausedAt(first - added);
    setCount(count + added);
  };
  const reset = () => {
    setPausedAt(null);
    setCount(pageSize);
  };
  return { panel, first, count, onScroll, earlier, reset };
}

export const TurnActivity = memo(function TurnActivity({
  id, sessionId, sourceCall, harnessId, trace, progress, reasoning, points, approvals, start, end,
  live, failed, stopping, answering, fileContext, onLinkError, onDraftRecovery
}: Props) {
  const panelId = React.useId();
  const [expanded, setExpanded] = useHistoryState(id + ":activity", !!sourceCall);
  const [issuesOnly, setIssuesOnly] = useHistoryState(id + ":issues", false);
  const [limit, setLimit] = useHistoryState(id + ":limit", pageSize);
  const [detail, setDetail] = useHistoryState<{ callId: string; field: "args" | "output" } | null>(id + ":detail", null);
  const [wasLive, setWasLive] = React.useState(live);
  if (wasLive !== live) {
    setWasLive(live);
    if (!live && !sourceCall) setExpanded(false);
  }
  const waiting = approvals.pending.length > 0;
  const { rejected, timedOut, cancelled } = approvals.counts;
  const denied = rejected + timedOut + cancelled;
  const state = waiting ? "waiting" : failed ? "error" : live ? "running" : trace?.state ?? "done";
  const StateIcon = state === "running" ? LoaderCircle : state === "waiting" ? ShieldAlert
    : state === "error" ? CircleAlert : state === "interrupted" ? CirclePause : CircleCheck;
  const label = waiting ? "等待审批" : stopping ? "正在停止" : failed ? "执行异常"
    : trace?.state === "running" ? trace.label : live ? answering ? "正在生成回复" : "思考中"
    : trace?.issues ? "执行有异常" : trace ? "执行结束" : "活动记录";
  const counts = trace?.counts;
  const recent = live && !sourceCall;
  const filtering = issuesOnly && !!trace?.issues;
  const preview = recent && !expanded && !waiting && !stopping
    ? latestActivity(trace?.steps ?? [], points, reasoning, progress) : undefined;
  const grouped = expanded && !live && !!trace && !!(reasoning || progress) && !points?.some(p => !p.inferred);
  const rows = useMemo(() => expanded
    ? activityRows(trace?.steps ?? [], points, grouped ? "" : reasoning ?? "", grouped ? "" : progress, approvals.resolved, filtering)
    : [], [expanded, trace, points, reasoning, progress, approvals.resolved, filtering, grouped]);
  const viewport = useLiveWindow(recent && expanded, rows);
  const sourceIndex = sourceCall ? rows.findIndex(row =>
    row.kind === "step" && "callId" in row.step && row.step.callId === sourceCall) : -1;
  const first = recent ? viewport.first : 0;
  const endIndex = recent ? first + viewport.count : Math.max(limit, sourceIndex + 1);
  return (
    <div className="activity-group">
      <div className="activity-buttons">
        <button type="button" className={`trace-summary ${state}`} aria-expanded={expanded}
          aria-controls={expanded ? panelId : undefined} onClick={() => {
            viewport.reset();
            setExpanded(!expanded);
          }}>
          <StateIcon className="activity-icon" size={15} />
          <span className="activity-title" title={label}>{label}</span>
          {!!counts?.done && <span className="activity-meta">{counts.done} 步完成</span>}
          {counts && counts.running > 1 && <span>{counts.running} 项并行</span>}
          {!!counts?.error && <strong className="activity-failure">{counts.error} 项失败</strong>}
          {!!counts?.interrupted && <strong className="activity-warning">{counts.interrupted} 项中断</strong>}
          {!!denied && <strong className="activity-warning">{denied} 项未获批</strong>}
          <Elapsed start={start} end={end} live={live} />
          {preview && <span className="activity-preview" title={preview}>{preview}</span>}
          <ChevronDown className="activity-chevron" size={14} />
        </button>
      </div>
      {expanded && <div className="trace-body" id={panelId} ref={viewport.panel}
        onScroll={recent ? viewport.onScroll : undefined}>
        {trace && <>
          <div className="trace-heading">
            <strong>执行时间线 · {trace.steps.length} 步</strong>
            {trace.issues > 0 && (
              <button type="button" aria-pressed={issuesOnly}
                onClick={() => {
                  viewport.reset();
                  setIssuesOnly(!issuesOnly);
                }}>只看异常 · {trace.issues}</button>
            )}
          </div>
          {(trace.timing || (trace.issues > 0 && onDraftRecovery)) && (
            <div className="trace-analysis">
              {trace.timing && (
                <span title="仅统计已上报耗时的结束步骤，并行和嵌套步骤可能重叠">
                  {trace.timing.count} 步累计 {formatStepTime(trace.timing.totalMs)}
                  {trace.timing.count > 1 && <> · 最慢为第 {trace.timing.longestStep} 步（{formatStepTime(trace.timing.longestMs)}）</>}
                </span>
              )}
              {trace.issues > 0 && onDraftRecovery && (
                <button type="button" title="将异常步骤追加到输入框，确认后再发送"
                  onClick={() => onDraftRecovery(recoveryDraft(trace.steps))}>拟定恢复指令</button>
              )}
            </div>
          )}
        </>}
        {waiting && <strong className="activity-warning">有 {approvals.pending.length} 项操作等待审批，见下方确认卡片</strong>}
        {approvals.resolved.length > 0 && <div className="trace-analysis">
          {formatResolvedApprovalsSummary(approvals.resolved, approvals.counts)}
        </div>}
        {grouped && !filtering && <section className="trace-grouped">
          <div className="trace-analysis">本轮文字汇总 · 未记录与工具步骤的先后顺序</div>
          {reasoning && <div className="reasoning-text"><strong>思考摘要</strong>{"\n"}{reasoning}</div>}
          {progress && <div className="msg-prose progress-prose">
            <MarkdownRenderer files fileContext={fileContext} stateKey={id + ":progress"} content={progress} onLinkError={onLinkError} />
          </div>}
        </section>}
        {first > 0 && <button type="button" className="trace-args-toggle trace-earlier"
          onClick={viewport.earlier}>显示更早的 {Math.min(pageSize, first)} 条 · 共 {first} 条未显示</button>}
        {rows.slice(first, endIndex).map(row => {
          if (row.kind === "approval") {
            const appr = row.approval;
            const isAllowed = appr.status === "allow_once" || appr.status === "allow_session";
            const statusLabel = resolveApprovalStatusLabel(appr.status, appr.expired, appr.resolutionReason);
            return (
              <div
                key={appr.approvalId}
                className={`approval-history-item ${isAllowed ? "done" : "rejected"}`}
              >
                <div className="approval-history-row">
                  <span className="approval-history-title">
                    {appr.title || "操作风险审批"} ·{" "}
                    <code>{appr.toolName}</code>
                  </span>
                  <span className={`risk-pill ${isAllowed ? "ok" : "no"}`}>
                    {statusLabel}
                  </span>
                </div>
                {appr.commandOrPath && (
                  <div className="approval-history-target" title={appr.commandOrPath}>
                    {appr.commandOrPath}
                  </div>
                )}
                {appr.guardrailReason && (
                  <div className="approval-history-guardrail">
                    🛡 {appr.guardrailReason}
                  </div>
                )}
              </div>
            );
          }
          if (row.kind !== "step") return row.kind === "reasoning"
            ? <div key={row.key} className="reasoning-text"><strong>思考摘要</strong>{"\n"}{row.text}</div>
            : <div key={row.key} className="msg-prose progress-prose">
                <MarkdownRenderer files fileContext={fileContext} stateKey={id + row.key} content={row.text} onLinkError={onLinkError} />
              </div>;
          const { step, index } = row;
          const number = <span className="trace-number">第 {index + 1} 步</span>;
          if ("subagentId" in step) {
            const label = { running: "调研中", interrupted: "已中断", error: "异常", done: "已完成" }[step.status];
            return (
              <div key={`agent-${step.subagentId}`} className={`trace-step-wrap ${step.status}`}>
                <div className="trace-step">
                  {number}
                  <span className="badge sub">子代理</span>
                  <span className={`badge ${step.status === "error" ? "fail" : step.status}`}>{label}</span>
                  <strong>{step.role}</strong>
                  {typeof step.durationMs === "number" && <span className="time">{formatStepTime(step.durationMs)}</span>}
                </div>
                {step.task && <div className="subagent-task-line">任务 · {step.task}</div>}
                {step.summary && <div className="subagent-summary-line">结论 · {step.summary}</div>}
              </div>
            );
          }
          const tool = step;
          const isCall = row.part !== "result";
          const isResult = row.part !== "call";
          const isSubagentTool = tool.toolName === "spawn_subagent";
          const isWorkBrowserHostTrace = tool.toolName === "creaone_work_browser_trace" &&
            tool.callId.startsWith("creaone-work-browser:");
          const isWorkBrowser = isWorkBrowserHostTrace ||
            (harnessId === "creaone-native" && /^browser_(?:open|observe|read|scroll_to|act|request_human_handoff)$/u.test(tool.toolName));
          const browserOutcomeUnknown = isWorkBrowserHostTrace && tool.summary?.endsWith(" · 结果待确认");
          const badgeClass = browserOutcomeUnknown ? "badge" :
            tool.status === "running"
              ? "badge running"
              : tool.status === "error"
                ? "badge fail"
                : "badge";
          const statusLabel = browserOutcomeUnknown ? "待确认" :
            tool.status === "interrupted" ? "已中断" : tool.status === "running" ? "执行中" : tool.status === "error" ? "失败" : tool.riskLevel;
          const argPreview = isCall ? summarizeToolArgs(tool.args) : "";
          const filePath = isResult && tool.status === "done" && tool.ok !== false &&
            ["write_file", "patch_file", "office_export_spreadsheet", "office_export_word"].includes(tool.toolName) &&
            typeof tool.args.path === "string" && tool.args.path;
          const hasArgs = tool.argsRef || Object.keys(tool.args).length > 0;
          const argsExpanded = detail?.callId === tool.callId && detail.field === "args";
          const outputExpanded = detail?.callId === tool.callId && detail.field === "output";
          return (
            <div
              key={row.key}
              className={`trace-step-wrap ${browserOutcomeUnknown ? "done" : tool.status}${sourceCall === tool.callId ? " source-step" : ""}`}
            >
              <div className="trace-step">
                {number}
                <span className={badgeClass}>{statusLabel}</span>
                {isSubagentTool && <span className="badge sub">Subagent</span>}
                <strong
                  style={{ color: "var(--text-primary)" }}
                  title={tool.toolName}
                >
                  {isWorkBrowser ? "CreaOne 工作浏览器" : toolAction(tool.toolName)}
                </strong>
                {!isCall && <span>返回结果</span>}
                {isResult && tool.summary && tool.summary !== "操作完成" && <span>{tool.summary}</span>}
                {!argsExpanded && filePath ? <FileLink path={filePath} /> : !argsExpanded && argPreview && (
                  <span className="trace-args-preview" title={argPreview}>
                    {argPreview}
                  </span>
                )}
                {(["args", "output"] as const).map(field => {
                  if (field === "args" ? !isCall : !isResult) return null;
                  if (field === "args" ? !hasArgs : !tool.outputRef && tool.output == null) return null;
                  const open = field === "args" ? argsExpanded : outputExpanded;
                  const label = field === "args" ? "参数" : "输出";
                  return (
                    <button key={field} type="button" className="trace-args-toggle" aria-expanded={open}
                      onClick={() => setDetail(open ? null : { callId: tool.callId, field })}>
                      {open ? "收起" + label : label + " ▸"}
                    </button>
                  );
                })}
                {isResult && typeof tool.durationMs === "number" && (
                  <span className="time">{formatStepTime(tool.durationMs)}</span>
                )}
              </div>
              {detail?.callId === tool.callId && (argsExpanded ? isCall : isResult) && (
                <ToolDetail key={detail.field} sessionId={sessionId} field={detail.field}
                  eventId={argsExpanded ? tool.argsRef : tool.outputRef} inline={argsExpanded ? tool.args : tool.output} />
              )}
            </div>
          );
        })}
        {endIndex < rows.length && (recent
          ? <button type="button" className="trace-args-toggle" onClick={viewport.reset}>回到最新活动</button>
          : <button type="button" className="trace-args-toggle"
              onClick={() => setLimit(endIndex + pageSize)}>再显示 {Math.min(pageSize, rows.length - endIndex)} 条 · 剩余 {rows.length - endIndex} 条</button>
        )}
      </div>}
    </div>
  );
});
