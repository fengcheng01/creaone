/**
 * 设置中心 Tab 5：版本信息、轻量检查更新与双端无签名放行指引
 */

import React, { useEffect, useState } from "react";
import { useWorkbench } from "../../stores/workbench";
import {
  formatPlatformLabel,
  formatVersionTag,
  openExternalSafe
} from "../../utils/browserUpdate";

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

/** 将 downloads 键名映射为可读平台名称 */
function formatAssetPlatformLabel(key: string): string {
  const lower = key.toLowerCase();
  if (lower.includes("win")) return "Windows 安装包";
  if (lower.includes("mac") || lower.includes("darwin")) return "macOS 安装包";
  if (lower.includes("linux")) return "Linux 安装包";
  return key;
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
    saveUpdateConfig,
    checkAppUpdate,
    pushToast
  } = useWorkbench();

  const [feedUrlInput, setFeedUrlInput] = useState(
    "https://github.com/fengcheng01/creaone/releases/latest/download/latest.json"
  );
  const [autoCheckInput, setAutoCheckInput] = useState(true);
  const [openingExternal, setOpeningExternal] = useState(false);

  useEffect(() => {
    if (updateConfig) {
      setFeedUrlInput(updateConfig.feedUrl);
      setAutoCheckInput(updateConfig.autoCheckOnStartup);
    }
  }, [updateConfig]);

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

  /** 保存更新清单源与启动自检配置 */
  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    await saveUpdateConfig({
      feedUrl: feedUrlInput.trim(),
      autoCheckOnStartup: autoCheckInput
    });
  };

  const downloadEntries = updateCheckResult?.downloads
    ? Object.entries(updateCheckResult.downloads)
    : [];

  return (
    <>
      {/* 1. 当前版本与运行环境总览 */}
      <div className="ext-card about-hero-card">
        <div className="ext-top">
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div className="about-version-pill">{currentVersionText}</div>
            <div>
              <strong style={{ display: "block", fontSize: 13.5 }}>CreaOne 桌面工作台</strong>
              <span style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                运行平台：{platformText}
              </span>
            </div>
          </div>

          <button
            type="button"
            className="btn btn-accent"
            disabled={checkingUpdate}
            onClick={() => void checkAppUpdate({ feedUrl: feedUrlInput.trim() || undefined })}
          >
            {checkingUpdate ? "检查中…" : "立即检查更新"}
          </button>
        </div>

        <div style={{ fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.55 }}>
          支持通过 GitHub Releases 或团队内网静态 <code>latest.json</code> 清单进行轻量版本对比。检测到新版本后将温和提醒并引导下载，不进行后台静默强制替换。
        </div>
      </div>

      {/* 2. 更新检查结果或错误提示 */}
      {updateError && (
        <div className="ext-card" style={{ borderColor: "var(--red)" }}>
          <div className="ext-top">
            <strong style={{ color: "var(--red)" }}>检查更新失败</strong>
          </div>
          <div style={{ fontSize: 12, color: "var(--red)" }}>{updateError}</div>
        </div>
      )}

      {updateCheckResult && (
        <div
          className={`ext-card ${
            updateCheckResult.hasUpdate ? "about-result-card has-update" : "about-result-card up-to-date"
          }`}
        >
          <div className="ext-top">
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span className={`source-tag ${updateCheckResult.hasUpdate ? "team" : "builtin"}`}>
                {updateCheckResult.hasUpdate ? "发现可用新版本" : "已是最新版本"}
              </span>
              <strong>
                {formatVersionTag(updateCheckResult.currentVersion)} →{" "}
                {formatVersionTag(updateCheckResult.latestVersion)}
              </strong>
            </div>
            <span style={{ fontSize: 11, fontFamily: "var(--font-mono)", color: "var(--text-muted)" }}>
              检测时间：{formatDateTime(updateCheckResult.checkedAt)}
            </span>
          </div>

          {updateCheckResult.publishedAt && (
            <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              发布时间：{formatDateTime(updateCheckResult.publishedAt)}
            </div>
          )}

          {updateCheckResult.notes && (
            <div className="about-release-notes">{updateCheckResult.notes}</div>
          )}

          {updateCheckResult.hasUpdate && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              {updateCheckResult.downloadUrl && (
                <button
                  type="button"
                  className="btn btn-accent"
                  disabled={openingExternal}
                  onClick={() => void handleOpenExternalUrl(updateCheckResult.downloadUrl!)}
                >
                  ⬇ 下载当前平台安装包
                </button>
              )}

              {downloadEntries.map(([key, asset]) => (
                <button
                  key={key}
                  type="button"
                  className="btn btn-subtle"
                  disabled={openingExternal}
                  title={asset.sha256 ? `SHA-256: ${asset.sha256}` : asset.fileName}
                  onClick={() => void handleOpenExternalUrl(asset.url)}
                >
                  {formatAssetPlatformLabel(key)}（{asset.fileName}）
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 3. 更新源与启动检查配置 */}
      <form className="ext-card" onSubmit={handleSaveConfig}>
        <div className="ext-top">
          <strong>更新源与自动检测配置</strong>
          <span className="source-tag">持久化配置</span>
        </div>

        <div className="form-grid">
          <label className="form-field">
            <span className="form-label">版本清单 URL（latest.json）</span>
            <input
              type="text"
              className="form-input"
              style={{ fontFamily: "var(--font-mono)", fontSize: 12 }}
              value={feedUrlInput}
              onChange={(e) => setFeedUrlInput(e.target.value)}
              placeholder="https://github.com/fengcheng01/creaone/releases/latest/download/latest.json"
              required
            />
          </label>

          <label className="about-checkbox-row">
            <input
              type="checkbox"
              checked={autoCheckInput}
              onChange={(e) => setAutoCheckInput(e.target.checked)}
              style={{ accentColor: "var(--accent)" }}
            />
            <span>启动桌面端并连接本地 Runtime 后自动静默检查一次更新</span>
          </label>
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button
            type="button"
            className="btn btn-subtle"
            disabled={checkingUpdate || !feedUrlInput.trim()}
            onClick={() => void checkAppUpdate({ feedUrl: feedUrlInput.trim() })}
          >
            用当前地址检测
          </button>
          <button type="submit" className="btn btn-accent" disabled={savingUpdateConfig}>
            {savingUpdateConfig ? "保存中…" : "保存配置"}
          </button>
        </div>
      </form>

      {/* 4. Win / Mac 无商业签名首次安装放行指引 */}
      <div className="ext-card">
        <div className="ext-top">
          <strong>首次安装无签名放行指引（团队内测版）</strong>
          <span className="source-tag builtin">Win / Mac 两步放行</span>
        </div>
        <div style={{ fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.5 }}>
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
            <strong>🍎 macOS（Gatekeeper 门禁）</strong>
            <ol>
              <li>
                将 <code>CreaOne.app</code> 拖入「应用程序」后首次右键点击打开；若提示无法验证开发者，先点「完成/取消」。
              </li>
              <li>
                打开 <b>系统设置 → 隐私与安全性</b>，在下方点击 <b>仍要打开（Open Anyway）</b> 并输入开机密码确认。
              </li>
            </ol>
          </div>
        </div>
      </div>
    </>
  );
};
