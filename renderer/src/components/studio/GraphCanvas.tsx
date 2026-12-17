/**
 * 原生 SVG + React 双层建筑制图点阵编排画布组件
 * 零 ReactFlow 依赖，支持标尺刻度、Git Worktree 动态隔离舱、三次贝塞尔与回跳弧线、
 * 节点拖拽定位、空白画布平移、滚轮缩放、端口连线以及运行态脉冲/内联审批交互
 */

import { remainingRevisions } from "../../../../common/workflow-routing";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  HarnessInfo,
  WorkflowGraphEdge,
  WorkflowGraphNode,
  WorkflowRun
} from "../../types/contract";
import {
  GRAPH_NODE_HEIGHT,
  GRAPH_NODE_WIDTH,
  buildGraphEdgePath,
  computeCenteredViewportPosition,
  computeWorktreePodBounds,
  resolveNodePermissionMeta,
  resolveStudioEngineColor,
  shouldApplyCanvasFocusSignal,
  type CanvasFocusSignal,
  type NodeRuntimeStatus,
  type WorkflowRunVisualProjection
} from "../../utils/workflowGraph";
import {
  minimapPointToWorld,
  projectWorkflowMinimap,
} from "../../utils/workflowMinimap";

export type StudioSelection =
  | { kind: "node"; id: string }
  | { kind: "edge"; id: string }
  | null;

interface GraphCanvasProps {
  mode: "design" | "runtime";
  nodes: WorkflowGraphNode[];
  edges: WorkflowGraphEdge[];
  harnesses: HarnessInfo[];
  selected: StudioSelection;
  onSelect: (selection: StudioSelection) => void;
  runtimeProjection?: WorkflowRunVisualProjection | null;
  activeRun?: WorkflowRun | null;
  submittingApproval?: boolean;
  onGateDecision?: (decision: "approve" | "revise" | "reject", feedback?: string) => void;
  onMoveNode?: (nodeId: string, x: number, y: number, commit: boolean) => void;
  onConnectNodes?: (fromNodeId: string, toNodeId: string) => void;
  onAutoLayout?: () => void;
  onToast?: (message: string, kind?: "info" | "error") => void;
  focusNodeSignal?: CanvasFocusSignal | null;
}

type DragSession =
  | {
      kind: "pan";
      startX: number;
      startY: number;
      originX: number;
      originY: number;
      moved: boolean;
    }
  | {
      kind: "node";
      nodeId: string;
      startX: number;
      startY: number;
      originX: number;
      originY: number;
      lastX: number;
      lastY: number;
      moved: boolean;
    };

const MANUAL_MIN_ZOOM = 0.56;
const FIT_MIN_ZOOM = 0.72;
const OVERVIEW_ZOOM_THRESHOLD = 0.8;
const KEYBOARD_NODE_STEP = 16;

/** 格式化节点运行态状态徽章文案 */
function renderStatusChipText(
  mode: "design" | "runtime",
  status: NodeRuntimeStatus,
  durationText: string,
  waitingApproval?: boolean
): string {
  if (waitingApproval) {
    return `⏳ 等待审批${durationText ? ` ${durationText}` : ""}`;
  }
  if (status === "idle") {
    return mode === "runtime" ? "• 待执行" : "就绪";
  }
  if (status === "running") {
    if (!durationText) return "● 运行中";
    return durationText.startsWith("●") ? durationText : `● ${durationText}`;
  }
  if (status === "waiting") {
    return "⏳ 等待批准";
  }
  if (status === "done") {
    return `✓ 完成${durationText ? ` ${durationText}` : ""}`;
  }
  return "✕ 检出问题";
}

export const GraphCanvas: React.FC<GraphCanvasProps> = ({
  mode,
  nodes,
  edges,
  harnesses,
  selected,
  onSelect,
  runtimeProjection,
  activeRun,
  submittingApproval = false,
  onGateDecision,
  onMoveNode,
  onConnectNodes,
  onAutoLayout,
  onToast,
  focusNodeSignal
}) => {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragSession | null>(null);
  // 保存最新 nodes 引用与已执行聚焦序号，断开聚焦 effect 与 SSE nodes 刷新的耦合
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const lastFocusedSeqRef = useRef<number>(0);

  const [viewport, setViewport] = useState({ x: 38, y: 64, zoom: 0.84 });
  const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0 });
  const [isPanning, setIsPanning] = useState(false);
  const [connectFrom, setConnectFrom] = useState<string | null>(null);

  const isDesign = mode === "design";

  /** 动态计算 Worktree 并行隔离舱包围盒 */
  const worktreePod = useMemo(() => computeWorktreePodBounds(nodes), [nodes]);

  const autoFit = useRef(true);

  /** 计算视口适应全部节点的居中变换 */
  const handleFitView = useCallback(() => {
    const rect = viewportRef.current?.getBoundingClientRect();
    const nodes = nodesRef.current;
    if (!rect || nodes.length === 0) return;
    autoFit.current = true;

    const minX = Math.min(...nodes.map((n) => n.x));
    const maxX = Math.max(...nodes.map((n) => n.x + GRAPH_NODE_WIDTH));
    const minY = Math.min(...nodes.map((n) => n.y));
    const maxY = Math.max(...nodes.map((n) => n.y + GRAPH_NODE_HEIGHT));

    const contentW = Math.max(420, maxX - minX);
    const contentH = Math.max(300, maxY - minY);
    const zoom = Math.min(
      1.05,
      Math.max(FIT_MIN_ZOOM, Math.min((rect.width - 68) / contentW, (rect.height - 124) / contentH))
    );

    setViewport({
      zoom,
      x: (rect.width - (maxX - minX) * zoom) / 2 - minX * zoom + 10,
      y: (rect.height - (maxY - minY) * zoom) / 2 - minY * zoom
    });
  }, []);

  useEffect(() => {
    if (autoFit.current) handleFitView();
  }, [nodes.length, handleFitView]);

  // 展开模板或属性后重新适配画布，保留用户手动平移、缩放与节点聚焦。
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const syncCanvas = () => {
      const rect = el.getBoundingClientRect();
      setCanvasSize(current => (
        Math.abs(current.width - rect.width) < 1 && Math.abs(current.height - rect.height) < 1
          ? current
          : { width: rect.width, height: rect.height }
      ));
      if (autoFit.current && !dragRef.current) handleFitView();
    };
    syncCanvas();
    const observer = new ResizeObserver(syncCanvas);
    observer.observe(el);
    return () => observer.disconnect();
  }, [handleFitView]);

  /** 切换至运行态或退出设计态时清理连线起手状态 */
  useEffect(() => {
    if (!isDesign && connectFrom) {
      setConnectFrom(null);
    }
  }, [connectFrom, isDesign]);

  /** 响应外部聚焦信号，仅在 seq 变化时将指定节点平移居中至视野中 */
  useEffect(() => {
    if (!shouldApplyCanvasFocusSignal(focusNodeSignal, lastFocusedSeqRef.current)) return;
    const target = nodesRef.current.find((n) => n.id === focusNodeSignal.nodeId);
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!target || !rect) return;
    autoFit.current = false;
    lastFocusedSeqRef.current = focusNodeSignal.seq;
    setViewport((prev) => ({
      ...prev,
      ...computeCenteredViewportPosition(target, rect, prev.zoom)
    }));
  }, [focusNodeSignal]);

  /** 围绕指定视口坐标缩放画布 */
  const applyZoom = useCallback((nextZoom: number, centerX?: number, centerY?: number) => {
    autoFit.current = false;
    const clamped = Math.min(1.5, Math.max(MANUAL_MIN_ZOOM, Number(nextZoom.toFixed(2))));
    const rect = viewportRef.current?.getBoundingClientRect();
    if (rect) {
      centerX ??= rect.width / 2;
      centerY ??= rect.height / 2;
    }
    setViewport((prev) => {
      if (centerX !== undefined && centerY !== undefined) {
        const ratio = clamped / prev.zoom;
        return {
          zoom: clamped,
          x: centerX - (centerX - prev.x) * ratio,
          y: centerY - (centerY - prev.y) * ratio
        };
      }
      return { ...prev, zoom: clamped };
    });
  }, []);

  const isOverview = viewport.zoom < OVERVIEW_ZOOM_THRESHOLD;
  const minimapProjection = useMemo(() => {
    const statusById = Object.fromEntries(
      Object.values(runtimeProjection?.nodeVisuals ?? {}).map(visual => [visual.nodeId, visual.status])
    );
    return projectWorkflowMinimap(nodes, viewport, canvasSize, statusById);
  }, [canvasSize, nodes, runtimeProjection, viewport]);

  const navigateMinimap = useCallback((worldX: number, worldY: number) => {
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return;
    autoFit.current = false;
    setViewport(previous => ({
      ...previous,
      x: rect.width / 2 - worldX * previous.zoom,
      y: rect.height / 2 - worldY * previous.zoom,
    }));
  }, []);

  const navigateFromMinimap = (event: React.PointerEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const point = minimapPointToWorld(
      minimapProjection,
      event.clientX - rect.left,
      event.clientY - rect.top
    );
    navigateMinimap(point.x, point.y);
  };

  // 保存最新缩放值供原生非 passive wheel 监听器同步读取
  const zoomRef = useRef(viewport.zoom);
  useEffect(() => {
    zoomRef.current = viewport.zoom;
  }, [viewport.zoom]);

  /** 原生注册非 passive 滚轮监听以阻止背景滚动并避免 React 19 passive 告警 */
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onNativeWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const delta = e.deltaY < 0 ? 0.08 : -0.08;
      applyZoom(zoomRef.current + delta, e.clientX - rect.left, e.clientY - rect.top);
    };
    el.addEventListener("wheel", onNativeWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onNativeWheel);
    };
  }, [applyZoom]);

  /** 画布指针按下：区分端口连线、边点击、节点拖拽与空白平移 */
  const handleViewportPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;

    // 1. 门禁内联审批按钮优先放行，避免被画布拦截
    if (target.closest("[data-gate-action]")) {
      return;
    }

    // 2. 连线端口圆点点击（仅设计态；连线暂不开放编辑时没有 onConnectNodes，端口也不显示）
    const portEl = target.closest<HTMLElement>("[data-port]");
    if (portEl && isDesign && onConnectNodes) {
      e.stopPropagation();
      const nodeId = portEl.dataset.nodeId ?? "";
      const portSide = portEl.dataset.port;
      if (!nodeId) return;

      if (portSide === "out") {
        const nextFrom = connectFrom === nodeId ? null : nodeId;
        setConnectFrom(nextFrom);
        if (nextFrom) {
          onToast?.("请点击目标节点左侧圆点完成连线");
        }
      } else if (portSide === "in" && connectFrom) {
        if (connectFrom === nodeId) {
          onToast?.("不允许节点自环连线", "error");
        } else {
          onConnectNodes?.(connectFrom, nodeId);
        }
        setConnectFrom(null);
      }
      return;
    }

    // 3. 连线热区点击
    const edgeHit = target.closest<HTMLElement>("[data-edge-hit]");
    if (edgeHit) {
      e.stopPropagation();
      const edgeId = edgeHit.dataset.edgeHit;
      if (edgeId) {
        onSelect({ kind: "edge", id: edgeId });
      }
      return;
    }

    // 4. 节点卡片点击与头部拖拽
    const nodeCard = target.closest<HTMLElement>("[data-node-id]");
    if (nodeCard) {
      const nodeId = nodeCard.dataset.nodeId;
      if (!nodeId) return;
      onSelect({ kind: "node", id: nodeId });

      if (isDesign && target.closest("[data-drag-handle]")) {
        const node = nodes.find((n) => n.id === nodeId);
        if (node) {
          dragRef.current = {
            kind: "node",
            nodeId,
            startX: e.clientX,
            startY: e.clientY,
            originX: node.x,
            originY: node.y,
            lastX: node.x,
            lastY: node.y,
            moved: false
          };
          viewportRef.current?.setPointerCapture(e.pointerId);
        }
      }
      return;
    }

    // 5. 空白区域平移
    if (connectFrom) {
      setConnectFrom(null);
    }
    dragRef.current = {
      kind: "pan",
      startX: e.clientX,
      startY: e.clientY,
      originX: viewport.x,
      originY: viewport.y,
      moved: false
    };
    setIsPanning(true);
    viewportRef.current?.setPointerCapture(e.pointerId);
  };

  const handleViewportPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
      drag.moved = true;
      autoFit.current = false;
    }
    if (drag.kind === "pan") {
      setViewport((prev) => ({
        ...prev,
        x: drag.originX + dx,
        y: drag.originY + dy
      }));
    } else if (drag.kind === "node") {
      const nextX = Math.round(drag.originX + dx / viewport.zoom);
      const nextY = Math.round(drag.originY + dy / viewport.zoom);
      drag.lastX = nextX;
      drag.lastY = nextY;
      onMoveNode?.(drag.nodeId, nextX, nextY, false);
    }
  };

  const handleViewportPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    if (drag.kind === "pan" && !drag.moved) {
      onSelect(null);
    } else if (drag.kind === "node" && drag.moved) {
      onMoveNode?.(drag.nodeId, drag.lastX, drag.lastY, true);
    }
    dragRef.current = null;
    setIsPanning(false);
    try {
      viewportRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      // 忽略未捕获时的释放异常
    }
  };

  return (
    <div
      ref={viewportRef}
      className={`studio-canvas-viewport ${isPanning ? "panning" : ""} ${connectFrom ? "connecting" : ""} ${isOverview ? "is-overview" : ""}`}
      onPointerDown={handleViewportPointerDown}
      onPointerMove={handleViewportPointerMove}
      onPointerUp={handleViewportPointerUp}
    >
      {/* 顶/左极细工程刻度标尺 */}
      <div className="studio-ruler-top" aria-hidden="true">
        <span>0</span>
        <span>240</span>
        <span>480</span>
        <span>720</span>
        <span>960</span>
        <span>1200</span>
        <span>1440</span>
        <span>1680</span>
      </div>
      <div className="studio-ruler-left" aria-hidden="true">
        <span>0</span>
        <span>240</span>
        <span>480</span>
        <span>720</span>
      </div>

      {/* 世界坐标系画布层 */}
      <div
        className="studio-canvas-world"
        style={{
          transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`
        }}
      >
        {/* 前后端实现 */}
        {worktreePod && (
          <div
            className={`studio-worktree-pod ${
              mode === "runtime" && runtimeProjection?.worktreePodActive ? "active" : ""
            }`}
            style={{
              left: worktreePod.left,
              top: worktreePod.top,
              width: worktreePod.width,
              height: worktreePod.height
            }}
          >
            <div className="studio-worktree-pod-header">
              <span>🌿 前后端实现</span>
              <span style={{ opacity: 0.78, fontWeight: 500 }}>依赖顺序见执行规则</span>
            </div>
          </div>
        )}

        {/* SVG 贝塞尔连线与失败回跳弧线层 */}
        <svg className="studio-edge-layer">
          <defs>
            <marker
              id="studio-arrow-normal"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="var(--border-strong)" />
            </marker>
            <marker
              id="studio-arrow-active"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="var(--accent)" />
            </marker>
            <marker
              id="studio-arrow-done"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="var(--green)" />
            </marker>
            <marker
              id="studio-arrow-loop"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="var(--red)" />
            </marker>
          </defs>

          {edges.map((edge) => {
            const fromNode = nodes.find((n) => n.id === edge.from);
            const toNode = nodes.find((n) => n.id === edge.to);
            if (!fromNode || !toNode) return null;

            const { d, labelPos } = buildGraphEdgePath(edge, fromNode, toNode);
            const isSelected = selected?.kind === "edge" && selected.id === edge.id;
            const rtState =
              mode === "runtime" ? (runtimeProjection?.edgeStates[edge.id] ?? "idle") : "idle";

            const isLoopFlow = rtState === "loop-active";
            const isActiveFlow = rtState === "active";
            const isDoneFlow = rtState === "done";

            const cls = [
              "studio-edge-path",
              edge.kind === "loop" ? "loop" : "",
              isSelected ? "selected" : "",
              isLoopFlow
                ? "loop-flow"
                : isActiveFlow
                  ? "active-flow"
                  : isDoneFlow
                    ? "done-flow"
                    : ""
            ]
              .filter(Boolean)
              .join(" ");

            const marker =
              edge.kind === "loop"
                ? "url(#studio-arrow-loop)"
                : isActiveFlow || isSelected
                  ? "url(#studio-arrow-active)"
                  : isDoneFlow
                    ? "url(#studio-arrow-done)"
                    : "url(#studio-arrow-normal)";

            const labelW = Math.max(54, edge.label.length * 9 + 18);

            return (
              <g key={edge.id} className={`studio-edge-group ${isSelected ? "selected" : ""}`}>
                <path className="studio-edge-hit" d={d} data-edge-hit={edge.id} />
                <path className={cls} d={d} markerEnd={marker} />
                {edge.label && (
                  <>
                    <rect
                      className={`studio-edge-label-bg ${edge.kind === "loop" ? "loop" : ""}`}
                      x={labelPos.x - labelW / 2}
                      y={labelPos.y - 10}
                      width={labelW}
                      height={19}
                      rx={9}
                    />
                    <text
                      className={`studio-edge-label-text ${edge.kind === "loop" ? "loop" : ""}`}
                      x={labelPos.x}
                      y={labelPos.y + 3}
                      textAnchor="middle"
                    >
                      {edge.label}
                    </text>
                  </>
                )}
              </g>
            );
          })}
        </svg>

        {/* 节点卡片 HTML 容器 */}
        {nodes.map((node) => {
          const engMeta = resolveStudioEngineColor(node.harnessId, harnesses);
          const permMeta = resolveNodePermissionMeta(node.permission);
          const isSelected = selected?.kind === "node" && selected.id === node.id;
          const visual = runtimeProjection?.nodeVisuals[node.id];
          const rtStatus: NodeRuntimeStatus =
            mode === "runtime" ? (visual?.status ?? "idle") : "idle";
          const stateClass = mode === "runtime" && rtStatus !== "idle" ? `state-${rtStatus}` : "";
          const isWaitingApproval = mode === "runtime" && Boolean(visual?.waitingApproval);
          const kindLabel = node.type === "gate" ? "门禁" : node.type === "merge" ? "检查点" : node.role === "custom" && node.permission === "read_only" ? "只读" : "角色";
          const kindClass = node.type === "gate" ? "gate" : node.type === "merge" ? "merge" : "";
          const subtitle = mode === "runtime" ? visual?.subtitle : "";
          const subtitleTitle = mode === "runtime" ? (visual?.liveDetailTitle || subtitle) : "";
          const liveStepCount = mode === "runtime" ? visual?.liveStepCount : undefined;
          const showInlineGateActions =
            mode === "runtime" &&
            rtStatus === "waiting" &&
            activeRun?.status === "awaiting_approval" &&
            Boolean(onGateDecision);

          return (
            <div
              key={node.id}
              data-node-id={node.id}
              className={`studio-node-card ${isSelected ? "selected" : ""} ${stateClass} ${isWaitingApproval ? "waiting-approval" : ""}`}
              style={{ left: node.x, top: node.y }}
              role={showInlineGateActions ? "group" : "button"}
              tabIndex={0}
              aria-pressed={showInlineGateActions ? undefined : isSelected}
              aria-label={`${node.title}，${kindLabel}，${engMeta.shortLabel}，${renderStatusChipText(
                mode,
                rtStatus,
                visual?.durationText ?? "",
                isWaitingApproval
              )}。按 Enter 或空格选择节点${isDesign && onMoveNode ? "，方向键移动节点" : ""}`}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget) return;
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onSelect({ kind: "node", id: node.id });
                  return;
                }
                if (!isDesign || !onMoveNode) return;
                const step = event.shiftKey ? KEYBOARD_NODE_STEP * 3 : KEYBOARD_NODE_STEP;
                const delta = event.key === "ArrowLeft"
                  ? [-step, 0]
                  : event.key === "ArrowRight"
                    ? [step, 0]
                    : event.key === "ArrowUp"
                      ? [0, -step]
                      : event.key === "ArrowDown"
                        ? [0, step]
                        : null;
                if (!delta) return;
                event.preventDefault();
                onMoveNode(node.id, node.x + delta[0], node.y + delta[1], true);
              }}
            >
              <div className="studio-node-stripe" style={{ background: engMeta.color }} />

              {isDesign && onConnectNodes && (
                <>
                  <div
                    className={`studio-port in ${connectFrom ? "active" : ""}`}
                    data-port="in"
                    data-node-id={node.id}
                    title="点击作为连线终点"
                  />
                  <div
                    className={`studio-port out ${connectFrom === node.id ? "active" : ""}`}
                    data-port="out"
                    data-node-id={node.id}
                    title="点击发起向后连线"
                  />
                </>
              )}

              <div className="studio-node-header" data-drag-handle={node.id}>
                <div className="studio-node-title-wrap">
                  <span className="studio-node-icon">{node.icon || "🤖"}</span>
                  <span className="studio-node-title" title={node.title}>
                    {node.title}
                  </span>
                </div>
                <span className={`studio-node-kind-pill ${kindClass}`}>{kindLabel}</span>
              </div>

              <div className="studio-node-body">
                <div className="studio-node-engine-row">
                  <span
                    className="studio-engine-badge"
                    style={{ background: engMeta.softBg, color: engMeta.color }}
                  >
                    <i style={{ background: engMeta.color }} />
                    {engMeta.shortLabel}
                  </span>
                  <span className="studio-model-tag" title={node.modelId || "默认模型"}>
                    {node.modelId || "默认模型"}
                  </span>
                </div>

                <div className="studio-node-meta-row">
                  <div className="studio-node-meta-left">
                    <span className="studio-perm-tag">{permMeta.label}</span>
                    {typeof liveStepCount === "number" && liveStepCount > 0 && (
                      <span
                        className="studio-step-pill"
                        title={`当前阶段已触发 ${liveStepCount} 步工具调用`}
                      >
                        #{liveStepCount}
                      </span>
                    )}
                  </div>
                  <span
                    className={`studio-runtime-chip ${isWaitingApproval ? "waiting" : rtStatus}`}
                  >
                    {renderStatusChipText(
                      mode,
                      rtStatus,
                      visual?.durationText ?? "",
                      isWaitingApproval
                    )}
                  </span>
                </div>

                {subtitle && (
                  <div
                    className={`studio-node-subtitle ${isWaitingApproval ? "waiting-approval" : ""}`}
                    title={subtitleTitle}
                  >
                    {subtitle}
                  </div>
                )}

                {showInlineGateActions && (
                  <div
                    className="studio-node-gate-actions"
                    onPointerDown={(ev) => ev.stopPropagation()}
                  >
                    <button
                      type="button"
                      className="btn btn-green studio-btn-sm"
                      style={{ flex: 1 }}
                      data-gate-action="approve"
                      disabled={submittingApproval}
                      onClick={() => onGateDecision?.("approve")}
                    >
                      ✓ 批准并开发
                    </button>
                    <button
                      type="button"
                      className="btn btn-subtle studio-btn-sm"
                      data-gate-action="revise"
                      disabled={submittingApproval || remainingRevisions(activeRun) === 0}
                      onClick={() => {
                        onSelect({ kind: "node", id: node.id });
                        onToast?.("请在右侧抽屉输入修改意见后点击「提交重规划」");
                      }}
                    >
                      {remainingRevisions(activeRun) === 0 ? "修订已达上限" : "✎ 修订"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger studio-btn-sm"
                      data-gate-action="reject"
                      disabled={submittingApproval}
                      onClick={() => onGateDecision?.("reject")}
                      title="拒绝并终止流水线"
                    >
                      ✕
                    </button>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* 右上角画布缩略导航：点击或拖动定位，方向键移动，Home / Esc 回到适应视图 */}
      <button
        type="button"
        className="u104 studio-minimap"
        aria-label="画布缩略导航，拖动定位，方向键移动，Home 适应视图"
        title="画布缩略导航：拖动定位，方向键移动，Home 适应视图"
        onPointerDown={(event) => {
          event.stopPropagation();
          event.currentTarget.setPointerCapture(event.pointerId);
          navigateFromMinimap(event);
        }}
        onPointerMove={(event) => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
          event.stopPropagation();
          navigateFromMinimap(event);
        }}
        onPointerUp={(event) => {
          event.stopPropagation();
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
        }}
        onDoubleClick={handleFitView}
        onKeyDown={(event) => {
          const center = minimapPointToWorld(
            minimapProjection,
            minimapProjection.viewport.x + minimapProjection.viewport.width / 2,
            minimapProjection.viewport.y + minimapProjection.viewport.height / 2
          );
          const step = 72;
          if (event.key === "ArrowLeft") {
            event.preventDefault();
            navigateMinimap(center.x - step, center.y);
          } else if (event.key === "ArrowRight") {
            event.preventDefault();
            navigateMinimap(center.x + step, center.y);
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            navigateMinimap(center.x, center.y - step);
          } else if (event.key === "ArrowDown") {
            event.preventDefault();
            navigateMinimap(center.x, center.y + step);
          } else if (event.key === "Home" || event.key === "Escape") {
            event.preventDefault();
            handleFitView();
          }
        }}
      >
        <svg
          viewBox={`0 0 ${minimapProjection.width} ${minimapProjection.height}`}
          aria-hidden="true"
        >
          <rect
            className="u104-surface"
            x="0.5"
            y="0.5"
            width={minimapProjection.width - 1}
            height={minimapProjection.height - 1}
            rx="9"
          />
          {minimapProjection.nodes.map(node => (
            <rect
              key={node.id}
              className={`u104-node status-${node.status}`}
              x={node.x}
              y={node.y}
              width={Math.max(5, node.width)}
              height={Math.max(3, node.height)}
              rx="2"
            />
          ))}
          <rect
            className="u104-viewport"
            x={minimapProjection.viewport.x}
            y={minimapProjection.viewport.y}
            width={minimapProjection.viewport.width}
            height={minimapProjection.viewport.height}
            rx="4"
          />
        </svg>
        <span className="u104-label">缩略导航</span>
      </button>

      {/* 左下角缩放与排版控制浮层 */}
      <div
        className="studio-canvas-controls"
        onPointerDown={(ev) => ev.stopPropagation()}
      >
        <button
          type="button"
          className="btn btn-subtle studio-btn-sm"
          title="缩小画布"
          onClick={() => applyZoom(viewport.zoom - 0.1)}
        >
          －
        </button>
        <span className="studio-zoom-readout">{Math.round(viewport.zoom * 100)}%</span>
        {isOverview && (
          <span
            className="studio-overview-badge"
            title="已隐藏次要标签，放大后恢复完整信息"
          >
            概览
          </span>
        )}
        <button
          type="button"
          className="btn btn-subtle studio-btn-sm"
          title="放大画布"
          onClick={() => applyZoom(viewport.zoom + 0.1)}
        >
          ＋
        </button>
        <button
          type="button"
          className="btn btn-subtle studio-btn-sm"
          onClick={handleFitView}
        >
          适应视图
        </button>
        {isDesign && onAutoLayout && (
          <button
            type="button"
            className="btn btn-subtle studio-btn-sm"
            onClick={onAutoLayout}
          >
            自动排布
          </button>
        )}
      </div>

      {/* 右下角交互引导胶囊 */}
      <div className="studio-canvas-hint-pill">
        {isDesign
          ? "点击节点配置角色 · 拖动标题只调整位置"
          : "点击节点查看执行轨迹、输出和变更"}
      </div>
    </div>
  );
};
