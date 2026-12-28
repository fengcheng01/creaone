import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AppWindow, ArrowLeft, Binary, Copy, File, FileCode2, FileArchive, FileText, FileVideo, Folder, FolderOpen, LocateFixed, Maximize2, Minimize2, PanelRightOpen, RefreshCw, ShieldOff, X } from "lucide-react";
import type { DeliverableAction, DeliverableContext, DeliverableErrorReason, DeliverableInfo, DeliverableResult } from "../types/contract";
import { deliverableKind, deliverableVideoMime, resumeVideoTime, type DeliverableKind } from "../../../common/deliverable";
import { useDeliverablePreviewUrl } from "../hooks/usePreviewTickets";
import { fileSize, fileTypeLabel } from "../utils/fileCatalog";
import { FileVersionPanel } from "./FileVersionPanel";
import { useWorkbench } from "../stores/workbench";
import { composerTextStore, draftKeyForSession } from "../stores/composerDrafts";
import { copyTextToClipboard } from "../utils/chatUi";
import {
  appendCodeQuote,
  type CodeLocation,
  type CodeQuoteReference,
  type CodeQuoteSelection,
} from "../utils/codeQuote";

interface Selection {
  sessionId: string;
  path: string;
  location?: CodeLocation;
  context?: DeliverableContext;
  openId?: number;
}
interface MenuTarget extends Selection { x: number; y: number; trigger: HTMLElement; kind?: DeliverableKind }

interface DeliverableFailure {
  message: string;
  code?: number;
  reason: DeliverableErrorReason;
  resolvedPath?: string;
  candidates?: string[];
  canSelectFile?: boolean;
  hasHistoryHint?: boolean;
}

class DeliverableRequestError extends Error {
  readonly detail: DeliverableFailure;
  constructor(result: Extract<DeliverableResult, { ok: false }>) {
    super(result.message);
    this.detail = {
      message: result.message,
      code: result.code,
      reason: result.reason ?? "read_failed",
      resolvedPath: result.resolvedPath,
      candidates: result.candidates,
      canSelectFile: result.canSelectFile,
      hasHistoryHint: result.hasHistoryHint,
    };
  }
}

const FileActions = createContext<{
  preview(path: string, location?: CodeLocation, context?: DeliverableContext): void;
  menu(event: React.MouseEvent | React.KeyboardEvent, path: string, context?: DeliverableContext): void;
  openDirectory(path: string, context?: DeliverableContext): void;
} | null>(null);

function withRawReference(path: string, context?: DeliverableContext): DeliverableContext {
  return context ? { ...context, rawReference: path } : { rawReference: path };
}

async function requestFile({ sessionId, path, context }: Selection, action: DeliverableAction, sheet?: string, overrideGrantId?: string) {
  const host = window.creaoneHost;
  if (!host?.deliverable) {
    throw new DeliverableRequestError({ ok: false, reason: "read_failed", message: "请在桌面应用中查看文件" });
  }
  const effectiveContext = overrideGrantId
    ? { ...withRawReference(path, context), grantId: overrideGrantId }
    : withRawReference(path, context);
  const result = await host.deliverable(sessionId, path, action, sheet, effectiveContext);
  if (!result.ok) throw new DeliverableRequestError(result);
  return result.info;
}

export function useExternalAction() {
  const { pushToast } = useWorkbench();
  return (file: Selection, action: "openWith" | "reveal" | "openDirectory" | "copyPath", grantId?: string) => {
    void requestFile(file, action, undefined, grantId).then(() => {
      if (action === "copyPath") pushToast("已复制完整路径", "info");
    }).catch(error => {
      if (action === "copyPath" && error instanceof DeliverableRequestError && error.detail.resolvedPath) {
        void copyTextToClipboard(error.detail.resolvedPath).then(ok => {
          pushToast(ok ? "已复制已知路径" : "复制路径失败", ok ? "info" : "error");
        });
        return;
      }
      pushToast(error.message, "error");
    });
  };
}

export function DeliverableProvider({ children }: { children: React.ReactNode }) {
  const { activeSession, openDeliverable, pushToast } = useWorkbench();
  const sessionId = activeSession?.id;
  const [target, setTarget] = useState<MenuTarget | null>(null);
  const close = useCallback(() => setTarget(null), []);
  const actions = useMemo(() => sessionId ? {
    preview: (path: string, location?: CodeLocation, context?: DeliverableContext) =>
      openDeliverable(sessionId, path, location, withRawReference(path, context)),
    menu(event: React.MouseEvent | React.KeyboardEvent, path: string, context?: DeliverableContext) {
      event.preventDefault();
      const trigger = event.currentTarget as HTMLElement;
      const rect = trigger.getBoundingClientRect();
      const mouse = "clientX" in event && (event.clientX || event.clientY) ? event : null;
      setTarget({
        sessionId,
        path,
        context: withRawReference(path, context),
        trigger,
        x: mouse?.clientX ?? rect.left,
        y: mouse?.clientY ?? rect.bottom,
      });
    },
    openDirectory(path: string, context?: DeliverableContext) {
      void requestFile({ sessionId, path, context: withRawReference(path, context) }, "openDirectory")
        .catch(error => pushToast(error.message, "error"));
    },
  } : null, [sessionId, openDeliverable, pushToast]);
  useEffect(() => setTarget(null), [sessionId]);
  return <FileActions.Provider value={actions}>
    {children}
    {target && actions && target.sessionId === sessionId &&
      <FileMenu target={target} preview={actions.preview} close={close} />}
  </FileActions.Provider>;
}

function FileMenu({ target, preview, close }: { target: MenuTarget; preview(path: string, location?: CodeLocation, context?: DeliverableContext): void; close(): void }) {
  const menu = useRef<HTMLDivElement>(null);
  const run = useExternalAction();
  const [kind, setKind] = useState<DeliverableKind>(target.kind ?? deliverableKind(target.path));
  useEffect(() => {
    let current = true;
    setKind(target.kind ?? deliverableKind(target.path));
    void requestFile(target, "inspect").then(info => {
      if (current && info?.kind) setKind(info.kind);
    }).catch(() => {
      // 路径缺失或存在歧义时保持静态判断，具体操作仍由后端重新校验并给出错误。
    });
    return () => { current = false; };
  }, [target]);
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
  }, [target, close, kind]);
  const items = kind === "directory" ? [
    { label: "打开目录", icon: FolderOpen, onClick: () => run(target, "openDirectory") },
    { label: "复制完整路径", icon: Copy, onClick: () => run(target, "copyPath") }
  ] : [
    { label: "在右侧打开", icon: PanelRightOpen, onClick: () => preview(target.path, undefined, target.context) },
    { label: "使用其他应用打开…", icon: AppWindow, onClick: () => run(target, "openWith") },
    { label: "打开文件所在位置", icon: FolderOpen, onClick: () => run(target, "reveal") },
    { label: "复制完整路径", icon: Copy, onClick: () => run(target, "copyPath") }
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

/** 仅对最近一次已结束回复的候选查询元数据，不加载正文，不自动打开文件。 */
export function ReplyFile({ sessionId, context, candidate, onLayout }: {
  onLayout?: () => void;
  sessionId: string;
  context: DeliverableContext;
  candidate: { path: string; start: number; end: number };
}) {
  const run = useExternalAction();
  const [info, setInfo] = useState<DeliverableInfo>();
  const { path, start, end } = candidate;
  useEffect(() => {
    let current = true;
    setInfo(undefined);
    void requestFile({ sessionId, path, context }, "inspect").then(file => {
      if (current && file && file.kind !== "directory" && !file.externalReadOnly &&
        file.modified >= start && file.modified <= end) setInfo(file);
    }).catch(() => { /* 无法确认时保留正文中的原始文件链接。 */ });
    return () => { current = false; };
  }, [sessionId, context, path, start, end]);
  useLayoutEffect(() => { if (info) onLayout?.(); }, [info, onLayout]);
  if (!info) return null;
  const Icon = /\.(exe|msi|dmg|pkg|zip|tar|gz|7z|apk|deb|rpm|appimage)$/iu.test(info.name) ? FileArchive : FileText;
  const target = { sessionId, path, context };
  return <div className="reply-file">
    <Icon size={22} aria-hidden />
    <FileLink path={path} context={context} row>
      <strong>{info.name}</strong>
      <span>{fileSize(info.bytes)} · {new Date(info.modified).toLocaleString()} 修改</span>
    </FileLink>
    <button type="button" className="icon-btn" title="复制完整路径" aria-label="复制完整路径"
      onClick={() => run(target, "copyPath")}><Copy size={15} /></button>
    <button type="button" className="btn btn-subtle" onClick={() => run(target, "reveal")}>
      <FolderOpen size={15} />打开目录
    </button>
  </div>;
}

export function FileLink({ path, kind, context, children, row }: {
  path: string;
  kind?: DeliverableKind;
  context?: DeliverableContext;
  row?: boolean;
  children?: React.ReactNode;
}) {
  const actions = useContext(FileActions);
  if (!actions) return <code className="md-inline-code">{children ?? path}</code>;
  const directory = (kind ?? deliverableKind(path)) === "directory";
  const html = !directory && !row && /\.html?$/iu.test(path);
  const Icon = directory ? Folder : html ? FileCode2 : File;
  return <button type="button" className={row ? "catalog-link" : `file-link${directory ? " is-directory" : ""}`}
    title={`${path}\n${directory ? "单击在系统文件管理器中打开" : "单击在右侧打开"}，右键查看更多操作`} aria-haspopup="menu"
    onClick={() => {
      if (directory) actions.openDirectory(path, context);
      else actions.preview(path, undefined, context);
    }} onContextMenu={event => actions.menu(event, path, context)}
    onKeyDown={event => { if (event.key === "F10" && event.shiftKey) actions.menu(event, path, context); }}>
    {!row && <Icon size={13} aria-hidden />}{children ?? path}
    {html && <span className="html-link-action">预览 ↗</span>}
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
  const { activeSession, rightTab, setRightTab, openDeliverable, pushToast } = useWorkbench();
  const run = useExternalAction();
  const [info, setInfo] = useState<DeliverableInfo>();
  const [failure, setFailure] = useState<DeliverableFailure>();
  const [history, setHistory] = useState(false);
  const [sheet, setSheet] = useState<string>();
  const [retry, setRetry] = useState(0);
  const [selecting, setSelecting] = useState(false);
  const [videoError, setVideoError] = useState(false);
  const [videoAttempt, setVideoAttempt] = useState(0);
  const [videoExpanded, setVideoExpanded] = useState(false);
  const mountedRef = useRef(true);
  const currentOpenIdRef = useRef(file.openId);
  currentOpenIdRef.current = file.openId;
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const videoPosition = useRef(0);
  const videoPreviewRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const videoExpandButtonRef = useRef<HTMLButtonElement>(null);
  const videoCloseButtonRef = useRef<HTMLButtonElement>(null);
  const videoRestoreRectRef = useRef<DOMRect | null>(null);
  const videoClosingRef = useRef(false);
  useEffect(() => { videoPosition.current = 0; }, [file.sessionId, file.path, sheet]);
  useEffect(() => {
    setHistory(false);
    setVideoExpanded(false);
    videoClosingRef.current = false;
  }, [file.sessionId, file.path, file.openId]);
  useEffect(() => {
    let current = true;
    setInfo(undefined);
    setFailure(undefined);
    setVideoError(false);
    void requestFile(file, "preview", sheet).then(value => { if (current) setInfo(value); })
      .catch(err => {
        if (!current) return;
        if (err instanceof DeliverableRequestError) {
          setFailure(err.detail);
        } else {
          setFailure({ reason: "read_failed", message: err instanceof Error ? err.message : "暂时无法读取文件" });
        }
      });
    return () => { current = false; };
  }, [file, retry, sheet]);
  const displayPath = info?.path ?? failure?.resolvedPath ?? file.path;
  const name = info?.name ?? (displayPath.replace(/[\\/]+$/u, "").split(/[\\/]/u).pop() || displayPath);
  const directory = info?.kind === "directory";
  const video = info?.video ?? deliverableVideoMime(name);
  const binary = !directory && /\.(?:bin|elf|hex|uf2|img|rom|fw|efi|axf|out|srec|s19|mot)$/iu.test(name);
  const Icon = directory ? FolderOpen
    : binary ? Binary
    : video ? FileVideo
    : /\.(exe|msi|dmg|pkg|zip|tar|gz|7z)$/iu.test(name) ? FileArchive : FileText;
  const videoUrl = useDeliverablePreviewUrl(
    file.sessionId,
    info?.video ? info.path : undefined,
    info?.video ? info.revision : undefined,
    retry + videoAttempt,
    info?.video ? info.externalGrantId : undefined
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
    const reducedMotion = document.documentElement.dataset.reducedMotion === "on";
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
    if (restore && document.documentElement.dataset.reducedMotion !== "on") {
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
  const versionPath = info?.referencePath ?? failure?.resolvedPath ?? file.path;
  const showVersionPanel = Boolean(
    !info?.externalReadOnly && (
      (history && info)
      || (failure?.reason === "missing" && failure.hasHistoryHint)
    )
  );
  const knownLocation = info?.path ?? failure?.resolvedPath ?? (file.path !== name ? file.path : undefined);
  const copyKnownPath = () => {
    const target = failure?.resolvedPath ?? file.path;
    void copyTextToClipboard(target).then(ok => {
      pushToast(ok ? "已复制已知路径" : "复制路径失败", ok ? "info" : "error");
    });
  };
  const openFilesCatalog = () => {
    setRightTab("files");
    close();
  };
  const triggerRetry = () => {
    setSheet(undefined);
    setRetry(n => n + 1);
  };
  const canSelectExternal = Boolean(
    window.creaoneHost?.selectExternalDeliverable
    && activeSession?.id === file.sessionId
    && activeSession.workspaceId
  );
  const handleSelectExternal = async (expectedPath?: string) => {
    const select = window.creaoneHost?.selectExternalDeliverable;
    if (!select || !activeSession || activeSession.id !== file.sessionId || selecting) return;
    const requestOpenId = currentOpenIdRef.current;
    setSelecting(true);
    try {
      const result = await select(file.sessionId, activeSession.workspaceId, expectedPath, file.path);
      if (!mountedRef.current || currentOpenIdRef.current !== requestOpenId) return;
      if (result.ok && result.info) {
        setFailure(undefined);
        setVideoError(false);
        setInfo(result.info);
        return;
      }
      if ("canceled" in result && result.canceled) return;
      if (!result.ok) {
        setFailure({
          message: result.message,
          code: result.code,
          reason: result.reason ?? "read_failed",
          resolvedPath: result.resolvedPath,
          candidates: result.candidates,
          canSelectFile: result.canSelectFile,
          hasHistoryHint: result.hasHistoryHint,
        });
      }
    } catch (err) {
      if (!mountedRef.current || currentOpenIdRef.current !== requestOpenId) return;
      setFailure({ reason: "read_failed", message: err instanceof Error ? err.message : "暂时无法读取文件" });
    } finally {
      if (mountedRef.current) setSelecting(false);
    }
  };
  const handleRevokeGrant = async () => {
    const grantId = info?.externalGrantId;
    if (!grantId || !window.creaoneHost?.revokeExternalDeliverable) return;
    const revokedPath = info?.path ?? file.path;
    const res = await window.creaoneHost.revokeExternalDeliverable(file.sessionId, grantId);
    if (!res.ok || !mountedRef.current) return;
    setInfo(undefined);
    setVideoError(false);
    setVideoExpanded(false);
    setFailure({
      reason: "needs_selection",
      message: "已移除此文件的预览授权",
      resolvedPath: revokedPath,
      canSelectFile: true,
    });
    pushToast("已移除此文件的预览授权");
  };
  const renderFailureState = (item: DeliverableFailure) => {
    if (item.reason === "needs_selection") {
      return <div className="file-status" role="status">
        <p>文件在当前工作区之外，请选择此文件以预览。</p>
        <div className="file-buttons">
          {canSelectExternal && (
            <button type="button" disabled={selecting} onClick={() => void handleSelectExternal(item.resolvedPath)}>
              <FolderOpen size={14} />{selecting ? "正在选择…" : "选择此文件并预览"}
            </button>
          )}
          <button type="button" onClick={copyKnownPath}><Copy size={14} />复制已知路径</button>
        </div>
      </div>;
    }
    if (item.reason === "unresolved") {
      return <div className="file-status" role="status">
        <p>{item.message || "未能确定文件位置。"}</p>
        <div className="file-buttons">
          {canSelectExternal && (
            <button type="button" disabled={selecting} onClick={() => void handleSelectExternal(undefined)}>
              <FolderOpen size={14} />{selecting ? "正在选择…" : "选择文件"}
            </button>
          )}
          <button type="button" onClick={openFilesCatalog}><FolderOpen size={14} />查看产物</button>
        </div>
      </div>;
    }
    if (item.reason === "ambiguous" || item.reason === "incomplete") {
      return <div className="file-status" role="status">
        <p>{item.reason === "ambiguous" ? "存在多个同名文件，请选择具体路径。" : "会话产物清单不完整，请从完整路径中选择。"}</p>
        {item.candidates && item.candidates.length > 0 && <div className="file-candidates">
          {item.candidates.map(candidate => (
            <button key={candidate} type="button" className="catalog-link"
              onClick={() => openDeliverable(file.sessionId, candidate)}>
              {candidate}
            </button>
          ))}
        </div>}
        <div className="file-buttons">
          <button type="button" onClick={openFilesCatalog}><FolderOpen size={14} />查看产物</button>
        </div>
      </div>;
    }
    if (item.reason === "denied") {
      return <div className="file-status" role="status">
        <p>此路径不允许预览。</p>
      </div>;
    }
    if (item.reason === "missing") {
      return <div className="file-status" role="status">
        <p>已确认的目标不存在或已移动。</p>
      </div>;
    }
    if (item.reason === "changed" || item.reason === "expired") {
      return <div className="file-status" role="status">
        <p>文件已变化或预览授权已失效。</p>
        <div className="file-buttons">
          <button type="button" onClick={triggerRetry}><RefreshCw size={13} />重新核验</button>
          {canSelectExternal && (
            <button type="button" disabled={selecting} onClick={() => void handleSelectExternal(item.resolvedPath)}>
              <FolderOpen size={14} />重新选择
            </button>
          )}
        </div>
      </div>;
    }
    return <div className="file-status" role="status">
      {item.message}
      <button type="button" onClick={triggerRetry}><RefreshCw size={13} />重试</button>
    </div>;
  };
  return <section className="file-panel" aria-label="产出文件">
    <div className="panel-title">
      {rightTab === "files" ? <button type="button" aria-label="关闭文件预览" onClick={close}><ArrowLeft size={15} />返回会话产物</button>
        : <>产出文件<button type="button" aria-label="关闭文件预览" onClick={close}><X size={16} /></button></>}
    </div>
    <div className="panel-card" onContextMenu={event => actions?.menu(event, file.path, file.context)}>
      <div className="file-heading"><Icon size={23} /><strong>{name}</strong></div>
      {info && <div className="file-meta">
        {directory ? "文件夹" : `${fileTypeLabel(name)} · ${fileSize(info.bytes)}`} · {new Date(info.modified).toLocaleString()}
      </div>}
      {knownLocation && <div className="file-location">{knownLocation}</div>}
      {info && (directory ? <div className="file-buttons">
        <button type="button" onClick={() => run(file, "openDirectory", info.externalGrantId)}><FolderOpen size={15} />打开目录</button>
        <button type="button" onClick={() => run(file, "copyPath", info.externalGrantId)}><Copy size={15} />复制完整路径</button>
      </div> : <div className="file-buttons">
        <button type="button" onClick={() => run(file, "reveal", info.externalGrantId)}><FolderOpen size={15} />打开文件所在位置</button>
        <button type="button" onClick={() => run(file, "openWith", info.externalGrantId)}><AppWindow size={15} />使用其他应用打开…</button>
        <button type="button" onClick={() => run(file, "copyPath", info.externalGrantId)}><Copy size={15} />复制完整路径</button>
        {info.externalReadOnly && info.externalGrantId && window.creaoneHost?.revokeExternalDeliverable && (
          <button type="button" onClick={() => void handleRevokeGrant()}><ShieldOff size={15} />移除授权</button>
        )}
      </div>)}
      {!info && (failure ? renderFailureState(failure) : <div role="status">正在读取文件信息…</div>)}
    </div>
    {info && binary && <div className="file-status" role="status">此类型不支持应用内预览，可使用其他应用打开或打开文件所在位置。</div>}
    {info && !directory && !info.externalReadOnly && <div className="file-view-tabs" role="group" aria-label="文件视图">
      <button type="button" aria-pressed={!history} onClick={() => setHistory(false)}>预览</button>
      <button type="button" aria-pressed={history} onClick={() => setHistory(true)}>版本与来源</button>
    </div>}
    {showVersionPanel ? <FileVersionPanel sessionId={file.sessionId} path={versionPath} onRestored={() => {
      setHistory(false);
      triggerRetry();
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
          <button type="button" onClick={() => run(file, "openWith", info?.externalGrantId)}><AppWindow size={13} />使用其他应用打开</button>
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
    {info && (info.text !== undefined || info.table || info.pdf || info.htmlPreview) &&
      <PreviewBoundary><React.Suspense fallback={<small>正在准备预览…</small>}>
        <FilePreview
          info={info}
          setSheet={setSheet}
          path={info.referencePath ?? file.path}
          location={file.location}
          onQuote={quoteToComposer}
          onOpenExternal={() => run(file, "openWith", info.externalGrantId)}
        />
      </React.Suspense></PreviewBoundary>}
    </>}
  </section>;
}
