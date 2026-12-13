import { useEffect, useRef, useState } from "react";

// 降采样和小图编码可并行。回退路径可能解码整图，另限两路。
const lanes = Array.from({ length: 4 }, () => Promise.resolve());
let nextLane = 0;
const fallback = [Promise.resolve(), Promise.resolve()];
let nextFallback = 0;
// 跟随消息或草稿元数据释放，不在全局缓存 URL、会话标识或原图。
const previews = new WeakMap<object, Blob>();
const edge = 192;

// JPEG 允许解码器直接按目标尺寸降采样，其余格式沿用浏览器的位图路径。
async function decode(blob: Blob, width: number, height: number, w: number, h: number, signal: AbortSignal) {
  if (blob.type === "image/jpeg" && typeof ImageDecoder !== "undefined") {
    try {
      // JPEG 原生缩放按 2、4、8 倍降采样。直接请求任意尺寸可能使解码器拒绝并回退到全图。
      const divisor = [8, 4, 2].find(d => Math.max(width, height) >= edge * d) ?? 1;
      const bytes = await blob.arrayBuffer();
      const decoder = new ImageDecoder({
        data: bytes, type: blob.type, transfer: [bytes],
        desiredWidth: Math.ceil(width / divisor), desiredHeight: Math.ceil(height / divisor)
      });
      try {
        return (await decoder.decode()).image;
      } finally {
        decoder.close();
      }
    } catch {
      // 个别图片解码器不支持指定输出尺寸。
    }
  }
  const index = nextFallback++ % fallback.length;
  const result = fallback[index].then(() => {
    signal.throwIfAborted();
    return createImageBitmap(blob, { resizeWidth: w, resizeHeight: h, resizeQuality: "low" });
  });
  fallback[index] = result.then(() => {}, () => {});
  return result;
}

async function downsample(src: string, width: number, height: number, signal: AbortSignal) {
  const response = await fetch(src, { signal });
  if (!response.ok) throw new Error("附件读取失败");
  const blob = await response.blob();
  signal.throwIfAborted();
  const scale = Math.min(1, edge / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const bitmap = await decode(blob, width, height, w, h, signal);
  try {
    signal.throwIfAborted();
    const canvas = new OffscreenCanvas(w, h);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("无法绘制缩略图");
    context.drawImage(bitmap, 0, 0, w, h);
    return canvas.convertToBlob({ type: "image/webp", quality: 0.85 });
  } finally {
    bitmap.close();
  }
}

export function ImageThumbnail({ src, width, height, name, className, owner }: {
  src: string; width?: number; height?: number; name: string; className: string; owner: object;
}) {
  const image = useRef<HTMLImageElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const element = image.current;
    if (!element || failed) return;
    let controller: AbortController | undefined;
    let url: string | undefined;
    const release = () => {
      controller?.abort();
      controller = undefined;
      element.removeAttribute("src");
      if (url) URL.revokeObjectURL(url);
      url = undefined;
    };
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return release();
      if (controller) return;
      controller = new AbortController();
      const { signal } = controller;
      const lane = nextLane++ % lanes.length;
      lanes[lane] = lanes[lane].then(async () => {
        if (signal.aborted) return;
        try {
          const thumbnail = previews.get(owner) ?? await downsample(src, width || edge, height || edge, signal);
          if (!signal.aborted) {
            previews.set(owner, thumbnail);
            url = URL.createObjectURL(thumbnail);
            element.src = url;
          }
        } catch {
          if (!signal.aborted) setFailed(true);
        }
      });
    }, { root: element.closest(".chat-scroll"), rootMargin: "480px" });
    observer.observe(element);
    return () => {
      observer.disconnect();
      release();
    };
  }, [src, width, height, failed, owner]);
  // 缩略图失败时仍能点击查看原图，避免自动回退到同时解码大量原图。
  return failed ? <span className="msg-attachment-img-fallback">{name}</span>
    : <img ref={image} className={className} alt={name} decoding="async" onError={() => setFailed(true)} />;
}
