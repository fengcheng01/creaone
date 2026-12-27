import { randomInt } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { generateText } from 'ai';
import type { LanguageModel } from 'ai';
import type {
  ModelCheckClient,
  ModelCheckErrorKind,
  ModelCheckTarget,
  VisionCheckChallengeSummary,
  VisionCheckReport,
  VisionCheckStatus,
} from '../shared/contract.ts';
import { classifyProviderError } from '../shared/errors.ts';
import type { SharedModelLease } from './shared-model-router.ts';
import { httpFailure, streamEventFailure } from './model-check.ts';
import type { ModelCheckFailure } from './model-check.ts';
import {
  anthropicStreamView,
  chatCompletionsStreamView,
  postSharedProbe,
  responsesStreamView,
} from './shared-model-probe.ts';

/**
 * 统一视觉能力检测引擎：
 * - 仅在用户主动触发时运行，绝不读取真实屏幕、本地文件或会话内容；
 * - 使用程序动态生成的 192×96 RGB 合成 PNG 测试图（随机颜色 + 几何形状 + 两位清晰数字），
 *   只有模型准确识别全部三项要素才判定为 supported，避免将 HTTP 200 误判为支持视觉；
 * - 请求失败（鉴权失败、限流、超时、网络异常、服务错误等）与模型不支持图片严格区分。
 */

export type VisionChallengeColor = 'red' | 'blue' | 'green' | 'yellow';
export type VisionChallengeShape = 'circle' | 'square' | 'triangle';

export interface VisionChallenge {
  color: VisionChallengeColor;
  shape: VisionChallengeShape;
  number: string;
  width: number;
  height: number;
  png: Buffer;
  base64: string;
  dataUrl: string;
}

export interface VisionCheckOutcome {
  status: VisionCheckStatus;
  support: 'supported' | 'unsupported' | 'unknown';
  message: string;
  latencyMs: number;
  replyPreview?: string;
  challenge?: VisionCheckChallengeSummary;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const PREVIEW_LIMIT = 160;
const IMAGE_WIDTH = 192;
const IMAGE_HEIGHT = 96;

const COLORS: ReadonlyArray<{ id: VisionChallengeColor; rgb: readonly [number, number, number]; aliases: readonly string[] }> = [
  { id: 'red', rgb: [229, 57, 53], aliases: ['red', 'crimson', '红', '红色'] },
  { id: 'blue', rgb: [30, 136, 229], aliases: ['blue', 'azure', '蓝', '蓝色'] },
  { id: 'green', rgb: [46, 125, 50], aliases: ['green', '绿', '绿色'] },
  { id: 'yellow', rgb: [251, 192, 45], aliases: ['yellow', 'amber', 'gold', '黄', '黄色'] },
];

const SHAPES: ReadonlyArray<{ id: VisionChallengeShape; aliases: readonly string[] }> = [
  { id: 'circle', aliases: ['circle', 'disc', 'round', '圆', '圆形', '圆圈'] },
  { id: 'square', aliases: ['square', 'box', 'rect', 'rectangle', '方', '正方形', '方块', '矩形'] },
  { id: 'triangle', aliases: ['triangle', 'delta', '三角', '三角形'] },
];

// 避开 0/1/7 等在小尺寸像素字模里可能与字母混淆的数字，组合数 4×3×49 = 588（盲猜命中率 < 0.17%）。
const CLEAR_DIGITS = ['2', '3', '4', '5', '6', '8', '9'] as const;

// 5×7 粗体数字点阵字模（1 表示黑色像素）。
const DIGIT_GLYPHS: Readonly<Record<string, readonly string[]>> = {
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['01110', '10000', '11110', '10001', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00001', '01110'],
};

export const VISION_CHECK_PROMPT =
  '识别图片左侧的彩色几何形状和右侧黑色两位数字。只返回一行 JSON：' +
  '{"color":"red|blue|green|yellow","shape":"circle|square|triangle","number":"两位数字"}。' +
  '如果你无法查看图片，请返回 {"color":"unknown","shape":"unknown","number":"unknown"}。';

// 预计算 CRC32 查找表，用于生成标准 PNG 块。
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let value = i;
    for (let bit = 0; bit < 8; bit++) {
      value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
    }
    table[i] = value >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBytes = Buffer.from(type, 'ascii');
  const crcInput = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

function encodeRgbPng(width: number, height: number, pixels: Uint8Array): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 每通道 8 位
  ihdr[9] = 2; // RGB 真彩色
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // 无滤波
    raw.set(pixels.subarray(y * stride, (y + 1) * stride), rowStart + 1);
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function setPixel(pixels: Uint8Array, x: number, y: number, rgb: readonly [number, number, number]) {
  if (x < 0 || x >= IMAGE_WIDTH || y < 0 || y >= IMAGE_HEIGHT) return;
  const offset = (y * IMAGE_WIDTH + x) * 3;
  pixels[offset] = rgb[0];
  pixels[offset + 1] = rgb[1];
  pixels[offset + 2] = rgb[2];
}

function drawShape(pixels: Uint8Array, shape: VisionChallengeShape, rgb: readonly [number, number, number]) {
  // 左侧 64×64 区域（x: 16..79, y: 16..79），中心 (48, 48)。
  const left = 16;
  const top = 16;
  const size = 64;
  const cx = left + size / 2;
  const cy = top + size / 2;
  const radius = 30;
  for (let y = top; y < top + size; y++) {
    for (let x = left; x < left + size; x++) {
      if (shape === 'square') {
        setPixel(pixels, x, y, rgb);
      } else if (shape === 'circle') {
        const dx = x - cx;
        const dy = y - cy;
        if (dx * dx + dy * dy <= radius * radius) setPixel(pixels, x, y, rgb);
      } else {
        // 等腰三角形：顶点 (cx, top + 2)，底边 y = top + size - 2。
        const progress = (y - (top + 2)) / (size - 4);
        if (progress >= 0 && progress <= 1) {
          const halfWidth = (size / 2 - 2) * progress;
          if (Math.abs(x - cx) <= halfWidth) setPixel(pixels, x, y, rgb);
        }
      }
    }
  }
}

function drawDigit(pixels: Uint8Array, digit: string, startX: number, startY: number, scale: number) {
  const glyph = DIGIT_GLYPHS[digit];
  if (!glyph) return;
  const fg: readonly [number, number, number] = [17, 17, 17];
  for (let row = 0; row < glyph.length; row++) {
    const line = glyph[row];
    for (let col = 0; col < line.length; col++) {
      if (line[col] !== '1') continue;
      for (let sy = 0; sy < scale; sy++) {
        for (let sx = 0; sx < scale; sx++) {
          setPixel(pixels, startX + col * scale + sx, startY + row * scale + sy, fg);
        }
      }
    }
  }
}

/** 生成程序合成的小尺寸 PNG 视觉理解测试图（纯内存绘制，绝不读取本地文件或屏幕）。 */
export function generateVisionChallenge(seed?: {
  color?: VisionChallengeColor;
  shape?: VisionChallengeShape;
  number?: string;
}): VisionChallenge {
  const colorEntry = seed?.color
    ? COLORS.find(item => item.id === seed.color) ?? COLORS[0]
    : COLORS[randomInt(COLORS.length)];
  const shapeEntry = seed?.shape
    ? SHAPES.find(item => item.id === seed.shape) ?? SHAPES[0]
    : SHAPES[randomInt(SHAPES.length)];
  const number = seed?.number && /^\d{2}$/u.test(seed.number)
    ? seed.number
    : `${CLEAR_DIGITS[randomInt(CLEAR_DIGITS.length)]}${CLEAR_DIGITS[randomInt(CLEAR_DIGITS.length)]}`;

  const pixels = new Uint8Array(IMAGE_WIDTH * IMAGE_HEIGHT * 3);
  pixels.fill(255); // 纯白背景
  drawShape(pixels, shapeEntry.id, colorEntry.rgb);
  // 右半区绘制放大 7 倍的两位黑色粗体数字（单个数字宽 35px，高 49px）。
  const scale = 7;
  const startY = Math.floor((IMAGE_HEIGHT - 7 * scale) / 2);
  drawDigit(pixels, number[0], 98, startY, scale);
  drawDigit(pixels, number[1], 141, startY, scale);

  const png = encodeRgbPng(IMAGE_WIDTH, IMAGE_HEIGHT, pixels);
  const base64 = png.toString('base64');
  return {
    color: colorEntry.id,
    shape: shapeEntry.id,
    number,
    width: IMAGE_WIDTH,
    height: IMAGE_HEIGHT,
    png,
    base64,
    dataUrl: `data:image/png;base64,${base64}`,
  };
}

// 明确拒绝看图/不支持图片输入的中英文回复特征。
const REPLY_UNSUPPORTED_VISION_PATTERN = new RegExp([
  '(?:cannot|can\'t|unable to|don\'t|do not)\\s+(?:see|view|read|process|analyze|accept|understand)\\s+(?:the\\s+|any\\s+)?images?',
  '(?:does|do)\\s+not\\s+support\\s+(?:image|vision|multimodal)',
  'text[- ]only\\s+model',
  'no\\s+(?:image|vision)\\s+(?:input|capabilit)',
  '(?:无法|不能|没办法|不支持)(?:查看|看到|识别|读取|接收|处理|分析|理解)(?:这张|任何)?(?:图片|图像|视觉)',
  '看不到(?:图片|图像)',
  '不支持(?:图片|图像|视觉|多模态)(?:输入)?',
  '纯文本模型',
].join('|'), 'iu');

// 补充中文接口错误体中可能出现的视觉不支持特征。
const ERROR_UNSUPPORTED_VISION_ZH_PATTERN = /(?:不支持|无法处理|不接受|禁用).{0,12}(?:图片|图像|视觉|多模态)|仅支持文本/iu;

function normalizeColor(value: unknown): VisionChallengeColor | 'unknown' | null {
  if (typeof value !== 'string') return null;
  const lower = value.trim().toLowerCase();
  if (!lower) return null;
  if (lower === 'unknown' || lower === '未知') return 'unknown';
  for (const item of COLORS) {
    if (item.aliases.some(alias => lower === alias || lower.includes(alias))) return item.id;
  }
  return null;
}

function normalizeShape(value: unknown): VisionChallengeShape | 'unknown' | null {
  if (typeof value !== 'string') return null;
  const lower = value.trim().toLowerCase();
  if (!lower) return null;
  if (lower === 'unknown' || lower === '未知') return 'unknown';
  for (const item of SHAPES) {
    if (item.aliases.some(alias => lower === alias || lower.includes(alias))) return item.id;
  }
  return null;
}

function normalizeNumber(value: unknown): string | 'unknown' | null {
  if (typeof value === 'number' && Number.isInteger(value)) return String(value);
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === 'unknown' || trimmed === '未知') return 'unknown';
  const digits = trimmed.replace(/\D/gu, '');
  return digits || null;
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  const cleaned = text.replace(/```(?:json)?/giu, '').replace(/```/gu, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(cleaned.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function textMatchesAlias(text: string, aliases: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return aliases.some(alias => {
    if (/^[a-z]+$/u.test(alias)) {
      return new RegExp(`\\b${alias}\\b`, 'iu').test(lower);
    }
    return lower.includes(alias);
  });
}

/** 严格评估模型对合成测试图的回复：只有颜色、形状与两位数字三项全中才算支持视觉。 */
export function evaluateVisionReply(replyText: string, challenge: VisionChallenge): {
  status: 'supported' | 'unsupported' | 'unknown' | 'invalid_response';
  support: 'supported' | 'unsupported' | 'unknown';
  message: string;
  challenge: VisionCheckChallengeSummary;
} {
  const expectedColor = challenge.color;
  const expectedShape = challenge.shape;
  const expectedNumber = challenge.number;
  const baseSummary: VisionCheckChallengeSummary = {
    expectedColor,
    expectedShape,
    expectedNumber,
    matchedColor: false,
    matchedShape: false,
    matchedNumber: false,
  };
  const trimmed = replyText.trim();
  if (!trimmed) {
    return {
      status: 'invalid_response',
      support: 'unknown',
      message: '模型返回了空回复，无法确认是否支持图片理解',
      challenge: baseSummary,
    };
  }

  const parsed = extractJsonObject(trimmed);
  let matchedColor = false;
  let matchedShape = false;
  let matchedNumber = false;
  let allUnknown = false;

  if (parsed) {
    const gotColor = normalizeColor(parsed.color);
    const gotShape = normalizeShape(parsed.shape);
    const gotNumber = normalizeNumber(parsed.number);
    matchedColor = gotColor === expectedColor;
    matchedShape = gotShape === expectedShape;
    matchedNumber = gotNumber === expectedNumber;
    allUnknown = gotColor === 'unknown' && gotShape === 'unknown' && gotNumber === 'unknown';
  } else {
    const colorEntry = COLORS.find(item => item.id === expectedColor)!;
    const shapeEntry = SHAPES.find(item => item.id === expectedShape)!;
    matchedColor = textMatchesAlias(trimmed, colorEntry.aliases);
    matchedShape = textMatchesAlias(trimmed, shapeEntry.aliases);
    matchedNumber = new RegExp(`(?<!\\d)${expectedNumber}(?!\\d)`, 'u').test(trimmed);
  }

  const summary: VisionCheckChallengeSummary = {
    expectedColor,
    expectedShape,
    expectedNumber,
    matchedColor,
    matchedShape,
    matchedNumber,
  };

  if (matchedColor && matchedShape && matchedNumber) {
    return {
      status: 'supported',
      support: 'supported',
      message: `合成测试图识别全部正确（${expectedColor} / ${expectedShape} / ${expectedNumber}），已确认支持图片理解`,
      challenge: summary,
    };
  }

  if (REPLY_UNSUPPORTED_VISION_PATTERN.test(trimmed)) {
    return {
      status: 'unsupported',
      support: 'unsupported',
      message: '模型回复明确表示无法查看或不支持图片输入',
      challenge: summary,
    };
  }

  if (allUnknown) {
    return {
      status: 'unknown',
      support: 'unknown',
      message: '模型返回了 unknown（未确认看到测试图），无法判定是否支持图片输入',
      challenge: summary,
    };
  }

  const missed = [
    !matchedColor ? '颜色' : null,
    !matchedShape ? '形状' : null,
    !matchedNumber ? '数字' : null,
  ].filter(Boolean).join('、');
  return {
    status: 'unknown',
    support: 'unknown',
    message: `接口返回了响应，但未能准确识别测试图（未匹配：${missed}），无法确认视觉理解能力`,
    challenge: summary,
  };
}

function errorTexts(error: unknown): { texts: string; status?: number; names: string[]; codes: string[] } {
  const names: string[] = [];
  const codes: string[] = [];
  const chunks: string[] = [];
  let status: number | undefined;
  const seen = new Set<unknown>();
  for (let node: unknown = error, depth = 0; node !== null && node !== undefined && depth < 8; depth++) {
    if (typeof node === 'string') {
      chunks.push(node);
      break;
    }
    if (typeof node !== 'object' || seen.has(node)) break;
    seen.add(node);
    const record = node as Record<string, unknown>;
    const sc = typeof record.statusCode === 'number' ? record.statusCode : typeof record.status === 'number' ? record.status : undefined;
    if (sc !== undefined && status === undefined) status = sc;
    if (typeof record.name === 'string') names.push(record.name);
    if (typeof record.code === 'string') codes.push(record.code);
    for (const key of ['message', 'responseBody', 'result']) {
      if (typeof record[key] === 'string') chunks.push(record[key]);
    }
    if (record.data && typeof record.data === 'object') {
      try { chunks.push(JSON.stringify(record.data)); } catch { /* 忽略不可序列化对象 */ }
    }
    node = record.cause ?? record.error ?? record.lastError;
  }
  return { texts: chunks.join('\n'), status, names, codes };
}

const TIMEOUT_NAMES = new Set(['TimeoutError', 'AbortError']);
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT']);
const NETWORK_CODES = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'EHOSTUNREACH', 'ECONNABORTED', 'EPIPE', 'UND_ERR_SOCKET',
  'ERR_STREAM_PREMATURE_CLOSE',
]);

function mapCheckErrorKind(kind: ModelCheckErrorKind, message?: string): {
  status: VisionCheckStatus;
  support: 'unsupported' | 'unknown';
  message: string;
} {
  switch (kind) {
    case 'auth':
      return { status: 'auth_failed', support: 'unknown', message: message ?? '鉴权失败或无权访问（不代表模型不支持图片），请检查 API Key 与权限' };
    case 'rate_limited':
      return { status: 'rate_limited', support: 'unknown', message: message ?? '请求被限流或额度不足（不代表模型不支持图片），请稍后重试' };
    case 'model_not_found':
      return { status: 'model_not_found', support: 'unknown', message: message ?? '模型不存在或当前密钥无权访问（不代表模型不支持图片），请核对模型 ID' };
    case 'timeout':
      return { status: 'timeout', support: 'unknown', message: message ?? '视觉测试请求超时（不代表模型不支持图片），请稍后重试' };
    case 'network':
      return { status: 'network_error', support: 'unknown', message: message ?? '无法连接模型服务（不代表模型不支持图片），请检查地址与网络' };
    case 'server_error':
      return { status: 'server_error', support: 'unknown', message: message ?? '模型服务异常（不代表模型不支持图片），请稍后重试' };
    case 'protocol_incompatible':
      return { status: 'invalid_response', support: 'unknown', message: message ?? '接口协议未接受本次测试请求（未确认是否不支持图片）' };
    default:
      return { status: 'invalid_response', support: 'unknown', message: message ?? '返回内容无效或响应中断（不代表模型不支持图片）' };
  }
}

/** 将 SDK 或 HTTP 异常归入细粒度视觉测试状态；只有明确的图片不支持错误才返回 unsupported。 */
export function classifyVisionCheckError(error: unknown): {
  status: VisionCheckStatus;
  support: 'unsupported' | 'unknown';
  message: string;
} {
  const providerKind = classifyProviderError(error);
  const facts = errorTexts(error);
  const isInputStatus = facts.status === undefined || facts.status === 400 || facts.status === 415 || facts.status === 422;
  if (providerKind === 'unsupported_vision' || (isInputStatus && ERROR_UNSUPPORTED_VISION_ZH_PATTERN.test(facts.texts))) {
    return {
      status: 'unsupported',
      support: 'unsupported',
      message: '供应商明确返回该模型不支持图片输入',
    };
  }
  if (providerKind === 'auth_failed') return mapCheckErrorKind('auth');
  if (providerKind === 'rate_limited') return mapCheckErrorKind('rate_limited');
  if (facts.status !== undefined) {
    const mapped = httpFailure(facts.status, facts.texts);
    return mapCheckErrorKind(mapped.kind, `${mapped.message}（不代表模型不支持图片）`);
  }
  if (facts.names.some(name => TIMEOUT_NAMES.has(name)) || facts.codes.some(code => TIMEOUT_CODES.has(code))) {
    return mapCheckErrorKind('timeout');
  }
  const offline = facts.codes.some(code => NETWORK_CODES.has(code))
    || (facts.names.includes('AI_APICallError') && /^Cannot connect to API/u.test(facts.texts))
    || (facts.names.includes('TypeError') && /fetch failed|certificate|cert_|ssl|tls/iu.test(facts.texts));
  if (offline) return mapCheckErrorKind('network');
  return mapCheckErrorKind('invalid_response', '视觉测试未能完成（不代表模型不支持图片），请检查连接后重试');
}

function classifySharedFailure(failure: ModelCheckFailure): {
  status: VisionCheckStatus;
  support: 'unsupported' | 'unknown';
  message: string;
} {
  if (failure.rejectsVision || (failure.message && (
    classifyProviderError(failure.message) === 'unsupported_vision'
    || ERROR_UNSUPPORTED_VISION_ZH_PATTERN.test(failure.message)
  ))) {
    return {
      status: 'unsupported',
      support: 'unsupported',
      message: '供应商明确返回该模型不支持图片输入',
    };
  }
  return mapCheckErrorKind(failure.kind, `${failure.message ?? '测试请求失败'}（不代表模型不支持图片）`);
}

function sanitizePreview(text: string, secret?: string): string | undefined {
  const preview = text.trim().slice(0, PREVIEW_LIMIT);
  if (!preview) return undefined;
  return secret ? preview.replaceAll(secret, '••••••••') : preview;
}

/**
 * 内置直连适配器视觉检测（兼容 OpenAI、OpenAI-compatible 与 Anthropic）。
 * 仅发送单次极短合成图请求，不做重试、不读屏幕或本地文件。
 */
export async function checkSdkVision(
  model: LanguageModel,
  signal: AbortSignal,
  options: { timeoutMs?: number; challenge?: VisionChallenge } = {},
): Promise<VisionCheckOutcome> {
  signal.throwIfAborted();
  const challenge = options.challenge ?? generateVisionChallenge();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const started = Date.now();
  try {
    const result = await generateText({
      model,
      maxOutputTokens: 256,
      maxRetries: 0,
      abortSignal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      messages: [{
        role: 'user',
        content: [
          { type: 'image', image: challenge.png, mediaType: 'image/png' },
          { type: 'text', text: VISION_CHECK_PROMPT },
        ],
      }],
    });
    const evaluated = evaluateVisionReply(result.text, challenge);
    const preview = sanitizePreview(result.text);
    return {
      ...evaluated,
      latencyMs: Date.now() - started,
      ...(preview ? { replyPreview: preview } : {}),
    };
  } catch (error) {
    signal.throwIfAborted();
    const classified = classifyVisionCheckError(error);
    return {
      ...classified,
      latencyMs: Date.now() - started,
    };
  }
}

/**
 * 共享模型连接视觉检测（经本机转发器按实际协议发出合成图请求，含 Anthropic→Chat 桥接）。
 * 未知或未适配协议直接返回 unverified_protocol，绝不伪造支持/不支持。
 */
export async function checkSharedVision(
  lease: SharedModelLease,
  signal: AbortSignal,
  options: { timeoutMs?: number; challenge?: VisionChallenge } = {},
): Promise<VisionCheckOutcome> {
  signal.throwIfAborted();
  const started = Date.now();
  let body: Record<string, unknown>;
  const challenge = options.challenge ?? generateVisionChallenge();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (lease.protocol === 'anthropic-messages') {
    body = {
      model: lease.modelId,
      max_tokens: 256,
      stream: true,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: challenge.base64 } },
          { type: 'text', text: VISION_CHECK_PROMPT },
        ],
      }],
    };
  } else if (lease.protocol === 'openai-chat-completions') {
    body = {
      model: lease.modelId,
      max_tokens: 256,
      stream: true,
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: challenge.dataUrl } },
          { type: 'text', text: VISION_CHECK_PROMPT },
        ],
      }],
    };
  } else if (lease.protocol === 'openai-responses') {
    body = {
      model: lease.modelId,
      stream: true,
      store: false,
      input: [{
        role: 'user',
        content: [
          { type: 'input_image', image_url: challenge.dataUrl },
          { type: 'input_text', text: VISION_CHECK_PROMPT },
        ],
      }],
    };
  } else {
    return {
      status: 'unverified_protocol',
      support: 'unknown',
      message: '当前协议暂未验证图片理解能力',
      latencyMs: Date.now() - started,
    };
  }

  const reply = await postSharedProbe(lease, body, signal, timeoutMs);
  if (!reply.ok) {
    const classified = classifySharedFailure(reply.failure);
    return {
      ...classified,
      latencyMs: Date.now() - started,
    };
  }

  const view = lease.protocol === 'anthropic-messages'
    ? anthropicStreamView(reply.events)
    : lease.protocol === 'openai-responses'
      ? responsesStreamView(reply.events)
      : chatCompletionsStreamView(reply.events);

  if (view.errorText) {
    if (classifyProviderError(view.errorText) === 'unsupported_vision' || ERROR_UNSUPPORTED_VISION_ZH_PATTERN.test(view.errorText)) {
      return {
        status: 'unsupported',
        support: 'unsupported',
        message: '供应商明确返回该模型不支持图片输入',
        latencyMs: Date.now() - started,
      };
    }
    const streamFailure = streamEventFailure(view.errorText);
    const classified = classifySharedFailure(streamFailure);
    return {
      ...classified,
      latencyMs: Date.now() - started,
    };
  }

  if (!view.content) {
    return {
      status: 'invalid_response',
      support: 'unknown',
      message: '返回了 HTTP 200，但流里没有有效内容（不代表模型不支持图片）',
      latencyMs: Date.now() - started,
    };
  }

  const evaluated = evaluateVisionReply(view.text, challenge);
  const preview = sanitizePreview(view.text);
  return {
    ...evaluated,
    latencyMs: Date.now() - started,
    ...(preview ? { replyPreview: preview } : {}),
  };
}

export function maskVisionCheckSecret(outcome: VisionCheckOutcome, secret?: string): VisionCheckOutcome {
  if (!secret || !outcome.replyPreview?.includes(secret)) return outcome;
  return { ...outcome, replyPreview: outcome.replyPreview.replaceAll(secret, '••••••••') };
}

export function buildVisionCheckReport(
  outcome: VisionCheckOutcome,
  target: ModelCheckTarget,
  persisted: boolean,
  _clients?: ModelCheckClient[],
): VisionCheckReport {
  return {
    target,
    status: outcome.status,
    support: outcome.support,
    persisted,
    message: outcome.message,
    latencyMs: outcome.latencyMs,
    checkedAt: new Date().toISOString(),
    ...(outcome.replyPreview ? { replyPreview: outcome.replyPreview } : {}),
    ...(outcome.challenge ? { challenge: outcome.challenge } : {}),
  };
}
