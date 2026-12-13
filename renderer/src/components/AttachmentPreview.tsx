/**
 * 输入框附件缩略图、已发送消息附件网格与图片灯箱预览组件
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ChatAttachment, DraftAttachment } from "../types/contract";
import { formatAttachmentSize, isServerAttachmentId } from "../utils/attachments";

/** 灯箱展示用单张图片项 */
export interface LightboxImageItem {
  id: string;
  src: string;
  name: string;
  size?: number;
  width?: number;
  height?: number;
}

/** 构造附件完整悬停提示文案 */
function buildAttachmentTooltip(item: {
  name: string;
  path?: string;
  size?: number;
  width?: number;
  height?: number;
  error?: string;
}): string {
  const parts: string[] = [item.path || item.name];
  if (typeof item.size === "number" && item.size > 0) {
    parts.push(formatAttachmentSize(item.size));
  }
  if (item.width && item.height) {
    parts.push(`${item.width}×${item.height}`);
  }
  if (item.error) {
    parts.push(`错误：${item.error}`);
  }
  return parts.join(" · ");
}

export interface AttachmentThumbProps {
  attachment: DraftAttachment;
  previewSrc?: string;
  onPreview?: (attachment: DraftAttachment) => void;
  onRemove: (id: string) => void;
  onRetry?: (id: string) => void;
}

/** 输入框草稿附件项：图片为 56×56 缩略图，文件保持 tag-chip 风格 */
export const AttachmentThumb: React.FC<AttachmentThumbProps> = ({
  attachment,
  previewSrc,
  onPreview,
  onRemove,
  onRetry
}) => {
  const tooltip = buildAttachmentTooltip(attachment);
  const resolvedSrc = previewSrc || attachment.previewUrl || "";

  if (attachment.kind === "image") {
    const statusClass =
      attachment.status === "uploading"
        ? "uploading"
        : attachment.status === "failed"
          ? "failed"
          : "ready";

    const handleMainClick = () => {
      if (attachment.status === "failed") {
        onRetry?.(attachment.id);
      } else if (attachment.status === "ready" && resolvedSrc) {
        onPreview?.(attachment);
      }
    };

    return (
      <div className={`attachment-thumb ${statusClass}`} title={tooltip}>
        <button
          type="button"
          className="attachment-thumb-trigger"
          onClick={handleMainClick}
          disabled={attachment.status === "uploading"}
          aria-label={
            attachment.status === "failed"
              ? `重试上传 ${attachment.name}`
              : `预览图片 ${attachment.name}`
          }
        >
          {resolvedSrc ? (
            <img loading="lazy" decoding="async" src={resolvedSrc} alt={attachment.name} className="attachment-thumb-img" />
          ) : (
            <span className="attachment-thumb-placeholder" aria-hidden="true">
              IMG
            </span>
          )}
          <span className="attachment-thumb-name">{attachment.name}</span>
          {attachment.status === "uploading" && (
            <span className="attachment-thumb-overlay uploading" aria-label="上传中">
              <span className="attachment-spinner" />
            </span>
          )}
          {attachment.status === "failed" && (
            <span
              className="attachment-thumb-overlay failed"
              title={attachment.error || "上传失败，点击重试"}
            >
              <span className="attachment-failed-icon" aria-hidden="true">
                !
              </span>
              <span className="attachment-failed-label">重试</span>
            </span>
          )}
        </button>
        <button
          type="button"
          className="attachment-thumb-remove"
          aria-label={`移除附件 ${attachment.name}`}
          title="移除附件"
          onClick={(e) => {
            e.stopPropagation();
            onRemove(attachment.id);
          }}
        >
          ✕
        </button>
      </div>
    );
  }

  const label = attachment.path || attachment.name;
  const sizeText = attachment.size > 0 ? formatAttachmentSize(attachment.size) : "";
  const chipStatusClass =
    attachment.status === "uploading"
      ? "uploading"
      : attachment.status === "failed"
        ? "failed"
        : "";

  return (
    <span className={`tag-chip attachment-file-chip ${chipStatusClass}`} title={tooltip}>
      <span className="attachment-file-label">📎 {label}</span>
      {sizeText && <span className="attachment-file-size">{sizeText}</span>}
      {attachment.status === "uploading" && (
        <span className="attachment-chip-status">上传中…</span>
      )}
      {attachment.status === "failed" && (
        <button
          type="button"
          className="attachment-chip-retry"
          onClick={() => onRetry?.(attachment.id)}
          title={attachment.error || "上传失败，点击重试"}
        >
          ! 重试
        </button>
      )}
      <button
        type="button"
        className="attachment-chip-remove"
        aria-label={`移除附件 ${attachment.name}`}
        title="移除附件"
        onClick={() => onRemove(attachment.id)}
      >
        ✕
      </button>
    </span>
  );
};

export interface MessageAttachmentsProps {
  attachments?: ChatAttachment[];
  attachedFiles?: string[];
  sessionId?: string | null;
  resolveImageUrl: (sessionId: string, attachmentId: string) => string;
  onOpenLightbox: (images: LightboxImageItem[], initialIndex: number) => void;
}

/** 已发送用户消息气泡内的附件展示：88px 图片缩略图网格 + 文件 chip（兼容旧 attachedFiles） */
export const MessageAttachments: React.FC<MessageAttachmentsProps> = ({
  attachments,
  attachedFiles,
  sessionId,
  resolveImageUrl,
  onOpenLightbox
}) => {
  const [brokenIds, setBrokenIds] = useState<Record<string, boolean>>({});

  const imageItems = useMemo(() => {
    if (!attachments || attachments.length === 0) return [];
    return attachments
      .filter((att) => att.kind === "image")
      .map((att): LightboxImageItem => {
        const serverUrl =
          sessionId && isServerAttachmentId(att.id)
            ? resolveImageUrl(sessionId, att.id)
            : "";
        return {
          id: att.id,
          src: att.previewUrl || serverUrl,
          name: att.name,
          size: att.size,
          width: att.width,
          height: att.height
        };
      });
  }, [attachments, sessionId, resolveImageUrl]);

  const fileItems = useMemo(() => {
    if (attachments && attachments.length > 0) {
      return attachments.filter((att) => att.kind === "file");
    }
    return [];
  }, [attachments]);

  const legacyFiles = useMemo(() => {
    if (attachments && attachments.length > 0) return [];
    return attachedFiles ?? [];
  }, [attachments, attachedFiles]);

  if (imageItems.length === 0 && fileItems.length === 0 && legacyFiles.length === 0) {
    return null;
  }

  return (
    <>
      {imageItems.length > 0 && (
        <div className="msg-user-attachment-grid">
          {imageItems.map((img, idx) => {
            const broken = Boolean(brokenIds[img.id]) || !img.src;
            return (
              <button
                key={`${img.id}-${idx}`}
                type="button"
                className={`msg-attachment-img-btn ${broken ? "broken" : ""}`}
                title={buildAttachmentTooltip(img)}
                aria-label={`放大查看图片 ${img.name}`}
                onClick={() => {
                  if (!broken) onOpenLightbox(imageItems, idx);
                }}
              >
                {broken ? (
                  <span className="msg-attachment-img-fallback">
                    <span aria-hidden="true">🖼</span>
                    <span>{img.name}</span>
                  </span>
                ) : (
                  <img
                    src={img.src}
                    alt={img.name}
                    loading="lazy"
                    className="msg-attachment-img"
                    onError={() =>
                      setBrokenIds((prev) => ({
                        ...prev,
                        [img.id]: true
                      }))
                    }
                  />
                )}
              </button>
            );
          })}
        </div>
      )}

      {(fileItems.length > 0 || legacyFiles.length > 0) && (
        <div className="msg-user-attachments">
          {fileItems.map((f, idx) => (
            <span
              key={`${f.id || f.path || f.name}-${idx}`}
              className="tag-chip"
              title={buildAttachmentTooltip(f)}
            >
              <span>📎 {f.path || f.name}</span>
              {f.size > 0 && (
                <span className="attachment-file-size">{formatAttachmentSize(f.size)}</span>
              )}
            </span>
          ))}
          {legacyFiles.map((f) => (
            <span key={f} className="tag-chip">
              📎 {f}
            </span>
          ))}
        </div>
      )}
    </>
  );
};

export interface AttachmentLightboxProps {
  images: LightboxImageItem[];
  initialIndex: number;
  onClose: () => void;
}

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;

/** 全屏图片灯箱：支持 Esc/背景关闭、←/→ 多图切换、+/- 缩放、焦点陷阱与焦点还原 */
export const AttachmentLightbox: React.FC<AttachmentLightboxProps> = ({
  images,
  initialIndex,
  onClose
}) => {
  const safeInitial = Math.max(0, Math.min(initialIndex, Math.max(0, images.length - 1)));
  const [index, setIndex] = useState(safeInitial);
  const [zoom, setZoom] = useState(1);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setIndex(Math.max(0, Math.min(initialIndex, Math.max(0, images.length - 1))));
    setZoom(1);
  }, [initialIndex, images.length]);

  const goPrev = useCallback(() => {
    if (images.length <= 1) return;
    setIndex((prev) => (prev - 1 + images.length) % images.length);
    setZoom(1);
  }, [images.length]);

  const goNext = useCallback(() => {
    if (images.length <= 1) return;
    setIndex((prev) => (prev + 1) % images.length);
    setZoom(1);
  }, [images.length]);

  const zoomIn = useCallback(() => {
    setZoom((z) => Math.min(MAX_ZOOM, Math.round((z + ZOOM_STEP) * 100) / 100));
  }, []);

  const zoomOut = useCallback(() => {
    setZoom((z) => Math.max(MIN_ZOOM, Math.round((z - ZOOM_STEP) * 100) / 100));
  }, []);

  const resetZoom = useCallback(() => {
    setZoom(1);
  }, []);

  // 挂载前记录焦点，卸载时还原焦点
  useEffect(() => {
    const previousActive =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtnRef.current?.focus();
    return () => {
      if (previousActive && previousActive.isConnected) {
        previousActive.focus();
      }
    };
  }, []);

  // 键盘快捷键与焦点陷阱
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        goPrev();
        return;
      }
      if (e.key === "ArrowRight") {
        e.preventDefault();
        goNext();
        return;
      }
      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        zoomIn();
        return;
      }
      if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        zoomOut();
        return;
      }
      if (e.key === "0") {
        e.preventDefault();
        resetZoom();
        return;
      }
      if (e.key === "Tab" && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (e.shiftKey) {
          if (!active || active === first || !dialogRef.current.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !dialogRef.current.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [goNext, goPrev, onClose, resetZoom, zoomIn, zoomOut]);

  const current = images[index];
  if (!current || typeof document === "undefined") return null;

  const metaParts: string[] = [];
  if (images.length > 1) metaParts.push(`${index + 1} / ${images.length}`);
  if (current.width && current.height) metaParts.push(`${current.width}×${current.height}`);
  if (typeof current.size === "number" && current.size > 0) {
    metaParts.push(formatAttachmentSize(current.size));
  }

  return createPortal(
    <div
      ref={dialogRef}
      className="attachment-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={`图片预览：${current.name}`}
      onClick={onClose}
    >
      <div className="attachment-lightbox-toolbar" onClick={(e) => e.stopPropagation()}>
        <div className="attachment-lightbox-info">
          <span className="attachment-lightbox-title" title={current.name}>
            {current.name}
          </span>
          {metaParts.length > 0 && (
            <span className="attachment-lightbox-meta">{metaParts.join(" · ")}</span>
          )}
        </div>
        <div className="attachment-lightbox-controls">
          <button
            type="button"
            className="attachment-lightbox-btn"
            onClick={zoomOut}
            disabled={zoom <= MIN_ZOOM}
            aria-label="缩小"
            title="缩小 (-)"
          >
            −
          </button>
          <button
            type="button"
            className="attachment-lightbox-btn zoom-value"
            onClick={resetZoom}
            aria-label="重置缩放"
            title="重置缩放 (0)"
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            className="attachment-lightbox-btn"
            onClick={zoomIn}
            disabled={zoom >= MAX_ZOOM}
            aria-label="放大"
            title="放大 (+)"
          >
            +
          </button>
          <button
            ref={closeBtnRef}
            type="button"
            className="attachment-lightbox-btn close"
            onClick={onClose}
            aria-label="关闭预览"
            title="关闭 (Esc)"
          >
            ✕
          </button>
        </div>
      </div>

      <div className="attachment-lightbox-stage">
        {images.length > 1 && (
          <button
            type="button"
            className="attachment-lightbox-nav prev"
            onClick={(e) => {
              e.stopPropagation();
              goPrev();
            }}
            aria-label="上一张图片"
            title="上一张 (←)"
          >
            ‹
          </button>
        )}

        <div
          className="attachment-lightbox-viewport"
          onClick={(e) => e.stopPropagation()}
        >
          <img
            src={current.src}
            alt={current.name}
            className="attachment-lightbox-img"
            style={{ transform: `scale(${zoom})` }}
            draggable={false}
          />
        </div>

        {images.length > 1 && (
          <button
            type="button"
            className="attachment-lightbox-nav next"
            onClick={(e) => {
              e.stopPropagation();
              goNext();
            }}
            aria-label="下一张图片"
            title="下一张 (→)"
          >
            ›
          </button>
        )}
      </div>
    </div>,
    document.body
  );
};
