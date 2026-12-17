import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  clampRightPanelWidth,
  defaultRightPanelWidth,
  expandedSidebarWidth,
  rightPanelWidthBounds,
} from "../src/utils/panelLayout.ts";
import {
  minimapPointToWorld,
  projectWorkflowMinimap,
  workflowViewportWorldCenter,
} from "../src/utils/workflowMinimap.ts";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");

test("右侧面板宽度保留聊天区可用空间，并记住用户调整值", () => {
  assert.equal(defaultRightPanelWidth(1440), 418);
  assert.deepEqual(rightPanelWidthBounds(1440), { min: 360, max: 1020 });
  assert.equal(expandedSidebarWidth(1440), 244);
  assert.equal(expandedSidebarWidth(1360), 228);
  assert.equal(expandedSidebarWidth(1120), 212);
  assert.deepEqual(rightPanelWidthBounds(1440, expandedSidebarWidth(1440)), { min: 360, max: 776 });
  assert.equal(1440 - expandedSidebarWidth(1440) - 776, 420);
  assert.equal(clampRightPanelWidth(1440, 1600), 1020);
  assert.equal(clampRightPanelWidth(1440, 1600, 244), 776);
  assert.equal(clampRightPanelWidth(1440, 180), 360);
  assert.equal(clampRightPanelWidth(1000, 999), 600);
  assert.equal(clampRightPanelWidth(840, 999, 0), 504);
  assert.equal(clampRightPanelWidth(640, 999), 384);

  const app = read("../src/App.tsx");
  assert.match(app, /RIGHT_PANEL_WIDTH_KEY = "creaone:right-panel-width"/);
  assert.match(app, /className="u101-sep right-panel-resizer"/);
  assert.match(app, /role="separator"/);
  assert.match(app, /onPointerDown=\{handlePanelResizeStart\}/);
  assert.match(app, /onDoubleClick=\{resetPanelWidth\}/);
  assert.match(app, /event\.key === "ArrowLeft"/);
  assert.match(app, /window\.localStorage\.setItem\(RIGHT_PANEL_WIDTH_KEY/);
  assert.match(app, /const activeSidebarWidth = leftCollapsed \? 0 : expandedSidebarWidth\(viewportWidth\)/);
  assert.match(app, /rightPanelWidthBounds\(viewportWidth, activeSidebarWidth\)/);
  assert.match(app, /clampRightPanelWidth\(viewportWidth, rightPanelWidth, activeSidebarWidth\)/);
  assert.match(app, /const updateViewportWidth = \(\) => setViewportWidth\(window\.innerWidth\)/);
  assert.match(app, /rightCollapsed\s*\? \(\{ "--panel-width": "0px" \}/);
  assert.doesNotMatch(app, /setRightPanelWidth\(current => current === null \? null : clampRightPanelWidth/);
  assert.equal(clampRightPanelWidth(980, 1000), 588);
  assert.equal(clampRightPanelWidth(1440, 1000), 1000);
});

test("视频全屏层保留播放位置，支持 Esc、焦点恢复与减弱动效", () => {
  const source = read("../src/components/Deliverable.tsx");
  assert.match(source, /className=\{`ux u061 file-video-preview/);
  assert.match(source, /aria-modal=\{videoExpanded \|\| undefined\}/);
  assert.match(source, /controlsList="nofullscreen"/);
  assert.match(source, /event\.key === "Escape"/);
  assert.match(source, /duration: 520/);
  assert.match(source, /prefers-reduced-motion: reduce/);
  assert.match(source, /videoCloseButtonRef\.current\?\.focus/);
  assert.match(source, /videoExpandButtonRef\.current\?\.focus/);
  assert.match(source, /event\.shiftKey &&[\s\S]*document\.activeElement === videoCloseButtonRef\.current/);
  assert.match(source, /videoRef\.current\?\.focus/);
  assert.match(source, /document\.addEventListener\("focusin", keepFocusInside, true\)/);
  assert.match(source, /ref=\{videoRef\}[\s\S]*tabIndex=\{0\}/);
  assert.doesNotMatch(source, /event\.key === "Tab"[\s\S]{0,80}videoCloseButtonRef\.current\?\.focus/);
});

test("编排缩略导航按世界坐标映射节点，并支持点击、拖动和键盘定位", () => {
  const nodes = [
    { id: "a", x: 0, y: 0 },
    { id: "b", x: 800, y: 400 },
  ];
  const projection = projectWorkflowMinimap(
    nodes,
    { x: 20, y: 30, zoom: 0.8 },
    { width: 1200, height: 760 },
    { a: "done", b: "running" }
  );
  assert.equal(projection.nodes[0].status, "done");
  assert.equal(projection.nodes[1].status, "running");
  assert.ok(projection.viewport.width >= 6);
  assert.ok(projection.viewport.height >= 6);

  const start = minimapPointToWorld(projection, projection.offsetX, projection.offsetY);
  assert.ok(Math.abs(start.x - projection.minX) < 0.01);
  assert.ok(Math.abs(start.y - projection.minY) < 0.01);
  const center = minimapPointToWorld(
    projection,
    projection.width / 2,
    projection.height / 2
  );
  assert.ok(Math.abs(center.x - (projection.minX + projection.worldWidth / 2)) < 0.01);
  assert.ok(Math.abs(center.y - (projection.minY + projection.worldHeight / 2)) < 0.01);
  const worldCenter = workflowViewportWorldCenter(
    { x: -500, y: -200, zoom: 0.8 },
    { width: 1200, height: 800 }
  );
  assert.equal(worldCenter.x, 1375);
  assert.equal(worldCenter.y, 750);
  const rightStep = { x: 600 - (worldCenter.x + 72) * 0.8, y: 400 - worldCenter.y * 0.8 };
  assert.ok(rightStep.x < -500, "right movement must advance the viewport into larger world X");
  assert.equal(rightStep.y, -200, "right movement must not jump vertically");

  const graph = read("../src/components/studio/GraphCanvas.tsx");
  assert.match(graph, /className="u104 studio-minimap"/);
  assert.match(graph, /workflowViewportWorldCenter\(viewport, canvasSize\)/);
  assert.match(graph, /event\.key === "ArrowLeft"/);
  assert.match(graph, /onDoubleClick=\{handleFitView\}/);
  assert.match(graph, /event\.currentTarget\.setPointerCapture/);
});

test("工作台侧栏、视频放大与缩略导航保留 Lucian 许可证和减弱动效", () => {
  const css = read("../src/styles/lucian-uxui.css");
  assert.match(css, /Lucian UX\/UI Prompt #061 · MIT License/);
  assert.match(css, /Lucian UX\/UI Prompt #101 · MIT License/);
  assert.match(css, /Lucian UX\/UI Prompt #104 · MIT License/);
  assert.match(css, /\.u061\.file-video-preview\.is-expanded/);
  assert.match(css, /\.u101-sep\.right-panel-resizer/);
  assert.match(css, /\.u104\.studio-minimap/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
});

test("工作台三列锁定在同一网格行，右栏拖动手柄不会把右栏挤到第二行", () => {
  const css = read("../src/styles/navigation.css");
  assert.match(css, /\.workspace-layout\s*\{[^}]*grid-template-rows:\s*minmax\(0,\s*1fr\)/s);
  assert.match(css, /\.sidebar\s*\{[^}]*grid-row:\s*1/s);
  assert.match(css, /\.main-stage\s*\{[^}]*grid-row:\s*1/s);
  assert.match(css, /\.right-panel\s*\{[^}]*grid-row:\s*1/s);
});
