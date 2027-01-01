/**
 * 设置中心 Tab 5：版本信息、轻量检查更新与双端无签名放行指引
 */

import React, { useEffect, useMemo, useState } from "react";
import { useWorkbench } from "../../stores/workbench";
import { useUnsavedChangesGuard } from "../../hooks/useUnsavedChangesGuard";
import {
  formatReleaseNotes,
  formatPlatformLabel,
  formatUpdateProgress,
  formatUpdateStageText,
  formatVersionTag,
  openExternalSafe,
  updateTaskView
} from "../../utils/browserUpdate";
import { UpdateInstallConfirmDialog } from "../UpdateInstallConfirmDialog";

const UPDATE_STEPS = ["下载", "校验", "安装", "重启"];

/** 格式化检查时间或发布时间 */
function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  return new Date(ts).toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  });
}

export const AboutUpdateTab: React.FC = () => {
  const {
    health,
    platformInfo,
    updateConfig,
    updateCheckResult,
    checkingUpdate,
    savingUpdateConfig,
    updateError,
    appUpdateDownload,
    updateRollback,
    saveUpdateConfig,
    checkAppUpdate,
    downloadAppUpdate,
    cancelAppUpdateDownload,
    installAppUpdate,
    openUpdatePackage,
    pushToast
  } = useWorkbench();

  const [autoCheckInput, setAutoCheckInput] = useState(true);
  const [openingExternal, setOpeningExternal] = useState(false);
  const [pendingUpdateAction, setPendingUpdateAction] = useState<"install" | "open" | null>(null);

  useEffect(() => {
    if (updateConfig) {
      setAutoCheckInput(updateConfig.autoCheckOnStartup);
    }
  }, [updateConfig]);
  useUnsavedChangesGuard(
    Boolean(updateConfig) && autoCheckInput !== updateConfig?.autoCheckOnStartup,
    "更新检查偏好",
    "settings",
  );

  const currentVersionText = formatVersionTag(
    updateCheckResult?.currentVersion ?? health?.version ?? platformInfo?.version
  );
  const platformText = formatPlatformLabel(platformInfo?.platform);

  /** 安全跳转到安装包或 Release 下载地址 */
  const handleOpenExternalUrl = async (url: string) => {
    if (openingExternal) return;
    setOpeningExternal(true);
    try {
      const res = await openExternalSafe(url, window.creaoneHost);
      if (!res.ok) {
        pushToast(res.error || "无法打开外部下载地址", "error");
      }
    } finally {
      setOpeningExternal(false);
    }
  };

  /** 保存自动检查配置（更新源由部署方配置，界面不展示） */
  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    await saveUpdateConfig({ autoCheckOnStartup: autoCheckInput });
  };

  const releaseNotes = useMemo(() => formatReleaseNotes(updateCheckResult?.notes), [updateCheckResult?.notes]);
  const updateBlockedReason = updateCheckResult?.updateBlockedReason ?? null;
  const updateBlockedCode = updateCheckResult?.updateBlockedCode ?? null;

  /** 桌面宿主支持在应用内完成下载与安装时，用进度条替代跳转浏览器下载 */
  const inAppUpdateSupported = Boolean(
    window.creaoneHost?.downloadUpdate && window.creaoneHost?.installUpdate
  );
  const downloadAsset = updateCheckResult?.download ?? null;
  const task = updateTaskView(appUpdateDownload, updateCheckResult);
  const downloadState = appUpdateDownload;
  const flowPhase = downloadState && downloadState.phase !== "idle" ? downloadState.phase : null;
  const progressView = formatUpdateProgress(downloadState?.received ?? 0, downloadState?.total ?? null);
  const downloading = flowPhase === "downloading" || flowPhase === "verifying";
  const flowBusy = task.busy;
  // 只有下载与解压阶段拥有可靠百分比；校验与重启阶段显示不确定进度动画。
  const determinate =
    (flowPhase === "downloading" || flowPhase === "staging") && progressView.percent !== null;
  const flowPercent = determinate ? progressView.percent : null;
  const activeStep =
    flowPhase === "downloading"
      ? 0
      : flowPhase === "verifying"
        ? 1
        : flowPhase === "preparing" || flowPhase === "staging"
          ? 2
          : flowPhase === "restarting"
            ? 3
            : -1;
  const doneSteps =
    flowPhase === "verifying"
      ? 1
      : flowPhase === "preparing" || flowPhase === "staging"
        ? 2
        : flowPhase === "restarting"
          ? 3
          : flowPhase === "ready"
            ? 2
            : 0;
  const stageText = flowPhase
    ? formatUpdateStageText(
        flowPhase,
        downloadState?.received ?? 0,
        downloadState?.total ?? null,
        downloadState?.bytesPerSecond ?? null
      )
    : "";

  return (
    <>
      {/* 1. 当前版本与运行环境总览 */}
      <div className="ext-card about-hero-card">
        <div className="ext-top">
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div className="about-version-pill">{currentVersionText}</div>
            <div>
              <strong style={{ display: "block", fontSize: "var(--ui-font-size)" }}>CreaOne 桌面工作台</strong>
              <span style={{ fontSize: "var(--ui-font-detail)", color: "var(--text-secondary)" }}>
                运行平台：{platformText}
              </span>
            </div>
          </div>

          <button
            type="button"
            className="btn btn-accent"
            disabled={checkingUpdate}
            onClick={() => void checkAppUpdate()}
          >
            {checkingUpdate ? "检查中…" : "立即检查更新"}
          </button>
        </div>

        <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-secondary)", lineHeight: 1.55 }}>
          {inAppUpdateSupported
            ? "检测到新版本后可在应用内下载并校验安装包，下载、校验与安装全程显示进度，重启前会由你确认，不做后台静默替换。"
            : "当前运行方式不支持应用内下载，将引导到浏览器下载安装包；桌面端可在应用内完成下载与重启安装。"}
        </div>
      </div>

      {/* macOS 自动回滚结果：只提示一次，并保留手动安装入口 */}
      {updateRollback && (
        <div className="ext-card about-result-card has-update" role="alert">
          <div className="ext-top">
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span className="source-tag team">更新失败</span>
              <strong>更新失败，已恢复旧版</strong>
            </div>
            <span style={{ fontSize: "var(--ui-font-xs)", fontFamily: "var(--font-mono)", color: "var(--text-muted)" }}>
              {formatDateTime(updateRollback.at)}
            </span>
          </div>
          <p style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-secondary)", lineHeight: 1.6, margin: 0 }}>
            {updateRollback.version
              ? `${formatVersionTag(updateRollback.version)} `
              : ""}
            {updateRollback.reason === "ready_timeout"
              ? "启动后未能确认工作台就绪，CreaOne 已自动恢复旧版。"
              : updateRollback.reason === "install_failed"
                ? "替换应用包时失败，CreaOne 已自动恢复旧版。"
                : "新版本未能正常启动，CreaOne 已自动恢复旧版。"}
            {updateRollback.packagePath
              ? "可打开已下载的安装包手动重试。"
              : "请重新检查更新后再试。"}
          </p>
          <div className="about-update-actions">
            {updateRollback.packagePath && (
              <button
                type="button"
                className="btn btn-accent"
                onClick={() => void openUpdatePackage(updateRollback.packagePath ?? undefined)}
              >
                📦 打开安装包
              </button>
            )}
            <button type="button" className="btn btn-subtle" onClick={() => void checkAppUpdate()}>
              重新检查更新
            </button>
          </div>
        </div>
      )}

      {/* 2. 更新检查结果或错误提示 */}
      {updateError && (
        <div className="ext-card" style={{ borderColor: "var(--red)" }}>
          <div className="ext-top">
            <strong style={{ color: "var(--red)" }}>检查更新失败</strong>
          </div>
          <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--red)" }}>{updateError}</div>
        </div>
      )}

      {task.notice && downloadState && (
        <div className="ext-card about-update-hint" role="status">
          {formatVersionTag(downloadState.version)} · {task.notice}
        </div>
      )}

      {updateCheckResult && (
        <div
          className={`ext-card ${
            updateCheckResult.hasUpdate
              ? "about-result-card has-update"
              : updateBlockedReason
                ? "about-result-card update-blocked"
                : "about-result-card up-to-date"
          }`}
        >
          <div className="ext-top">
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span className={`source-tag ${updateCheckResult.hasUpdate || updateBlockedReason ? "team" : "builtin"}`}>
                {updateCheckResult.hasUpdate
                  ? "发现可用新版本"
                  : updateBlockedReason
                    ? updateBlockedCode === "macos-architecture"
                      ? "不再提供 Intel Mac 安装包"
                      : "需要更高版本的 macOS"
                    : "已是最新版本"}
              </span>
              <strong>
                {updateCheckResult.hasUpdate || updateBlockedReason
                  ? `${formatVersionTag(updateCheckResult.currentVersion)} → ${formatVersionTag(updateCheckResult.latestVersion)}`
                  : formatVersionTag(updateCheckResult.currentVersion)}
              </strong>
            </div>
            <span style={{ fontSize: "var(--ui-font-xs)", fontFamily: "var(--font-mono)", color: "var(--text-muted)" }}>
              检测时间：{formatDateTime(updateCheckResult.checkedAt)}
            </span>
          </div>

          {updateCheckResult.publishedAt && (
            <div style={{ fontSize: "var(--ui-font-detail)", color: "var(--text-muted)" }}>
              发布时间：{formatDateTime(updateCheckResult.publishedAt)}
            </div>
          )}

          {updateBlockedReason && (
            <div className="about-update-hint" role="status">
              {updateBlockedReason}
            </div>
          )}

          <div className="about-verification-details" aria-label="更新校验说明">
            <div><span>更新来源</span><strong>由部署方配置的 HTTPS 更新源</strong></div>
            <div><span>平台匹配</span><strong>{platformText} · 版本与架构由当前清单筛选</strong></div>
            <div><span>完整性</span><strong>安装包须匹配清单 SHA-256；正式包要求 Ed25519 清单验签</strong></div>
            {downloadAsset?.sha256 && (
              <div>
                <span>目标摘要</span>
                <code title={downloadAsset.sha256}>{downloadAsset.sha256.slice(0, 16)}…</code>
              </div>
            )}
          </div>

          {(updateCheckResult.hasUpdate || updateBlockedReason) && releaseNotes.items.length > 0 && (
            <div className="about-release-block">
              <div className="about-release-title">更新日志</div>
              <ul className="about-release-notes">
                {releaseNotes.items.map((item, index) => (
                  <li key={`${index}-${item}`}>{item}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {!updateBlockedReason && (flowBusy || task.ready || updateCheckResult?.hasUpdate) && (
        <div className="ext-card about-result-card has-update">
          {(flowBusy || task.ready) && downloadState && (
            <strong>更新任务 {formatVersionTag(downloadState.version)}</strong>
          )}
          <div className="about-update-actions">
            {flowBusy || task.ready || (inAppUpdateSupported && downloadAsset) ? (
              <>
                {(flowBusy || task.ready) && (
                  <div className="about-update-steps" aria-label="更新进度步骤">
                    {UPDATE_STEPS.map((label, index) => (
                      <span
                        key={label}
                        className={`about-update-step${index === activeStep ? " is-active" : ""}${
                          index < doneSteps ? " is-done" : ""
                        }`}
                        aria-current={index === activeStep ? "step" : undefined}
                      >
                        {index < doneSteps ? "✓" : index + 1} {label}
                      </span>
                    ))}
                  </div>
                )}

                {flowBusy ? (
                  <>
                    <div
                      className={`about-update-progress${determinate ? "" : " is-indeterminate"}`}
                      role="progressbar"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={flowPercent ?? undefined}
                      aria-label="更新进度"
                    >
                      <div
                        className="about-update-progress-fill"
                        style={{ width: `${flowPercent ?? 40}%` }}
                      />
                    </div>
                    <div className="about-update-progress-row">
                      <span className="about-update-hint">{stageText}</span>
                      {downloading && (
                        <button
                          type="button"
                          className="btn btn-subtle"
                          onClick={() => void cancelAppUpdateDownload()}
                        >
                          取消下载
                        </button>
                      )}
                    </div>
                  </>
                ) : task.ready && downloadState ? (
                  <div className="about-update-progress-row">
                    {downloadState.requiresManualInstall ? (
                      <>
                        <button type="button" className="btn btn-accent" onClick={() => setPendingUpdateAction("open")}>
                          📦 打开安装包
                        </button>
                        <span className="about-update-hint">自动安装没有完成，请手动运行已下载的安装包</span>
                      </>
                    ) : (
                      <>
                        <button type="button" className="btn btn-accent" onClick={() => setPendingUpdateAction("install")}>
                          ⟳ 重启并安装
                        </button>
                        <span className="about-update-hint">{stageText}</span>
                      </>
                    )}
                  </div>
                ) : (
                  <div className="about-update-progress-row">
                    <button type="button" className="btn btn-accent" onClick={() => void downloadAppUpdate()}>
                      ⬇ 下载更新
                    </button>
                    <span className="about-update-hint">
                      全程显示下载、校验与安装进度，完成后由你确认重启，不做后台静默替换
                    </span>
                  </div>
                )}

                {downloadState?.error && (
                  <span className="about-update-hint" style={{ color: "var(--red)" }}>
                    {downloadState.error}
                  </span>
                )}
              </>
            ) : (
              updateCheckResult?.downloadUrl && (
                <>
                  <button
                    type="button"
                    className="btn btn-accent"
                    disabled={openingExternal}
                    onClick={() => void handleOpenExternalUrl(updateCheckResult.downloadUrl!)}
                  >
                    ⬇ 下载更新
                  </button>
                  <span className="about-update-hint">
                    当前运行方式不支持应用内安装，将打开浏览器下载安装包
                  </span>
                </>
              )
            )}
          </div>
        </div>
      )}

      {/* 3. 更新源与自动检查配置 */}
      <form className="ext-card" onSubmit={handleSaveConfig}>
        <div className="ext-top">
          <strong>更新源与自动检测配置</strong>
          <span className="source-tag">持久化配置</span>
        </div>

        <div className="form-grid">
          <p style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-secondary)", lineHeight: 1.6, margin: 0 }}>
            更新源由部署方统一配置，界面不展示也无需填写；团队使用内网镜像时，由管理员在启动应用前配置好即可。
          </p>

          <label className="about-checkbox-row">
            <input
              type="checkbox"
              checked={autoCheckInput}
              onChange={(e) => setAutoCheckInput(e.target.checked)}
              style={{ accentColor: "var(--accent)" }}
            />
            <span>桌面端自动检查更新（默认每 4 小时，只提醒，不自动下载）</span>
          </label>
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button type="submit" className="btn btn-accent" disabled={savingUpdateConfig}>
            {savingUpdateConfig ? "保存中…" : "保存配置"}
          </button>
        </div>
      </form>

      {/* 4. Win / Mac 无商业签名首次安装放行指引 */}
      <details className="ext-card about-install-details">
        <summary className="ext-top">
          <strong>首次安装无签名放行指引（团队内测版）</strong>
          <span className="source-tag builtin">Win / Mac 两步放行</span>
        </summary>
        <div className="about-install-details-body">
          <div style={{ fontSize: "var(--ui-font-control)", color: "var(--text-secondary)", lineHeight: 1.55 }}>
            当前内测包暂未购买商业代码签名证书，首次运行若被系统安全策略拦截，请按对应平台两步放行即可正常使用：
          </div>
          <div className="about-guide-grid">
            <div className="about-guide-box">
              <strong>🪟 Windows（SmartScreen 筛选器）</strong>
              <ol>
                <li>
                  双击 <code>.exe</code> 安装包弹出蓝框提示“Windows 已保护你的电脑”时，点击左侧{" "}
                  <b>更多信息（More info）</b>。
                </li>
                <li>
                  随后点击底部出现的 <b>仍要运行（Run anyway）</b> 按钮即可完成安装。
                </li>
              </ol>
            </div>
            <div className="about-guide-box">
              <strong>🍎 macOS（Apple 芯片 arm64，macOS 15.0 及以上）</strong>
              <ol>
                <li>
                  下载 <code>CreaOne-&lt;版本&gt;-mac-arm64.dmg</code>；后续版本不再提供 Intel Mac 安装包。
                  将 <code>CreaOne.app</code> 拖入「应用程序」后首次双击若提示无法验证开发者，先点「完成/取消」。
                </li>
                <li>
                  打开 <b>系统设置 → 隐私与安全性</b>，在下方点击 <b>仍要打开（Open Anyway）</b> 并输入开机密码确认。
                </li>
              </ol>
            </div>
          </div>
        </div>
      </details>

      <UpdateInstallConfirmDialog
        open={pendingUpdateAction !== null}
        action={pendingUpdateAction ?? "install"}
        download={downloadState}
        result={updateCheckResult}
        platformText={platformText}
        onCancel={() => setPendingUpdateAction(null)}
        onConfirm={() => {
          const action = pendingUpdateAction;
          setPendingUpdateAction(null);
          if (action === "open") void openUpdatePackage();
          else if (action === "install") void installAppUpdate();
        }}
      />
    </>
  );
};
