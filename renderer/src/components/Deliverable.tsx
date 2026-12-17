import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AppWindow, ArrowLeft, File, FileArchive, FileText, FileVideo, FolderOpen, LocateFixed, Maximize2, Minimize2, PanelRightOpen, RefreshCw, X } from "lucide-react";
import type { DeliverableAction, DeliverableInfo } from "../types/contract";
import { deliverableVideoMime, resumeVideoTime } from "../../../common/deliverable";
import { useDeliverablePreviewUrl } from "../hooks/usePreviewTickets";
import { fileSize } from "../utils/fileCatalog";
import { FileVersionPanel } from "./FileVersionPanel";
import { useWorkbench } from "../stores/workbench";
import { composerTextStore, draftKeyForSession } from "../stores/composerDrafts";
import {
  appendCodeQuote,
  type CodeLocation,
  type CodeQuoteReference,
  type CodeQuoteSelection,
} from "../utils/codeQuote";

interface Selection { sessionId: string; path: string; location?: CodeLocation; openId?: number }
interface MenuTarget extends Selection { x: number; y: number; trigger: HTMLElement }
const FileActions = createContext<{
  preview(path: string, location?: CodeLocation): void;
  menu(event: React.MouseEvent | React.KeyboardEvent, path: string): void;
} | null>(null);

async function requestFile({ sessionId, path }: Selection, action: DeliverableAction, sheet?: string) {
  const host = window.creaoneHost;
  if (!host?.deliverable) throw new Error("请在桌面应用中查看文件");
  const result = await host.deliverable(sessionId, path, action, sheet);
  if (!result.ok) throw new Error(result.message);
  return result.info;
}

export function useExternalAction() {
  const { pushToast } = useWorkbench();
  return (file: Selection, action: "openWith" | "reveal") => {
    void requestFile(file, action).catch(error => pushToast(error.message, "error"));
  };
}

export function DeliverableProvider({ children }: { children: React.ReactNode }) {
  const { activeSession, openDeliverable } = useWorkbench();
  const sessionId = activeSession?.id;
  const [target, setTarget] = useState<MenuTarget | null>(null);
  const close = useCallback(() => setTarget(null), []);
  const actions = useMemo(() => sessionId ? {
    preview: (path: string, location?: CodeLocation) => openDeliverable(sessionId, path, location),
    menu(event: React.MouseEvent | React.KeyboardEvent, path: string) {
      event.preventDefault();
      const trigger = event.currentTarget as HTMLElement;
      const rect = trigger.getBoundingClientRect();
      const mouse = "clientX" in event && (event.clientX || event.clientY) ? event : null;
      setTarget({ sessionId, path, trigger, x: mouse?.clientX ?? rect.left, y: mouse?.clientY ?? rect.bottom });
    }
  } : null, [sessionId, openDeliverable]);
  useEffect(() => setTarget(null), [sessionId]);
  return <FileActions.Provider value={actions}>
    {children}
    {target && actions && target.sessionId === sessionId &&
      <FileMenu target={target} preview={actions.preview} close={close} />}
  </FileActions.Provider>;
}

function FileMenu({ target, preview, close }: { target: MenuTarget; preview(path: string): void; close(): void }) {
  const menu = useRef<HTMLDivElement>(null);
  const run = useExternalAction();
  useLayoutEffect(() => {
    const el = menu.current!;
    el.style.left = Math.max(6, Math.min(target.x, innerWidth - el.offsetWidth - 6)) + "px";
    el.style.top = Math.max(6, Math.min(target.y, innerHeight - el.offsetHeight - 6)) + "px";
    el.querySelector("button")?.focus({ preventScroll: true });
    const dismiss = () => close();
    const outside = (e: Event) => { if (!el.contains(e.target as Node)) close(); };
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("scroll", outside, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("blur", dismiss);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("scroll", outside, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
    };
  }, [target, close]);
  const items = [
    { label: "在右侧打开", icon: PanelRightOpen, onClick: () => preview(target.path) },
    { label: "使用其他应用打开…", icon: AppWindow, onClick: () => run(target, "openWith") },
    { label: "打开文件所在位置", icon: FolderOpen, onClick: () => run(target, "reveal") }
  ];
  return createPortal(<div ref={menu} role="menu" aria-label="文件操作" className="file-menu" onKeyDown={event => {
    if (["Escape", "Tab"].includes(event.key)) {
      close();
      target.trigger.focus({ preventScroll: true });
    } else if (["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      const buttons = Array.from(event.currentTarget.querySelectorAll("button"));
      const offset = event.key === "ArrowDown" ? 1 : -1;
      buttons[(buttons.indexOf(document.activeElement as HTMLButtonElement) + offset + buttons.length) % buttons.length].focus();
    }
  }}>
    {items.map(({ label, icon: Icon, onClick }) => <button key={label} type="button" role="menuitem" onClick={() => {
      close();
      target.trigger.focus({ preventScroll: true });
      onClick();
    }}><Icon size={15} />{label}</button>)}
  </div>, document.body);
}

export function FileLink({ path, children, row }: { path: string; row?: boolean; children?: React.ReactNode }) {
  const actions = useContext(FileActions);
  if (!actions) return <code className="md-inline-code">{children ?? path}</code>;
  return <button type="button" className={row ? "catalog-link" : "file-link"} title={`${path}\n单击在右侧打开，右键查看更多操作`} aria-haspopup="menu"
    onClick={() => actions.preview(path)} onContextMenu={event => actions.menu(event, path)}
    onKeyDown={event => { if (event.key === "F10" && event.shiftKey) actions.menu(event, path); }}>
    {!row && <File size={13} aria-hidden />}{children ?? path}
  </button>;
}

export function CodeQuoteLink({ reference, children }: {
  reference: CodeQuoteReference;
  children?: React.ReactNode;
}) {
  const actions = useContext(FileActions);
  const label = children ?? reference.raw;
  const range = reference.startLine === reference.endLine
    ? `第 ${reference.startLine} 行`
    : `第 ${reference.startLine} 至 ${reference.endLine} 行`;
  if (!actions) return <code className="md-inline-code">{label}</code>;
  return <button
    type="button"
    className="code-quote-link"
    title={`${reference.raw}\n单击在右侧打开并定位到${range}`}
    aria-label={`打开代码引用 ${reference.path}，${range}`}
    onClick={() => actions.preview(reference.path, {
      startLine: reference.startLine,
      endLine: reference.endLine,
    })}
  >
    <LocateFixed size={12} aria-hidden />
    <span>{label}</span>
  </button>;
}

const FilePreview = React.lazy(() => import("./FilePreview"));

class PreviewBoundary extends React.Component<{ children: React.ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed ? <small role="status">预览失败，可使用其他应用打开。</small> : this.props.children;
  }
}

export function DeliverablePanel({ file, close }: { file: Selection; close(): void }) {
  const actions = useContext(FileActions);
  const { rightTab, pushToast } = useWorkbench();
  const run = useExternalAction();
  const [info, setInfo] = useState<DeliverableInfo>();
  const [error, setError] = useState("");
  const [history, setHistory] = useState(false);
  const [sheet, setSheet] = useState<string>();
  const [retry, setRetry] = useState(0);
  const [videoError, setVideoError] = useState(false);
  const [videoAttempt, setVideoAttempt] = useState(0);
  const [videoExpanded, setVideoExpanded] = useState(false);
  const videoPosition = useRef(0);
  const videoPreviewRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const videoExpandButtonRef = useRef<HTMLButtonElement>(null);
  const videoCloseButtonRef = useRef<HTMLButtonElement>(null);
  const videoRestoreRectRef = useRef<DOMRect | null>(null);
  const videoClosingRef = useRef(false);
  useEffect(() => { videoPosition.current = 0; }, [file.sessionId, file.path, sheet]);
  useEffect(() => {
    setVideoExpanded(false);
    videoClosingRef.current = false;
  }, [file.sessionId, file.path]);
  useEffect(() => {
    let current = true;
    setInfo(undefined);
    setError("");
    setVideoError(false);
    void requestFile(file, "preview", sheet).then(value => { if (current) setInfo(value); })
      .catch(err => { if (current) setError(err.message); });
    return () => { current = false; };
  }, [file, retry, sheet]);
  const name = info?.name ?? file.path.split(/[\\/]/u).pop()!;
  const video = info?.video ?? deliverableVideoMime(name);
  const Icon = video ? FileVideo
    : /\.(exe|msi|dmg|pkg|zip|tar|gz|7z)$/iu.test(name) ? FileArchive : FileText;
  const videoUrl = useDeliverablePreviewUrl(
    file.sessionId,
    info?.video ? info.path : undefined,
    info?.video ? info.revision : undefined,
    retry + videoAttempt
  );

  const expandVideo = () => {
    const preview = videoPreviewRef.current;
    if (!preview) return;
    videoRestoreRectRef.current = preview.getBoundingClientRect();
    setVideoExpanded(true);
  };

  const collapseVideo = useCallback(() => {
    if (!videoExpanded || videoClosingRef.current) return;
    const preview = videoPreviewRef.current;
    const restore = videoRestoreRectRef.current;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!preview || !restore || reducedMotion) {
      setVideoExpanded(false);
      videoRestoreRectRef.current = null;
      requestAnimationFrame(() => videoExpandButtonRef.current?.focus({ preventScroll: true }));
      return;
    }
    videoClosingRef.current = true;
    const from = preview.getBoundingClientRect();
    const animation = preview.animate([
      {
        left: `${from.left}px`,
        top: `${from.top}px`,
        width: `${from.width}px`,
        height: `${from.height}px`,
        borderRadius: "0px",
      },
      {
        left: `${restore.left}px`,
        top: `${restore.top}px`,
        width: `${restore.width}px`,
        height: `${restore.height}px`,
        borderRadius: "12px",
      },
    ], {
      duration: 520,
      easing: "cubic-bezier(.2,.8,.2,1)",
    });
    const finish = () => {
      if (!videoClosingRef.current) return;
      videoClosingRef.current = false;
      videoRestoreRectRef.current = null;
      setVideoExpanded(false);
      requestAnimationFrame(() => videoExpandButtonRef.current?.focus({ preventScroll: true }));
    };
    animation.onfinish = finish;
    animation.oncancel = finish;
  }, [videoExpanded]);

  useLayoutEffect(() => {
    if (!videoExpanded) return;
    const preview = videoPreviewRef.current;
    const restore = videoRestoreRectRef.current;
    if (!preview) return;
    if (restore && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const target = preview.getBoundingClientRect();
      preview.animate([
        {
          left: `${restore.left}px`,
          top: `${restore.top}px`,
          width: `${restore.width}px`,
          height: `${restore.height}px`,
          borderRadius: "12px",
        },
        {
          left: `${target.left}px`,
          top: `${target.top}px`,
          width: `${target.width}px`,
          height: `${target.height}px`,
          borderRadius: "0px",
        },
      ], {
        duration: 520,
        easing: "cubic-bezier(.2,.8,.2,1)",
      });
    }
    requestAnimationFrame(() => videoCloseButtonRef.current?.focus({ preventScroll: true }));
  }, [videoExpanded]);

  useEffect(() => {
    if (!videoExpanded) return;
    document.body.classList.add("video-lightbox-open");
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        collapseVideo();
      } else if (
        event.key === "Tab" &&
        event.shiftKey &&
        document.activeElement === videoCloseButtonRef.current
      ) {
        event.preventDefault();
        videoRef.current?.focus({ preventScroll: true });
      }
    };
    const keepFocusInside = (event: FocusEvent) => {
      const preview = videoPreviewRef.current;
      const target = event.target;
      if (preview && target instanceof Node && !preview.contains(target)) {
        videoCloseButtonRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("focusin", keepFocusInside, true);
    return () => {
      document.body.classList.remove("video-lightbox-open");
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("focusin", keepFocusInside, true);
    };
  }, [collapseVideo, videoExpanded]);
  const quoteToComposer = (selection: CodeQuoteSelection) => {
    const key = draftKeyForSession(file.sessionId);
    const result = appendCodeQuote(composerTextStore.getText(key), selection);
    if (!result.inserted) {
      pushToast("当前草稿接近 20,000 字上限，未加入代码引用", "error");
      return;
    }
    composerTextStore.setText(key, result.text);
    pushToast(
      result.truncated
        ? `已引用 ${result.reference}（摘录已按长度截断）`
        : `已引用 ${result.reference}`
    );
  };
  return <section className="file-panel" aria-label="产出文件">
    <div className="panel-title">
      {rightTab === "files" ? <button type="button" aria-label="关闭文件预览" onClick={close}><ArrowLeft size={15} />返回会话产物</button>
        : <>产出文件<button type="button" aria-label="关闭文件预览" onClick={close}><X size={16} /></button></>}
    </div>
    <div className="panel-card" onContextMenu={event => actions?.menu(event, file.path)}>
      <div className="file-heading"><Icon size={23} /><strong>{name}</strong></div>
      {info && <div className="file-meta">{fileSize(info.bytes)} · {new Date(info.modified).toLocaleString()}</div>}
      {(info || file.path !== name) && <div className="file-location">{info?.path ?? file.path}</div>}
      {info && <div className="file-buttons">
        <button type="button" onClick={() => run(file, "reveal")}><FolderOpen size={15} />打开文件所在位置</button>
        <button type="button" onClick={() => run(file, "openWith")}><AppWindow size={15} />使用其他应用打开…</button>
      </div>}
      {!info && <div role="status">{error || "正在读取文件信息…"}{error &&
        <button type="button" onClick={() => { setSheet(undefined); setRetry(n => n + 1); }}><RefreshCw size={13} />重试</button>}</div>}
    </div>
    {info && <div className="file-view-tabs" role="group" aria-label="文件视图">
      <button type="button" aria-pressed={!history} onClick={() => setHistory(false)}>预览</button>
      <button type="button" aria-pressed={history} onClick={() => setHistory(true)}>版本与来源</button>
    </div>}
    {(history && info) || error ? <FileVersionPanel sessionId={file.sessionId} path={file.path} onRestored={() => {
      setHistory(false);
      setSheet(undefined);
      setRetry(n => n + 1);
    }} /> : <>
    {info?.image && <img src={info.image} alt={name} />}
    {info?.video && <div
      ref={videoPreviewRef}
      className={`ux u061 file-video-preview ${videoExpanded ? "is-expanded" : ""}`}
      role={videoExpanded ? "dialog" : undefined}
      aria-modal={videoExpanded || undefined}
      aria-label={videoExpanded ? `全屏播放 ${name}` : undefined}
    >
      {videoError ? <div className="file-video-error" role="alert">
        <strong>无法在应用内播放此视频</strong>
        <span>文件可能已变动，或视频编码不受当前系统支持。</span>
        <div>
          <button type="button" onClick={() => {
            setVideoError(false);
            setInfo(undefined);
            setVideoAttempt(value => value + 1);
            setRetry(value => value + 1);
          }}><RefreshCw size={13} />重试播放</button>
          <button type="button" onClick={() => run(file, "openWith")}><AppWindow size={13} />使用其他应用打开</button>
        </div>
      </div> : <>
        <div className="u061-bar">
          <span className="file-video-title"><FileVideo size={15} aria-hidden /><strong>{name}</strong></span>
          {videoExpanded ? <button
            ref={videoCloseButtonRef}
            type="button"
            className="u061-x"
            aria-label="退出全屏播放"
            title="退出全屏（Esc）"
            onClick={collapseVideo}
          ><Minimize2 size={18} aria-hidden /></button> : <button
            ref={videoExpandButtonRef}
            type="button"
            className="u061-x file-video-expand"
            aria-label="全屏播放视频"
            title="全屏播放"
            onClick={expandVideo}
          ><Maximize2 size={18} aria-hidden /></button>}
        </div>
        <video
          ref={videoRef}
          key={`${info.path}:${info.revision}:${videoAttempt}`}
          className="file-video"
          src={videoUrl}
          controls
          controlsList="nofullscreen"
          playsInline
          preload="metadata"
          tabIndex={0}
          aria-label={`播放视频 ${name}`}
          onLoadedMetadata={event => {
            const resume = resumeVideoTime(videoPosition.current, event.currentTarget.duration);
            if (resume > 0) event.currentTarget.currentTime = resume;
            setVideoError(false);
          }}
          onTimeUpdate={event => { videoPosition.current = event.currentTarget.currentTime; }}
          onError={() => {
            setVideoExpanded(false);
            setVideoError(true);
          }}
        />
      </>}
    </div>}
    {info?.notice && <div role="status">{info.notice}
      <button type="button" onClick={() => { setSheet(undefined); setRetry(n => n + 1); }}><RefreshCw size={13} />重试</button>
    </div>}
    {info && (info.text !== undefined || info.table || info.pdf) &&
      <PreviewBoundary><React.Suspense fallback={<small>正在准备预览…</small>}>
        <FilePreview
          info={info}
          setSheet={setSheet}
          path={info.referencePath ?? file.path}
          location={file.location}
          onQuote={quoteToComposer}
        />
      </React.Suspense></PreviewBoundary>}
    </>}
  </section>;
}
