import React, { useCallback, useEffect, useState } from "react";
import { CircleAlert, MonitorSmartphone, RefreshCw, ShieldCheck } from "lucide-react";
import { apiClient } from "../../api/client";
import type {
  ComputerUseConfigPatchInput, ComputerUseDiagnostics, ComputerUseView, UtilityModelCandidate,
} from "../../types/contract";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";
import {
  COMPUTER_USE_PERMISSIONS, COMPUTER_USE_STAGE_OPTIONS, computerUseAppearance, diagnosticsSummary,
  permissionText, visionModelLabel,
} from "../../utils/computerUse";

type Busy = "load" | "patch" | "stop" | "clear" | "diagnose" | "ack" | null;

/**
 * 电脑操作设置卡片：开关、阶段、图像去向授权、系统权限、运行中的目标与自检。
 * 这里只做配置与管理；读取窗口和执行动作一律经对话中的工具与审批，设置页没有直接操作桌面的入口。
 */
export const ComputerUseCard: React.FC = () => {
  const [view, setView] = useState<ComputerUseView | null>(null);
  const [candidates, setCandidates] = useState<UtilityModelCandidate[]>([]);
  const [diagnostics, setDiagnostics] = useState<ComputerUseDiagnostics | null>(null);
  const [busy, setBusy] = useState<Busy>("load");
  const [actionError, setActionError] = useState("");

  const refresh = useCallback(async () => {
    try {
      setView(await apiClient.getComputerUse());
    } catch (error) {
      setActionError(error instanceof Error && error.message ? error.message : "读取电脑操作设置失败");
    } finally {
      setBusy(current => current === "load" ? null : current);
    }
  }, []);

  useEffect(() => {
    void refresh();
    // 视觉模型从全局辅助模型的候选里选择，沿用同一套连接与校验。
    apiClient.getUtilityModelState().then(state => setCandidates(state.candidates), () => setCandidates([]));
  }, [refresh]);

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
    setView(await apiClient.patchComputerUse(next));
  }, "保存电脑操作设置失败");

  const state = view ? computerUseAppearance(view) : null;
  const enabled = Boolean(view?.config.enabled);
  const visionOpen = view?.config.stage === "m3";
  const visual = !view || busy !== null;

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
        让 Agent 在对话中观察和操作你指定的应用窗口。首次使用、扩大范围和有后果的操作都会在对话中请你确认，
        授权只对当前这一轮对话有效；完整访问模式不会放行桌面授权。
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

              <div className="computer-use-permissions" aria-label="系统权限">
                {COMPUTER_USE_PERMISSIONS.map(permission => (
                  <span key={permission.key} className={view.host?.permissions[permission.key] === false ? "idea-check-warn" : "idea-check-ok"}>
                    {permission.label}：{permissionText(view.host?.permissions[permission.key])}
                  </span>
                ))}
                {view.host && (
                  <span className="computer-use-helper">
                    helper {view.host.helperVersion ?? "—"} · 协议 {view.host.protocolVersion ?? "—"} · {view.host.arch ?? "—"}
                    {view.host.running ? " · 运行中" : " · 未启动"}
                  </span>
                )}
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
