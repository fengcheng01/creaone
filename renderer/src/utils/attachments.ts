/**
 * 输入框附件（图片 / 文档）采集、分类、压缩与路径解析纯逻辑工具
 * 供前端组件与 Node 单元测试共用（纯函数无强 DOM 耦合，图片压缩在浏览器态按需调用 Canvas）
 */

import type { AttachmentInput, ChatEntry, DraftAttachment } from "../types/contract.ts";

/** 单条消息最多允许附带的附件数 */
export const MAX_ATTACHMENTS_PER_MESSAGE = 12;

/** 单张图片服务端上限（10 MiB） */
export const MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024;

/** 单个非图片文件服务端上限（20 MiB） */
export const MAX_FILE_UPLOAD_BYTES = 20 * 1024 * 1024;

/** 前端图片压缩默认长边上限（px） */
export const DEFAULT_IMAGE_MAX_EDGE = 1568;

/** 前端图片压缩默认体积阈值（4 MiB） */
export const DEFAULT_IMAGE_COMPRESS_BYTES = 4 * 1024 * 1024;

/** 纯附件空文本发送时的默认指令文案 */
export const DEFAULT_ATTACHMENT_PROMPT = "请查看并分析附件内容。";

/** 原生文件选择器 accept 白名单 */
export const FILE_INPUT_ACCEPT =
  "image/png,image/jpeg,image/webp,image/gif,.txt,.md,.ts,.tsx,.js,.json,.csv,.log,.pdf,.docx,.xlsx";

const SUPPORTED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif"
]);

const SUPPORTED_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/iu;

const SERVER_ATTACHMENT_ID_RE = /^[a-f0-9]{24}$/u;

const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/csv": "csv",
  "application/json": "json",
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx"
};

/** 判定 ID 是否为服务端生成的 24 位小写 hex 附件 ID */
export function isServerAttachmentId(id: string): boolean {
  return SERVER_ATTACHMENT_ID_RE.test(id);
}

/** 生成渲染进程草稿阶段临时本地 ID */
export function createLocalAttachmentId(prefix = "draft"): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now()}-${rand}`;
}

/** 判断 File 是否为受支持的图片类型（PNG / JPEG / WEBP / GIF） */
export function isSupportedImage(file: Pick<File, "type" | "name">): boolean {
  const mime = (file.type ?? "").trim().toLowerCase();
  if (mime) {
    return SUPPORTED_IMAGE_MIMES.has(mime);
  }
  return SUPPORTED_IMAGE_EXT_RE.test((file.name ?? "").trim());
}

/** 轻量 DataTransfer 结构（兼容浏览器原生对象与 Node 单元测试替身） */
export interface ClipboardDataLike {
  items?: ArrayLike<{
    kind?: string;
    type?: string;
    getAsFile?: () => File | null;
  }> | null;
  files?: ArrayLike<File | null> | null;
  types?: ArrayLike<string> | null;
  getData?: (format: string) => string;
}

/** 分类剪贴板数据：提取文件、判断是否存在图片与文本 */
export function classifyClipboard(
  data: DataTransfer | ClipboardDataLike | null | undefined
): { files: File[]; hasImage: boolean; hasText: boolean } {
  if (!data) {
    return { files: [], hasImage: false, hasText: false };
  }

  const files: File[] = [];
  let hasText = false;

  const items = data.items;
  if (items && typeof items.length === "number") {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item) continue;
      const kind = (item.kind ?? "").toLowerCase();
      const type = (item.type ?? "").toLowerCase();
      if (kind === "file" && typeof item.getAsFile === "function") {
        const f = item.getAsFile();
        if (f) files.push(f);
      } else if (kind === "string" && (type.startsWith("text/") || type === "")) {
        hasText = true;
      }
    }
  }

  // 若 items 未提取出文件，则回退读取 data.files（例如资源管理器复制文件或测试替身）
  if (files.length === 0 && data.files && typeof data.files.length === "number") {
    for (let i = 0; i < data.files.length; i += 1) {
      const f = data.files[i];
      if (f) files.push(f);
    }
  }

  if (!hasText && data.types && typeof data.types.length === "number") {
    for (let i = 0; i < data.types.length; i += 1) {
      const t = String(data.types[i] ?? "").toLowerCase();
      if (t === "text/plain" || t === "text/html") {
        hasText = true;
        break;
      }
    }
  }

  if (!hasText && typeof data.getData === "function") {
    try {
      if (data.getData("text/plain")) hasText = true;
    } catch {
      // 某些受限上下文下 getData 可能抛出，静默忽略
    }
  }

  const hasImage = files.some(
    (f) => isSupportedImage(f) || (f.type ?? "").trim().toLowerCase().startsWith("image/")
  );

  return { files, hasImage, hasText };
}

/** 推导附件展示名：无 name（或为 blob）时自动生成 pasted-YYYYMMDD-HHmmss.<ext> */
export function inferAttachmentName(
  file: Pick<File, "name" | "type">,
  now: Date = new Date()
): string {
  const rawName = (file.name ?? "").trim();
  if (rawName && rawName.toLowerCase() !== "blob") {
    return rawName;
  }

  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = [
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`,
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  ].join("-");

  const mime = (file.type ?? "").trim().toLowerCase();
  const ext = MIME_TO_EXT[mime] ?? (mime.startsWith("image/") ? "png" : "bin");
  return `pasted-${stamp}.${ext}`;
}

/** 格式化附件字节数为易读文案 */
export function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) {
    const formatted = kb < 10 ? kb.toFixed(1) : String(Math.round(kb));
    return `${formatted.replace(/\.0$/, "")} KB`;
  }
  const mb = kb / 1024;
  if (mb < 1024) {
    const formatted = mb < 100 ? mb.toFixed(1) : String(Math.round(mb));
    return `${formatted.replace(/\.0$/, "")} MB`;
  }
  const gb = mb / 1024;
  return `${gb.toFixed(2).replace(/\.?0+$/, "")} GB`;
}

/** 校验待上传附件的字节上限 */
export function validateAttachmentSize(
  file: Pick<File, "size">,
  isImage: boolean
): { ok: boolean; error?: string } {
  const limit = isImage ? MAX_IMAGE_UPLOAD_BYTES : MAX_FILE_UPLOAD_BYTES;
  if (file.size <= limit) return { ok: true };
  if (isImage) {
    return {
      ok: false,
      error: `图片过大（压缩后 ${formatAttachmentSize(file.size)}，上限 ${formatAttachmentSize(limit)}）`
    };
  }
  return {
    ok: false,
    error: `文件过大（${formatAttachmentSize(file.size)}，上限 ${formatAttachmentSize(limit)}）`
  };
}

/** 规范化并消解路径中的 `.` 与 `..`，返回带根标识的结构 */
function normalizeAbsolutePath(raw: string): { root: string; segments: string[]; isWindowsDrive: boolean } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) return null;

  const slashed = trimmed.replace(/\\/g, "/");
  let root = "";
  let rest = slashed;
  let isWindowsDrive = false;

  const driveMatch = /^([a-zA-Z]:)(\/|$)(.*)$/u.exec(slashed);
  if (driveMatch) {
    root = `${driveMatch[1].toLowerCase()}/`;
    rest = driveMatch[3] ?? "";
    isWindowsDrive = true;
  } else if (slashed.startsWith("//")) {
    // Windows UNC 路径 //server/share/...
    const parts = slashed.slice(2).split("/").filter(Boolean);
    if (parts.length < 2) return null;
    root = `//${parts[0].toLowerCase()}/${parts[1].toLowerCase()}/`;
    rest = parts.slice(2).join("/");
    isWindowsDrive = true;
  } else if (slashed.startsWith("/")) {
    root = "/";
    rest = slashed.slice(1);
  } else {
    return null;
  }

  const segments: string[] = [];
  for (const part of rest.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(part);
  }

  return { root, segments, isWindowsDrive };
}

/**
 * 若绝对路径位于已授权工作区根目录下，则返回规范化的前斜杠相对路径；否则返回 null。
 * 兼容 Windows 盘符大小写与反斜杠，严格防止前缀误匹配与 `..` 穿越。
 */
export function resolveWorkspaceRelative(
  absolute: string,
  workspaceRoot: string | null | undefined
): string | null {
  if (!absolute || !workspaceRoot) return null;

  const target = normalizeAbsolutePath(absolute);
  const root = normalizeAbsolutePath(workspaceRoot);
  if (!target || !root) return null;
  if (target.root !== root.root) return null;
  if (target.segments.length <= root.segments.length) return null;

  const caseInsensitive = target.isWindowsDrive || root.isWindowsDrive;
  for (let i = 0; i < root.segments.length; i += 1) {
    const a = caseInsensitive ? target.segments[i].toLowerCase() : target.segments[i];
    const b = caseInsensitive ? root.segments[i].toLowerCase() : root.segments[i];
    if (a !== b) return null;
  }

  const relativeSegments = target.segments.slice(root.segments.length);
  if (relativeSegments.length === 0) return null;
  return relativeSegments.join("/");
}

/** 替换文件名后缀 */
function replaceFileExtension(fileName: string, nextExt: string): string {
  const clean = fileName.trim() || "image";
  if (/\.[^./\\]+$/u.test(clean)) {
    return clean.replace(/\.[^./\\]+$/u, `.${nextExt}`);
  }
  return `${clean}.${nextExt}`;
}

/** 使用 Canvas 将图片编码为指定格式 Blob */
function canvasToBlob(
  canvas: HTMLCanvasElement,
  mime: string,
  quality?: number
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mime, quality);
  });
}

/** 检查 Canvas 像素数据是否包含透明通道（任一像素 alpha < 255） */
function canvasHasTransparency(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number
): boolean {
  try {
    const data = ctx.getImageData(0, 0, width, height).data;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] < 255) return true;
    }
    return false;
  } catch {
    // 跨域或读取失败时保守认为存在透明，避免意外丢失透明通道
    return true;
  }
}

/** 解码图片获取尺寸与可绘制源 */
async function decodeImageSource(
  file: File
): Promise<{
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
} | null> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => bitmap.close()
      };
    } catch {
      // 回退到 HTMLImageElement
    }
  }

  if (typeof Image === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return null;
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("图片解码失败"));
      el.src = objectUrl;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      cleanup: () => URL.revokeObjectURL(objectUrl)
    };
  } catch {
    URL.revokeObjectURL(objectUrl);
    return null;
  }
}

/**
 * 规范化待上传图片：
 * - 长边 > maxEdge（默认 1568px）或体积 > maxBytes（默认 4 MiB）时通过 Canvas 缩放重编码
 * - PNG 无透明通道时转为 JPEG（q=0.88）以显著降低体积
 * - 非浏览器环境（如 Node 单测）或无需压缩的合规图片原样返回
 */
export function normalizeImageFile(file: File, caps?: { maxEdge?: number; maxBytes?: number }): Promise<File> {
  // 多次拖入或重试共用一个队列，避免同时持有多个原始位图和画布。
  const result = imageQueue.then(() => normalizeOneImage(file, caps));
  imageQueue = result.then(() => {}, () => {});
  return result;
}

let imageQueue = Promise.resolve();

async function normalizeOneImage(
  file: File,
  caps?: { maxEdge?: number; maxBytes?: number }
): Promise<File> {
  const maxEdge = caps?.maxEdge ?? DEFAULT_IMAGE_MAX_EDGE;
  const maxBytes = caps?.maxBytes ?? DEFAULT_IMAGE_COMPRESS_BYTES;

  if (typeof document === "undefined") {
    return file;
  }

  const origMime = (file.type ?? "").trim().toLowerCase();
  // 合规体积的 GIF 保留动图，不经 Canvas 展平
  if (origMime === "image/gif" && file.size <= maxBytes) {
    return file;
  }

  const decoded = await decodeImageSource(file);
  if (!decoded) return file;

  let canvas: HTMLCanvasElement | undefined;
  try {
    const { source, width, height } = decoded;
    if (width <= 0 || height <= 0) return file;

    const longestEdge = Math.max(width, height);
    const needsResize = longestEdge > maxEdge;
    const needsReencode = file.size > maxBytes || !isSupportedImage(file);
    if (!needsResize && !needsReencode) {
      return file;
    }

    const scale = needsResize ? maxEdge / longestEdge : 1;
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));

    canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;

    ctx.drawImage(source, 0, 0, targetW, targetH);

    let targetMime = "image/jpeg";
    let targetExt = "jpg";
    if (origMime === "image/png") {
      if (canvasHasTransparency(ctx, targetW, targetH)) {
        targetMime = "image/png";
        targetExt = "png";
      } else {
        targetMime = "image/jpeg";
        targetExt = "jpg";
      }
    } else if (origMime === "image/webp") {
      targetMime = "image/webp";
      targetExt = "webp";
    }

    let blob = await canvasToBlob(
      canvas,
      targetMime,
      targetMime === "image/png" ? undefined : 0.88
    );

    // 透明 PNG 压缩后仍大于阈值时，尝试保留透明通道的 WEBP
    if (blob && targetMime === "image/png" && blob.size > maxBytes) {
      const webpBlob = await canvasToBlob(canvas, "image/webp", 0.88);
      if (webpBlob && webpBlob.type === "image/webp" && webpBlob.size < blob.size) {
        blob = webpBlob;
        targetMime = "image/webp";
        targetExt = "webp";
      }
    }

    // 有损格式仍超阈值时做一次降质收敛
    if (blob && blob.size > maxBytes && (targetMime === "image/jpeg" || targetMime === "image/webp")) {
      const tighter = await canvasToBlob(canvas, targetMime, 0.75);
      if (tighter && tighter.size < blob.size) {
        blob = tighter;
      }
    }

    if (!blob) return file;

    // 若原图已满足长边与白名单，且重编码后反而变大，则保留原图
    if (!needsResize && isSupportedImage(file) && blob.size >= file.size) {
      return file;
    }

    const baseName = inferAttachmentName(file);
    const nextName =
      blob.type === origMime ? baseName : replaceFileExtension(baseName, targetExt);
    return new File([blob], nextName, {
      type: blob.type || targetMime,
      lastModified: file.lastModified
    });
  } finally {
    decoded.cleanup();
    if (canvas) canvas.width = canvas.height = 0;
  }
}

/** 将 File 字节编码为纯 Base64 字符串（不含 data: 前缀） */
export async function fileToBase64(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/** 将就绪草稿附件转换为消息发送入参 AttachmentInput[] */
export function draftsToAttachmentInputs(
  drafts: readonly DraftAttachment[]
): AttachmentInput[] {
  const result: AttachmentInput[] = [];
  for (const item of drafts) {
    if (item.status !== "ready") continue;
    if (item.kind === "image") {
      if (item.id && isServerAttachmentId(item.id)) result.push({ kind: "image", id: item.id });
    } else if (item.path) {
      result.push({ kind: "file", path: item.path });
    } else if (item.id && isServerAttachmentId(item.id)) {
      result.push({ kind: "file", id: item.id });
    }
  }
  return result;
}

/** 安全释放单个 blob: objectURL（忽略 http/data URL） */
export function revokeAttachmentPreviewUrl(url?: string): void {
  if (!url || !url.startsWith("blob:")) return;
  if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // 忽略已释放或环境异常
    }
  }
}

/** 为附件发送入参生成稳定去重键 */
export function attachmentInputKey(input: AttachmentInput): string {
  if ("path" in input) {
    return `path:${input.path.replaceAll("\\", "/").replace(/\/+$/u, "")}`;
  }
  return `${input.kind}:${input.id}`;
}

export interface RetryAttachmentCandidate {
  key: string;
  draft: DraftAttachment;
  input: AttachmentInput;
}

export interface RetryAttachmentsExtraction {
  candidates: RetryAttachmentCandidate[];
  unavailableNames: string[];
}

/** 从历史用户消息提取可重新提交的附件候选（去重并受单条消息 12 个附件上限约束） */
export function extractRetryAttachments(
  source: ChatEntry,
  resolveImageUrl?: (id: string) => string | undefined
): RetryAttachmentsExtraction {
  const unavailableNames: string[] = [];
  if (source.imported) {
    if (source.attachments?.length) {
      for (const att of source.attachments) {
        unavailableNames.push(att.name);
      }
    } else if (source.attachedFiles?.length) {
      for (const filePath of source.attachedFiles) {
        unavailableNames.push(filePath);
      }
    }
    return { candidates: [], unavailableNames };
  }

  const candidates: RetryAttachmentCandidate[] = [];
  const seenKeys = new Set<string>();
  const pushCandidate = (draft: DraftAttachment, input: AttachmentInput) => {
    const key = attachmentInputKey(input);
    if (seenKeys.has(key) || candidates.length >= MAX_ATTACHMENTS_PER_MESSAGE) return;
    seenKeys.add(key);
    candidates.push({ key, draft, input });
  };

  if (source.attachments && source.attachments.length > 0) {
    for (const att of source.attachments) {
      if (att.kind === "image") {
        if (isServerAttachmentId(att.id)) {
          pushCandidate(
            {
              ...att,
              previewUrl: att.previewUrl || resolveImageUrl?.(att.id),
              status: "ready"
            },
            { kind: "image", id: att.id }
          );
        } else {
          unavailableNames.push(att.name);
        }
      } else if (att.path) {
        pushCandidate({ ...att, status: "ready" }, { kind: "file", path: att.path });
      } else if (isServerAttachmentId(att.id)) {
        pushCandidate({ ...att, status: "ready" }, { kind: "file", id: att.id });
      } else {
        unavailableNames.push(att.name);
      }
    }
  } else if (source.attachedFiles && source.attachedFiles.length > 0) {
    for (const filePath of source.attachedFiles) {
      pushCandidate(
        {
          id: createLocalAttachmentId("wsfile"),
          kind: "file",
          name: filePath,
          path: filePath,
          mime: "",
          size: 0,
          status: "ready"
        },
        { kind: "file", path: filePath }
      );
    }
  }

  return { candidates, unavailableNames };
}

/** 批量释放附件列表中的所有 blob: objectURL */
export function revokeAttachmentPreviewUrls(
  list: readonly { previewUrl?: string }[]
): void {
  for (const item of list) {
    revokeAttachmentPreviewUrl(item.previewUrl);
  }
}
