import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, AppWindow, Copy, Maximize2, ShieldCheck, X } from "lucide-react";
import type { DeliverableInfo, HtmlVisualPreview } from "../types/contract";
import { useWorkbench } from "../stores/workbench";
import { copyTextToClipboard } from "../utils/chatUi";
import {
  buildFallbackHtmlPreview,
  computeHtmlViewportLayout,
  summarizeHtmlPreviewNotices,
  type HtmlViewportMode,
} from "../utils/staticHtml";

// 仅保留当前窗口最近的滚动位置，不缓存正文或写入本地存储。
const positions = new Map<string, number>();

/** 独立隔离的 iframe 视觉预览容器（严禁添加 allow-scripts 或 allow-same-origin） */
function HtmlPreviewFrame({
  name,
  preview,
  viewportMode,
  expanded = false,
  onShowSource,
  onOpenExternal,
  onZoomChange,
}: {
  name: string;
  preview: HtmlVisualPreview;
  viewportMode: HtmlViewportMode;
  expanded?: boolean;
  onShowSource(): void;
  onOpenExternal?: () => void;
  onZoomChange?: (percent: number) => void;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: expanded ? 1200 : 420, height: expanded ? 720 : 520 });

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      const width = el.clientWidth || rect.width;
      const height = el.clientHeight || rect.height;
      if (width > 0 && height > 0) {
        setSize(prev => (
          Math.abs(prev.width - width) < 1 && Math.abs(prev.height - height) < 1
            ? prev
            : { width, height }
        ));
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [expanded]);

  const layout = useMemo(
    () => computeHtmlViewportLayout(size.width, size.height, preview.designWidth, viewportMode),
    [size.width, size.height, preview.designWidth, viewportMode],
  );

  useEffect(() => {
    onZoomChange?.(layout.percent);
  }, [layout.percent, onZoomChange]);

  return (
    <div className={`html-stage${expanded ? " is-expanded" : ""}`}>
      {preview.summary.scriptOnlyShell && (
        <div className="html-script-banner" role="alert">
          <AlertTriangle size={15} aria-hidden />
          <span>此页面主要依赖脚本渲染，静态预览不会执行脚本，当前可能仅显示空壳或占位内容。</span>
          <div className="html-banner-actions">
            <button type="button" onClick={onShowSource}>查看源码</button>
            {onOpenExternal && (
              <button type="button" onClick={onOpenExternal}>
                <AppWindow size={13} aria-hidden />使用其他应用打开
              </button>
            )}
          </div>
        </div>
      )}
      <div className={`html-viewport${layout.scrollableX ? " is-scrollable-x" : ""}`} ref={viewportRef}>
        <iframe
          className="html-iframe"
          title={`${name} 静态视觉预览`}
          sandbox=""
          referrerPolicy="no-referrer"
          srcDoc={preview.srcdoc}
          style={layout.scaled
            ? {
                width: `${layout.frameWidth}px`,
                height: `${layout.frameHeight}px`,
                transform: `scale(${layout.scale})`,
                transformOrigin: "top left",
              }
            : layout.scrollableX
              ? {
                  width: `${layout.frameWidth}px`,
                  height: "100%",
                }
              : {
                  width: "100%",
                  height: "100%",
                }}
        />
      </div>
    </div>
  );
}

export function StaticHtmlPreview({
  info,
  located,
  onOpenExternal,
  children,
}: {
  info: DeliverableInfo;
  located: boolean;
  onOpenExternal?: () => void;
  children: React.ReactNode;
}) {
  const { activeSession, pushToast } = useWorkbench();
  const { text = "", truncated, name, htmlPreview, externalReadOnly } = info;
  const [source, setSource] = useState(located);
  const [expanded, setExpanded] = useState(false);
  const [viewportMode, setViewportMode] = useState<HtmlViewportMode>("fit");
  const [zoomPercent, setZoomPercent] = useState(100);
  const [expandedZoomPercent, setExpandedZoomPercent] = useState(100);
  const dialog = useRef<HTMLDialogElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);

  const preview = useMemo<HtmlVisualPreview>(() => {
    if (htmlPreview) return htmlPreview;
    if (truncated) {
      return {
        status: "too_large",
        reason: "文件已截断，仅显示前 64 KiB 源码，可使用其他应用打开查看完整页面。",
        summary: buildFallbackHtmlPreview("").summary,
      };
    }
    return buildFallbackHtmlPreview(text);
  }, [htmlPreview, truncated, text]);

  const available = preview.status === "ready" && Boolean(preview.srcdoc);
  const raw = source || !available;
  const notices = useMemo(
    () => summarizeHtmlPreviewNotices(preview, externalReadOnly),
    [preview, externalReadOnly],
  );

  useEffect(() => {
    if (located) setSource(true);
  }, [located]);

  const positionKey = JSON.stringify([activeSession?.id, info.path, info.revision, raw]);
  useLayoutEffect(() => {
    const container = toolbar.current?.closest<HTMLElement>(".right-content");
    if (!container || (located && raw) || !info.revision) return;
    container.scrollTop = positions.get(positionKey) ?? 0;
    return () => {
      positions.delete(positionKey);
      positions.set(positionKey, container.scrollTop);
      if (positions.size > 40) positions.delete(positions.keys().next().value!);
    };
  }, [positionKey, located, raw, info.revision]);

  const copy = async () => {
    const ok = await copyTextToClipboard(text);
    pushToast(ok ? "已复制 HTML 源码" : "复制失败，请在源码中选取文本", ok ? "info" : "error");
  };

  const openExpanded = () => {
    if (!dialog.current?.open) {
      setExpanded(true);
      dialog.current?.showModal();
    }
  };

  const closeExpanded = () => {
    dialog.current?.close();
  };

  const renderNoticeBar = () => {
    if (!available) {
      return (
        <div className="html-unavailable" role="status">
          <AlertTriangle size={15} aria-hidden />
          <span>{preview.reason || "无法生成静态视觉预览，已切换到源码。"}</span>
          {onOpenExternal && (
            <button type="button" onClick={onOpenExternal}>
              <AppWindow size={13} aria-hidden />使用其他应用打开
            </button>
          )}
        </div>
      );
    }
    if (raw) return null;
    if (!notices.items.length) {
      return (
        <div className="html-notice-line" role="status">
          <ShieldCheck size={13} aria-hidden />
          <span>{notices.headline}</span>
        </div>
      );
    }
    return (
      <details className={`html-notice-details${notices.hasWarnings ? " has-warn" : ""}`}>
        <summary>
          {notices.hasWarnings ? <AlertTriangle size={13} aria-hidden /> : <ShieldCheck size={13} aria-hidden />}
          <span>{notices.headline}</span>
        </summary>
        <ul>
          {notices.items.map(item => (
            <li key={item.key} className={item.tone === "warn" ? "is-warn" : undefined}>
              <span>{item.label}</span>
              {item.samples && item.samples.length > 0 && (
                <div className="html-notice-samples">
                  {item.samples.map(sample => <code key={sample}>{sample}</code>)}
                </div>
              )}
            </li>
          ))}
        </ul>
      </details>
    );
  };

  return <>
    <div className="file-toolbar html-toolbar" ref={toolbar}>
      <div className="html-toolbar-left">
        <div className="workbench-switch" role="group" aria-label="HTML 查看方式">
          <button type="button" disabled={!available} aria-pressed={!raw} onClick={() => setSource(false)}>视觉预览</button>
          <button type="button" aria-pressed={raw} onClick={() => setSource(true)}>源码</button>
        </div>
        {!raw && (
          <div className="workbench-switch html-scale-switch" role="group" aria-label="HTML 缩放比例">
            <button type="button" aria-pressed={viewportMode === "fit"} onClick={() => setViewportMode("fit")}>适应窗口</button>
            <button type="button" aria-pressed={viewportMode === "actual"} onClick={() => setViewportMode("actual")}>原始比例</button>
            <span className="html-zoom-badge" aria-live="polite">{zoomPercent}%</span>
          </div>
        )}
      </div>
      <div className="html-toolbar-actions">
        {!truncated && (
          <button type="button" aria-label="复制 HTML 源码" title="复制 HTML 源码" onClick={() => void copy()}>
            <Copy size={15} />
          </button>
        )}
        {onOpenExternal && (
          <button type="button" aria-label="使用其他应用打开" title="使用其他应用打开" onClick={onOpenExternal}>
            <AppWindow size={15} />
          </button>
        )}
        <button type="button" aria-label="全屏放大预览" title="全屏放大预览" onClick={openExpanded}>
          <Maximize2 size={15} />
        </button>
      </div>
    </div>
    {renderNoticeBar()}
    {raw ? children : (
      <HtmlPreviewFrame
        name={name}
        preview={preview}
        viewportMode={viewportMode}
        onShowSource={() => setSource(true)}
        onOpenExternal={onOpenExternal}
        onZoomChange={setZoomPercent}
      />
    )}
    <dialog className="html-expanded" ref={dialog} aria-label={name} onClose={() => setExpanded(false)}>
      <header className="html-expanded-header">
        <div className="html-expanded-title">
          <strong>{name}</strong>
          <div className="workbench-switch" role="group" aria-label="全屏 HTML 查看方式">
            <button type="button" disabled={!available} aria-pressed={!raw} onClick={() => setSource(false)}>视觉预览</button>
            <button type="button" aria-pressed={raw} onClick={() => setSource(true)}>源码</button>
          </div>
          {!raw && (
            <div className="workbench-switch html-scale-switch" role="group" aria-label="全屏 HTML 缩放比例">
              <button type="button" aria-pressed={viewportMode === "fit"} onClick={() => setViewportMode("fit")}>适应窗口</button>
              <button type="button" aria-pressed={viewportMode === "actual"} onClick={() => setViewportMode("actual")}>原始比例</button>
              <span className="html-zoom-badge" aria-live="polite">{expandedZoomPercent}%</span>
            </div>
          )}
        </div>
        <div className="html-expanded-actions">
          {onOpenExternal && (
            <button type="button" aria-label="使用其他应用打开" title="使用其他应用打开" onClick={onOpenExternal}>
              <AppWindow size={15} />
            </button>
          )}
          <button type="button" aria-label="关闭全屏放大预览" title="关闭（Esc）" onClick={closeExpanded}>
            <X size={18} />
          </button>
        </div>
      </header>
      <div className="html-expanded-body">
        {expanded && (raw
          ? <pre className="html-expanded-source">{text}</pre>
          : (
            <HtmlPreviewFrame
              name={name}
              preview={preview}
              viewportMode={viewportMode}
              expanded
              onShowSource={() => setSource(true)}
              onOpenExternal={onOpenExternal}
              onZoomChange={setExpandedZoomPercent}
            />
          ))}
      </div>
    </dialog>
  </>;
}
