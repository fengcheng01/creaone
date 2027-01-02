import { needsPanelDrawer } from "./utils/sessionOverview";
import { resolveEscapeLayer, restoreFocusAfterRender } from "./utils/keyboardLayers";
import { resolveFirstVisitPanelWidth } from "./utils/sessionWorkspaceState";
/**
 * CreaOne 桌面端主应用根组件
 * 组装自定义标题栏、三栏工作台、设置弹窗与全局 Toast 容器
 */

import React, { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { WorkbenchProvider, useWorkbench } from "./stores/workbench";
import { TitleBar } from "./components/TitleBar";
import { CommandPalette } from "./components/CommandPalette";
import { TaskCenter, TaskCenterMainView } from "./components/TaskCenter";
import { PersonalAssistantPage } from "./components/PersonalAssistantPage";
import { StorageReminderWatcher } from "./components/VersionTools";
import { Sidebar } from "./components/Sidebar";
import { DeliverableProvider } from "./components/Deliverable";
import { ChatStage } from "./components/ChatStage";
import { ToastContainer } from "./components/ToastContainer";
import { AppDialogHost } from "./components/AppDialogHost";
import { ErrorBoundary } from "./components/ErrorBoundary";
import {
  clampRightPanelWidth,
  defaultRightPanelWidth,
  expandedSidebarWidth,
  rightPanelWidthBounds,
} from "./utils/panelLayout";
import { shortcutMatchesEvent } from "../../common/shortcuts.ts";

const SettingsModal = lazy(() => import("./components/SettingsModal").then((m) => ({ default: m.SettingsModal })));
const OrchestratorStudio = lazy(() => import("./components/studio/OrchestratorStudio").then((m) => ({ default: m.OrchestratorStudio })));
const RightPanel = lazy(() => import("./components/RightPanel").then((m) => ({ default: m.RightPanel })));

const RIGHT_PANEL_WIDTH_KEY = "creaone:right-panel-width";

function readStoredRightPanelWidth(sessionId?: string): number | null {
  try {
    const key = sessionId ? RIGHT_PANEL_WIDTH_KEY + ":" + encodeURIComponent(sessionId) : RIGHT_PANEL_WIDTH_KEY;
    const stored = Number(window.localStorage.getItem(key));
    return Number.isFinite(stored) && stored > 0 ? stored : null;
  } catch {
    return null;
  }
}

const WorkbenchShell: React.FC = () => {
  const {
    settingsOpen,
    rightCollapsed,
    mainView,
    toggleRightPanel,
    createSession,
    runtimeStatus,
    appShortcuts,
    osStyle,
    activeSession
  } = useWorkbench();
  // 首次展开后保留面板，避免折叠时丢失表格筛选和未提交的编辑。
  const [panelOpened, setPanelOpened] = useState(!rightCollapsed);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  useEffect(() => {
    if (!rightCollapsed) setPanelOpened(true);
  }, [rightCollapsed]);
  const [hidden, setHidden] = useState(false);
  const [narrow, setNarrow] = useState(() => window.matchMedia("(max-width: 1120px)").matches);
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [rightPanelWidth, setRightPanelWidth] = useState<number | null>(() => readStoredRightPanelWidth(activeSession?.id));
  const widthSessionRef = useRef(activeSession?.id);
  const panelResizeRef = useRef<{ pointerId: number; startX: number; width: number } | null>(null);
  const leftCollapsed = hidden || (narrow && !rightCollapsed);
  const panelOverlay = needsPanelDrawer(viewportWidth) && !rightCollapsed && mainView === "chat";
  const activeSidebarWidth = leftCollapsed ? 0 : expandedSidebarWidth(viewportWidth);
  const panelWidthBounds = rightPanelWidthBounds(viewportWidth, activeSidebarWidth);
  const currentPanelWidth = rightPanelWidth === null
    ? null
    : clampRightPanelWidth(viewportWidth, rightPanelWidth, activeSidebarWidth);

  useEffect(() => {
    const media = window.matchMedia("(max-width: 1120px)");
    const resize = () => setNarrow(media.matches);
    media.addEventListener("change", resize);
    return () => media.removeEventListener("change", resize);
  }, []);

  useLayoutEffect(() => {
    const sessionId = activeSession?.id;
    widthSessionRef.current = sessionId;
    // 首次访问用默认宽度（null），不继承上个会话宽度。
    setRightPanelWidth(resolveFirstVisitPanelWidth(
      sessionId ? readStoredRightPanelWidth(sessionId) : null,
    ));
  }, [activeSession?.id]);

  useEffect(() => {
    const updateViewportWidth = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", updateViewportWidth);
    return () => window.removeEventListener("resize", updateViewportWidth);
  }, []);

  const setPanelWidth = (requested: number) => {
    const width = clampRightPanelWidth(viewportWidth, requested, activeSidebarWidth);
    setRightPanelWidth(width);
    // 只在用户实际拖动/键盘调整时落盘到当前会话，切会话本身不写宽度键。
    try {
      window.localStorage.setItem(RIGHT_PANEL_WIDTH_KEY, String(width));
      if (widthSessionRef.current === activeSession?.id && activeSession?.id) {
        window.localStorage.setItem(
          RIGHT_PANEL_WIDTH_KEY + ":" + encodeURIComponent(activeSession.id),
          String(width),
        );
      }
    } catch {
      // 存储不可用时仍允许本次调整宽度。
    }
  };

  const resetPanelWidth = () => {
    setRightPanelWidth(null);
    try {
      window.localStorage.removeItem(RIGHT_PANEL_WIDTH_KEY);
      if (activeSession?.id) {
        window.localStorage.removeItem(RIGHT_PANEL_WIDTH_KEY + ":" + encodeURIComponent(activeSession.id));
      }
    } catch {
      // 忽略存储不可用。
    }
  };

  const handlePanelResizeStart = (event: React.PointerEvent<HTMLButtonElement>) => {
    const panel = document.getElementById("right-work-panel");
    const width = currentPanelWidth ??
      panel?.getBoundingClientRect().width ??
      defaultRightPanelWidth(viewportWidth);
    panelResizeRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      width,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handlePanelResizeMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const resize = panelResizeRef.current;
    if (!resize || resize.pointerId !== event.pointerId) return;
    setPanelWidth(resize.width + resize.startX - event.clientX);
  };

  const handlePanelResizeEnd = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (panelResizeRef.current?.pointerId !== event.pointerId) return;
    panelResizeRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handlePanelResizeKey = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    const { min, max } = panelWidthBounds;
    const current = currentPanelWidth ?? defaultRightPanelWidth(viewportWidth);
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setPanelWidth(current + 32);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      setPanelWidth(current - 32);
    } else if (event.key === "Home") {
      event.preventDefault();
      setPanelWidth(min);
    } else if (event.key === "End") {
      event.preventDefault();
      setPanelWidth(max);
    } else if (event.key === "Escape") {
      event.preventDefault();
      resetPanelWidth();
    }
  };

  const showSidebar = () => {
    if (narrow && !rightCollapsed) toggleRightPanel();
    setHidden(false);
  };

  // 全局命令中枢快捷键（⌘⇧P / Ctrl+Shift+P）：跨视图可用，不与会话搜索 ⌘K 冲突。
  useEffect(() => {
    const onGlobalCommandKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.repeat || event.defaultPrevented) return;
      if (!shortcutMatchesEvent("CommandOrControl+Shift+P", event, osStyle)) return;
      const otherDialog = document.querySelector("dialog[open]:not(.cmdk-dialog), .modal-backdrop, .doc-viewer-overlay, .attachment-lightbox");
      if (otherDialog) return;
      event.preventDefault();
      setCommandPaletteOpen((prev) => !prev);
    };
    window.addEventListener("keydown", onGlobalCommandKey);
    return () => window.removeEventListener("keydown", onGlobalCommandKey);
  }, [osStyle]);

  useEffect(() => {
    if (mainView !== "chat") return;
    const shortcut = (event: KeyboardEvent) => {
      if (event.isComposing || event.repeat || event.defaultPrevented) return;
      // Esc 分层：弹窗/菜单层由各自处理器关闭（菜单处理器 stopPropagation），
      // 这里只在抽屉是最上层时关闭抽屉，绝不吞掉菜单层的 Esc。
      if (event.key === "Escape") {
        const layer = resolveEscapeLayer({
          dialogOpen: Boolean(document.querySelector(
            "dialog[open], .modal-backdrop, .doc-viewer-overlay, .attachment-lightbox")),
          menuOpen: Boolean(document.querySelector('[role="listbox"], [role="menu"]')),
          drawerOpen: panelOverlay,
        });
        if (layer === "drawer") {
          event.preventDefault();
          toggleRightPanel();
          // 触发器尚在 inert 标题栏中：等解除 inert 后再恢复焦点。
          restoreFocusAfterRender(() =>
            document.querySelector<HTMLButtonElement>(".panel-switch"));
        }
        return;
      }
      if (document.querySelector("dialog[open], .modal-backdrop, .doc-viewer-overlay, .attachment-lightbox")) return;
      if (shortcutMatchesEvent(appShortcuts.searchSessions, event, osStyle)) {
        event.preventDefault();
        showSidebar();
        requestAnimationFrame(() => {
          const search = document.querySelector<HTMLInputElement>("#session-search");
          search?.focus();
          search?.select();
        });
      } else if (shortcutMatchesEvent(appShortcuts.findMessages, event, osStyle) && !settingsOpen) {
        event.preventDefault();
        if (panelOverlay) toggleRightPanel();
        const finder = document.querySelector<HTMLButtonElement>(".main-stage .message-find");
        finder?.click();
      } else if (shortcutMatchesEvent(appShortcuts.newSession, event, osStyle)) {
        event.preventDefault();
        if (runtimeStatus === "online") {
          if (panelOverlay) toggleRightPanel();
          void createSession().then((session) => {
            if (session) document.querySelector<HTMLTextAreaElement>(".composer-input")?.focus();
          });
        }
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [
    mainView,
    createSession,
    runtimeStatus,
    narrow,
    panelOverlay,
    rightCollapsed,
    toggleRightPanel,
    settingsOpen,
    appShortcuts,
    osStyle
  ]);

  return (
    <div className="app-shell">
      <TitleBar leftCollapsed={leftCollapsed} inert={panelOverlay}
        onToggleLeft={() => leftCollapsed ? showSidebar() : setHidden(true)}
        onOpenCommandPalette={() => setCommandPaletteOpen(true)} />
      <StorageReminderWatcher />
      {mainView === "studio" ? (
        <ErrorBoundary scope="编排画布">
          <Suspense fallback={<div className="empty-stage">正在加载编排画布…</div>}>
            <OrchestratorStudio />
          </Suspense>
        </ErrorBoundary>
      ) : (
        <div
          className={`workspace-layout ${mainView !== "chat" ? "full-main-view" : ""} ${rightCollapsed ? "right-collapsed" : ""} ${leftCollapsed ? "left-collapsed" : ""}`}
          style={rightCollapsed
            ? ({ "--panel-width": "0px" } as React.CSSProperties)
            : mainView !== "chat"
              ? ({ "--panel-width": "0px" } as React.CSSProperties)
              : currentPanelWidth === null
                ? undefined
                : ({ "--panel-width": `${currentPanelWidth}px` } as React.CSSProperties)}
        >
          {/* 抽屉打开时标题栏/侧栏/对话区一并 inert，Tab 只在抽屉内循环 */}
          <div inert={panelOverlay} style={{ display: "contents" }}>
            <ErrorBoundary scope="会话侧栏"><Sidebar /></ErrorBoundary>
          </div>
          {mainView === "tasks" ? (
            <ErrorBoundary scope="任务中心">
              <div key="view-tasks" data-view-transition="" style={{ flex: 1, minWidth: 0, minHeight: 0, display: "flex", flexDirection: "column" }}>
                <TaskCenterMainView />
              </div>
            </ErrorBoundary>
          ) : mainView === "assistant" ? (
            <ErrorBoundary scope="个人助手">
              <div key="view-assistant" data-view-transition="" style={{ flex: 1, minWidth: 0, minHeight: 0, display: "flex", flexDirection: "column" }}>
                <PersonalAssistantPage />
              </div>
            </ErrorBoundary>
          ) : <DeliverableProvider>
            <ErrorBoundary scope="对话">
              <ChatStage covered={panelOverlay} />
            </ErrorBoundary>
            {(panelOpened || !rightCollapsed) && <>
              {panelOverlay && <button type="button" className="panel-scrim" tabIndex={-1}
                aria-label="返回对话" onClick={() => {
                  toggleRightPanel();
                  restoreFocusAfterRender(() =>
                    document.querySelector<HTMLButtonElement>(".panel-switch"));
                }} />}
              {!rightCollapsed && !panelOverlay && <button
                type="button"
                className="u101-sep right-panel-resizer"
                role="separator"
                aria-label="调整右侧面板宽度"
                aria-controls="right-work-panel"
                aria-orientation="vertical"
                aria-valuemin={panelWidthBounds.min}
                aria-valuemax={panelWidthBounds.max}
                aria-valuenow={currentPanelWidth ?? defaultRightPanelWidth(viewportWidth)}
                title="拖动调整右侧面板宽度，双击恢复默认，方向键微调"
                onPointerDown={handlePanelResizeStart}
                onPointerMove={handlePanelResizeMove}
                onPointerUp={handlePanelResizeEnd}
                onPointerCancel={handlePanelResizeEnd}
                onLostPointerCapture={() => { panelResizeRef.current = null; }}
                onDoubleClick={resetPanelWidth}
                onKeyDown={handlePanelResizeKey}
              ><span aria-hidden="true">⋮</span></button>}
              <ErrorBoundary scope="右侧面板"><Suspense fallback={null}><RightPanel overlay={panelOverlay} /></Suspense></ErrorBoundary>
            </>}
          </DeliverableProvider>}
        </div>
      )}
      {settingsOpen && <ErrorBoundary scope="设置"><Suspense fallback={null}><SettingsModal /></Suspense></ErrorBoundary>}
      <CommandPalette open={commandPaletteOpen} onClose={() => setCommandPaletteOpen(false)} />
      <ToastContainer />
      <AppDialogHost />
    </div>
  );
};

export const App: React.FC = () => {
  return (
    <WorkbenchProvider>
      <TaskCenter><WorkbenchShell /></TaskCenter>
    </WorkbenchProvider>
  );
};

export default App;
