import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  SESSION_GROUP_PREVIEW_LIMIT,
  partitionPinnedSessions,
  previewSessionGroup
} from "../src/utils/sessionGroups.ts";
import {
  WORKSPACE_DRAG_MOVE_THRESHOLD,
  WORKSPACE_REORDER_ANIMATION_MS,
  hasWorkspaceDragMoved,
  mergeConfirmedWorkspaceOrder,
  moveWorkspaceByOffset,
  reorderWorkspaceIds,
  workspaceRollbackOrder,
  workspaceDropTarget
} from "../src/utils/workspaceReorder.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const sessions = Array.from({ length: 8 }, (_, index) => ({ id: `s${index + 1}` }));

test("项目会话默认保留最近 5 条，支持展开、收起、搜索与当前会话自动展开", () => {
  assert.equal(SESSION_GROUP_PREVIEW_LIMIT, 5);
  const collapsed = previewSessionGroup(sessions);
  assert.deepEqual(collapsed.visible.map((session) => session.id), ["s1", "s2", "s3", "s4", "s5"]);
  assert.equal(collapsed.canToggle, true);
  assert.equal(collapsed.showAll, false);
  assert.equal(collapsed.overflowCount, 3);
  assert.equal(collapsed.hiddenCount, 3);

  const expanded = previewSessionGroup(sessions, { expanded: true });
  assert.equal(expanded.visible.length, 8);
  assert.equal(expanded.showAll, true);
  assert.equal(expanded.hiddenCount, 0);

  const activeExpanded = previewSessionGroup(sessions, { activeSessionId: "s7" });
  assert.equal(activeExpanded.visible.length, 8);
  assert.equal(activeExpanded.showAll, true);

  const explicitlyCollapsed = previewSessionGroup(sessions, {
    activeSessionId: "s8",
    expanded: false
  });
  assert.deepEqual(
    explicitlyCollapsed.visible.map((session) => session.id),
    ["s1", "s2", "s3", "s4", "s8"]
  );
  assert.equal(explicitlyCollapsed.visible.length, 5);
  assert.equal(explicitlyCollapsed.showAll, false);
  assert.equal(explicitlyCollapsed.hiddenCount, 3);

  const activeAlreadyVisible = previewSessionGroup(sessions, {
    activeSessionId: "s3",
    expanded: false
  });
  assert.deepEqual(
    activeAlreadyVisible.visible.map((session) => session.id),
    ["s1", "s2", "s3", "s4", "s5"]
  );

  const singlePreview = previewSessionGroup(sessions, {
    activeSessionId: "s8",
    expanded: false,
    limit: 1
  });
  assert.deepEqual(singlePreview.visible.map((session) => session.id), ["s8"]);

  const missingActive = previewSessionGroup(sessions, {
    activeSessionId: "missing",
    expanded: false
  });
  assert.deepEqual(
    missingActive.visible.map((session) => session.id),
    ["s1", "s2", "s3", "s4", "s5"]
  );

  const searching = previewSessionGroup(sessions, {
    searching: true,
    expanded: false
  });
  assert.equal(searching.visible.length, 8);
  assert.equal(searching.canToggle, false);

  const small = previewSessionGroup(sessions.slice(0, 5));
  assert.equal(small.visible.length, 5);
  assert.equal(small.canToggle, false);
});

test("项目拖拽排序纯逻辑处理前后插入、边界与键盘移动", () => {
  const ids = ["a", "b", "c", "d"];
  assert.deepEqual(reorderWorkspaceIds(ids, "a", "c", "after"), ["b", "c", "a", "d"]);
  assert.deepEqual(reorderWorkspaceIds(ids, "d", "a", "before"), ["d", "a", "b", "c"]);
  assert.deepEqual(reorderWorkspaceIds(ids, "b", "b", "before"), ids);
  assert.deepEqual(moveWorkspaceByOffset(ids, "c", -1), ["a", "c", "b", "d"]);
  assert.deepEqual(moveWorkspaceByOffset(ids, "a", -1), ids);
  assert.deepEqual(moveWorkspaceByOffset(ids, "d", 1), ids);

  const rects = [
    { id: "a", top: 0, height: 40 },
    { id: "b", top: 50, height: 40 },
    { id: "c", top: 100, height: 40 },
  ];
  assert.deepEqual(workspaceDropTarget(rects, 10, "a"), { targetId: "b", edge: "before" });
  assert.deepEqual(workspaceDropTarget(rects, 90, "a"), { targetId: "c", edge: "before" });
  assert.deepEqual(workspaceDropTarget(rects, 300, "a"), { targetId: "c", edge: "after" });
  assert.deepEqual(workspaceDropTarget(rects, 10, "b"), { targetId: "a", edge: "before" });
  assert.deepEqual(workspaceDropTarget(rects, 20, "b"), { targetId: "c", edge: "before" });
  assert.equal(workspaceDropTarget([rects[0]], 20, "a"), null);
  assert.equal(hasWorkspaceDragMoved(10, 10, 16, 10), false);
  assert.equal(hasWorkspaceDragMoved(10, 10, 16.1, 10), true);
});

test("连续排序保存失败时始终恢复最后一次服务端确认顺序", () => {
  const confirmed = ["a", "b", "c"].map((id) => ({ id }));
  const firstOptimistic = ["b", "a", "c"].map((id) => ({ id }));
  assert.deepEqual(
    workspaceRollbackOrder(firstOptimistic, confirmed).map((item) => item.id),
    ["a", "b", "c"]
  );

  const secondOptimistic = ["c", "b", "a"].map((id) => ({ id }));
  assert.deepEqual(
    workspaceRollbackOrder(secondOptimistic, confirmed).map((item) => item.id),
    ["a", "b", "c"]
  );
  const firstConfirmed = ["b", "a", "c"].map((id) => ({ id }));
  assert.deepEqual(
    workspaceRollbackOrder(secondOptimistic, firstConfirmed).map((item) => item.id),
    ["b", "a", "c"]
  );
  assert.deepEqual(
    workspaceRollbackOrder([{ id: "a" }, { id: "new" }], confirmed).map((item) => item.id),
    ["a", "new"]
  );
});

test("排序确认与项目增删交错时保留最新成员并合并成功顺序", () => {
  const created = ["d", "a", "b", "c"].map((id) => ({ id }));
  const mergedAfterCreate = mergeConfirmedWorkspaceOrder(
    created,
    ["b", "a", "c"].map((id) => ({ id }))
  );
  assert.deepEqual(
    mergedAfterCreate.map((item) => item.id),
    ["d", "b", "a", "c"]
  );
  assert.deepEqual(
    workspaceRollbackOrder(
      ["a", "d", "c", "b"].map((id) => ({ id })),
      mergedAfterCreate
    ).map((item) => item.id),
    ["d", "b", "a", "c"]
  );

  const deleted = ["d", "a", "b"].map((id) => ({ id }));
  const mergedAfterDelete = mergeConfirmedWorkspaceOrder(
    deleted,
    ["b", "a", "c"].map((id) => ({ id }))
  );
  assert.deepEqual(mergedAfterDelete.map((item) => item.id), ["d", "b", "a"]);
  assert.deepEqual(
    workspaceRollbackOrder(
      ["a", "d", "b"].map((id) => ({ id })),
      mergedAfterDelete
    ).map((item) => item.id),
    ["d", "b", "a"]
  );

  assert.deepEqual(
    mergeConfirmedWorkspaceOrder(
      [{ id: "a", name: "最新名称" }, { id: "b", name: "B" }],
      [{ id: "b", name: "旧 B" }, { id: "a", name: "旧 A" }]
    ),
    [{ id: "b", name: "B" }, { id: "a", name: "最新名称" }]
  );
});

test("侧栏接入会话收缩、即时拖拽、FLIP 让位、键盘排序与可访问反馈", () => {
  const source = read("../src/components/Sidebar.tsx");
  const css = read("../src/styles/navigation.css");
  assert.match(source, /previewSessionGroup\(items/);
  assert.match(source, /展开显示/);
  assert.match(source, /收起显示/);
  assert.match(source, /仅显示 \$\{Math\.min\(items\.length, SESSION_GROUP_PREVIEW_LIMIT\)\}/);
  assert.match(source, /aria-expanded=\{preview\.showAll\}/);
  assert.match(source, /canReorderWorkspaces = bySpace && !query/);
  assert.match(source, /hasWorkspaceDragMoved\(/);
  assert.match(source, /setPointerCapture\(drag\.pointerId\)/);
  assert.match(source, /pointercancel/);
  assert.match(source, /addEventListener\("blur"/);
  assert.match(source, /keyEvent\.key !== "Escape"/);
  assert.match(source, /suppressWorkspaceClickRef\.current/);
  assert.match(source, /event\.key === "ArrowUp"/);
  assert.match(source, /event\.key === "ArrowDown"/);
  assert.match(source, /role="status" aria-live="polite"/);
  assert.match(source, /reorderWorkspaces\(nextIds\)/);
  assert.match(source, /event\.pointerType === "touch" && !dragHandle/);
  assert.match(source, /createPortal\(/);
  assert.match(source, /workspace-drag-overlay/);
  assert.match(source, /workspace-drag-placeholder/);
  assert.match(source, /setWorkspacePreviewOrder\(previewIds\)/);
  assert.match(source, /captureWorkspaceVisualTops/);
  assert.match(source, /element\.animate\(/);
  assert.match(source, /element\.offsetTop/);
  assert.match(source, /WORKSPACE_REORDER_ANIMATION_MS/);
  assert.match(source, /拖动，或用方向键调整顺序/);
  assert.doesNotMatch(source, /长按拖动/);
  assert.equal(WORKSPACE_DRAG_MOVE_THRESHOLD, 6);
  assert.ok(
    WORKSPACE_REORDER_ANIMATION_MS >= 150
    && WORKSPACE_REORDER_ANIMATION_MS <= 200
  );

  assert.match(css, /\.session-group-expand-btn/);
  assert.match(css, /\.sidebar-scroll[\s\S]*position:\s*relative/);
  assert.match(css, /\.session-group\.workspace-drag-placeholder/);
  assert.match(css, /\.workspace-drag-overlay[\s\S]*position:\s*fixed/);
  assert.match(css, /\.workspace-drag-overlay[\s\S]*box-shadow:/);
  assert.match(css, /@keyframes workspace-card-settle/);
  assert.match(css, /\.group-name[\s\S]*touch-action:\s*pan-y/);
  assert.match(css, /\.group-drag-handle[\s\S]*touch-action:\s*none/);
  assert.match(css, /\.sidebar\.is-workspace-dragging[\s\S]*user-select:\s*none/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*workspace-drag-overlay/);
});

test("工作空间重排先乐观更新、串行提交并在连续失败时恢复确认顺序", () => {
  const source = read("../src/stores/workbench.tsx");
  assert.match(source, /workspaceConfirmedOrderRef/);
  assert.match(source, /workspaceConfirmedOrderRef\.current = \[\s*created/);
  assert.match(source, /workspaceConfirmedOrderRef\.current = workspaceConfirmedOrderRef\.current\.filter/);
  assert.match(source, /workspaceReorderChainRef/);
  assert.match(source, /workspaceListRevisionRef/);
  assert.match(source, /prev\.some\(\(item\) => item\.id === created\.id\)/);
  assert.match(source, /workspacesRef\.current = nextWorkspaces/);
  assert.match(source, /apiClient\.reorderWorkspaces\(ids\)/);
  assert.match(
    source,
    /const persisted = await apiClient\.reorderWorkspaces\(ids\);\s*workspaceConfirmedOrderRef\.current = mergeConfirmedWorkspaceOrder/
  );
  assert.match(source, /workspaceConfirmedOrderRef\.current = latest/);
  assert.match(source, /workspaceConfirmedOrderRef\.current = fresh/);
  assert.match(source, /workspaceRollbackOrder\(/);
  assert.match(source, /apiClient\.listWorkspaces\(\)/);
  assert.match(source, /调整工作空间顺序失败/);
});

test("partitionPinnedSessions 按置顶时间倒序拆分置顶会话并保留常规会话顺序", () => {
  const list = [
    { id: "s1", pinned: false, updatedAt: "2026-12-24T10:00:00.000Z" },
    { id: "s2", pinned: true, pinnedAt: "2026-12-24T09:00:00.000Z", updatedAt: "2026-12-24T08:00:00.000Z" },
    { id: "s3", updatedAt: "2026-12-24T07:00:00.000Z" },
    { id: "s4", pinned: true, pinnedAt: "2026-12-24T11:00:00.000Z", updatedAt: "2026-12-24T06:00:00.000Z" },
    { id: "s5", pinned: true, updatedAt: "2026-12-24T10:30:00.000Z" },
  ];
  const result = partitionPinnedSessions(list);
  assert.deepEqual(result.pinned.map((item) => item.id), ["s4", "s5", "s2"]);
  assert.deepEqual(result.unpinned.map((item) => item.id), ["s1", "s3"]);
});

test("侧栏与 Store 正确接入会话置顶分区、乐观切换与失败回滚", () => {
  const sidebar = read("../src/components/Sidebar.tsx");
  const workbench = read("../src/stores/workbench.tsx");
  const css = read("../src/styles/navigation.css");

  assert.match(sidebar, /partitionPinnedSessions\(sessions\)/);
  assert.match(sidebar, /className="pinned-sessions-section"/);
  assert.match(sidebar, /pinned-section-title">置顶</);
  assert.match(sidebar, /tiny-pin-btn/);
  assert.match(sidebar, /PinOff/);
  assert.match(sidebar, /togglePinSession\(id\)/);

  assert.match(workbench, /const togglePinSession = useCallback/);
  assert.match(workbench, /apiClient\.updateSession\(sessionId, \{ pinned: nextPinned \}\)/);
  assert.match(workbench, /pinningSessionIdsRef/);
  assert.match(workbench, /已置顶会话/);
  assert.match(workbench, /已取消置顶/);

  assert.match(css, /\.pinned-sessions-section/);
  assert.match(css, /\.tiny-pin-btn\.is-pinned/);
});

test("侧边栏顶部新增会话按钮在亮暗模式下图标跟随前景色且无旧规则冲突", () => {
  const css = read("../src/styles/navigation.css");
  // 亮色态按钮使用中性深底配浅色图标
  assert.match(css, /\.sidebar-top-row\s+\.new-chat-btn\s*\{[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*background:\s*var\(--text-primary\);[^}]*color:\s*var\(--bg-panel\);/s);
  // 暗色态按钮使用中性灰底配高对比度图标
  assert.match(css, /html\[data-theme="dark"\]\s+\.sidebar-top-row\s+\.new-chat-btn\s*\{[^}]*background:\s*var\(--bg-muted\);[^}]*color:\s*var\(--text-primary\);/s);
  // 图标强制继承按钮前景色
  assert.match(css, /\.sidebar-top-row\s+\.new-chat-btn\s+svg\s*\{\s*color:\s*currentColor;\s*\}/);
  // 禁止残留会覆盖图标颜色或冲掉白天悬停底色的旧规则
  assert.doesNotMatch(css, /^\.new-chat-btn\s+svg\s*\{\s*color:\s*var\(--accent\);\s*\}/m);
  assert.doesNotMatch(css, /^\.new-chat-btn:hover:not\(:disabled\)\s*\{\s*background:\s*var\(--bg-hover\);\s*\}/m);
});
