/**
 * Wave 2 工作浏览器 URL 校验、SSE 接管状态归并与轻量更新检查纯函数工具模块
 */

import type {
  BrowserActionReceipt,
  BrowserSessionState,
  CreaOneHostBridge,
  SseBrowserHandoffRequiredPayload,
  SseBrowserHandoffResolvedPayload,
  UpdateCheckResult
} from "../types/contract.ts";

/**
 * 规范化并安全校验工作浏览器目标 URL：
 * - 严格拒绝 javascript: / file: / data: / chrome: / about: / vbscript: 等非 http/https 协议
 * - 对无协议头的域名/本地地址自动补全 https://
 */
export function normalizeBrowserUrl(
  rawUrl: string
): { ok: true; url: string } | { ok: false; message: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, message: "请输入要访问的网页地址" };
  }

  // 检测显式协议头（如 javascript:、file:、data:、chrome:、ftp: 等）
  const explicitSchemeMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/);
  let candidate = trimmed;

  if (explicitSchemeMatch) {
    const scheme = explicitSchemeMatch[1].toLowerCase();
    // 排除 localhost:3000 或 127.0.0.1:8080 这类“主机名:端口”被误判为协议的情况
    const afterColon = explicitSchemeMatch[2];
    const looksLikeHostPort =
      /^[a-zA-Z0-9.-]+$/.test(explicitSchemeMatch[1]) && /^\d+(\/.*|\?.*|#.*)?$/.test(afterColon);

    if (looksLikeHostPort) {
      candidate = `http://${trimmed}`;
    } else if (scheme !== "http" && scheme !== "https") {
      return {
        ok: false,
        message: `安全门禁已拦截协议「${scheme}:」，仅允许访问 http:// 或 https:// 网页`
      };
    } else if (!/^https?:\/\//i.test(trimmed)) {
      return {
        ok: false,
        message: "请输入完整的 http:// 或 https:// 网址"
      };
    }
  } else if (trimmed.startsWith("//")) {
    candidate = `https:${trimmed}`;
  } else {
    // 对回环地址默认补 http://，其余公网域名默认补 https://
    const isLocalHost = /^(localhost|127\.0\.0\.1|\[::1\])([:/?#]|$)/i.test(trimmed);
    candidate = `${isLocalHost ? "http" : "https"}://${trimmed}`;
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return {
        ok: false,
        message: `仅允许 http:// 或 https:// 协议（当前为 ${parsed.protocol}）`
      };
    }
    if (!parsed.hostname) {
      return { ok: false, message: "请输入有效的网页主机名" };
    }
    return { ok: true, url: parsed.toString() };
  } catch {
    return { ok: false, message: "网页地址格式无效，请检查后重试" };
  }
}

/** 规范化更新配置补丁中的 feedUrl，确保提交给后端的始终是带协议的完整 http/https 地址 */
export function normalizeUpdateFeedPatch<T extends { feedUrl?: string }>(
  patch: T
): { ok: true; patch: T } | { ok: false; message: string } {
  if (patch.feedUrl === undefined) {
    return { ok: true, patch };
  }
  const normalized = normalizeBrowserUrl(patch.feedUrl);
  if (!normalized.ok) {
    return normalized;
  }
  return { ok: true, patch: { ...patch, feedUrl: normalized.url } };
}

/**
 * 收到 browser_handoff_required SSE 时合并生成最新 BrowserSessionState
 * 若当前已有同会话状态，完整保留截图、语义元素、标题与 observationId
 */
export function mergeBrowserStateOnHandoffRequired(
  prev: BrowserSessionState | null,
  payload: SseBrowserHandoffRequiredPayload
): BrowserSessionState {
  const now = new Date().toISOString();
  if (prev && prev.sessionId === payload.sessionId) {
    return {
      ...prev,
      supported: true,
      mode: payload.mode,
      isOpen: true,
      isVisible: true,
      url: payload.url || prev.url,
      handoffRequired: true,
      handoffReason: payload.reason || "请完成登录或验证操作后交还给 Agent",
      error: null,
      updatedAt: now
    };
  }
  return {
    sessionId: payload.sessionId,
    supported: true,
    mode: payload.mode,
    isOpen: true,
    isVisible: true,
    url: payload.url || "",
    title: "",
    handoffRequired: true,
    handoffReason: payload.reason || "请完成登录或验证操作后交还给 Agent",
    lastObservationId: null,
    screenshotDataUrl: null,
    elements: [],
    error: null,
    updatedAt: now
  };
}

/**
 * 收到 browser_handoff_resolved SSE 时清除人工接管标记并同步 URL
 */
export function mergeBrowserStateOnHandoffResolved(
  prev: BrowserSessionState | null,
  payload: SseBrowserHandoffResolvedPayload
): BrowserSessionState | null {
  if (!prev || prev.sessionId !== payload.sessionId) {
    return prev;
  }
  return {
    ...prev,
    url: payload.url || prev.url,
    handoffRequired: false,
    handoffReason: null,
    updatedAt: new Date().toISOString()
  };
}

/** 字节数的简短展示（KB / MB / GB）。 */
function formatUpdateSize(value: number): string {
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(0, Math.round(value / 1024))} KB`;
}

/**
 * 应用内更新下载进度的展示数据：总长度未知时 percent 为 null，text 用于进度行说明。
 */
export function formatUpdateProgress(
  received: number,
  total: number | null
): { percent: number | null; text: string } {
  const downloaded = Number.isFinite(received) && received > 0 ? received : 0;
  if (!total || !Number.isFinite(total) || total <= 0) {
    return { percent: null, text: `已下载 ${formatUpdateSize(downloaded)}` };
  }
  const percent = Math.min(100, Math.max(0, Math.round((downloaded / total) * 100)));
  return { percent, text: `${formatUpdateSize(downloaded)} / ${formatUpdateSize(total)}` };
}

/** 下载速率文案；无有效速率时返回空字符串，由调用方决定是否隐藏。 */
export function formatUpdateSpeed(bytesPerSecond: number | null | undefined): string {
  const speed = Number(bytesPerSecond);
  if (!Number.isFinite(speed) || speed <= 0) return "";
  if (speed >= 1024 ** 2) return `${(speed / 1024 ** 2).toFixed(1)} MB/s`;
  return `${Math.max(1, Math.round(speed / 1024))} KB/s`;
}

/** 预计剩余下载时间；已下载完或缺少总量/速率时返回空字符串。 */
export function formatUpdateEta(
  received: number,
  total: number | null | undefined,
  bytesPerSecond: number | null | undefined
): string {
  const rate = Number(bytesPerSecond);
  if (!total || !Number.isFinite(total) || total <= 0 || !Number.isFinite(rate) || rate <= 0) return "";
  const downloaded = Number.isFinite(received) && received > 0 ? received : 0;
  const remaining = total - downloaded;
  if (remaining <= 0) return "";
  const seconds = Math.ceil(remaining / rate);
  if (seconds < 60) return `${seconds} 秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return `${Math.floor(seconds / 3600)} 小时 ${Math.floor((seconds % 3600) / 60)} 分`;
}

/** 更新流程阶段：下载、校验、安装准备、解压暂存与重启。 */
export type UpdateFlowPhase =
  | "downloading"
  | "verifying"
  | "ready"
  | "preparing"
  | "staging"
  | "restarting";

/** 把更新阶段与字节进度转成完整可读的进度说明，设置页与侧栏提示共用。 */
export function formatUpdateStageText(
  phase: UpdateFlowPhase,
  received: number,
  total: number | null,
  bytesPerSecond?: number | null
): string {
  if (phase === "downloading") {
    const progress = formatUpdateProgress(received, total);
    const parts = [
      progress.percent === null
        ? progress.text
        : `正在下载 ${progress.percent}%（${progress.text}）`
    ];
    const speed = formatUpdateSpeed(bytesPerSecond);
    if (speed) parts.push(speed);
    const eta = formatUpdateEta(received, total, bytesPerSecond);
    if (eta) parts.push(`剩余约 ${eta}`);
    return parts.join(" · ");
  }
  if (phase === "verifying") return "正在校验安装包完整性…";
  if (phase === "preparing") return "正在准备安装更新，请稍候…";
  if (phase === "staging") {
    const downloaded = Number.isFinite(received) && received > 0 ? received : 0;
    if (!total || !Number.isFinite(total) || total <= 0) {
      return downloaded > 0
        ? `正在解压并准备新版本（已处理 ${formatUpdateSize(downloaded)}）…`
        : "正在解压并准备新版本…";
    }
    const percent = Math.min(100, Math.max(0, Math.round((downloaded / total) * 100)));
    return `正在解压并准备新版本 ${percent}%（${formatUpdateSize(downloaded)} / ${formatUpdateSize(total)}）…`;
  }
  if (phase === "restarting") return "正在重启并完成安装，CreaOne 会自动重新打开…";
  return "安装包已下载并校验完成，点击「重启并安装」即可完成升级";
}

/**
 * 判断左下角温和版本更新提示条是否应当显示
 */
export function shouldShowUpdateBanner(
  result: UpdateCheckResult | null,
  dismissed: boolean
): boolean {
  return Boolean(result && result.hasUpdate && !dismissed);
}

/**
 * 统一格式化版本号展示标签（确保带小写 v 前缀）
 */
export function formatVersionTag(version: string | null | undefined): string {
  const raw = (version ?? "").trim();
  if (!raw) return "v0.1.0";
  if (/^v/i.test(raw)) return `v${raw.slice(1)}`;
  return `v${raw}`;
}

/**
 * 格式化当前宿主平台展示名称
 */
export function formatPlatformLabel(platform?: string | null): string {
  if (platform === "win32") return "Windows (win32)";
  if (platform === "darwin") return "macOS (darwin)";
  if (platform === "linux") return "Linux (linux)";
  if (typeof navigator !== "undefined") {
    const ua = navigator.userAgent.toLowerCase();
    if (ua.includes("mac")) return "macOS (Web 预览)";
    if (ua.includes("win")) return "Windows (Web 预览)";
    if (ua.includes("linux")) return "Linux (Web 预览)";
  }
  return "桌面运行环境";
}

/** 将更新清单 downloads 键名映射为可读平台与芯片架构名称 */
export function formatAssetPlatformLabel(key: string): string {
  const lower = key.trim().toLowerCase();
  if (lower === "darwin-arm64" || (lower.includes("darwin") && lower.includes("arm64"))) {
    return "macOS 安装包（Apple 芯片 arm64）";
  }
  if (lower === "darwin-x64" || (lower.includes("darwin") && lower.includes("x64"))) {
    return "macOS 安装包（不再提供 Intel 版本）";
  }
  if (lower.includes("mac") || lower.includes("darwin")) {
    return "macOS 安装包";
  }
  if (lower.includes("win")) {
    return lower.includes("arm64") ? "Windows 安装包（arm64）" : "Windows 安装包（x64）";
  }
  if (lower.includes("linux")) {
    return "Linux 安装包";
  }
  return key;
}

/** 发布说明解析结果：可直接展示的纯文本条目。 */
export interface ReleaseNotesView {
  items: string[];
}

/** 去掉 Markdown 强调、代码标记与列表符号，得到可直接展示的纯文本。 */
function stripMarkdownMarks(text: string): string {
  return text
    .replace(/`+/g, "")
    .replace(/\*\*|__/g, "")
    .replace(/^\s*[-*+]\s+/, "")
    .replace(/^\s*\d+[.)]\s+/, "")
    .replace(/^#+\s*/, "")
    .replace(/\s+[*_]{1,2}$/, "")
    .trim();
}

/**
 * 解析发布说明：GitHub 自动生成的说明常常只有一行「**Full Changelog**: 链接」，
 * 这类没有正文的链接行直接忽略；其余内容去掉 Markdown 标记后作为日志条目展示。
 */
export function formatReleaseNotes(notes: string | null | undefined): ReleaseNotesView {
  const items: string[] = [];
  for (const raw of String(notes ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const changelog = /^[*_\s]*full changelog[*_\s]*[:：]\s*(\S+)/iu.exec(line);
    if (changelog) continue;
    const markdownLink = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/u.exec(line);
    if (markdownLink) {
      const label = stripMarkdownMarks(markdownLink[1]);
      if (label) items.push(label);
      continue;
    }
    const bareUrl = /^(https?:\/\/\S+)$/u.exec(line);
    if (bareUrl) continue;
    const text = stripMarkdownMarks(line);
    if (!text) continue;
    items.push(text);
  }
  return { items };
}

/**
 * 安全外部打开链接：
 * - 严格限定仅允许 http: / https: 协议
 * - 优先通过 Electron Preload window.creaoneHost.openExternal 打开系统默认浏览器
 * - 无宿主桥时在浏览器环境回退 window.open
 */
export async function openExternalSafe(
  url: string,
  hostBridge?: Pick<CreaOneHostBridge, "openExternal"> | null
): Promise<{ ok: boolean; error?: string }> {
  const trimmed = url.trim();
  if (!trimmed) {
    return { ok: false, error: "下载或外链地址为空" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "外部链接格式无效" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      error: `安全策略禁止外部打开非 HTTP/HTTPS 链接（${parsed.protocol}）`
    };
  }

  const safeHref = parsed.toString();
  if (hostBridge?.openExternal) {
    try {
      const res = await hostBridge.openExternal(safeHref);
      return res.opened
        ? { ok: true }
        : { ok: false, error: "系统未能打开该外部链接" };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "调用系统浏览器打开链接失败"
      };
    }
  }

  if (typeof window !== "undefined" && typeof window.open === "function") {
    window.open(safeHref, "_blank", "noopener,noreferrer");
    return { ok: true };
  }

  return { ok: false, error: "当前运行环境不支持外部链接打开" };
}

const browserActionLabels: Record<string, string> = {
  click: "点击", type: "输入", press: "按键", select: "选择", scroll: "滚动", back: "返回", reload: "刷新", fill_form: "批量填表"
};

const browserReceiptLabels: Record<BrowserActionReceipt["state"], string> = {
  dispatched: "输入已交给页面，效果需要重新观察确认；不要重复提交或发送",
  not_dispatched: "页面没有收到输入，修正原因并重新观察后可以重试",
  unknown: "可能已经发出但无法确认，不要重复；先重新观察确认结果，无法确认时请人工检查"
};

/** 浏览器面板上「最近动作回执」的一行说明：只区分三种状态，不把结果未知的动作说成成功或失败。 */
export function browserReceiptText(receipt: BrowserActionReceipt): string {
  const target = receipt.targetName ? `「${receipt.targetName}」` : "";
  const reason = receipt.error ? `（${receipt.error}）` : "";
  return `${browserActionLabels[receipt.action] ?? receipt.action}${target}：${browserReceiptLabels[receipt.state]}${reason}`;
}

/** 主进程任务独立于版本清单。清单只决定就绪包是否仍可安装。 */
export function updateTaskView(
  task: { version: string; phase: string } | null,
  result: UpdateCheckResult | null
) {
  const busy = Boolean(task && task.phase !== "idle" && task.phase !== "ready");
  const matching = Boolean(result?.hasUpdate && result.latestVersion === task?.version);
  const ready = task?.phase === "ready" && matching;
  const notice = task?.phase === "ready" && !matching
    ? result
      ? "此安装包已不在当前更新清单中，请按最新检查结果操作"
      : "安装包已下载，等待联网核验版本，请重新检查更新"
    : null;
  return { busy, ready, notice };
}

/** 订阅后的实时事件（包括取消时的 null）优先于可能迟到的初始快照。 */
export function observeUpdateTask(
  host: Pick<CreaOneHostBridge, "getUpdateState" | "onUpdateState">,
  apply: Parameters<NonNullable<CreaOneHostBridge["onUpdateState"]>>[0]
) {
  let current = true;
  let receivedEvent = false;
  const stop = host.onUpdateState?.(state => {
    receivedEvent = true;
    if (current) apply(state);
  });
  void host.getUpdateState?.().then(state => {
    if (current && !receivedEvent) apply(state);
  }).catch(() => undefined);
  return () => {
    current = false;
    stop?.();
  };
}

/** 让同一份一次性异步结果可被重复订阅，避免 React StrictMode 双重挂载时丢掉结果。 */
export function createOneTimeLoader<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | null = null;
  return () => {
    if (!pending) pending = Promise.resolve().then(load);
    return pending;
  };
}
