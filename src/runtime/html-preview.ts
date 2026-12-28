import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path';
import { fileInfo, hostPathProtection, workspacePath } from '../platform/paths.ts';
import type { HtmlPreviewResourceSummary, HtmlVisualPreview } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';

/** HTML 文件允许进行静态视觉预览的最大体积（2 MiB） */
export const HTML_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;

/** 注入预览沙箱文档顶部的强制内容安全策略（与宿主 CSP 叠加取更严格交集） */
export const HTML_PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  'font-src data:',
  "connect-src 'none'",
  "media-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

const MAX_CSS_BYTES = 512 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_FONT_BYTES = 2 * 1024 * 1024;
const MAX_IMPORT_DEPTH = 3;
const MAX_INLINED_ASSETS = 48;
const MAX_TOTAL_INLINED_BYTES = 8 * 1024 * 1024;
const MAX_SRCDOC_CHARS = 10 * 1024 * 1024;
const MAX_SUMMARY_SAMPLES = 16;

const CSS_EXTS = new Set(['.css']);
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
};
const FONT_MIME_BY_EXT: Record<string, string> = {
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};

const SAFE_DATA_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/avif',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

const SAFE_DATA_FONT_MIMES = new Set([
  'font/woff2',
  'font/woff',
  'font/ttf',
  'font/otf',
  'application/font-woff',
  'application/font-woff2',
  'application/x-font-ttf',
  'application/x-font-opentype',
]);

const SKIP_BLOCK_TAGS = new Set([
  'script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'portal',
]);
const RAW_TEXT_TAGS = new Set(['script', 'style', 'title', 'textarea', 'xmp']);
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);
const SVG_HREF_ELEMENTS = new Set([
  'use', 'feimage', 'pattern', 'filter', 'clippath', 'mask', 'lineargradient', 'radialgradient', 'textpath', 'mpath',
]);
const STATIC_CONTROL_TAGS = new Set(['button', 'input', 'select', 'textarea', 'table']);
const EXTERNAL_PROTOCOLS = /^(?:https?|wss?|ftp):/iu;
const BLOCKED_LOCAL_PROTOCOLS = /^(?:file):/iu;
const DISALLOWED_SCHEMES = /^(?:javascript|vbscript|blob|filesystem|about):/iu;

export interface HtmlPreviewBuildOptions {
  /** 当前 HTML 文件的绝对规范路径 */
  filePath: string;
  /** 授权根目录路径（仅工作区、受管工作树或当前会话导出目录）；外部单文件时留空 */
  rootPath?: string;
  /** 授权根目录类别，用于与主进程路径保护策略对齐 */
  rootKind?: 'workspace' | 'exports' | 'worktree';
  /** 应用受保护数据目录 */
  protectedHome?: string;
  /** true 表示仅授权当前 HTML 文件本身，严禁解析同目录任何相对资源 */
  externalReadOnly?: boolean;
}

type ResourceKind = 'css' | 'image' | 'font';

type LocalResolveResult =
  | { status: 'ok'; canonicalPath: string; buffer: Buffer; mime: string }
  | { status: 'external'; label: string }
  | { status: 'unauthorized'; label: string }
  | { status: 'missing'; label: string }
  | { status: 'limit'; label: string }
  | { status: 'invalid'; label: string };

interface HtmlAttr {
  name: string;
  lowerName: string;
  value: string;
  hasValue: boolean;
}

type HtmlToken =
  | { type: 'doctype'; raw: string }
  | { type: 'comment'; raw: string }
  | { type: 'text'; value: string }
  | { type: 'start'; tag: string; lowerTag: string; attrs: HtmlAttr[]; selfClosing: boolean }
  | { type: 'end'; tag: string; lowerTag: string };

interface BuildContext {
  options: HtmlPreviewBuildOptions;
  summary: HtmlPreviewResourceSummary;
  inlinedCount: number;
  inlinedBytes: number;
  cssContents: string[];
  inlineStyleHints: string[];
  seenCssFiles: Set<string>;
}

/** 创建空的 HTML 预览资源与安全摘要对象 */
export function emptyHtmlPreviewSummary(): HtmlPreviewResourceSummary {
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

function addSample(list: string[], value: string): void {
  const cleaned = value.trim().slice(0, 160);
  if (!cleaned || list.includes(cleaned) || list.length >= MAX_SUMMARY_SAMPLES) return;
  list.push(cleaned);
}

function escapeAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function escapeStyleClose(css: string): string {
  return css.replace(/<\/(style)/giu, '<\\/$1');
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return true;
    if (code === 0x7f) return true;
  }
  return false;
}

function normalizeUrlCandidate(raw: string): string {
  return raw.trim();
}

function isExternalUrl(value: string): boolean {
  return EXTERNAL_PROTOCOLS.test(value) || value.startsWith('//');
}

function isUnsafeLocalOrAbsolute(value: string): boolean {
  if (!value || value.includes('\0') || hasControlChars(value)) return true;
  if (BLOCKED_LOCAL_PROTOCOLS.test(value)) return true;
  if (/^[a-zA-Z]:/u.test(value)) return true;
  if (value.startsWith('\\\\') || value.startsWith('/')) return true;
  return false;
}

function stripQueryAndHash(raw: string): string {
  const idxHash = raw.indexOf('#');
  const beforeHash = idxHash >= 0 ? raw.slice(0, idxHash) : raw;
  const idxQuery = beforeHash.indexOf('?');
  return idxQuery >= 0 ? beforeHash.slice(0, idxQuery) : beforeHash;
}

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos|#39);/gu, (match, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'quot') return '"';
    if (lower === 'apos' || lower === '#39') return "'";
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return match;
  });
}

function comparePathKey(value: string): string {
  const normalized = value.replaceAll('\\', '/');
  return process.platform === 'win32' ? normalized.normalize('NFC').toLowerCase() : normalized;
}

function isBitmapMagicValid(buf: Buffer, ext: string): boolean {
  if (buf.length < 4) return false;
  if (ext === '.png') {
    return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  if (ext === '.jpg' || ext === '.jpeg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (ext === '.gif') {
    const sig = buf.toString('ascii', 0, 6);
    return sig === 'GIF87a' || sig === 'GIF89a';
  }
  if (ext === '.webp') {
    return buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
  }
  if (ext === '.bmp') {
    return buf[0] === 0x42 && buf[1] === 0x4d;
  }
  if (ext === '.ico') {
    return buf[0] === 0x00 && buf[1] === 0x00 && (buf[2] === 0x01 || buf[2] === 0x02) && buf[3] === 0x00;
  }
  if (ext === '.avif') {
    return buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp' &&
      /^(?:avif|avis|mif1|msf1)$/u.test(buf.toString('ascii', 8, 12));
  }
  return false;
}

function isFontMagicValid(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  const tag = buf.toString('ascii', 0, 4);
  if (tag === 'wOF2' || tag === 'wOFF' || tag === 'OTTO' || tag === 'true') return true;
  return buf[0] === 0x00 && buf[1] === 0x01 && buf[2] === 0x00 && buf[3] === 0x00;
}

function decodeUtf8Strict(buffer: Buffer): string | null {
  if (buffer.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return null;
  }
}

/** 校验并净化 data: URI；SVG 数据 URI 会解码净化后重编码为 base64 */
function sanitizeDataUri(raw: string, allowed: 'image' | 'font'): string | null {
  const match = /^data:([^;,]+)?((?:;[^;,]+)*)?,(.*)$/isu.exec(raw.trim());
  if (!match) return null;
  const mime = (match[1] ?? '').trim().toLowerCase();
  const params = (match[2] ?? '').toLowerCase();
  const isBase64 = params.split(';').some(part => part.trim() === 'base64');
  const payload = match[3] ?? '';

  if (allowed === 'font') {
    if (!SAFE_DATA_FONT_MIMES.has(mime)) return null;
    if (!isBase64) return null;
    return `data:${mime};base64,${payload}`;
  }

  if (SAFE_DATA_IMAGE_MIMES.has(mime)) {
    return raw.trim();
  }

  if (mime === 'image/svg+xml') {
    let svgText: string;
    try {
      if (isBase64) {
        svgText = Buffer.from(payload.replace(/\s+/gu, ''), 'base64').toString('utf8');
      } else {
        svgText = decodeURIComponent(payload);
      }
    } catch {
      return null;
    }
    const cleaned = sanitizeStandaloneSvg(svgText);
    if (!cleaned) return null;
    return `data:image/svg+xml;base64,${Buffer.from(cleaned, 'utf8').toString('base64')}`;
  }

  return null;
}

/** 独立 SVG 文档净化（用于外链相对 .svg 文件或 data:image/svg+xml） */
function sanitizeStandaloneSvg(svgText: string): string | null {
  if (!svgText || svgText.includes('\0')) return null;
  const tokens = tokenizeHtml(svgText);
  const out: string[] = [];
  let skipTag: string | null = null;
  let skipDepth = 0;
  let hasSvgRoot = false;

  for (const token of tokens) {
    if (skipTag) {
      if (token.type === 'start' && token.lowerTag === skipTag && !token.selfClosing) {
        skipDepth++;
      } else if (token.type === 'end' && token.lowerTag === skipTag) {
        skipDepth--;
        if (skipDepth <= 0) skipTag = null;
      }
      continue;
    }
    if (token.type === 'comment' || token.type === 'doctype') continue;
    if (token.type === 'text') {
      out.push(token.value);
      continue;
    }
    if (token.type === 'end') {
      if (token.lowerTag === 'foreignobject' || SKIP_BLOCK_TAGS.has(token.lowerTag)) continue;
      out.push(`</${token.tag}>`);
      continue;
    }
    if (SKIP_BLOCK_TAGS.has(token.lowerTag) || token.lowerTag === 'foreignobject') {
      if (!token.selfClosing) {
        skipTag = token.lowerTag;
        skipDepth = 1;
      }
      continue;
    }
    if (token.lowerTag === 'animate' || token.lowerTag === 'set' || token.lowerTag === 'animatetransform') {
      const targetAttr = token.attrs.find(a => a.lowerName === 'attributename')?.value.trim().toLowerCase() ?? '';
      if (targetAttr === 'href' || targetAttr === 'xlink:href' || targetAttr.startsWith('on')) {
        if (!token.selfClosing) {
          skipTag = token.lowerTag;
          skipDepth = 1;
        }
        continue;
      }
    }
    if (token.lowerTag === 'svg') hasSvgRoot = true;
    const safeAttrs: string[] = [];
    for (const attr of token.attrs) {
      if (attr.lowerName.startsWith('on')) continue;
      if (attr.lowerName === 'srcdoc' || attr.lowerName === 'formaction') continue;
      if (attr.lowerName === 'href' || attr.lowerName === 'xlink:href') {
        const val = normalizeUrlCandidate(attr.value);
        if (val.startsWith('#')) {
          safeAttrs.push(`${attr.name}="${escapeAttr(val)}"`);
        } else if (token.lowerTag === 'image' && /^data:/iu.test(val)) {
          const cleanData = sanitizeDataUri(val, 'image');
          if (cleanData) safeAttrs.push(`${attr.name}="${escapeAttr(cleanData)}"`);
        }
        continue;
      }
      if (attr.lowerName === 'style') {
        const cleanCss = sanitizeInlineStyleStatic(attr.value);
        if (cleanCss) safeAttrs.push(`${attr.name}="${escapeAttr(cleanCss)}"`);
        continue;
      }
      if (attr.hasValue) {
        safeAttrs.push(`${attr.name}="${escapeAttr(attr.value)}"`);
      } else {
        safeAttrs.push(attr.name);
      }
    }
    const attrStr = safeAttrs.length ? ' ' + safeAttrs.join(' ') : '';
    out.push(`<${token.tag}${attrStr}${token.selfClosing ? '/>' : '>'}`);
  }
  return hasSvgRoot ? out.join('') : null;
}

/** 轻量静态 CSS 净化（用于独立 SVG 的 style 属性，不做文件读取） */
function sanitizeInlineStyleStatic(css: string): string {
  const withoutDangerous = stripDangerousCssConstructs(css);
  return withoutDangerous.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]+))\s*\)/giu, (
    _full, dq: string | undefined, sq: string | undefined, uq: string | undefined,
  ) => {
    const target = normalizeUrlCandidate(dq ?? sq ?? uq ?? '');
    if (!target) return 'none';
    if (target.startsWith('#')) return `url("${target}")`;
    if (/^data:/iu.test(target)) {
      const safe = sanitizeDataUri(target, 'image');
      return safe ? `url("${safe}")` : 'none';
    }
    return 'none';
  });
}

function stripDangerousCssConstructs(css: string): string {
  return css
    .replace(/expression\s*\([^)]*\)/giu, 'none')
    .replace(/behavior\s*:[^;{}]+;?/giu, '')
    .replace(/-moz-binding\s*:[^;{}]+;?/giu, '')
    .replace(/javascript\s*:/giu, '');
}

function consumeBudget(ctx: BuildContext, bytes: number, label: string): boolean {
  if (ctx.inlinedCount >= MAX_INLINED_ASSETS || ctx.inlinedBytes + bytes > MAX_TOTAL_INLINED_BYTES) {
    ctx.summary.budgetExceeded = true;
    addSample(ctx.summary.skippedByLimit, label);
    return false;
  }
  ctx.inlinedCount++;
  ctx.inlinedBytes += bytes;
  return true;
}

async function resolveLocalResource(
  ctx: BuildContext,
  baseFile: string,
  rawRef: string,
  kind: ResourceKind,
): Promise<LocalResolveResult> {
  const ref = normalizeUrlCandidate(rawRef);
  if (!ref) return { status: 'invalid', label: rawRef };
  if (isExternalUrl(ref)) {
    return { status: 'external', label: ref };
  }
  if (DISALLOWED_SCHEMES.test(ref)) {
    return { status: 'unauthorized', label: ref };
  }
  if (isUnsafeLocalOrAbsolute(ref)) {
    return { status: 'unauthorized', label: ref };
  }

  // 外部单文件授权只覆盖该 HTML 文件本身，禁止读取相邻任何资源
  if (ctx.options.externalReadOnly || !ctx.options.rootPath) {
    return { status: 'unauthorized', label: ref };
  }

  const withoutQuery = stripQueryAndHash(ref);
  if (!withoutQuery) return { status: 'invalid', label: ref };

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(withoutQuery);
  } catch {
    return { status: 'invalid', label: ref };
  }
  if (!decodedPath || decodedPath.includes('\0') || hasControlChars(decodedPath)) {
    return { status: 'unauthorized', label: ref };
  }
  if (isAbsolute(decodedPath) || /^[a-zA-Z]:/u.test(decodedPath) || decodedPath.startsWith('\\\\')) {
    return { status: 'unauthorized', label: ref };
  }

  const rootPath = ctx.options.rootPath;
  const candidate = resolve(dirname(baseFile), decodedPath);
  const relToRoot = relative(rootPath, candidate);
  if (!relToRoot || relToRoot.startsWith('..') || isAbsolute(relToRoot)) {
    return { status: 'unauthorized', label: ref };
  }

  let validated: string;
  try {
    validated = workspacePath(rootPath, relToRoot.replaceAll('\\', '/'), false);
  } catch (error) {
    if (error instanceof ApiError && error.code === 40401) {
      return { status: 'missing', label: ref };
    }
    return { status: 'unauthorized', label: ref };
  }

  if (ctx.options.protectedHome) {
    const protection = ctx.options.rootKind === 'worktree'
      ? hostPathProtection(validated, ctx.options.protectedHome, rootPath)
      : ctx.options.rootKind === 'exports'
        ? undefined
        : hostPathProtection(validated, ctx.options.protectedHome);
    if (protection) return { status: 'unauthorized', label: ref };
  }

  const stat = fileInfo(validated);
  if (!stat) return { status: 'missing', label: ref };
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
    return { status: 'unauthorized', label: ref };
  }

  const ext = extname(validated).toLowerCase();
  let mime: string | undefined;
  let maxSingleBytes: number;
  if (kind === 'css') {
    if (!CSS_EXTS.has(ext)) return { status: 'unauthorized', label: ref };
    mime = 'text/css';
    maxSingleBytes = MAX_CSS_BYTES;
  } else if (kind === 'image') {
    mime = IMAGE_MIME_BY_EXT[ext];
    if (!mime) return { status: 'unauthorized', label: ref };
    maxSingleBytes = MAX_IMAGE_BYTES;
  } else {
    mime = FONT_MIME_BY_EXT[ext];
    if (!mime) return { status: 'unauthorized', label: ref };
    maxSingleBytes = MAX_FONT_BYTES;
  }

  if (stat.size > maxSingleBytes) {
    return { status: 'limit', label: ref };
  }
  if (!consumeBudget(ctx, stat.size, ref)) {
    return { status: 'limit', label: ref };
  }

  let handle;
  try {
    handle = await open(validated, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return { status: 'missing', label: ref };
  }
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.nlink !== 1 || current.dev !== stat.dev ||
        current.ino !== stat.ino || current.size !== stat.size) {
      return { status: 'unauthorized', label: ref };
    }
    const buffer = Buffer.allocUnsafeSlow(stat.size);
    const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
    if (bytesRead !== stat.size) return { status: 'missing', label: ref };

    if (kind === 'image' && ext !== '.svg' && !isBitmapMagicValid(buffer, ext)) {
      return { status: 'unauthorized', label: ref };
    }
    if (kind === 'font' && !isFontMagicValid(buffer)) {
      return { status: 'unauthorized', label: ref };
    }
    return { status: 'ok', canonicalPath: validated, buffer, mime };
  } finally {
    await handle.close();
  }
}

function recordResolveFailure(ctx: BuildContext, result: LocalResolveResult): void {
  if (result.status === 'external') addSample(ctx.summary.blockedExternal, result.label);
  else if (result.status === 'unauthorized') addSample(ctx.summary.blockedUnauthorized, result.label);
  else if (result.status === 'missing') addSample(ctx.summary.missingLocal, result.label);
  else if (result.status === 'limit') addSample(ctx.summary.skippedByLimit, result.label);
}

/** 异步替换文本中的所有正则匹配（避免逐个串行混乱） */
async function replaceAsync(
  input: string,
  regex: RegExp,
  replacer: (match: RegExpExecArray) => Promise<string>,
): Promise<string> {
  const flags = regex.flags.includes('g') ? regex.flags : regex.flags + 'g';
  const re = new RegExp(regex.source, flags);
  let lastIndex = 0;
  let out = '';
  let match: RegExpExecArray | null;
  while ((match = re.exec(input)) !== null) {
    out += input.slice(lastIndex, match.index);
    out += await replacer(match);
    lastIndex = match.index + match[0].length;
    if (match[0].length === 0) re.lastIndex++;
  }
  out += input.slice(lastIndex);
  return out;
}

async function resolveAssetToDataUri(
  ctx: BuildContext,
  baseFile: string,
  rawRef: string,
  kind: 'image' | 'font',
): Promise<string | null> {
  const ref = normalizeUrlCandidate(rawRef);
  if (!ref) return null;
  if (ref.startsWith('#')) return ref;
  if (/^data:/iu.test(ref)) {
    const clean = sanitizeDataUri(ref, kind);
    if (!clean) addSample(ctx.summary.blockedUnauthorized, ref.slice(0, 64));
    return clean;
  }
  if (DISALLOWED_SCHEMES.test(ref)) {
    addSample(ctx.summary.blockedUnauthorized, ref);
    return null;
  }
  const resolved = await resolveLocalResource(ctx, baseFile, ref, kind);
  if (resolved.status !== 'ok') {
    recordResolveFailure(ctx, resolved);
    return null;
  }
  if (resolved.mime === 'image/svg+xml') {
    const text = decodeUtf8Strict(resolved.buffer);
    const cleaned = text ? sanitizeStandaloneSvg(text) : null;
    if (!cleaned) {
      addSample(ctx.summary.blockedUnauthorized, ref);
      return null;
    }
    ctx.summary.inlinedAssets++;
    return `data:image/svg+xml;base64,${Buffer.from(cleaned, 'utf8').toString('base64')}`;
  }
  ctx.summary.inlinedAssets++;
  return `data:${resolved.mime};base64,${resolved.buffer.toString('base64')}`;
}

async function sanitizeCss(
  ctx: BuildContext,
  css: string,
  baseFile: string,
  depth: number,
  isDeclaration = false,
): Promise<string> {
  const cleaned = stripDangerousCssConstructs(css);

  // 先处理 @import 规则（声明级 style 属性不含 @import）
  const withImports = isDeclaration
    ? cleaned
    : await replaceAsync(
        cleaned,
        /@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]+))\s*\)|"([^"]*)"|'([^']*)')\s*([^;]*);/giu,
        async (match) => {
          const rawUrl = normalizeUrlCandidate(
            match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? '',
          );
          const media = (match[6] ?? '').trim();
          if (!rawUrl) return '';
          if (depth >= MAX_IMPORT_DEPTH) {
            addSample(ctx.summary.skippedByLimit, rawUrl);
            return '';
          }
          const resolved = await resolveLocalResource(ctx, baseFile, rawUrl, 'css');
          if (resolved.status !== 'ok') {
            recordResolveFailure(ctx, resolved);
            return '';
          }
          const key = comparePathKey(resolved.canonicalPath);
          if (ctx.seenCssFiles.has(key)) return '';
          ctx.seenCssFiles.add(key);
          const importedText = decodeUtf8Strict(resolved.buffer);
          if (importedText === null) {
            addSample(ctx.summary.blockedUnauthorized, rawUrl);
            return '';
          }
          ctx.summary.inlinedStylesheets++;
          const nested = await sanitizeCss(ctx, importedText, resolved.canonicalPath, depth + 1, false);
          return media && isSafeMediaQuery(media) ? `@media ${media} {\n${nested}\n}` : nested;
        },
      );

  // 再处理 url(...) 引用；按上下文决定是否按字体处理
  const result = await replaceAsync(
    withImports,
    /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]+))\s*\)/giu,
    async (match) => {
      const target = normalizeUrlCandidate(match[1] ?? match[2] ?? match[3] ?? '');
      if (!target) return 'none';
      if (target.startsWith('#')) return `url("${target}")`;
      const before = withImports.slice(Math.max(0, match.index - 80), match.index);
      const isFont = !isDeclaration && /@font-face|format\s*\(|src\s*:/iu.test(before) &&
        /\.(?:woff2?|ttf|otf)(?:[?#]|$)/iu.test(target);
      const isDataFont = /^data:(?:font\/|application\/(?:font-|x-font-))/iu.test(target);
      const kind: 'image' | 'font' = isFont || isDataFont ? 'font' : 'image';
      const dataUri = await resolveAssetToDataUri(ctx, baseFile, target, kind);
      return dataUri ? `url("${dataUri}")` : 'none';
    },
  );

  return escapeStyleClose(result);
}

function isSafeMediaQuery(value: string): boolean {
  return Boolean(value && value.length <= 200 && /^[a-zA-Z0-9\s(),.:/\-]+$/u.test(value));
}

function readTagAttrs(raw: string): { attrs: HtmlAttr[]; selfClosing: boolean } {
  const attrs: HtmlAttr[] = [];
  let i = 0;
  const len = raw.length;
  let selfClosing = false;

  while (i < len) {
    while (i < len && /[\s]/u.test(raw[i])) i++;
    if (i >= len) break;
    if (raw[i] === '/') {
      selfClosing = true;
      i++;
      continue;
    }
    const nameStart = i;
    while (i < len && !/[\s=/>]/u.test(raw[i])) i++;
    const name = raw.slice(nameStart, i);
    if (!name) {
      i++;
      continue;
    }
    while (i < len && /\s/u.test(raw[i])) i++;
    let hasValue = false;
    let value = '';
    if (i < len && raw[i] === '=') {
      hasValue = true;
      i++;
      while (i < len && /\s/u.test(raw[i])) i++;
      if (i < len && (raw[i] === '"' || raw[i] === "'")) {
        const quote = raw[i++];
        const valStart = i;
        while (i < len && raw[i] !== quote) i++;
        value = decodeHtmlEntities(raw.slice(valStart, i));
        if (i < len) i++;
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/u.test(raw[i])) i++;
        value = decodeHtmlEntities(raw.slice(valStart, i));
      }
    }
    attrs.push({ name, lowerName: name.toLowerCase(), value, hasValue });
  }
  return { attrs, selfClosing };
}

/** 规范状态机 HTML 分词器：正确处理 raw-text 元素、注释、DOCTYPE、引号属性与大小写保留 */
function tokenizeHtml(source: string): HtmlToken[] {
  const tokens: HtmlToken[] = [];
  let i = 0;
  const len = source.length;

  while (i < len) {
    const lt = source.indexOf('<', i);
    if (lt < 0) {
      tokens.push({ type: 'text', value: source.slice(i) });
      break;
    }
    if (lt > i) {
      tokens.push({ type: 'text', value: source.slice(i, lt) });
    }
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      const next = end < 0 ? len : end + 3;
      tokens.push({ type: 'comment', raw: source.slice(lt, next) });
      i = next;
      continue;
    }
    if (/^<!doctype\b/iu.test(source.slice(lt, lt + 10))) {
      const gt = source.indexOf('>', lt + 2);
      const next = gt < 0 ? len : gt + 1;
      tokens.push({ type: 'doctype', raw: source.slice(lt, next) });
      i = next;
      continue;
    }
    if (source.startsWith('<![CDATA[', lt)) {
      const end = source.indexOf(']]>', lt + 9);
      const next = end < 0 ? len : end + 3;
      i = next;
      continue;
    }
    if (source[lt + 1] === '?') {
      const gt = source.indexOf('>', lt + 2);
      i = gt < 0 ? len : gt + 1;
      continue;
    }
    if (source[lt + 1] === '/') {
      const match = /^<\/([a-zA-Z][a-zA-Z0-9:_-]*)\s*>/u.exec(source.slice(lt));
      if (match) {
        tokens.push({ type: 'end', tag: match[1], lowerTag: match[1].toLowerCase() });
        i = lt + match[0].length;
        continue;
      }
      tokens.push({ type: 'text', value: '<' });
      i = lt + 1;
      continue;
    }
    const nameMatch = /^<([a-zA-Z][a-zA-Z0-9:_-]*)/u.exec(source.slice(lt));
    if (!nameMatch) {
      tokens.push({ type: 'text', value: '<' });
      i = lt + 1;
      continue;
    }
    const tag = nameMatch[1];
    const lowerTag = tag.toLowerCase();
    let j = lt + nameMatch[0].length;
    let quote: string | null = null;
    while (j < len) {
      const ch = source[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else {
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '>') break;
      }
      j++;
    }
    const attrRaw = source.slice(lt + nameMatch[0].length, j);
    const { attrs, selfClosing } = readTagAttrs(attrRaw);
    tokens.push({
      type: 'start',
      tag,
      lowerTag,
      attrs,
      selfClosing: selfClosing || VOID_TAGS.has(lowerTag),
    });
    i = j < len ? j + 1 : len;

    // 进入 raw-text 元素状态，直到遇到匹配的闭合标签
    if (!selfClosing && !VOID_TAGS.has(lowerTag) && RAW_TEXT_TAGS.has(lowerTag)) {
      const closeRe = new RegExp(`</${lowerTag}\\s*>`, 'giu');
      closeRe.lastIndex = i;
      const closeMatch = closeRe.exec(source);
      if (closeMatch) {
        if (closeMatch.index > i) {
          tokens.push({ type: 'text', value: source.slice(i, closeMatch.index) });
        }
        tokens.push({ type: 'end', tag, lowerTag });
        i = closeMatch.index + closeMatch[0].length;
      } else {
        tokens.push({ type: 'text', value: source.slice(i) });
        i = len;
      }
    }
  }
  return tokens;
}

async function rewriteSrcset(ctx: BuildContext, baseFile: string, srcset: string): Promise<string> {
  const parts = srcset.split(',');
  const kept: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const match = /^(\S+)(\s+.*)?$/u.exec(trimmed);
    if (!match) continue;
    const urlPart = match[1];
    const descriptor = match[2] ?? '';
    const dataUri = await resolveAssetToDataUri(ctx, baseFile, urlPart, 'image');
    if (dataUri) kept.push(`${dataUri}${descriptor}`);
  }
  return kept.join(', ');
}

function getAttr(attrs: HtmlAttr[], lowerName: string): HtmlAttr | undefined {
  return attrs.find(attr => attr.lowerName === lowerName);
}

/** 从已收集的 CSS 与内联样式静态推断设计稿参考画布宽度 */
function inferDesignWidth(cssContents: string[], inlineHints: string[]): number {
  const combined = cssContents.join('\n');
  const widths: number[] = [];
  const blockRe = /(?:^|[},;\s])(?:html|body|main|\.container|\.wrapper|\.page|\.shell|\.frame|\.app|\.mockup)[^{]*\{([^}]*)\}/giu;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(combined)) !== null) {
    const body = match[1];
    const pxRe = /\b(?:max-width|min-width|width)\s*:\s*(\d{3,4}(?:\.\d+)?)px/giu;
    let px: RegExpExecArray | null;
    while ((px = pxRe.exec(body)) !== null) {
      const value = Math.round(Number(px[1]));
      if (value >= 320 && value <= 1920) widths.push(value);
    }
  }
  for (const hint of inlineHints) {
    const pxRe = /\b(?:max-width|min-width|width)\s*:\s*(\d{3,4}(?:\.\d+)?)px/giu;
    let px: RegExpExecArray | null;
    while ((px = pxRe.exec(hint)) !== null) {
      const value = Math.round(Number(px[1]));
      if (value >= 320 && value <= 1920) widths.push(value);
    }
  }
  if (!widths.length) return 1280;
  const maxWidth = Math.max(...widths);
  // 若全部页面级宽度都在移动端/窄卡片范围内，采用真实窄画布尺寸，避免桌面缩放留白过大
  if (maxWidth <= 520) return Math.max(360, maxWidth);
  if (maxWidth >= 768 && maxWidth <= 1600) return Math.min(1440, Math.max(960, maxWidth));
  if (maxWidth > 1600) return Math.min(1920, maxWidth);
  return 1280;
}

/** 构造强制 CSP meta 标签 */
export function buildPreviewHeadGuard(): string {
  return `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">`;
}

/**
 * 构建安全隔离的 HTML 静态视觉预览 srcdoc。
 * - 完整保留安全 CSS、布局、圆角、阴影、颜色、字体声明、SVG 与授权相对图片/样式表；
 * - 严禁执行脚本、发起外网请求、读取未授权本地路径或扩大外部单文件授权范围。
 */
export async function buildHtmlVisualPreview(
  rawHtml: string,
  options: HtmlPreviewBuildOptions,
): Promise<HtmlVisualPreview> {
  const ctx: BuildContext = {
    options,
    summary: emptyHtmlPreviewSummary(),
    inlinedCount: 0,
    inlinedBytes: 0,
    cssContents: [],
    inlineStyleHints: [],
    seenCssFiles: new Set(),
  };

  const tokens = tokenizeHtml(rawHtml);
  const out: string[] = [];
  let skipBlockTag: string | null = null;
  let skipBlockDepth = 0;
  let inStyle = false;
  let styleBuffer = '';
  let inSvgDepth = 0;
  let inHeadDepth = 0;
  let inTitleOrNoscript = 0;
  let hasHtmlTag = false;
  let hasHeadTag = false;
  let headInjected = false;
  let hasSvgVisual = false;
  let hasVisibleImage = false;
  let hasStaticControl = false;
  let visibleTextChars = 0;

  for (const token of tokens) {
    if (skipBlockTag) {
      if (token.type === 'start' && token.lowerTag === skipBlockTag && !token.selfClosing) {
        skipBlockDepth++;
      } else if (token.type === 'end' && token.lowerTag === skipBlockTag) {
        skipBlockDepth--;
        if (skipBlockDepth <= 0) skipBlockTag = null;
      }
      continue;
    }

    if (inStyle) {
      if (token.type === 'end' && token.lowerTag === 'style') {
        inStyle = false;
        const cleanCss = await sanitizeCss(ctx, styleBuffer, options.filePath, 0, false);
        ctx.cssContents.push(cleanCss);
        out.push(cleanCss, '</style>');
        styleBuffer = '';
      } else if (token.type === 'text') {
        styleBuffer += token.value;
      }
      continue;
    }

    if (token.type === 'doctype') {
      out.push(token.raw);
      continue;
    }
    if (token.type === 'comment') {
      continue;
    }
    if (token.type === 'text') {
      if (inHeadDepth === 0 && inTitleOrNoscript === 0) {
        const compact = token.value.replace(/\s+/gu, '');
        visibleTextChars += compact.length;
      }
      out.push(token.value);
      continue;
    }

    if (token.type === 'end') {
      if (token.lowerTag === 'head' && inHeadDepth > 0) inHeadDepth--;
      if ((token.lowerTag === 'title' || token.lowerTag === 'noscript' || (inSvgDepth > 0 && token.lowerTag === 'desc')) && inTitleOrNoscript > 0) {
        inTitleOrNoscript--;
      }
      if (token.lowerTag === 'svg' && inSvgDepth > 0) inSvgDepth--;
      if (SKIP_BLOCK_TAGS.has(token.lowerTag) || token.lowerTag === 'base' || token.lowerTag === 'foreignobject') {
        continue;
      }
      out.push(`</${inSvgDepth > 0 || token.lowerTag === 'svg' ? token.tag : token.lowerTag}>`);
      continue;
    }

    // 处理开始标签
    const tag = token.lowerTag;

    if (tag === 'script') {
      ctx.summary.blockedScripts++;
      if (!token.selfClosing) {
        skipBlockTag = 'script';
        skipBlockDepth = 1;
      }
      continue;
    }
    if (SKIP_BLOCK_TAGS.has(tag)) {
      ctx.summary.blockedEmbeds++;
      if (!token.selfClosing) {
        skipBlockTag = tag;
        skipBlockDepth = 1;
      }
      continue;
    }
    if (tag === 'base') {
      ctx.summary.blockedEmbeds++;
      continue;
    }
    if (tag === 'foreignobject' && inSvgDepth > 0) {
      ctx.summary.blockedEmbeds++;
      if (!token.selfClosing) {
        skipBlockTag = tag;
        skipBlockDepth = 1;
      }
      continue;
    }
    if (tag === 'html') {
      hasHtmlTag = true;
    }
    if (tag === 'head') {
      hasHeadTag = true;
      inHeadDepth++;
      out.push('<head>', buildPreviewHeadGuard());
      headInjected = true;
      continue;
    }
    if (tag === 'title' || tag === 'noscript') {
      if (!token.selfClosing) inTitleOrNoscript++;
    }
    if (tag === 'meta') {
      const httpEquiv = getAttr(token.attrs, 'http-equiv')?.value.trim().toLowerCase() ?? '';
      if (httpEquiv === 'refresh') {
        ctx.summary.blockedEmbeds++;
        continue;
      }
      if (httpEquiv === 'content-security-policy') {
        continue;
      }
      const attrs = token.attrs
        .filter(a => !a.lowerName.startsWith('on'))
        .map(a => (a.hasValue ? `${a.lowerName}="${escapeAttr(a.value)}"` : a.lowerName));
      out.push(`<meta${attrs.length ? ' ' + attrs.join(' ') : ''}>`);
      continue;
    }
    if (tag === 'link') {
      const rel = (getAttr(token.attrs, 'rel')?.value ?? '').toLowerCase();
      const href = getAttr(token.attrs, 'href')?.value ?? '';
      const relTokens = rel.split(/\s+/u).filter(Boolean);
      const isStylesheet = relTokens.includes('stylesheet');
      if (isStylesheet && href) {
        const resolved = await resolveLocalResource(ctx, options.filePath, href, 'css');
        if (resolved.status === 'ok') {
          const key = comparePathKey(resolved.canonicalPath);
          if (!ctx.seenCssFiles.has(key)) {
            ctx.seenCssFiles.add(key);
            const rawCss = decodeUtf8Strict(resolved.buffer);
            if (rawCss !== null) {
              ctx.summary.inlinedStylesheets++;
              const sanitized = await sanitizeCss(ctx, rawCss, resolved.canonicalPath, 0, false);
              const media = getAttr(token.attrs, 'media')?.value.trim() ?? '';
              const finalCss = media && isSafeMediaQuery(media)
                ? `@media ${media} {\n${sanitized}\n}`
                : sanitized;
              ctx.cssContents.push(finalCss);
              out.push(`<style data-creaone-inlined="1">${finalCss}</style>`);
            } else {
              addSample(ctx.summary.blockedUnauthorized, href);
            }
          }
        } else {
          recordResolveFailure(ctx, resolved);
        }
      } else if (href && isExternalUrl(normalizeUrlCandidate(href))) {
        if (relTokens.some(t => t === 'preload' || t === 'icon' || t === 'shortcut' || t === 'apple-touch-icon' || t === 'stylesheet')) {
          addSample(ctx.summary.blockedExternal, href);
        }
      }
      continue;
    }
    if (tag === 'style') {
      inStyle = true;
      styleBuffer = '';
      const media = getAttr(token.attrs, 'media')?.value.trim() ?? '';
      const mediaAttr = media && isSafeMediaQuery(media) ? ` media="${escapeAttr(media)}"` : '';
      out.push(`<style${mediaAttr}>`);
      continue;
    }
    if (tag === 'canvas') {
      ctx.summary.hasCanvas = true;
    }
    if (tag === 'svg') {
      inSvgDepth++;
      hasSvgVisual = true;
    }
    if (STATIC_CONTROL_TAGS.has(tag)) {
      hasStaticControl = true;
    }

    // SVG 子树危险动画元素拦截
    if (inSvgDepth > 0 && (tag === 'animate' || tag === 'set' || tag === 'animatetransform')) {
      const targetAttr = getAttr(token.attrs, 'attributename')?.value.trim().toLowerCase() ?? '';
      if (targetAttr === 'href' || targetAttr === 'xlink:href' || targetAttr.startsWith('on')) {
        ctx.summary.blockedEmbeds++;
        if (!token.selfClosing) {
          skipBlockTag = tag;
          skipBlockDepth = 1;
        }
        continue;
      }
    }
    if (inSvgDepth > 0 && tag === 'desc') {
      // SVG 内的 desc 保留但不计入可见文本（title 已在上方计数）
      if (!token.selfClosing) inTitleOrNoscript++;
    }

    const emitName = inSvgDepth > 0 || tag === 'svg' ? token.tag : tag;
    const outAttrs: string[] = [];
    for (const attr of token.attrs) {
      const lower = attr.lowerName;
      if (lower.startsWith('on')) {
        ctx.summary.strippedEventHandlers++;
        continue;
      }
      if (lower === 'srcdoc' || lower === 'ping' || lower === 'formaction' || lower === 'formtarget') {
        continue;
      }
      if (tag === 'form' && (lower === 'action' || lower === 'target')) {
        continue;
      }
      if (lower === 'style') {
        const cleanStyle = await sanitizeCss(ctx, attr.value, options.filePath, 0, true);
        if (cleanStyle) {
          outAttrs.push(`style="${escapeAttr(cleanStyle)}"`);
          if (tag === 'body' || tag === 'html' || tag === 'main') ctx.inlineStyleHints.push(cleanStyle);
        }
        continue;
      }
      if (lower === 'srcset' && (tag === 'img' || tag === 'source')) {
        const rewritten = await rewriteSrcset(ctx, options.filePath, attr.value);
        if (rewritten) outAttrs.push(`srcset="${escapeAttr(rewritten)}"`);
        continue;
      }
      if (lower === 'src' && (tag === 'img' || tag === 'input' || tag === 'source')) {
        const dataUri = await resolveAssetToDataUri(ctx, options.filePath, attr.value, 'image');
        if (dataUri) {
          outAttrs.push(`src="${escapeAttr(dataUri)}"`);
          if (tag === 'img') hasVisibleImage = true;
        }
        continue;
      }
      if (lower === 'src' && (tag === 'video' || tag === 'audio')) {
        const val = normalizeUrlCandidate(attr.value);
        if (isExternalUrl(val)) addSample(ctx.summary.blockedExternal, val);
        else if (val) addSample(ctx.summary.blockedUnauthorized, val);
        continue;
      }
      if (lower === 'poster' && tag === 'video') {
        const dataUri = await resolveAssetToDataUri(ctx, options.filePath, attr.value, 'image');
        if (dataUri) outAttrs.push(`poster="${escapeAttr(dataUri)}"`);
        continue;
      }
      if ((lower === 'href' || lower === 'xlink:href') && (tag === 'a' || tag === 'area')) {
        const val = normalizeUrlCandidate(attr.value);
        if (val.startsWith('#')) {
          outAttrs.push(`${attr.name}="${escapeAttr(val)}"`);
        } else if (val && !DISALLOWED_SCHEMES.test(val) && !/^data:/iu.test(val)) {
          outAttrs.push(`data-creaone-blocked-href="${escapeAttr(val)}"`);
        }
        continue;
      }
      if (tag === 'a' && lower === 'target') {
        continue;
      }
      if (inSvgDepth > 0 && (lower === 'href' || lower === 'xlink:href')) {
        const val = normalizeUrlCandidate(attr.value);
        if (val.startsWith('#')) {
          outAttrs.push(`${attr.name}="${escapeAttr(val)}"`);
        } else if (tag === 'image') {
          const dataUri = await resolveAssetToDataUri(ctx, options.filePath, val, 'image');
          if (dataUri) {
            outAttrs.push(`${attr.name}="${escapeAttr(dataUri)}"`);
            hasVisibleImage = true;
          }
        } else if (SVG_HREF_ELEMENTS.has(tag)) {
          if (isExternalUrl(val)) addSample(ctx.summary.blockedExternal, val);
          else if (val) addSample(ctx.summary.blockedUnauthorized, val);
        }
        continue;
      }

      const emitAttrName = inSvgDepth > 0 ? attr.name : lower;
      if (attr.hasValue) {
        outAttrs.push(`${emitAttrName}="${escapeAttr(attr.value)}"`);
      } else {
        outAttrs.push(emitAttrName);
      }
    }

    const attrStr = outAttrs.length ? ' ' + outAttrs.join(' ') : '';
    out.push(`<${emitName}${attrStr}${token.selfClosing ? '/>' : '>'}`);
  }

  // 如果未闭合的 <style> 留有缓冲，做收尾输出
  if (inStyle && styleBuffer) {
    const cleanCss = await sanitizeCss(ctx, styleBuffer, options.filePath, 0, false);
    ctx.cssContents.push(cleanCss);
    out.push(cleanCss, '</style>');
  }

  let bodyHtml = out.join('');
  if (!hasHtmlTag) {
    bodyHtml = `<!DOCTYPE html><html><head>${buildPreviewHeadGuard()}</head><body>${bodyHtml}</body></html>`;
    headInjected = true;
  } else if (!hasHeadTag || !headInjected) {
    const injected = bodyHtml.replace(/<html(\b[^>]*)>/iu, `<html$1><head>${buildPreviewHeadGuard()}</head>`);
    bodyHtml = injected === bodyHtml ? `<!DOCTYPE html><html><head>${buildPreviewHeadGuard()}</head>${bodyHtml}</html>` : injected;
  } else if (!/^\s*<!doctype\b/iu.test(bodyHtml)) {
    bodyHtml = `<!DOCTYPE html>${bodyHtml}`;
  }

  if (bodyHtml.length > MAX_SRCDOC_CHARS) {
    return {
      status: 'too_large',
      maxBytes: MAX_SRCDOC_CHARS,
      reason: '内联静态资源后的页面体积超过预览上限，可查看源码或使用其他应用打开。',
      summary: ctx.summary,
    };
  }

  // 判断是否为纯脚本驱动的空壳页面（有脚本且几乎无可见静态内容）
  ctx.summary.scriptOnlyShell =
    ctx.summary.blockedScripts > 0 &&
    visibleTextChars < 16 &&
    !hasSvgVisual &&
    !hasVisibleImage &&
    !hasStaticControl;

  return {
    status: 'ready',
    srcdoc: bodyHtml,
    designWidth: inferDesignWidth(ctx.cssContents, ctx.inlineStyleHints),
    summary: ctx.summary,
  };
}
