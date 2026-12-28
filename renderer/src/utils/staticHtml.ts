import type { HtmlPreviewResourceSummary, HtmlVisualPreview } from "../types/contract";

/** 预览视口比例模式：适应窗口或原始 1:1 比例 */
export type HtmlViewportMode = "fit" | "actual";

/** 注入预览 iframe 文档顶部的强制内容安全策略（与后端构建器保持一致） */
export const HTML_PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "connect-src 'none'",
  "media-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

export interface HtmlViewportLayout {
  mode: HtmlViewportMode;
  scale: number;
  percent: number;
  scaled: boolean;
  scrollableX: boolean;
  frameWidth: number;
  frameHeight: number;
  designWidth: number;
}

export interface HtmlPreviewNoticeItem {
  key: string;
  label: string;
  samples?: string[];
  tone: "warn" | "info";
}

export interface HtmlPreviewNoticeSummary {
  headline: string;
  items: HtmlPreviewNoticeItem[];
  hasWarnings: boolean;
  totalBlocked: number;
}

/**
 * 计算 HTML 静态视觉预览在给定视口容器内的尺寸与缩放比例。
 * - 两个模式共用同一设计视口宽度（Math.max(containerWidth, designWidth)），避免切换时触发响应式重新排版。
 * - 原始比例模式：1:1 像素渲染，超出容器宽度的部分在预览容器内部横向滚动查看，纵向滚动由 iframe 自身承担。
 * - 适应窗口模式：容器宽于设计稿时铺满不放大；窄于设计稿时等比缩放贴合宽度（下限 25%），
 *   并按比例补偿 frameHeight，使视觉高度精确填满视口，避免产生外层滚动条跳动。
 */
export function computeHtmlViewportLayout(
  containerWidth: number,
  containerHeight: number,
  designWidth: number | undefined,
  mode: HtmlViewportMode,
): HtmlViewportLayout {
  const safeW = Math.max(1, Math.floor(containerWidth || 0));
  const safeH = Math.max(1, Math.floor(containerHeight || 0));
  const safeDesign = Math.min(1920, Math.max(360, Math.round(designWidth || 1280)));
  const viewportWidth = Math.max(safeW, safeDesign);

  if (mode === "actual") {
    return {
      mode,
      scale: 1,
      percent: 100,
      scaled: false,
      scrollableX: viewportWidth > safeW,
      frameWidth: viewportWidth,
      frameHeight: safeH,
      designWidth: safeDesign,
    };
  }

  if (safeW >= safeDesign) {
    return {
      mode,
      scale: 1,
      percent: 100,
      scaled: false,
      scrollableX: false,
      frameWidth: safeW,
      frameHeight: safeH,
      designWidth: safeDesign,
    };
  }

  const rawScale = safeW / safeDesign;
  const scale = Math.max(0.25, Math.min(1, rawScale));
  const frameWidth = safeDesign;
  const frameHeight = Math.ceil(safeH / scale);
  return {
    mode,
    scale,
    percent: Math.round(scale * 100),
    scaled: scale < 0.999,
    scrollableX: Math.floor(frameWidth * scale) > safeW,
    frameWidth,
    frameHeight,
    designWidth: safeDesign,
  };
}

/** 创建空的预览资源摘要 */
export function createEmptyHtmlSummary(): HtmlPreviewResourceSummary {
  return {
    inlinedStylesheets: 0,
    inlinedAssets: 0,
    blockedScripts: 0,
    strippedEventHandlers: 0,
    blockedEmbeds: 0,
    hasCanvas: false,
    scriptOnlyShell: false,
    blockedExternal: [],
    blockedUnauthorized: [],
    missingLocal: [],
    skippedByLimit: [],
    budgetExceeded: false,
  };
}

/** 将后端返回的资源与安全摘要整理为结构化中文提示 */
export function summarizeHtmlPreviewNotices(
  preview: HtmlVisualPreview,
  externalReadOnly = false,
): HtmlPreviewNoticeSummary {
  const { summary } = preview;
  const items: HtmlPreviewNoticeItem[] = [];
  const totalBlocked =
    summary.blockedScripts +
    summary.strippedEventHandlers +
    summary.blockedEmbeds +
    summary.blockedExternal.length +
    summary.blockedUnauthorized.length;

  if (summary.scriptOnlyShell) {
    items.push({
      key: "script-only",
      tone: "warn",
      label: "该页面主要由脚本动态渲染，静态预览不会执行脚本，当前可能仅显示骨架内容。",
    });
  }
  if (summary.blockedScripts > 0) {
    items.push({
      key: "scripts",
      tone: "warn",
      label: `已拦截 ${summary.blockedScripts} 处脚本，依赖脚本展示的交互或内容无法在静态预览中运行。`,
    });
  }
  if (summary.strippedEventHandlers > 0) {
    items.push({
      key: "events",
      tone: "info",
      label: `已剥离 ${summary.strippedEventHandlers} 个内联事件处理属性。`,
    });
  }
  if (summary.hasCanvas) {
    items.push({
      key: "canvas",
      tone: "warn",
      label: "页面包含依赖脚本绘制的 canvas 元素，静态预览中仅保留占位尺寸。",
    });
  }
  if (summary.blockedEmbeds > 0) {
    items.push({
      key: "embeds",
      tone: "warn",
      label: `已拦截 ${summary.blockedEmbeds} 处嵌套框架、插件、base 或自动跳转标签。`,
    });
  }
  if (summary.blockedExternal.length > 0) {
    items.push({
      key: "external",
      tone: "warn",
      label: `已拦截 ${summary.blockedExternal.length} 项外部网络资源请求。`,
      samples: summary.blockedExternal,
    });
  }
  if (summary.blockedUnauthorized.length > 0) {
    items.push({
      key: "unauthorized",
      tone: "warn",
      label: externalReadOnly
        ? `已拦截 ${summary.blockedUnauthorized.length} 项本地资源（当前仅授权此 HTML 文件本身，不读取同目录其他文件）。`
        : `已拦截 ${summary.blockedUnauthorized.length} 项未授权、越界或不支持的本地资源。`,
      samples: summary.blockedUnauthorized,
    });
  }
  if (summary.missingLocal.length > 0) {
    items.push({
      key: "missing",
      tone: "info",
      label: `有 ${summary.missingLocal.length} 项本地相对资源不存在或无法读取。`,
      samples: summary.missingLocal,
    });
  }
  if (summary.skippedByLimit.length > 0 || summary.budgetExceeded) {
    items.push({
      key: "limit",
      tone: "info",
      label: summary.budgetExceeded
        ? "已达到单次静态预览内联资源总预算上限，部分资源未内联。"
        : `有 ${summary.skippedByLimit.length} 项资源超过单文件大小或递归深度限制，未内联。`,
      samples: summary.skippedByLimit,
    });
  }

  const parts: string[] = ["隔离静态预览"];
  const inlinedTotal = summary.inlinedStylesheets + summary.inlinedAssets;
  if (inlinedTotal > 0) {
    const detail: string[] = [];
    if (summary.inlinedStylesheets > 0) detail.push(`${summary.inlinedStylesheets} 个样式表`);
    if (summary.inlinedAssets > 0) detail.push(`${summary.inlinedAssets} 个资源`);
    parts.push(`已内联 ${detail.join("、")}`);
  }
  if (summary.blockedScripts > 0) parts.push(`已拦截 ${summary.blockedScripts} 处脚本`);
  if (summary.blockedExternal.length > 0) parts.push(`已拦截 ${summary.blockedExternal.length} 项外网资源`);
  if (summary.blockedUnauthorized.length > 0) parts.push(`已拦截 ${summary.blockedUnauthorized.length} 项未授权资源`);
  if (totalBlocked === 0 && !summary.hasCanvas && inlinedTotal === 0) {
    parts.push("已禁用脚本与外网");
  }

  return {
    headline: parts.join(" · "),
    items,
    hasWarnings: items.some(item => item.tone === "warn"),
    totalBlocked,
  };
}

function addFallbackSample(list: string[], value: string): void {
  const cleaned = value.trim().slice(0, 120);
  if (!cleaned || list.includes(cleaned) || list.length >= 16) return;
  list.push(cleaned);
}

/**
 * 纯前端降级净化器：仅当外部未提供后端构建的 htmlPreview 时兜底使用。
 * 不读取任何本地文件，拦截脚本、危险标签、事件属性与外部网络引用，并注入强制预览 CSP。
 */
export function buildFallbackHtmlPreview(rawHtml: string): HtmlVisualPreview {
  const summary = createEmptyHtmlSummary();
  let html = rawHtml;

  // 移除注释与危险块级标签
  html = html.replace(/<!--[\s\S]*?-->/gu, "");
  html = html.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/giu, () => {
    summary.blockedScripts++;
    return "";
  });
  html = html.replace(/<script\b[^>]*\/?>/giu, () => {
    summary.blockedScripts++;
    return "";
  });
  for (const tag of ["iframe", "frame", "frameset", "object", "embed", "applet", "portal"]) {
    const pairRe = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, "giu");
    const singleRe = new RegExp(`<${tag}\\b[^>]*\\/?>`, "giu");
    html = html.replace(pairRe, () => {
      summary.blockedEmbeds++;
      return "";
    });
    html = html.replace(singleRe, () => {
      summary.blockedEmbeds++;
      return "";
    });
  }
  html = html.replace(/<base\b[^>]*>/giu, () => {
    summary.blockedEmbeds++;
    return "";
  });
  html = html.replace(/<meta\b[^>]*http-equiv\s*=\s*(?:"(?:refresh|content-security-policy)"|'(?:refresh|content-security-policy)'|(?:refresh|content-security-policy))[^>]*>/giu, (match) => {
    if (/refresh/iu.test(match)) summary.blockedEmbeds++;
    return "";
  });
  // 移除外部样式表/资源链接标签
  html = html.replace(/<link\b[^>]*>/giu, (match) => {
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu.exec(match);
    const href = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? "";
    if (/^(?:https?:|\/\/|wss?:|ftp:)/iu.test(href)) addFallbackSample(summary.blockedExternal, href);
    else if (href) addFallbackSample(summary.blockedUnauthorized, href);
    return "";
  });
  // 净化内联事件属性与危险 URL
  html = html.replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/giu, () => {
    summary.strippedEventHandlers++;
    return "";
  });
  html = html.replace(/\s+(?:srcdoc|ping|formaction|formtarget)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/giu, "");
  html = html.replace(/(<img\b[^>]*?)\s+src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/giu, (full, prefix: string, dq?: string, sq?: string, uq?: string) => {
    const src = (dq ?? sq ?? uq ?? "").trim();
    if (/^data:image\/(?:png|jpeg|jpg|webp|gif|bmp|avif|x-icon|vnd\.microsoft\.icon);/iu.test(src)) {
      return full;
    }
    if (/^(?:https?:|\/\/|wss?:|ftp:)/iu.test(src)) addFallbackSample(summary.blockedExternal, src);
    else if (src) addFallbackSample(summary.blockedUnauthorized, src);
    return prefix;
  });
  // 净化 style 里的外链与 expression
  html = html.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]+))\s*\)/giu, (full, dq?: string, sq?: string, uq?: string) => {
    const target = (dq ?? sq ?? uq ?? "").trim();
    if (target.startsWith("#") || /^data:image\/(?:png|jpeg|jpg|webp|gif|bmp|avif);/iu.test(target)) {
      return full;
    }
    if (/^(?:https?:|\/\/|wss?:|ftp:)/iu.test(target)) addFallbackSample(summary.blockedExternal, target);
    else if (target) addFallbackSample(summary.blockedUnauthorized, target);
    return "none";
  });
  html = html.replace(/expression\s*\([^)]*\)/giu, "none");
  if (/<canvas\b/iu.test(html)) summary.hasCanvas = true;

  const guard = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">`;
  let srcdoc: string;
  if (/<head\b[^>]*>/iu.test(html)) {
    srcdoc = html.replace(/<head\b[^>]*>/iu, `$&${guard}`);
  } else if (/<html\b[^>]*>/iu.test(html)) {
    srcdoc = html.replace(/<html\b[^>]*>/iu, `$&<head>${guard}</head>`);
  } else {
    srcdoc = `<!DOCTYPE html><html><head>${guard}</head><body>${html}</body></html>`;
  }
  if (!/^\s*<!doctype\b/iu.test(srcdoc)) srcdoc = `<!DOCTYPE html>${srcdoc}`;

  const strippedText = srcdoc
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/giu, "")
    .replace(/<title\b[^>]*>[\s\S]*?<\/title\s*>/giu, "")
    .replace(/<[^>]+>/gu, "")
    .replace(/\s+/gu, "");
  summary.scriptOnlyShell =
    summary.blockedScripts > 0 && strippedText.length < 16 && !/<svg\b|<img\b[^>]*\bsrc\s*=|<table\b|<button\b|<input\b/iu.test(srcdoc);

  return {
    status: "ready",
    srcdoc,
    designWidth: 1280,
    summary,
  };
}
