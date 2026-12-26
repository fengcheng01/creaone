import { deflateSync, inflateSync } from 'node:zlib';
import {
  isDesktopSensitiveElement,
  type DesktopBox, type DesktopElementInfo,
} from '../../../common/computer-use.ts';

export interface SomMark {
  markId: number;
  elementId: string;
  role: string;
  name: string;
  /** 相对于截图左上角的像素坐标框。 */
  frameBox: DesktopBox;
}

export interface SomAnnotationResult {
  buffer: Buffer;
  mimeType: string;
  annotated: boolean;
}

const maxSomMarks = 48;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/**
 * 从当前观察中筛选可交互或无标签的可见非敏感控件，生成绑定本帧的 SoM（Set-of-Mark）标记列表。
 * 敏感控件（如密码框）绝不会被标记或暴露给视觉定位模型。
 */
export function buildSomMarks(
  elements: readonly DesktopElementInfo[],
  frame: { width: number; height: number; roi: DesktopBox; scale: number },
): SomMark[] {
  const marks: SomMark[] = [];
  for (const element of elements) {
    if (marks.length >= maxSomMarks) break;
    if (!element.box || element.offscreen || isDesktopSensitiveElement(element)) continue;
    const unlabeled = !(element.name ?? '').trim();
    if (element.actions.length === 0 && !unlabeled) continue;
    // 跳过全窗口或超大容器，避免框住整屏掩盖真实子控件。
    const px = Math.round((element.box.x - frame.roi.x) * frame.scale);
    const py = Math.round((element.box.y - frame.roi.y) * frame.scale);
    const pw = Math.round(element.box.width * frame.scale);
    const ph = Math.round(element.box.height * frame.scale);
    if (pw < 4 || ph < 4) continue;
    if (px >= frame.width || py >= frame.height || px + pw <= 0 || py + ph <= 0) continue;
    if (pw * ph > frame.width * frame.height * 0.45) continue;
    const x0 = Math.max(0, px);
    const y0 = Math.max(0, py);
    const x1 = Math.min(frame.width, px + pw);
    const y1 = Math.min(frame.height, py + ph);
    if (x1 - x0 < 4 || y1 - y0 < 4) continue;
    marks.push({
      markId: marks.length + 1,
      elementId: element.elementId,
      role: element.role,
      name: (element.name ?? '').slice(0, 40),
      frameBox: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
    });
  }
  return marks;
}

/** 5x7 点阵数字字模（0-9），用于纯 Node 在 PNG 副本上绘制清晰编号。 */
const digitGlyphs: Record<string, string[]> = {
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '10000', '11110', '00001', '00001', '11110'],
  '6': ['01110', '10000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00001', '01110'],
};

/**
 * 在 PNG 图像副本上叠加 SoM 边框与数字标签，不修改原始 Buffer。
 * 支持 8-bit 非交错 RGB / RGBA PNG；非 PNG 或暂不支持的编码优雅降级返回原图。
 */
export function annotatePngWithSom(source: Buffer, mimeType: string, marks: readonly SomMark[]): SomAnnotationResult {
  if (mimeType !== 'image/png' || marks.length === 0) {
    return { buffer: source, mimeType, annotated: false };
  }
  const decoded = decodePng(source);
  if (!decoded) {
    return { buffer: source, mimeType, annotated: false };
  }
  const { width, height, channels, pixels } = decoded;
  const setPx = (x: number, y: number, r: number, g: number, b: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const offset = (y * width + x) * channels;
    pixels[offset] = r;
    pixels[offset + 1] = g;
    pixels[offset + 2] = b;
    if (channels === 4) pixels[offset + 3] = 255;
  };
  for (const mark of marks) {
    const { x, y, width: w, height: h } = mark.frameBox;
    const x0 = Math.max(0, x);
    const y0 = Math.max(0, y);
    const x1 = Math.min(width - 1, x + w - 1);
    const y1 = Math.min(height - 1, y + h - 1);
    // 2px 高对比度橙红边框
    for (let t = 0; t < 2; t++) {
      for (let ix = x0; ix <= x1; ix++) {
        setPx(ix, y0 + t, 234, 88, 12);
        setPx(ix, y1 - t, 234, 88, 12);
      }
      for (let iy = y0; iy <= y1; iy++) {
        setPx(x0 + t, iy, 234, 88, 12);
        setPx(x1 - t, iy, 234, 88, 12);
      }
    }
    // 左上角深色底白字编号标签
    const label = String(mark.markId);
    const pad = 2;
    const glyphW = 5;
    const glyphH = 7;
    const gap = 1;
    const badgeW = label.length * glyphW + (label.length - 1) * gap + pad * 2;
    const badgeH = glyphH + pad * 2;
    const bx = Math.min(Math.max(0, x0), Math.max(0, width - badgeW));
    const by = Math.min(Math.max(0, y0), Math.max(0, height - badgeH));
    for (let iy = by; iy < by + badgeH; iy++) {
      for (let ix = bx; ix < bx + badgeW; ix++) setPx(ix, iy, 234, 88, 12);
    }
    let cursorX = bx + pad;
    for (const ch of label) {
      const glyph = digitGlyphs[ch];
      if (!glyph) continue;
      for (let row = 0; row < glyphH; row++) {
        for (let col = 0; col < glyphW; col++) {
          if (glyph[row][col] === '1') setPx(cursorX + col, by + pad + row, 255, 255, 255);
        }
      }
      cursorX += glyphW + gap;
    }
  }
  return { buffer: encodePng(width, height, channels, pixels), mimeType: 'image/png', annotated: true };
}

interface DecodedPng { width: number; height: number; channels: 3 | 4; pixels: Buffer }

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(buffer: Buffer): DecodedPng | null {
  if (buffer.length < 33 || !buffer.subarray(0, 8).equals(pngSignature)) return null;
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatParts: Buffer[] = [];
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buffer.length) return null;
    if (type === 'IHDR') {
      if (length !== 13) return null;
      width = buffer.readUInt32BE(dataStart);
      height = buffer.readUInt32BE(dataStart + 4);
      bitDepth = buffer[dataStart + 8];
      colorType = buffer[dataStart + 9];
      interlace = buffer[dataStart + 12];
    } else if (type === 'IDAT') {
      idatParts.push(buffer.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }
  if (width <= 0 || height <= 0 || bitDepth !== 8 || interlace !== 0) return null;
  if (colorType !== 2 && colorType !== 6) return null;
  const channels: 3 | 4 = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  if (stride * height > 32 * 1024 * 1024) return null;
  let raw: Buffer;
  try { raw = inflateSync(Buffer.concat(idatParts)); } catch { return null; }
  if (raw.length < height * (stride + 1)) return null;
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const srcStart = y * (stride + 1) + 1;
    const dstStart = y * stride;
    const prevStart = (y - 1) * stride;
    for (let i = 0; i < stride; i++) {
      const value = raw[srcStart + i];
      const left = i >= channels ? pixels[dstStart + i - channels] : 0;
      const up = y > 0 ? pixels[prevStart + i] : 0;
      const upLeft = y > 0 && i >= channels ? pixels[prevStart + i - channels] : 0;
      let decoded: number;
      switch (filter) {
        case 0: decoded = value; break;
        case 1: decoded = (value + left) & 0xff; break;
        case 2: decoded = (value + up) & 0xff; break;
        case 3: decoded = (value + ((left + up) >> 1)) & 0xff; break;
        case 4: decoded = (value + paeth(left, up, upLeft)) & 0xff; break;
        default: return null;
      }
      pixels[dstStart + i] = decoded;
    }
  }
  return { width, height, channels, pixels };
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i];
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 1) ? ((crc >>> 1) ^ 0xedb88320) : (crc >>> 1);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, 4, 'ascii');
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), data])), 0);
  return Buffer.concat([header, data, tail]);
}

function encodePng(width: number, height: number, channels: 3 | 4, pixels: Buffer): Buffer {
  const stride = width * channels;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = channels === 4 ? 6 : 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    pngSignature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 1 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
