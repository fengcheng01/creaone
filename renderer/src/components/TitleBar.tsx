/**
 * 自定义桌面端标题栏组件
 * 支持 Mac / Win 窗口控制按钮适配与宿主 IPC 调用、Runtime 在线指示、空间面包屑与主题开关
 */

import React, { useLayoutEffect, useRef, useState } from "react";
import { ChevronRight, Command, GitBranch, MessageSquare, Moon, PanelLeft, PanelRight, Search, Settings2, Sun, Workflow } from "lucide-react";
import { TaskButton, confirmLeaveStudio } from "./TaskCenter";
import brandIcon from "../../../build/icon.png";
import { useWorkbench } from "../stores/workbench";
import { resolveSceneMeta } from "../types/contract";
import { resolveWorkflowApprovalAttention } from "../utils/orchestration";
import { requestLeaveDagStudio } from "../utils/dagStudioNavigation";

export const TitleBar: React.FC<{
  leftCollapsed: boolean;
  onToggleLeft: () => void;
  onOpenCommandPalette?: () => void;
  /** 窄窗抽屉打开时标题栏不可达，避免焦点走到遮罩之后。 */
  inert?: boolean;
}> = ({ leftCollapsed, onToggleLeft, onOpenCommandPalette, inert = false }) => {
  const {
    theme,
    mainView,
    setMainView,
    openOrchestratorStudio,
    dagStudioOpen,
    openDagStudio,
    closeDagStudio,
    hasActiveWorkflow,
    sessionWorkflows,
    pendingApprovals,
    rightCollapsed,
    rightTab,
    runtimeStatus,
    runtimeError,
    runtimeBaseUrl,
    health,
    reconnectRuntime,
    activeWorkspace,
    activeSession,
    sourceTask,
    activeScene,
    scenes,
    diffTimeline,
    osStyle,
    deliveryCard,
    tablePreviews,
    reviewChecklists,
    browserState,
    toggleTheme,
    toggleRightPanel,
    setRightTab,
    openSettings,
    pushToast
  } = useWorkbench();

  const latestWorkflow = sessionWorkflows[0] ?? null;
  const workflowApprovalAttention = resolveWorkflowApprovalAttention(
    latestWorkflow,
    pendingApprovals.length
  );
  const attention = browserState?.handoffRequired ? "browser"
    : workflowApprovalAttention.active ? "orchestration" : null;
  const hasChanges = diffTimeline.totalFiles > 0 || deliveryCard.changedFiles.length > 0;
  const panelLabel = attention === "browser" ? "待接管"
    : attention === "orchestration" ? (workflowApprovalAttention.label || "待审批")
    : hasChanges ? "变更"
    : tablePreviews.length || reviewChecklists.length ? "查看产物" : "工作面板";
  const activeSceneLabel = mainView === "chat" && activeSession
    ? resolveSceneMeta(activeScene, scenes).label
    : null;

  const handlePanelClick = () => {
    if (rightCollapsed && (attention || rightTab !== "files")) {
      if (attention) setRightTab(attention);
      else if (hasChanges) setRightTab("diff");
      else if (reviewChecklists.length || tablePreviews.length) {
        if (!(rightTab === "table" && tablePreviews.length) && !(rightTab === "review" && reviewChecklists.length)) {
          setRightTab(reviewChecklists.length ? "review" : "table");
        }
      }
    }
    toggleRightPanel();
  };

  // 开发态手动调试 Runtime 连接弹窗
  const [connDialogOpen, setConnDialogOpen] = useState(false);
  const [devUrl, setDevUrl] = useState("http://127.0.0.1:47123");
  const [devToken, setDevToken] = useState("");
  const viewSwitcherRef = useRef<HTMLElement>(null);
  const [indicator, setIndicator] = useState<{ left: number; width: number; ready: boolean }>({
    left: 2,
    width: 30,
    ready: false,
  });
  // 严格匹配顶栏三个导航项；进入「任务中心」或「我的 Bot」等非导航视图时返回 null 以隐藏滑动高亮。
  const activeViewKey: "chat" | "orchestrator" | "dag" | null =
    mainView === "chat"
      ? "chat"
      : mainView === "studio"
        ? (dagStudioOpen ? "dag" : "orchestrator")
        : null;

  // 顶栏连续滑动高亮：仅在对应视图切换或容器尺寸变化时测量一次，空闲零定时器与零 rAF。
  useLayoutEffect(() => {
    const nav = viewSwitcherRef.current;
    if (!nav || activeViewKey === null) return;
    const measure = (markReady: boolean) => {
      const activeBtn = nav.querySelector<HTMLButtonElement>(`[data-view="${activeViewKey}"]`);
      if (!activeBtn) return;
      const nextLeft = activeBtn.offsetLeft;
      const nextWidth = activeBtn.offsetWidth;
      if (nextWidth <= 0) return;
      setIndicator((prev) => ({
        left: nextLeft,
        width: nextWidth,
        ready: markReady ? true : prev.ready,
      }));
    };
    measure(indicator.ready);
    if (!indicator.ready) {
      const raf = requestAnimationFrame(() => measure(true));
      return () => cancelAnimationFrame(raf);
    }
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => measure(true)) : null;
    ro?.observe(nav);
    return () => ro?.disconnect();
  }, [activeViewKey, indicator.ready]);

  /** 调用 Electron 窗口控制接口，非桌面壳环境给出提示 */
  const handleWindowAction = async (action: "minimize" | "maximize" | "close-to-tray") => {
    if (window.creaoneHost?.windowControl) {
      try {
        await window.creaoneHost.windowControl(action);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "窗口控制失败";
        pushToast(msg, "error");
      }
      return;
    }
    if (action === "close-to-tray") {
      pushToast("当前处于浏览器预览模式；Electron 桌面端下将最小化到系统托盘保活");
    } else if (action === "minimize") {
      pushToast("当前处于浏览器预览模式；桌面端下将最小化窗口");
    } else {
      pushToast("当前处于浏览器预览模式；桌面端下将切换最大化状态");
    }
  };

  const statusText =
    runtimeStatus === "online"
      ? `v${health?.version ?? "0.1.0"}`
      : runtimeStatus === "connecting"
        ? "连接中"
        : "离线";

  const handleOpenConnModal = () => {
    setDevUrl(runtimeBaseUrl ? runtimeBaseUrl.replace(/\/api\/v1$/, "") : "http://127.0.0.1:47123");
    setConnDialogOpen(true);
  };

  const handleApplyDevConn = async (e: React.FormEvent) => {
    e.preventDefault();
    setConnDialogOpen(false);
    await reconnectRuntime({ baseUrl: devUrl.trim(), token: devToken.trim() });
  };

  const selectMainView = (view: "chat" | "orchestrator" | "dag") => {
    if (view === "chat") {
      const leaveToChat = () => {
        void confirmLeaveStudio().then((ok) => {
          if (ok) {
            closeDagStudio();
            setMainView("chat");
          }
        });
      };
      if (!dagStudioOpen || !requestLeaveDagStudio(leaveToChat)) {
        leaveToChat();
      }
      return;
    }
    if (view === "orchestrator") {
      if (dagStudioOpen) {
        if (!requestLeaveDagStudio(() => openOrchestratorStudio())) {
          closeDagStudio();
          openOrchestratorStudio();
        }
        return;
      }
      openOrchestratorStudio();
      return;
    }
    if (mainView === "studio" && dagStudioOpen) return;
    openDagStudio();
  };

  /** 支持使用左右方向键与 Home/End 在顶栏主视图标签间切换（保留 Tab 顺序焦点）。 */
  const handleViewTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    const previousKey = event.key === "ArrowLeft" || event.key === "Left";
    const nextKey = event.key === "ArrowRight" || event.key === "Right";
    if (!previousKey && !nextKey && event.key !== "Home" && event.key !== "End") return;
    const tabs = Array.from(
      event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)') ?? []
    );
    const current = tabs.indexOf(event.currentTarget);
    if (current < 0 || tabs.length === 0) return;
    event.preventDefault();
    const nextIndex = event.key === "Home"
      ? 0
      : event.key === "End"
        ? tabs.length - 1
        : (current + (nextKey ? 1 : -1) + tabs.length) % tabs.length;
    const nextTab = tabs[nextIndex];
    nextTab.focus();
    const targetView = nextTab.dataset.view;
    if (targetView === "chat" || targetView === "orchestrator" || targetView === "dag") {
      selectMainView(targetView);
    }
  };

  return (
    <>
      <header className="titlebar" inert={inert}>
        {/* 左侧：Mac 红黄绿灯 + 品牌标识 + 极简 Runtime 状态灯 */}
        <div className="tb-left">
          <div className="mac-lights" title="macOS 窗口控件">
            <button
              type="button"
              className="mac-dot close"
              aria-label="关闭到托盘"
              onClick={() => void handleWindowAction("close-to-tray")}
            />
            <button
              type="button"
              className="mac-dot min"
              aria-label="最小化窗口"
              onClick={() => void handleWindowAction("minimize")}
            />
            <button
              type="button"
              className="mac-dot max"
              aria-label="最大化或还原窗口"
              onClick={() => void handleWindowAction("maximize")}
            />
          </div>

          <div className="brand-mark">
            <img width="21" height="21" src={brandIcon} alt="" />
            CreaOne
          </div>

          <button
            type="button"
            className="pill-badge runtime-pill"
            aria-label={`本地服务 ${statusText}，配置连接`}
            data-tooltip={runtimeError ? `Runtime 异常：${runtimeError}（点击配置）` : `本地 Runtime 运行中 · ${statusText}（点击查看连接）`}
            onClick={handleOpenConnModal}
          >
            <span
              className={`status-dot ${
                runtimeStatus === "offline"
                  ? "offline"
                  : runtimeStatus === "connecting"
                    ? "connecting"
                    : ""
              }`}
            />
            {runtimeStatus !== "online" && <span>{statusText}</span>}
          </button>

          {mainView === "chat" && (
            <button className="icon-btn sidebar-toggle" onClick={onToggleLeft}
              data-tooltip={leftCollapsed ? "展开侧栏" : "收起侧栏"} aria-label={leftCollapsed ? "展开侧栏" : "收起侧栏"} aria-expanded={!leftCollapsed}>
              <PanelLeft size={17} />
            </button>
          )}
          {(mainView === "studio" || leftCollapsed) && <TaskButton compact />}
        </div>

        <div className="tb-center">
          <div className="breadcrumb" title={activeWorkspace?.rootPath ?? activeWorkspace?.name}>
            <span>{activeWorkspace?.name ?? "未选择空间"}</span>
            <ChevronRight size={13} />
            <strong>{activeSession?.title ?? "新对话"}</strong>
            {activeSceneLabel && <span className="breadcrumb-scene-chip">{activeSceneLabel}</span>}
          </div>
        </div>

        <div className="tb-right">
          {onOpenCommandPalette && (
            <button
              type="button"
              className="icon-btn titlebar-cmdk"
              aria-label="命令中枢"
              data-tooltip={`命令中枢 (${osStyle === "mac" ? "⌘⇧P" : "Ctrl+Shift+P"})`}
              onClick={onOpenCommandPalette}
            >
              <Command size={16} />
            </button>
          )}
          {mainView === "chat" && activeSession && !sourceTask && (
            <button type="button" className="icon-btn titlebar-find" aria-label="会话内查找" data-tooltip="会话内查找"
              onClick={() => document.querySelector<HTMLButtonElement>(".main-stage .message-find")?.click()}>
              <Search size={16} />
            </button>
          )}
          <nav ref={viewSwitcherRef} className="titlebar-view-switcher has-indicator" role="tablist" aria-label="主工作区视图">
            <span
              className={`titlebar-view-indicator${indicator.ready ? " is-ready" : ""}${activeViewKey === null ? " is-hidden" : ""}`}
              data-visible={activeViewKey !== null ? "true" : "false"}
              aria-hidden="true"
              style={{
                "--indicator-x": `${indicator.left}px`,
                "--indicator-w": `${indicator.width}px`,
              } as React.CSSProperties}
            />
            <button
              type="button"
              role="tab"
              data-view="chat"
              aria-selected={mainView === "chat"} tabIndex={mainView === "chat" ? 0 : -1}
              aria-label="对话"
              data-tooltip="对话"
              className={`titlebar-view-tab ${mainView === "chat" ? "active" : ""}`}
              onClick={() => selectMainView("chat")}
              onKeyDown={handleViewTabKeyDown}
            >
              <MessageSquare size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              role="tab"
              data-view="orchestrator"
              aria-selected={mainView === "studio" && !dagStudioOpen} tabIndex={mainView === "studio" && !dagStudioOpen ? 0 : -1}
              aria-label="编排"
              data-tooltip={
                hasActiveWorkflow
                  ? latestWorkflow?.status === "awaiting_approval"
                    ? "编排 · 待审批"
                    : "编排 · 运行中"
                  : "编排"
              }
              className={`titlebar-view-tab ${mainView === "studio" && !dagStudioOpen ? "active" : ""}`}
              onClick={() => selectMainView("orchestrator")}
              onKeyDown={handleViewTabKeyDown}
            >
              {hasActiveWorkflow && (
                <span
                  className={`studio-live-dot ${
                    latestWorkflow?.status === "awaiting_approval" ? "waiting" : "running"
                  }`}
                />
              )}
              <Workflow size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              role="tab"
              data-view="dag"
              aria-selected={mainView === "studio" && dagStudioOpen} tabIndex={mainView === "studio" && dagStudioOpen ? 0 : -1}
              aria-label="自由流程"
              data-tooltip="自由流程：配置角色、连线、触发方式并查看运行"
              className={`titlebar-view-tab ${mainView === "studio" && dagStudioOpen ? "active" : ""}`}
              onClick={() => selectMainView("dag")}
              onKeyDown={handleViewTabKeyDown}
            >
              <GitBranch size={16} aria-hidden="true" />
            </button>
          </nav>
          {mainView === "chat" && (
            <button
              type="button"
              className="icon-btn panel-switch"
              onClick={handlePanelClick}
              data-tooltip={
                rightCollapsed
                  ? `${panelLabel}${!attention && diffTimeline.totalFiles > 0 ? ` · ${diffTimeline.totalFiles} 处变更` : ""}`
                  : "收起工作面板"
              }
              aria-label="切换工作面板"
              aria-expanded={!rightCollapsed}
            >
              <PanelRight size={17} />
              {rightCollapsed && attention && (
                <span className="panel-switch-dot" aria-hidden="true" />
              )}
              {rightCollapsed && !attention && diffTimeline.totalFiles > 0 && (
                <span className="panel-switch-badge" title="会话变更记录">{diffTimeline.totalFiles}</span>
              )}
            </button>
          )}
          <button className="icon-btn" onClick={toggleTheme} data-tooltip="切换主题" aria-label="切换主题">
            {theme === "light" ? <Moon size={16} /> : <Sun size={16} />}
          </button>
          {(leftCollapsed || mainView === "studio") && (
            <button className="icon-btn" data-tooltip="设置" aria-label="设置" onClick={() => openSettings("models")}>
              <Settings2 size={17} />
            </button>
          )}

          <div className="win-controls" title="Windows 窗口控件（关闭将最小化至系统托盘）">
            <button
              type="button"
              className="win-btn min"
              aria-label="最小化"
              onClick={() => void handleWindowAction("minimize")}
            />
            <button
              type="button"
              className="win-btn max"
              aria-label="最大化"
              onClick={() => void handleWindowAction("maximize")}
            />
            <button
              type="button"
              className="win-btn close"
              aria-label="最小化到托盘"
              onClick={() => void handleWindowAction("close-to-tray")}
            />
          </div>
        </div>
      </header>

      {/* 本地 Runtime 连接配置弹窗（支持纯浏览器开发调试或手动重连） */}
      {connDialogOpen && (
        <div className="modal-backdrop" onClick={() => setConnDialogOpen(false)}>
          <form
            className="dialog-card"
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleApplyDevConn}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong>本地 Runtime 连接配置</strong>
              <button type="button" className="icon-btn" aria-label="关闭" title="关闭" onClick={() => setConnDialogOpen(false)}>
                ✕
              </button>
            </div>
            {runtimeError && <div className="error-banner">{runtimeError}</div>}
            <div className="form-grid">
              <label className="form-field">
                <span className="form-label">Runtime 地址</span>
                <input
                  className="form-input"
                  value={devUrl}
                  onChange={(e) => setDevUrl(e.target.value)}
                  placeholder="http://127.0.0.1:47123"
                  required
                />
              </label>
              <label className="form-field">
                <span className="form-label">Bearer Token（Electron 宿主会自动注入）</span>
                <input
                  className="form-input"
                  type="password"
                  value={devToken}
                  onChange={(e) => setDevToken(e.target.value)}
                  placeholder="开发态若启用 Token 鉴权请填写"
                />
              </label>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="btn btn-subtle" onClick={() => setConnDialogOpen(false)}>
                取消
              </button>
              <button type="submit" className="btn btn-accent">
                连接并刷新数据
              </button>
            </div>
          </form>
        </div>
      )}
    </>
  );
};
