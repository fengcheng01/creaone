import React, { useCallback, useEffect, useState } from "react";
import { Check, CircleAlert, Code2, RefreshCw } from "lucide-react";
import { apiClient } from "../../api/client";
import type { IdeaIntegrationView } from "../../types/contract";
import { Switch } from "../ui/Switch";
import {
  fallbackGuidance,
  hasMissingRequiredPlugin,
  ideaAppearance,
  pluginKind,
} from "../../utils/ideaMcp";

type PluginView = {
  installed?: boolean;
  compatible?: boolean;
};

function pluginSummary(label: string, plugin: PluginView | undefined, installedText = "已安装") {
  if (!plugin) return { label, text: "状态未提供", ok: null };
  if (plugin.compatible === false) return { label, text: "当前 IDEA 版本不兼容", ok: false };
  if (!plugin.installed) return { label, text: "尚未安装", ok: false };
  return {
    label,
    text: installedText,
    ok: true,
  };
}

interface IdeaMcpCardProps {
  onConfigurationChanged?: () => void | Promise<void>;
  existingManual?: boolean;
  refreshVersion?: number;
}

export const IdeaMcpCard: React.FC<IdeaMcpCardProps> = ({ onConfigurationChanged, existingManual = false, refreshVersion = 0 }) => {
  const [view, setView] = useState<IdeaIntegrationView | null>(null);
  const [busy, setBusy] = useState<"load" | "toggle" | "scan" | null>("load");
  const [actionError, setActionError] = useState("");

  const reportError = useCallback((error: unknown, fallback: string) => {
    setActionError(error instanceof Error && error.message ? error.message : fallback);
  }, []);

  const refresh = useCallback(async () => {
    setBusy(current => current ?? "load");
    setActionError("");
    try {
      setView(await apiClient.getIdeaIntegration());
    } catch (error) {
      reportError(error, "读取 IDEA MCP 状态失败");
    } finally {
      setBusy(current => current === "load" ? null : current);
    }
  }, [reportError]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (refreshVersion > 0) void refresh();
  }, [refresh, refreshVersion]);

  const run = async (
    kind: Exclude<NonNullable<typeof busy>, "load">,
    action: () => Promise<IdeaIntegrationView>,
    fallback: string,
    notifyConfiguration = false,
  ) => {
    setBusy(kind);
    setActionError("");
    try {
      setView(await action());
      if (notifyConfiguration) await onConfigurationChanged?.();
    } catch (error) {
      reportError(error, fallback);
    } finally {
      setBusy(null);
    }
  };

  const toggle = async (enabled: boolean) => {
    if (busy) return;
    await run(
      "toggle",
      enabled
        ? () => apiClient.enableIdeaIntegration()
        : () => apiClient.disableIdeaIntegration(),
      enabled ? "开启 IDEA MCP 失败" : "关闭 IDEA MCP 失败",
      true,
    );
  };

  const scan = () => run("scan", () => apiClient.scanIdeaIntegration(), "扫描 IDEA 环境失败");

  const state = view ? ideaAppearance(view) : null;
  const needsPlugin = view ? hasMissingRequiredPlugin(view) : false;
  const actionBusy = busy !== null && busy !== "load";

  return (
    <section className="ext-card idea-card" aria-labelledby="idea-mcp-title">
      <div className="ext-top">
        <div className="idea-title-row">
          <Code2 size={17} aria-hidden="true" />
          <strong id="idea-mcp-title">IntelliJ IDEA</strong>
          <span className="source-tag builtin">内置</span>
          {state && (
            <span className={`idea-state idea-state-${state.tone}`} role="status">
              {state.label}
            </span>
          )}
        </div>
        <Switch
          checked={Boolean(view?.enabled)}
          label={view?.enabled ? "关闭内置 IntelliJ IDEA MCP" : "开启内置 IntelliJ IDEA MCP"}
          disabled={!view || actionBusy}
          onClick={() => void toggle(!view?.enabled)}
        />
      </div>

      <p className="idea-description">
        读取 IDEA 中当前选中的代码、打开的文件与运行日志，并让修改遵循 CreaOne 的风险审批。
        开启后只会扫描并连接你已经在 IDEA 中自行安装和启用的插件。
      </p>
      <div className="idea-prerequisite-note" role="note">
        <strong>前置条件</strong>
        <span>
          请先在 IDEA 中自行准备兼容的 MCP Server 插件。CreaOne 不携带、不下载、不代为安装任何 IDEA 插件 JAR。
        </span>
      </div>

      {actionError && (
        <div className="mcp-inline-error" role="alert">
          <span>{actionError}</span>
          {!view && (
            <button type="button" disabled={busy === "load"} onClick={() => void refresh()}>
              重试
            </button>
          )}
          <button type="button" onClick={() => setActionError("")}>关闭</button>
        </div>
      )}

      {!view && busy === "load" && (
        <div className="idea-loading" role="status">正在读取内置 IDEA 集成状态…</div>
      )}

      {view && state && (
        <>
          <div className={`idea-status-panel idea-status-${state.tone}`}>
            {state.tone === "ok"
              ? <Check size={15} aria-hidden="true" />
              : state.tone !== "muted" && <CircleAlert size={15} aria-hidden="true" />}
            <span>{state.detail}</span>
          </div>

          {(view.existingManual || existingManual) && (
            <div className="idea-preserved-note">
              已保留你现有的 IDEA MCP 配置与启用状态，不会修改或删除已有服务。
              若已有启用中的手动 IDEA 服务，请先关闭它再开启此连接，避免同时暴露两套工具。
            </div>
          )}

          {view.enabled && (
            <div className="idea-actions">
              <button
                type="button"
                className="btn btn-subtle"
                disabled={actionBusy}
                onClick={() => void scan()}
              >
                <RefreshCw size={13} className={busy === "scan" ? "idea-spin" : ""} aria-hidden="true" />
                {busy === "scan" ? "正在扫描…" : "重新扫描"}
              </button>
            </div>
          )}

          {view.enabled && view.installations.length === 0 && view.status === "needs_setup" && (
            <p className="idea-empty">
              未检测到可用的 IDEA 环境。请先自行安装并至少启动一次受支持的 IntelliJ IDEA，
              同时确认所需 MCP 插件已经安装；CreaOne 不提供或代为安装插件。
            </p>
          )}

          {view.enabled && view.installations.length > 0 && (
            <div className="idea-installations" aria-label="检测到的 IDEA 版本">
              {view.installations.map(item => {
                const mcp = pluginSummary("MCP Server", item.mcpPlugin);
                const consolePlugin = pluginSummary("控制台读取", item.consolePlugin, "已检测到（需项目绑定）");
                return (
                  <article className="idea-installation" key={item.id}>
                    <div className="idea-installation-head">
                      <strong>{item.name || `IntelliJ IDEA ${item.version}`}</strong>
                      <span>{item.version}{item.build ? ` · ${item.build}` : ""}</span>
                    </div>
                    <div className="idea-plugin-grid">
                      <span className={mcp.ok ? "idea-check-ok" : "idea-check-warn"}>
                        {mcp.ok ? "✓" : "!"} {mcp.label}：{mcp.text}
                      </span>
                      <span className={consolePlugin.ok ? "idea-check-ok" : "idea-check-warn"}>
                        {consolePlugin.ok ? "✓" : "!"} {consolePlugin.label}：{consolePlugin.text}
                      </span>
                    </div>
                    {item.mcpPlugin?.installed && (
                      <div className="idea-plugin-kind">连接方式：{pluginKind(item)}</div>
                    )}
                    {(item.mcpPlugin?.installed || item.guidance || needsPlugin || item.consolePlugin?.installed) && (
                      <div className="idea-guidance">
                        {item.guidance || fallbackGuidance(item)}
                      </div>
                    )}
                    {item.consolePlugin?.installed && (
                      <div className="idea-guidance">
                        已检测到 Console Reader。该插件只提供日志读取，不能替代选区 MCP 或建立项目绑定；只有同时发现可严格绑定的兼容 MCP 端点时，内置连接器才会提供控制台工具。
                      </div>
                    )}
                    {item.configDir && <div className="idea-path">{item.configDir}</div>}
                  </article>
                );
              })}
            </div>
          )}

          {view.enabled && (
            <p className="idea-tip">
              验证时，请在对应项目工作区中打开 Agent 会话，在 IDEA 编辑器中选择一段代码，然后让该会话调用选区工具。
              设置页没有与会话关联的完整项目根路径，因此不提供直接读取选区的入口；标题无法验证完整路径时会拒绝执行。
            </p>
          )}

          {!view.enabled && (
            <div className="idea-disabled-note">
              关闭时不会启动桥接或改动 IDEA 插件。你已有的手动 IDEA MCP 服务仍按原来的开关独立工作。
            </div>
          )}
        </>
      )}
    </section>
  );
};
