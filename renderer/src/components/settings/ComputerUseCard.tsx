import React, { useCallback, useEffect, useRef, useState } from "react";
import { CircleAlert, ExternalLink, MonitorSmartphone, RefreshCw, ShieldCheck } from "lucide-react";
import { apiClient } from "../../api/client";
import type {
  ComputerUseConfigPatchInput, ComputerUseDiagnostics, ComputerUseView, DesktopPermissionKey, UtilityModelCandidate,
} from "../../types/contract";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";
import {
  COMPUTER_USE_STAGE_OPTIONS, buildDesktopPermissionRows, computerUseAppearance, computerUseMissingRequiredPermissions,
  diagnosticsSummary, visionModelLabel,
} from "../../utils/computerUse";

type Busy = "load" | "patch" | "stop" | "clear" | "diagnose" | "ack" | "refresh" | null;

/**
 * 电脑操作设置卡片：开关、阶段、图像去向授权、独立系统权限行、macOS 首次引导、运行中的目标与自检。
 * 这里只做配置与管理；读取窗口和执行动作一律经对话中的工具与审批，设置页没有直接操作桌面的入口。
 */
export const ComputerUseCard: React.FC = () => {
  const [view, setView] = useState<ComputerUseView | null>(null);
  const [candidates, setCandidates] = useState<UtilityModelCandidate[]>([]);
  const [diagnostics, setDiagnostics] = useState<ComputerUseDiagnostics | null>(null);
  const [busy, setBusy] = useState<Busy>("load");
  const [actionError, setActionError] = useState("");
  const [restartHint, setRestartHint] = useState<string | null>(null);
  const [justEnabled, setJustEnabled] = useState(false);
  // 记录用户是否刚从本卡片跳转到系统设置，回到窗口时自动安全重启 helper 重新检测。
  const pendingSystemReturnRef = useRef(false);
  const lastAutoRefreshRef = useRef(0);
  const viewRef = useRef<ComputerUseView | null>(null);
  viewRef.current = view;

  const refresh = useCallback(async () => {
    try {
      setView(await apiClient.getComputerUse());
    } catch (error) {
      setActionError(error instanceof Error && error.message ? error.message : "读取电脑操作设置失败");
    } finally {
      setBusy(current => current === "load" ? null : current);
    }
  }, []);

  const refreshPermissions = useCallback(async (restartHelper = false, silent = false) => {
    if (!silent) {
      setBusy("refresh");
      setActionError("");
    }
    try {
      const result = await apiClient.refreshComputerUsePermissions({ restartHelper });
      setView(result.view);
      if (result.restartBlockedReason === "lease_active") {
        setRestartHint("当前有正在进行的电脑操作，完成后可点击「重新检测」刷新权限。");
      } else if (result.restartBlockedReason === "quarantined") {
        setRestartHint("桌面操作当前处于隔离状态，请先确认桌面状态并解除隔离后再检测权限。");
      } else if (result.restartNeeded) {
        setRestartHint("如刚在系统设置中修改了授权，可安全重启原生 helper 重新检测（无需重启整个应用）。");
      } else {
        setRestartHint(null);
      }
      if (result.restarted) {
        pendingSystemReturnRef.current = false;
      }
    } catch (error) {
      if (!silent) {
        setActionError(error instanceof Error && error.message ? error.message : "检测系统权限失败");
      }
    } finally {
      if (!silent) setBusy(null);
    }
  }, []);

  useEffect(() => {
    void refresh();
    // 视觉模型从全局辅助模型的候选里选择，沿用同一套连接与校验。
    apiClient.getUtilityModelState().then(state => setCandidates(state.candidates), () => setCandidates([]));
  }, [refresh]);

  // 返回 CreaOne 或设置窗口重新获得焦点时，自动刷新实际系统权限状态（带节流）。
  useEffect(() => {
    const onResume = () => {
      const current = viewRef.current;
      if (!current?.config.enabled || !current.host?.available) return;
      const now = Date.now();
      if (now - lastAutoRefreshRef.current < 1200) return;
      lastAutoRefreshRef.current = now;
      const shouldRestart = pendingSystemReturnRef.current && current.platform === "darwin" && !current.lease && !current.quarantined;
      void refreshPermissions(shouldRestart, true);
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
  }, [refreshPermissions]);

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

  const patch = (next: ComputerUseConfigPatchInput) => run("patch", async () => {
    const updated = await apiClient.patchComputerUse(next);
    setView(updated);
    if (next.enabled === true) {
      setJustEnabled(true);
      if (updated.platform === "darwin" && updated.host?.available) {
        try {
          const result = await apiClient.refreshComputerUsePermissions({ restartHelper: false });
          setView(result.view);
        } catch {
          // 首次开启探测失败时保留未知状态，不误报已通过。
        }
      }
    } else if (next.enabled === false) {
      setJustEnabled(false);
      setRestartHint(null);
      pendingSystemReturnRef.current = false;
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
      pendingSystemReturnRef.current = true;
      setRestartHint("请在系统设置中完成授权，返回 CreaOne 后会自动刷新状态；若仍未更新，可点击「重启 helper 并重新检测」。");
    } else {
      setActionError("未能打开系统设置页面，请手动前往「系统设置 → 隐私与安全性」完成授权。");
    }
  };

  const state = view ? computerUseAppearance(view) : null;
  const enabled = Boolean(view?.config.enabled);
  const visionOpen = view?.config.stage === "m3";
  const visual = !view || busy !== null;
  const isMac = view?.platform === "darwin";
  const permissionRows = view ? buildDesktopPermissionRows(view) : [];
  const missingRequired = view ? computerUseMissingRequiredPermissions(view) : [];
  const showMacSetupGuide = Boolean(enabled && isMac && view?.host?.available && (missingRequired.length > 0 || (justEnabled && missingRequired.length > 0)));

  return (
    <section className="ext-card idea-card computer-use-card" aria-labelledby="computer-use-title">
      <div className="ext-top">
        <div className="idea-title-row">
          <MonitorSmartphone size={17} aria-hidden="true" />
          <strong id="computer-use-title">电脑操作</strong>
          <span className="source-tag builtin">内置</span>
          {state && (
            <span className={`idea-state idea-state-${state.tone}`} role="status">{state.label}</span>
          )}
        </div>
        <Switch
          checked={enabled}
          label={enabled ? "关闭电脑操作" : "开启电脑操作"}
          disabled={visual}
          onClick={() => void patch({ enabled: !enabled })}
        />
      </div>

      <p className="idea-description">
        让 Agent 在对话中观察和操作你指定的应用窗口。首次使用、扩大范围和有后果的操作都会在对话中请你确认；
        完整访问模式不会自动放行未授权的真实窗口。
      </p>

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
              {showMacSetupGuide && (
                <div className="computer-use-setup-guide" role="region" aria-label="完成权限设置">
                  <div className="computer-use-setup-head">
                    <strong>完成权限设置</strong>
                    <button
                      type="button"
                      className="btn btn-subtle btn-sm"
                      disabled={visual}
                      onClick={() => void refreshPermissions(!view.lease && !view.quarantined)}
                    >
                      <RefreshCw size={12} className={busy === "refresh" ? "idea-spin" : ""} aria-hidden="true" />
                      重新检测权限
                    </button>
                  </div>
                  <p className="computer-use-setup-note">
                    当前模式下必须开启：{missingRequired.map(item => `「${item.label}」`).join("、")}。
                    其余权限标记为按需或可选，语义模式不需要强制开通屏幕录制和输入监控。
                  </p>
                </div>
              )}

              <label className="form-field computer-use-field">
                <span className="form-label">开放阶段</span>
                <Select className="form-input" value={view.config.stage} disabled={visual}
                  aria-label="电脑操作开放阶段"
                  onChange={event => void patch({ stage: event.target.value as ComputerUseView["config"]["stage"] })}>
                  {COMPUTER_USE_STAGE_OPTIONS.map(option => (
                    <Select.Option key={option.id} value={option.id}>{option.label}</Select.Option>
                  ))}
                </Select>
                <span className="preference-help">
                  {COMPUTER_USE_STAGE_OPTIONS.find(option => option.id === view.config.stage)?.description}。
                  当前可注册：{view.tools.length ? view.tools.join("、") : "无"}。
                </span>
              </label>

              {visionOpen && (
                <div className="computer-use-vision">
                  <label className="form-field computer-use-field">
                    <span className="form-label">视觉定位模型（实验 · 可选）</span>
                    <Select className="form-input" value={visionModelValue(view.config.visionModel)} disabled={visual}
                      aria-label="视觉定位模型"
                      onChange={event => void patch({ visionModel: visionModelTarget(event.target.value, candidates) })}>
                      <Select.Option value="">未选择</Select.Option>
                      {candidates.map((item, index) => {
                        const target = item.target as { providerId: string; modelId: string; connectionId?: string };
                        return (
                          <Select.Option key={`${target.providerId}/${target.modelId}/${target.connectionId ?? ""}/${index}`}
                            value={visionModelValue(target)}>
                            {item.providerName} · {target.modelId}
                          </Select.Option>
                        );
                      })}
                    </Select>
                    <span className="preference-help">
                      只用来给出定位建议，不拥有执行权限。请确认所选模型支持图片输入；不支持图片或未配置时定位将返回不可用，不会静默替换模型。当前：{visionModelLabel(view.config.visionModel, candidates)}
                    </span>
                  </label>
                  <Switch checked={view.config.sessionImageProjection} disabled={visual}
                    label="允许把目标窗口画面临时提供给当前会话的模型"
                    onClick={() => void patch({ sessionImageProjection: !view.config.sessionImageProjection })} />
                  <Switch checked={view.config.externalImageProjection} disabled={visual}
                    label="允许把目标窗口画面返回给外部 Agent（可能写入其自身历史）"
                    onClick={() => void patch({ externalImageProjection: !view.config.externalImageProjection })} />
                  <Switch checked={view.config.visionServiceAllowed} disabled={visual}
                    label="允许把目标窗口画面发送给所选视觉模型服务"
                    onClick={() => void patch({ visionServiceAllowed: !view.config.visionServiceAllowed })} />
                </div>
              )}

              <div className="computer-use-perm-list" aria-label="系统权限">
                {permissionRows.map(row => (
                  <div key={row.key} className="computer-use-perm-row">
                    <div className="computer-use-perm-main">
                      <div className="computer-use-perm-title">
                        <strong>{row.label}</strong>
                        <span className={`computer-use-perm-req is-${row.requirement}`}>{row.requirementLabel}</span>
                      </div>
                      <span className="computer-use-perm-purpose">{row.purpose}</span>
                    </div>
                    <div className="computer-use-perm-side">
                      <span className={`computer-use-perm-status is-${row.status}`}>{row.statusLabel}</span>
                      {row.status === "denied" && row.canOpenSystemSettings && (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={visual}
                          onClick={() => void openPermissionSettings(row.key)}
                        >
                          前往授权
                          <ExternalLink size={12} aria-hidden="true" />
                        </button>
                      )}
                      {row.status === "unknown" && (
                        <button
                          type="button"
                          className="btn btn-subtle btn-sm"
                          disabled={visual}
                          onClick={() => void refreshPermissions(false)}
                        >
                          检测权限
                        </button>
                      )}
                    </div>
                  </div>
                ))}
                <div className="computer-use-perm-footnote">
                  <span>
                    系统权限仅表示 macOS 或操作系统允许 CreaOne 访问对应能力，不代表所有应用均已获准操作；
                    每次操作具体应用窗口前，仍须在对话中单独确认应用、窗口与范围。
                  </span>
                  {view.host && (
                    <span className="computer-use-helper">
                      helper {view.host.helperVersion ?? "—"} · 协议 {view.host.protocolVersion ?? "—"} · {view.host.arch ?? "—"}
                      {view.host.running ? " · 运行中" : " · 未启动"}
                    </span>
                  )}
                </div>
              </div>

              {restartHint && (
                <div className="idea-status-panel idea-status-warn computer-use-restart-hint" role="status">
                  <CircleAlert size={14} aria-hidden="true" />
                  <span>{restartHint}</span>
                  {!view.lease && !view.quarantined && (
                    <button
                      type="button"
                      className="btn btn-subtle btn-sm"
                      disabled={visual}
                      onClick={() => void refreshPermissions(true)}
                    >
                      重启 helper 并重新检测
                    </button>
                  )}
                </div>
              )}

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
                <button type="button" className="btn btn-subtle" disabled={visual || !view.lease}
                  onClick={() => void run("stop", async () => { await apiClient.stopComputerUse(); await refresh(); }, "停止失败")}>
                  停止所有电脑操作
                </button>
                <button type="button" className="btn btn-subtle" disabled={visual || view.activeBindingCount === 0}
                  onClick={() => void run("clear", async () => setView(await apiClient.clearComputerUseGrants()), "清除授权失败")}>
                  清除全部授权（{view.activeBindingCount}）
                </button>
              </div>
              {diagnostics && (
                <div className={`idea-guidance ${diagnostics.ok ? "idea-check-ok" : "idea-check-warn"}`} role="status">
                  {diagnosticsSummary(diagnostics)}
                </div>
              )}
            </>
          )}

          {!enabled && (
            <div className="idea-disabled-note">
              关闭时不会启动 helper、不读取任何窗口内容。开启后 Agent 只在你确认应用与窗口之后才能观察，有后果的操作每次单独确认。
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
