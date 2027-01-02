import React, { useCallback, useEffect, useRef, useState } from "react";
import { CircleAlert, ExternalLink, MonitorSmartphone, RefreshCw, ShieldCheck } from "lucide-react";
import { apiClient } from "../../api/client";
import type {
  ComputerUseConfigPatchInput, ComputerUseDiagnostics, ComputerUseView, DesktopPermissionKey, UtilityModelCandidate,
  VisionCheckReport,
} from "../../types/contract";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";
import { VisionCheckPanel } from "./VisionCheckPanel";
import {
  COMPUTER_USE_VISION_TOGGLES, buildDesktopPermissionRows, computerUseAppearance,
  computerUseMissingRequiredPermissions, diagnosticsSummary, formatVisionModelOption,
  formatVisionStatusText, macOsUpgradePermissionHint, visionModelLabel,
} from "../../utils/computerUse";

type Busy = "load" | "patch" | "stop" | "clear" | "diagnose" | "ack" | "refresh" | "vision-test" | null;

/**
 * 电脑操作设置卡片：总开关、自动视觉状态、系统权限分组、高级视觉设置与图像授权分组、高级诊断。
 * 移除用户可见的 M1/M2/M3 档位，完整保留 macOS 权限探测、签名提示与高级视觉说明行；
 * 读取窗口与执行动作一律经对话中的工具与审批，设置页只做配置、状态探测与管理。
 */
export const ComputerUseCard: React.FC = () => {
  const [view, setView] = useState<ComputerUseView | null>(null);
  const [candidates, setCandidates] = useState<UtilityModelCandidate[]>([]);
  const [diagnostics, setDiagnostics] = useState<ComputerUseDiagnostics | null>(null);
  const [visionCheckReport, setVisionCheckReport] = useState<VisionCheckReport | null>(null);
  const [busy, setBusy] = useState<Busy>("load");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const [probeChecking, setProbeChecking] = useState(false);
  const [probeFailed, setProbeFailed] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [restartTarget, setRestartTarget] = useState<"helper" | "app" | null>(null);
  const [restartHint, setRestartHint] = useState<string | null>(null);
  const [justEnabled, setJustEnabled] = useState(false);
  const [returnedPane, setReturnedPane] = useState<DesktopPermissionKey | null>(null);
  // 记录用户是否刚从本卡片跳转到某一项系统设置，返回窗口时按需安全重启 helper 重测。
  const pendingSystemReturnRef = useRef<DesktopPermissionKey | null>(null);
  const lastAutoRefreshRef = useRef(0);
  const loadRequestRef = useRef(0);
  const mountedRef = useRef(true);
  const viewRef = useRef<ComputerUseView | null>(null);
  viewRef.current = view;
  const loadErrorRef = useRef<string | null>(null);
  loadErrorRef.current = loadError;
  const loadingRef = useRef(false);
  loadingRef.current = busy === "load";

  const refresh = useCallback(async (isInitialOrRetry = false) => {
    const requestId = ++loadRequestRef.current;
    if (isInitialOrRetry || !viewRef.current) {
      setBusy("load");
      setLoadError(null);
    }
    try {
      const loaded = await apiClient.getComputerUse();
      if (!mountedRef.current || requestId !== loadRequestRef.current) return null;
      setView(loaded);
      setLoadError(null);
      return loaded;
    } catch (error) {
      if (!mountedRef.current || requestId !== loadRequestRef.current) return null;
      const message = error instanceof Error && error.message ? error.message : "读取电脑操作设置失败";
      if (!viewRef.current) {
        setLoadError(message);
      } else {
        setActionError(message);
      }
      return null;
    } finally {
      if (mountedRef.current && requestId === loadRequestRef.current) {
        setBusy(current => current === "load" ? null : current);
      }
    }
  }, []);

  const refreshPermissions = useCallback(async (restartHelper = false, silent = false) => {
    if (!silent) {
      setBusy("refresh");
      setActionError("");
    }
    setProbeChecking(true);
    try {
      const result = await apiClient.refreshComputerUsePermissions({ restartHelper });
      setView(result.view);
      if (result.probeStatus === "failed") {
        setProbeFailed(true);
        setProbeError(result.probeError ?? "无法探测系统权限，请重试");
        setRestartTarget(null);
        setRestartHint(null);
        return;
      }
      setProbeFailed(false);
      setProbeError(null);
      const nextRestartTarget = result.restartNeeded ? (result.restartTarget ?? "helper") : null;
      setRestartTarget(nextRestartTarget);
      if (result.restartBlockedReason === "lease_active") {
        setRestartHint("当前有正在进行的电脑操作，完成后可重启 helper 重新检测。");
      } else if (result.restartBlockedReason === "quarantined") {
        setRestartHint("桌面操作当前处于隔离状态，请先确认桌面状态并解除隔离后再检测权限。");
      } else if (result.restartNeeded && nextRestartTarget === "app") {
        setRestartHint("屏幕录制等系统权限修改后可能尚未生效，请退出并重新打开 CreaOne 后再次检测。");
      } else if (result.restartNeeded) {
        setRestartHint("如刚在系统设置中修改了授权，可安全重启原生 helper 重新检测（无需重启整个应用）。");
      } else {
        setRestartHint(null);
      }
      if (result.restarted) {
        pendingSystemReturnRef.current = null;
        setReturnedPane(null);
      }
    } catch (error) {
      setProbeFailed(true);
      setProbeError(error instanceof Error && error.message ? error.message : "检测系统权限失败");
      setRestartTarget(null);
      setRestartHint(null);
      if (!silent) {
        setActionError(error instanceof Error && error.message ? error.message : "检测系统权限失败");
      }
    } finally {
      setProbeChecking(false);
      if (!silent) setBusy(null);
    }
  }, []);

  // 首次进入设置页（以及应用升级重启后首次进入）立即重测真实系统权限。
  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    void (async () => {
      const loaded = await refresh(true);
      if (!cancelled && loaded?.config.enabled && loaded.host?.available) {
        void refreshPermissions(false, true);
      }
    })();
    // 视觉模型从全局辅助模型的候选里选择，沿用同一套连接与校验。
    apiClient.getUtilityModelState().then(state => {
      if (!cancelled && mountedRef.current) setCandidates(state.candidates);
    }, () => {
      if (!cancelled && mountedRef.current) setCandidates([]);
    });
    return () => {
      cancelled = true;
      mountedRef.current = false;
    };
  }, [refresh, refreshPermissions]);

  // 返回 CreaOne 或设置窗口重新获得焦点时，自动刷新实际系统权限状态（带节流）；
  // 首次读取失败且当前无配置时，返回窗口可安全重试只读 getComputerUse。
  useEffect(() => {
    const onResume = () => {
      const current = viewRef.current;
      const now = Date.now();
      if (now - lastAutoRefreshRef.current < 1200) return;
      if (!current) {
        if (loadErrorRef.current && !loadingRef.current) {
          lastAutoRefreshRef.current = now;
          void refresh(true);
        }
        return;
      }
      if (!current.config.enabled || !current.host?.available) return;
      lastAutoRefreshRef.current = now;
      const pendingPane = pendingSystemReturnRef.current;
      const pendingGranted = pendingPane ? current.host.permissions[pendingPane] === true : false;
      const shouldRestart = Boolean(
        pendingPane
        && !pendingGranted
        && current.platform === "darwin"
        && !current.lease
        && !current.quarantined,
      );
      if (pendingPane && !pendingGranted) {
        setReturnedPane(pendingPane);
      }
      void refreshPermissions(shouldRestart, !shouldRestart);
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") onResume();
    };
    window.addEventListener("focus", onResume);
    document.addEventListener("visibilitychange", onVisibility);
    const unsubscribeWindow = window.creaoneHost?.onWorkbenchWindowState?.(snapshot => {
      if (snapshot.state === "visible") onResume();
    });
    return () => {
      window.removeEventListener("focus", onResume);
      document.removeEventListener("visibilitychange", onVisibility);
      unsubscribeWindow?.();
    };
  }, [refresh, refreshPermissions]);

  const run = async (kind: Busy, action: () => Promise<void>, fallback: string) => {
    if (busy) return;
    setBusy(kind);
    setActionError("");
    try {
      await action();
    } catch (error) {
      setActionError(error instanceof Error && error.message ? error.message : fallback);
    } finally {
      setBusy(null);
    }
  };

  const handleQuickTestVision = async () => {
    const target = viewRef.current?.visionStatus?.testTarget;
    if (!target || busy) return;
    setBusy("vision-test");
    setActionError("");
    try {
      const report = target.connectionId
        ? await apiClient.testUtilityModelVision(target)
        : await apiClient.testModelVision(target.providerId, target.modelId);
      setVisionCheckReport(report);
      await refresh();
    } catch (error) {
      setActionError(error instanceof Error && error.message ? error.message : "图片能力检测失败");
    } finally {
      setBusy(null);
    }
  };

  const patch = (next: ComputerUseConfigPatchInput) => run("patch", async () => {
    setVisionCheckReport(null);
    const updated = await apiClient.patchComputerUse(next);
    setView(updated);
    if (next.enabled === true) {
      setJustEnabled(true);
      if (updated.host?.available) {
        setProbeChecking(true);
        try {
          const result = await apiClient.refreshComputerUsePermissions({ restartHelper: false });
          setView(result.view);
          if (result.probeStatus === "failed") {
            setProbeFailed(true);
            setProbeError(result.probeError ?? "无法探测系统权限，请重试");
            setRestartTarget(null);
            setRestartHint(null);
          } else {
            setProbeFailed(false);
            setProbeError(null);
            setRestartTarget(result.restartNeeded ? (result.restartTarget ?? "helper") : null);
          }
        } catch (error) {
          setProbeFailed(true);
          setProbeError(error instanceof Error && error.message ? error.message : "检测系统权限失败");
          setRestartTarget(null);
        } finally {
          setProbeChecking(false);
        }
      }
    } else if (next.enabled === false) {
      setJustEnabled(false);
      setProbeChecking(false);
      setProbeFailed(false);
      setProbeError(null);
      setRestartTarget(null);
      setRestartHint(null);
      setReturnedPane(null);
      pendingSystemReturnRef.current = null;
    }
  }, "保存电脑操作设置失败");

  const openPermissionSettings = async (pane: DesktopPermissionKey) => {
    setActionError("");
    const opener = window.creaoneHost?.openDesktopPermissionSettings;
    if (!opener) {
      setActionError("当前环境不支持直接打开系统设置，请手动前往「系统设置 → 隐私与安全性」完成授权。");
      return;
    }
    const result = await opener(pane);
    if (result.opened) {
      pendingSystemReturnRef.current = pane;
      setReturnedPane(pane);
      setRestartHint("请在系统设置中勾选 CreaOne（如列表中出现 creaone-desktop-helper 也请一并勾选），返回 CreaOne 后会自动重新检测。");
    } else {
      setActionError("未能打开系统设置页面，请手动前往「系统设置 → 隐私与安全性」完成授权。");
    }
  };

  const enabled = Boolean(view?.config.enabled);
  const visual = !view || busy !== null;
  const isMac = view?.platform === "darwin";
  const probeContext = {
    checking: probeChecking,
    failed: probeFailed,
    error: probeError,
    restartTarget: isMac ? restartTarget : null,
    returnedPane,
  };
  const state = view ? computerUseAppearance(view, probeContext) : null;
  const permissionRows = view ? buildDesktopPermissionRows(view, probeContext) : [];
  const missingRequired = view ? computerUseMissingRequiredPermissions(view, probeContext) : [];
  const upgradeHint = view ? macOsUpgradePermissionHint(view.platform, view.host?.permissions) : null;
  const showMacSetupGuide = Boolean(
    enabled && isMac && view?.host?.available && !probeChecking && !probeFailed
    && (missingRequired.length > 0 || (justEnabled && missingRequired.length > 0)),
  );
  const enabledVisionToggleCount = view
    ? COMPUTER_USE_VISION_TOGGLES.filter(item => Boolean(view.config[item.key])).length
    : 0;
  const signingInfo = isMac ? view?.host?.signing : undefined;

  return (
    <section className="ext-card idea-card computer-use-card" aria-labelledby="computer-use-title" data-setting-id="computer-use">
      <div className="ext-top">
        <div className="idea-title-row">
          <MonitorSmartphone size={17} aria-hidden="true" />
          <strong id="computer-use-title">电脑操作</strong>
          <span className="source-tag builtin">内置</span>
          {state && (
            <span className={`idea-state idea-state-${state.tone}`} role="status">{state.label}</span>
          )}
          {!view && loadError && (
            <span className="idea-state idea-state-warn" role="status">状态未知</span>
          )}
        </div>
        <Switch
          checked={enabled}
          label={!view ? "电脑操作状态未知" : enabled ? "关闭电脑操作" : "开启电脑操作"}
          disabled={visual}
          onClick={() => void patch({ enabled: !enabled })}
        />
      </div>

      <p className="idea-description">
        让 Agent 在对话中观察和操作你指定的应用窗口。首次使用、扩大范围和有后果的操作都会在对话中请你确认；
        完整访问模式不会自动放行未授权的真实窗口。
      </p>

      {!view && loadError && (
        <div className="mcp-inline-error computer-use-load-error" role="alert">
          <span>暂时无法读取设置。当前配置未变更。（{loadError}）</span>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy === "load"}
            onClick={() => void refresh(true).then(loaded => {
              if (loaded?.config.enabled && loaded.host?.available) {
                void refreshPermissions(false, true);
              }
            })}
          >
            <RefreshCw size={12} className={busy === "load" ? "idea-spin" : ""} aria-hidden="true" />
            {busy === "load" ? "正在读取…" : "重新读取"}
          </button>
        </div>
      )}
      {actionError && (
        <div className="mcp-inline-error" role="alert">
          <span>{actionError}</span>
          <button type="button" onClick={() => setActionError("")}>关闭</button>
        </div>
      )}
      {!view && busy === "load" && <div className="idea-loading" role="status">正在读取电脑操作设置…</div>}

      {view && state && (
        <>
          <div className={`idea-status-panel idea-status-${state.tone}`}>
            {state.tone === "ok" ? <ShieldCheck size={15} aria-hidden="true" />
              : state.tone !== "muted" && <CircleAlert size={15} aria-hidden="true" />}
            <span>{state.detail}</span>
          </div>

          {view.quarantined && (
            <div className="idea-actions">
              <button type="button" className="btn btn-subtle" disabled={visual}
                onClick={() => void run("ack", async () => {
                  await apiClient.acknowledgeComputerUseQuarantine();
                  await refresh();
                }, "解除隔离失败")}>
                已确认桌面状态，解除隔离
              </button>
            </div>
          )}

          {enabled && (
            <>
              <div className="computer-use-vision-auto" role="status">
                <div className="computer-use-vision-auto-row">
                  <div className="computer-use-vision-auto-text">
                    <strong>视觉能力：</strong>
                    <span>{formatVisionStatusText(view)}</span>
                  </div>
                  {view.visionStatus?.support === "unknown" && view.visionStatus.testTarget && (
                    <button
                      type="button"
                      className="btn btn-subtle btn-sm"
                      disabled={visual}
                      onClick={() => void handleQuickTestVision()}
                      title="使用程序合成小图检测图片理解能力（不读取屏幕、本地文件或会话内容）；可能消耗少量 Token"
                    >
                      {busy === "vision-test" ? "检测图片中…" : "测试图片能力"}
                    </button>
                  )}
                </div>
                {view.visionStatus?.remediation && (
                  <div className="computer-use-vision-remediation">
                    {view.visionStatus.remediation}
                    {view.visionStatus.support === "unknown" && view.visionStatus.testTarget
                      ? "（检测会发送极短合成图请求，可能消耗少量 Token，不读取屏幕或会话内容）"
                      : ""}
                  </div>
                )}
                {visionCheckReport && <VisionCheckPanel report={visionCheckReport} />}
              </div>

              {/* 分组一：操作系统级权限（独立于下方视觉与图像去向授权） */}
              <div className="computer-use-section" aria-label="系统权限">
                <div className="computer-use-section-head">
                  <div className="computer-use-section-title">
                    <strong>系统权限</strong>
                    <span className="computer-use-section-desc">
                      仅表示操作系统允许 CreaOne 访问对应底层能力；每次操作具体应用窗口前，仍须在对话中单独确认应用、窗口与范围。
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-subtle btn-sm"
                    disabled={visual || probeChecking}
                    onClick={() => void refreshPermissions(false)}
                  >
                    <RefreshCw size={12} className={probeChecking ? "idea-spin" : ""} aria-hidden="true" />
                    {probeChecking ? "检测中…" : "重新检测权限"}
                  </button>
                </div>

                {showMacSetupGuide && (
                  <div className="computer-use-setup-guide" role="region" aria-label="完成权限设置">
                    <div className="computer-use-setup-head">
                      <strong>完成权限设置</strong>
                    </div>
                    <p className="computer-use-setup-note">
                      当前模式下必须开启：{missingRequired.map(item => `「${item.label}」`).join("、")}。
                      请在「系统设置 → 隐私与安全性」中勾选 <strong>CreaOne</strong>（如列表中出现 <code>creaone-desktop-helper</code> 也请一并勾选）。
                      未启用视觉时不强制要求屏幕录制；仅在真实键鼠操作时提示输入监控。
                    </p>
                    {signingInfo?.mode === "adhoc" ? (
                      <p className="computer-use-setup-note computer-use-signing-note">
                        说明：当前安装包采用 ad-hoc 签名，版本覆盖升级后 macOS 可能不会继承旧授权。若系统设置已勾选但仍显示未授权，请先移除旧条目再重新添加。
                      </p>
                    ) : upgradeHint && (
                      <p className="computer-use-setup-note">{upgradeHint}</p>
                    )}
                  </div>
                )}

                {probeFailed && (
                  <div className="idea-status-panel idea-status-warn computer-use-restart-hint" role="alert">
                    <CircleAlert size={14} aria-hidden="true" />
                    <span>检测系统权限失败：{probeError ?? "未知错误"}</span>
                    <button
                      type="button"
                      className="btn btn-subtle btn-sm"
                      disabled={visual || probeChecking}
                      onClick={() => void refreshPermissions(false)}
                    >
                      重试检测
                    </button>
                  </div>
                )}

                {restartHint && isMac && (
                  <div className="idea-status-panel idea-status-warn computer-use-restart-hint" role="status">
                    <CircleAlert size={14} aria-hidden="true" />
                    <span>{restartHint}</span>
                    {restartTarget === "helper" && !view.lease && !view.quarantined && (
                      <button
                        type="button"
                        className="btn btn-subtle btn-sm"
                        disabled={visual || probeChecking}
                        onClick={() => void refreshPermissions(true)}
                      >
                        重启 helper 并重新检测
                      </button>
                    )}
                  </div>
                )}

                <div className="computer-use-perm-list">
                  {permissionRows.map(row => (
                    <div key={row.key} className="computer-use-perm-row">
                      <div className="computer-use-perm-main">
                        <div className="computer-use-perm-title">
                          <strong>{row.label}</strong>
                          <span className={`computer-use-perm-req is-${row.requirement}`}>{row.requirementLabel}</span>
                        </div>
                        <span className="computer-use-perm-purpose">{row.purpose}</span>
                        {row.grantTargetHint && (
                          <span className="computer-use-perm-target">{row.grantTargetHint}</span>
                        )}
                      </div>
                      <div className="computer-use-perm-side">
                        <span className={`computer-use-perm-status is-${row.status}`}>{row.statusLabel}</span>
                        {(row.status === "denied" || row.status === "needs_restart") && row.canOpenSystemSettings && (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={visual}
                            onClick={() => void openPermissionSettings(row.key)}
                          >
                            前往系统设置
                            <ExternalLink size={12} aria-hidden="true" />
                          </button>
                        )}
                        {(row.status === "unknown" || row.status === "failed") && (
                          <button
                            type="button"
                            className="btn btn-subtle btn-sm"
                            disabled={visual || probeChecking}
                            onClick={() => void refreshPermissions(false)}
                          >
                            重新检测
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* 分组二：高级视觉设置与图像隐私授权（默认折叠，复用带名称与用途说明的设置行） */}
              <div className="computer-use-section computer-use-vision" aria-label="视觉辅助与图像授权">
                <div className="computer-use-section-head">
                  <div className="computer-use-section-title">
                    <strong>视觉辅助与图像授权</strong>
                    <span className="computer-use-section-desc">
                      独立于上方系统权限，默认无需手选视觉模型即可使用语义操作；仅控制目标窗口截图的去向与视觉定位覆盖模型。
                    </span>
                  </div>
                </div>

                <details className="computer-use-collapsible">
                  <summary>
                    <span>
                      <strong>高级视觉权限与模型覆盖</strong>
                      <small>已开启 {enabledVisionToggleCount} / {COMPUTER_USE_VISION_TOGGLES.length} 项</small>
                    </span>
                  </summary>
                  <div className="computer-use-diag-body">
                    <label className="form-field computer-use-field">
                      <span className="form-label">视觉定位模型覆盖（可选）</span>
                      <Select className="form-input" value={visionModelValue(view.config.visionModel)} disabled={visual}
                        aria-label="视觉定位模型"
                        onChange={event => void patch({ visionModel: visionModelTarget(event.target.value, candidates) })}>
                        <Select.Option value="">自动（优先当前会话模型或辅助模型）</Select.Option>
                        {candidates.map((item, index) => {
                          const target = item.target as { providerId: string; modelId: string; connectionId?: string };
                          return (
                            <Select.Option key={`${target.providerId}/${target.modelId}/${target.connectionId ?? ""}/${index}`}
                              value={visionModelValue(target)}>
                              {formatVisionModelOption(item)}
                            </Select.Option>
                          );
                        })}
                      </Select>
                      <span className="preference-help">
                        仅用于给出界面控件定位建议，不拥有执行权限。系统不会预先假定所选模型支持图片输入，请确认所选模型具备视觉能力；更换覆盖模型后，下方视觉定位服务授权会自动重置为需重新确认。当前：{visionModelLabel(view.config.visionModel, candidates)}
                      </span>
                    </label>
                  </div>
                  <div className="computer-use-toggle-list">
                    {COMPUTER_USE_VISION_TOGGLES.map(item => (
                      <div key={item.key} className="computer-use-toggle-row">
                        <div className="computer-use-toggle-main">
                          <span className="computer-use-toggle-title">{item.title}</span>
                          <span className="computer-use-toggle-desc">{item.description}</span>
                        </div>
                        <Switch
                          checked={Boolean(view.config[item.key])}
                          disabled={visual}
                          label={item.title}
                          onClick={() => void patch({ [item.key]: !view.config[item.key] } as ComputerUseConfigPatchInput)}
                        />
                      </div>
                    ))}
                  </div>
                </details>
              </div>

              {/* 分组三：高级诊断（内部策略、工具注册列表、helper 信息、macOS 签名与自检） */}
              <details className="computer-use-collapsible computer-use-diagnostics">
                <summary>
                  <span>
                    <strong>高级诊断</strong>
                    <small>调度策略、工具注册、底层组件与自检</small>
                  </span>
                </summary>
                <div className="computer-use-diag-body">
                  <div className="computer-use-diag-meta">
                    <span>
                      调度策略：{view.config.stagePolicy === "legacy" ? `兼容回退（${view.config.stage.toUpperCase()}）` : "统一自适应"}
                      {view.config.migratedFromStage ? ` · 已从旧版 ${view.config.migratedFromStage.toUpperCase()} 平滑迁移` : ""}
                    </span>
                    {view.host && (
                      <span className="computer-use-helper">
                        helper {view.host.helperVersion ?? "—"} · 协议 {view.host.protocolVersion ?? "—"} · {view.host.arch ?? "—"}
                        {view.host.running ? " · 运行中" : " · 未启动"}
                      </span>
                    )}
                    {signingInfo && (
                      <span>
                        签名状态：{signingInfo.mode === "developer-id"
                          ? `Developer ID${signingInfo.teamId ? `（${signingInfo.teamId}）` : ""}`
                          : signingInfo.mode === "adhoc"
                            ? "ad-hoc（覆盖升级后可能需重新授权）"
                            : "无法探测"}
                        {signingInfo.helperIdentifier ? ` · ${signingInfo.helperIdentifier}` : ""}
                      </span>
                    )}
                  </div>
                  <div className="computer-use-diag-tools">
                    <strong>当前可注册工具（{view.tools.length}）：</strong>
                    <span>{view.tools.length ? view.tools.join("、") : "无"}</span>
                  </div>
                  <div className="idea-actions">
                    <button type="button" className="btn btn-subtle" disabled={visual}
                      onClick={() => void run("diagnose", async () => {
                        const report = await apiClient.runComputerUseDiagnostics();
                        setDiagnostics(report);
                        await refresh();
                      }, "自检失败")}>
                      <RefreshCw size={13} className={busy === "diagnose" ? "idea-spin" : ""} aria-hidden="true" />
                      {busy === "diagnose" ? "正在自检…" : "运行自检"}
                    </button>
                  </div>
                  {diagnostics && (
                    <div className={`idea-guidance ${diagnostics.ok ? "idea-check-ok" : "idea-check-warn"}`} role="status">
                      {diagnosticsSummary(diagnostics)}
                    </div>
                  )}
                </div>
              </details>

              <div className="idea-actions">
                <button type="button" className="btn btn-subtle" disabled={visual || !view.lease}
                  onClick={() => void run("stop", async () => { await apiClient.stopComputerUse(); await refresh(); }, "停止失败")}>
                  停止所有电脑操作
                </button>
                <button type="button" className="btn btn-subtle" disabled={visual || view.activeBindingCount === 0}
                  onClick={() => void run("clear", async () => setView(await apiClient.clearComputerUseGrants()), "清除授权失败")}>
                  清除全部授权（{view.activeBindingCount}）
                </button>
              </div>
            </>
          )}

          {!enabled && (
            <div className="idea-disabled-note">
              关闭时不会启动底层辅助进程、不读取任何窗口内容。开启后 Agent 只在你确认应用与窗口之后才能观察，有后果的操作每次单独确认。
            </div>
          )}
        </>
      )}
    </section>
  );
};

/** 下拉框的值：把供应商、模型与连接编码成单个字符串，避免用显示名反查。 */
function visionModelValue(target: ComputerUseView["config"]["visionModel"]) {
  return target ? [target.providerId, target.modelId, target.connectionId ?? ""].join("\u0000") : "";
}

function visionModelTarget(value: string, candidates: UtilityModelCandidate[]): ComputerUseConfigPatchInput["visionModel"] {
  if (!value) return null;
  const found = candidates.find(item => {
    const target = item.target as { providerId: string; modelId: string; connectionId?: string };
    return visionModelValue(target) === value;
  });
  if (!found) return null;
  const target = found.target as { providerId: string; modelId: string; connectionId?: string };
  return {
    providerId: target.providerId, modelId: target.modelId,
    ...(target.connectionId ? { connectionId: target.connectionId } : {}),
  };
}
