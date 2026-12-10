/**
 * 自定义桌面端标题栏组件
 * 支持 Mac / Win 窗口控制按钮适配与宿主 IPC 调用、Runtime 在线指示、空间面包屑与主题开关
 */

import React, { useState } from "react";
import { useWorkbench } from "../stores/workbench";

export const TitleBar: React.FC = () => {
  const {
    theme,
    mainView,
    setMainView,
    hasActiveWorkflow,
    sessionWorkflows,
    rightCollapsed,
    runtimeStatus,
    runtimeError,
    runtimeBaseUrl,
    health,
    reconnectRuntime,
    activeWorkspace,
    desktopConfig,
    toggleTheme,
    toggleRightPanel,
    openSettings,
    pushToast
  } = useWorkbench();

  const latestWorkflow = sessionWorkflows[0] ?? null;

  // 开发态手动调试 Runtime 连接弹窗
  const [connDialogOpen, setConnDialogOpen] = useState(false);
  const [devUrl, setDevUrl] = useState("http://127.0.0.1:47123");
  const [devToken, setDevToken] = useState("");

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

  return (
    <>
      <header className="titlebar">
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
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <rect x="2.5" y="2.5" width="19" height="19" rx="5.5" stroke="currentColor" strokeWidth="1.8" />
              <circle cx="8.5" cy="9" r="2" fill="var(--accent)" />
              <circle cx="15.5" cy="9" r="2" fill="currentColor" />
              <circle cx="12" cy="15.5" r="2" fill="currentColor" />
              <path
                d="M10.2 9h3.6M9.5 10.6l1.7 3.2M14.5 10.6l-1.7 3.2"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
              />
            </svg>
            <span>CreaOne</span>
          </div>

          <button
            type="button"
            className="pill-badge runtime-pill"
            title={runtimeError ? `Runtime 异常：${runtimeError}（点击配置）` : `本地 Runtime 运行中 · ${statusText}（点击查看连接）`}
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
            <span>{statusText}</span>
          </button>

          {/* 主视图切换胶囊：对话工作台 ↔ 编排指挥台 */}
          <nav className="titlebar-view-switcher" role="tablist" aria-label="主工作区视图">
            <button
              type="button"
              role="tab"
              aria-selected={mainView === "chat"}
              className={`titlebar-view-tab ${mainView === "chat" ? "active" : ""}`}
              onClick={() => setMainView("chat")}
            >
              💬 对话工作台
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mainView === "studio"}
              className={`titlebar-view-tab ${mainView === "studio" ? "active" : ""}`}
              onClick={() => setMainView("studio")}
            >
              {hasActiveWorkflow && (
                <span
                  className={`studio-live-dot ${
                    latestWorkflow?.status === "awaiting_approval" ? "waiting" : "running"
                  }`}
                />
              )}
              🧭 编排指挥台
            </button>
          </nav>
        </div>

        {/* 中间：精简工作空间面包屑 */}
        <div className="tb-center">
          <div
            className="breadcrumb"
            title={desktopConfig?.globalShortcut ? `全局快捷呼出: ${desktopConfig.globalShortcut}` : "全局快捷呼出已关闭，可在设置中开启"}
          >
            <span className="crumb-kind">{activeWorkspace?.kind === "personal" ? "个人" : "项目"}</span>
            <span>/</span>
            <strong>{activeWorkspace?.name ?? "未选择空间"}</strong>
          </div>
        </div>

        {/* 右侧：紧凑功能按钮 + Win 窗口控件 */}
        <div className="tb-right">
          <button
            type="button"
            className="icon-btn compact"
            onClick={toggleTheme}
            title={theme === "light" ? "切换为深邃石墨暗色主题" : "切换为暖瓷浅色主题"}
            aria-label="切换主题"
          >
            {theme === "light" ? "☀" : "☾"}
          </button>

          {mainView === "chat" && (
            <button
              type="button"
              className="icon-btn compact"
              onClick={toggleRightPanel}
              title={rightCollapsed ? "展开右侧上下文面板" : "收起右侧上下文面板"}
              aria-label="切换右侧面板"
            >
              {rightCollapsed ? "◧" : "◨"}
            </button>
          )}

          <button type="button" className="icon-btn primary" onClick={() => openSettings("plugins")}>
            ⚙ 设置
          </button>

          <div className="win-controls" title="Windows 窗口控件（关闭将最小化至系统托盘）">
            <button
              type="button"
              className="win-btn"
              aria-label="最小化"
              onClick={() => void handleWindowAction("minimize")}
            >
              ─
            </button>
            <button
              type="button"
              className="win-btn"
              aria-label="最大化"
              onClick={() => void handleWindowAction("maximize")}
            >
              □
            </button>
            <button
              type="button"
              className="win-btn close"
              aria-label="最小化到托盘"
              onClick={() => void handleWindowAction("close-to-tray")}
            >
              ✕
            </button>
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
              <button type="button" className="icon-btn" onClick={() => setConnDialogOpen(false)}>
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
