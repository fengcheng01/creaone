import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  DAG_NODE_HEIGHT,
  DAG_NODE_WIDTH,
  buildDagConnectorGeometry,
  calculateDagFit,
  computeDagMinimapProjection,
  computeDagZoomAroundPoint,
  dagMinimapPointToPan,
  findDagNodePosition,
  findSnapConnectionTarget,
  getDagNodeBounds,
  getDagPortPosition,
  isDagContentOverflowing,
} from "../src/utils/dagGeometry.ts";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const source = read("../src/components/studio/DagStudioOverlay.tsx");
const css = read("../src/styles/dag-studio.css");

test("新增和复制节点在锚点右侧留出箭头间距，避开手动移动过的节点", () => {
  const first = { x: 80, y: 120 };
  const second = findDagNodePosition([first]);
  assert.equal(second.y, first.y);
  assert.ok(second.x - first.x - DAG_NODE_WIDTH >= 48);
  const nodes = [first, second, { x: second.x + 10, y: second.y + 130 }];
  for (let i = 0; i < 12; i++) {
    const next = findDagNodePosition(nodes, first);
    assert.ok(next.y >= 0);
    assert.ok(nodes.every(node => Math.abs(node.x - next.x) >= DAG_NODE_WIDTH + 48 ||
      Math.abs(node.y - next.y) >= DAG_NODE_HEIGHT + 24));
    nodes.push(next);
  }
});

test("适应画布只按真实节点边界计算，并适配超出视口的大图", () => {
  const nodes = [0, 236, 472].flatMap(x => [0, 128, 256].map(y => ({ x, y })));
  const bounds = getDagNodeBounds(nodes);
  assert.deepEqual(bounds, {
    minX: 0,
    minY: 0,
    maxX: 472 + DAG_NODE_WIDTH,
    maxY: 256 + DAG_NODE_HEIGHT,
    width: 472 + DAG_NODE_WIDTH,
    height: 256 + DAG_NODE_HEIGHT,
  });

  const compact = calculateDagFit(nodes, 776, 416);
  assert.ok(compact.zoom > 0.9);
  assert.ok(compact.zoom <= 1);

  const oversized = calculateDagFit([{ x: 0, y: 0 }, { x: 1400, y: 900 }], 680, 400);
  assert.ok(oversized.zoom > 0);
  assert.ok(oversized.zoom * (1400 + DAG_NODE_WIDTH) <= 680 - 24);
  assert.ok(oversized.zoom * (900 + DAG_NODE_HEIGHT) <= 400 - 24);

  // 产品研发团队在 768×488 窄窗（画布约 704px 宽）下应比旧版固定 96px 留白获得更高缩放比例
  const teamNodes = [0, 220, 440, 660, 880, 1100, 1320].map((x, index) => ({
    id: `n-${index}`, x, y: index === 3 ? 0 : index === 4 ? 160 : 80,
  }));
  const narrowFit = calculateDagFit(teamNodes, 704, 360);
  const legacyNarrowZoom = Math.min(1, (704 - 96) / (1320 + DAG_NODE_WIDTH), (360 - 88) / (160 + DAG_NODE_HEIGHT));
  assert.ok(narrowFit.zoom > legacyNarrowZoom, `预期窄窗 Fit 缩放 ${narrowFit.zoom} > 旧版 ${legacyNarrowZoom}`);
  assert.match(source, /calculateDagFit\(nodes, viewport\.clientWidth, viewport\.clientHeight/);
  assert.match(source, /fitCanvas\(copy\.nodes\)/);
  assert.doesNotMatch(source, /Math\.max\(1000, \.\.\.copy\.nodes/);
  assert.match(source, /fit\.contentCenterX - viewport\.clientWidth \/ 2/);
  assert.match(source, /fit\.contentCenterY - viewport\.clientHeight \/ 2/);
});

test("放大超出视口时显示小地图并可精准跳转首尾节点，低缩放启用概览标题样式", () => {
  const teamNodes = [
    { id: "product", x: 0, y: 80 },
    { id: "architect", x: 220, y: 80 },
    { id: "delivery", x: 1320, y: 80 },
  ];
  const vpW = 704, vpH = 360;
  const fit = calculateDagFit(teamNodes, vpW, vpH);
  const fitPan = { x: -(fit.contentCenterX - vpW / 2), y: -(fit.contentCenterY - vpH / 2) };
  assert.equal(isDagContentOverflowing(teamNodes, vpW, vpH, fitPan, fit.zoom), false);

  // 放大至 57% 后首尾超出视口，小地图应启用并支持点击定位首/尾节点
  const zoomed = 0.57;
  const centeredPan = { x: vpW / 2 - 40 - 764 * zoomed, y: vpH / 2 - 34 - 123 * zoomed };
  assert.equal(isDagContentOverflowing(teamNodes, vpW, vpH, centeredPan, zoomed), true);
  const proj = computeDagMinimapProjection(teamNodes, vpW, vpH, centeredPan, zoomed);
  assert.ok(proj);
  const deliveryMap = proj.nodes.find(node => node.id === "delivery");
  const panToDelivery = dagMinimapPointToPan(proj, deliveryMap.x + deliveryMap.width / 2, deliveryMap.y + deliveryMap.height / 2, vpW, vpH, zoomed);
  const deliveryCenterScreenX = 40 + panToDelivery.x + (1320 + DAG_NODE_WIDTH / 2) * zoomed;
  assert.ok(Math.abs(deliveryCenterScreenX - vpW / 2) < 1);

  assert.match(source, /DAG_OVERVIEW_ZOOM_THRESHOLD/);
  assert.match(source, /is-overview/);
  assert.match(source, /dag-minimap/);
  assert.match(source, /aria-label="真实比例"/);
  assert.match(css, /\.dag-canvas-viewport\.is-overview \.dag-node-copy strong/);
  assert.match(css, /\.dag-minimap\s*\{/);
});

test("返工虚线从审查节点指向返工目标", () => {
  assert.match(
    source,
    /className="dag-edge is-rework" d=\{connectorPath\(from, to\)\} markerEnd="url\(#dag-arrow-rework\)"/,
  );
  assert.doesNotMatch(source, /connectorPath\(to, from\)/);
});

test("窄窗口把检查器改为可收起抽屉，并让流程设置脱离横滚工具区", () => {
  assert.match(source, /className="dag-canvas-tools-scroll"/);
  assert.match(source, /className="dag-icon-button dag-inspector-toggle"/);
  assert.match(source, /aria-controls=\{tab === "design" \? "dag-design-inspector" : "dag-run-inspector"\}/);
  assert.match(source, /useState\(\(\) => \([\s\S]*max-width: 900px[\s\S]*\)\);/);
  assert.match(source, /if \(window\.matchMedia\("\(max-width: 900px\)"\)\.matches\) setLibraryCollapsed\(true\)/);
  assert.match(css, /\.dag-canvas-tools-scroll \{[^}]*min-width: 0;[^}]*overflow-x: auto;/);
  assert.match(css, /@media \(max-width: 900px\)[\s\S]*\.dag-design-layout,[\s\S]*grid-template-columns: 64px minmax\(0, 1fr\);/);
  assert.match(css, /\.dag-inspector,\s*\.dag-run-inspector \{\s*position: absolute;/);
  assert.doesNotMatch(css, /@media \(max-width: 900px\)[\s\S]{0,1200}\.dag-design-layout[^}]*286px/);
});

test("资源库和检查器的展开与收回都有双向过渡，并尊重减少动态效果", () => {
  assert.match(css, /\.dag-library-full \{[\s\S]*transition: opacity 0\.2s ease, transform 0\.42s/);
  assert.match(css, /\.dag-resource-pane\.is-collapsed \.dag-library-full \{[\s\S]*transform: translateX\(-14px\);/);
  assert.match(css, /\.dag-rail \{[\s\S]*width: 0;[\s\S]*opacity: 0;/);
  assert.match(css, /\.dag-resource-pane\.is-collapsed \.dag-rail \{[\s\S]*width: 64px;[\s\S]*opacity: 1;/);
  assert.match(css, /@media \(max-width: 900px\)[\s\S]*\.dag-inspector,[\s\S]*transition: transform 0\.34s/);
  assert.match(css, /\.dag-studio\.is-inspector-collapsed \.dag-run-inspector \{[^}]*transform: translateX\(calc\(100% \+ 18px\)\);/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*transition-duration: 0\.001ms !important;/);
});

test("等待审批使用明确中文状态、琥珀色入口并定位到待审批节点", () => {
  assert.match(source, /awaiting_approval: "等待人工确认"/);
  assert.match(source, /className=\{`dag-run-item \$\{run\.id === selectedRunId \? "is-selected" : ""\} is-\$\{run\.status\}`\}/);
  assert.match(source, /selectedRun\.workflow\.nodes\.find\(node => selectedRun\.state\.nodes\[node\.id\]\?\.status === "awaiting_approval"\)/);
  assert.match(source, /className="dag-approval-attention"/);
  assert.match(source, /onClick=\{\(\) => selectRunNode\(awaitingApprovalNodes\[0\]\.id, true\)\}>查看待审批/);
  assert.match(source, /node\?\.scrollIntoView\(\{[\s\S]*block: "center"[\s\S]*inline: "center"/);
  assert.match(css, /\.dag-run-state-dot\.is-awaiting_approval \{ background: var\(--amber\); \}/);
  assert.match(css, /\.dag-approval-attention \{[\s\S]*background: var\(--amber-soft\);/);
  assert.match(css, /\.dag-run-item\.is-selected \{[^}]*var\(--accent\)/);
});

test("显式跳转优先于首个待审批自动选中，每次点击带新请求 ID 且保存中收到通知不丢弃", () => {
  const taskCenter = read("../src/components/TaskCenter.tsx");
  const workbench = read("../src/stores/workbench.tsx");
  const main = read("../../electron/main.ts");

  // 主进程统一作为系统审批通知唯一出口，覆盖失焦/最小化/隐藏且边沿追踪不误清。
  assert.match(main, /const background = taskWorkbenchBackground\(\);/);
  assert.match(main, /markApprovalWorkbenchBackground/);
  assert.match(main, /target\.on\('blur'/);
  assert.match(main, /target\.on\('minimize'/);
  assert.doesNotMatch(taskCenter, /window\.creaoneHost\?\.notifyApproval/);

  // 通知、任务中心、历史入口共用 navigationQueue 与 sessionsRef。
  assert.match(taskCenter, /const enqueueNavigation = useCallback/);
  // Bot/任务卡深链接直接切到对应主视图，其余目标仍进入统一的会话导航队列。
  assert.match(taskCenter, /onTaskOpen\?\.\(\(target\) => \{[\s\S]*?enqueueNavigation\(target\);/);
  assert.match(taskCenter, /const jump = \(row: SessionActivity, specific\?: PendingApprovalTarget\) => \{\s*const firstTarget = specific \?\? row\.approvalTargets\?\.\[0\];\s*enqueueNavigation\(/);
  assert.match(taskCenter, /const jumpHistory = \(row: TaskHistoryRecord\) => \{\s*enqueueNavigation\(/);
  assert.match(taskCenter, /sessionsRef\.current\.some/);
  assert.match(taskCenter, /r\.approvalTargets && r\.approvalTargets\.length > 1/);

  // 显式跳转带单调 requestId，并行待批点 B 不被 A 覆盖，保存中等待保存结果后跳最新目标。
  assert.match(workbench, /requestId: \+\+dagStudioRequestIdRef\.current/);
  assert.match(source, /\}, \[initialRunId, initialRequestId\]\);/);
  assert.match(source, /\}, \[initialNodeId, initialRequestId, selectedRun\?\.id\]\);/);
  assert.match(
    source,
    /if \(initialNodeId && awaitingApprovalNodes\.some\(node => node\.id === initialNodeId\)\) return initialNodeId;/
  );
  assert.match(source, /savingPromiseRef\.current/);
  assert.match(source, /if \(savedOk && !isDirtyNow\(\)\)/);
});

test("连线几何同时覆盖正向曲线与绕行回折曲线，且端口坐标严格对齐卡片边缘", () => {
  const from = { x: 100, y: 120 };
  const to = { x: 420, y: 200 };
  const outPort = getDagPortPosition(from, "out");
  const inPort = getDagPortPosition(to, "in");
  assert.deepEqual(outPort, { x: 100 + DAG_NODE_WIDTH, y: 120 + DAG_NODE_HEIGHT / 2 });
  assert.deepEqual(inPort, { x: 420, y: 200 + DAG_NODE_HEIGHT / 2 });

  const forward = buildDagConnectorGeometry(outPort.x, outPort.y, inPort.x, inPort.y);
  assert.match(forward.path, /^M /);
  assert.equal((forward.path.match(/C /g) ?? []).length, 1);
  assert.ok(Number.isFinite(forward.midX) && Number.isFinite(forward.midY));
  assert.ok(forward.midX > outPort.x && forward.midX < inPort.x);

  // 目标位于起点左侧且垂直距离很近时，必须走上下绕行的两段曲线，不能反折穿透卡片
  const backward = buildDagConnectorGeometry(500, 160, 120, 150);
  assert.equal((backward.path.match(/C /g) ?? []).length, 2);
  assert.ok(Number.isFinite(backward.midX) && Number.isFinite(backward.midY));
  assert.ok(backward.midY < 150 - 40);
});

test("端口连线吸附优先命中节点卡片，排除源节点并在半径外返回 null", () => {
  const nodes = [
    { id: "a", x: 0, y: 0 },
    { id: "b", x: 320, y: 0 },
    { id: "c", x: 320, y: 220 },
  ];
  // 落在源节点自身上不吸附
  assert.equal(findSnapConnectionTarget({ x: 50, y: 40 }, nodes, "a", "out"), null);
  // 落在目标卡片内部直接吸附
  assert.equal(findSnapConnectionTarget({ x: 400, y: 40 }, nodes, "a", "out"), "b");
  // 落在目标输入端口附近半径内吸附
  const cIn = getDagPortPosition(nodes[2], "in");
  assert.equal(findSnapConnectionTarget({ x: cIn.x - 20, y: cIn.y + 10 }, nodes, "a", "out"), "c");
  // 远离所有节点返回 null
  assert.equal(findSnapConnectionTarget({ x: 220, y: 140 }, nodes, "a", "out"), null);
});

test("围绕光标缩放保持光标所指的世界坐标不变", () => {
  const stageOffset = { x: 40, y: 34 };
  const pan = { x: 20, y: -15 };
  const zoom = 1;
  const cursorX = 360;
  const cursorY = 240;
  const worldBefore = {
    x: (cursorX - stageOffset.x - pan.x) / zoom,
    y: (cursorY - stageOffset.y - pan.y) / zoom,
  };
  const next = computeDagZoomAroundPoint(pan, zoom, 1.5, cursorX, cursorY, stageOffset);
  const worldAfter = {
    x: (cursorX - stageOffset.x - next.pan.x) / next.zoom,
    y: (cursorY - stageOffset.y - next.pan.y) / next.zoom,
  };
  assert.ok(Math.abs(worldAfter.x - worldBefore.x) < 1e-9);
  assert.ok(Math.abs(worldAfter.y - worldBefore.y) < 1e-9);
});

test("自由编排画布支持整卡拖拽、空白平移、端口直连、滚轮缩放、快捷断线与取消连线", () => {
  assert.match(source, /data-port="in"/);
  assert.match(source, /data-port="out"/);
  assert.match(source, /className="dag-edge-preview-layer"/);
  assert.match(source, /dag-edge-preview/);
  assert.match(source, /dag-edge-disconnect/);
  assert.match(source, /is-panning/);
  assert.match(source, /is-dragging/);
  assert.match(source, /addEventListener\("wheel", onNativeWheel, \{ passive: false \}\)/);
  assert.match(source, /if \(connectingRef\.current\)/);
  assert.match(source, /event\.key === "Delete" \|\| event\.key === "Backspace"/);
  assert.match(source, /onDrop=\{handleCanvasDrop\}/);

  assert.match(css, /\.dag-canvas-viewport \{[^}]*overflow: hidden;[^}]*cursor: grab;/);
  assert.match(css, /\.dag-canvas-viewport\.is-panning \{ cursor: grabbing; \}/);
  assert.match(css, /\.dag-node \{[\s\S]*cursor: grab;/);
  assert.match(css, /\.dag-node\.is-dragging \{[\s\S]*cursor: grabbing;/);
  assert.match(css, /\.dag-port \{[\s\S]*cursor: crosshair;/);
  assert.match(css, /\.dag-edge-disconnect \{/);
});
