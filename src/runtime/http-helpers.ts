import { timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { deliverableFileRevision } from '../../common/deliverable.ts';
import type { ApiResponse } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { resolveDeliverableWithJobs } from './deliverables.ts';

export const maxBodyBytes = 4 * 1024 * 1024;
export const badRequest = () => new ApiError(40001, '请求参数不符合接口要求');

export function send(res: ServerResponse, data: unknown, error?: ApiError, status = error?.status ?? 200) {
  if (res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  const response: ApiResponse<unknown> = {
    code: error?.code ?? 0, message: error?.message ?? 'ok', data: data ?? error?.data ?? null,
    ...(error?.reason ? { reason: error.reason } : {}),
  };
  res.end(JSON.stringify(response));
}

export async function readBody<T extends z.ZodType>(req: IncomingMessage, schema: T, limit = maxBodyBytes): Promise<z.output<T>> {
  let total = 0;
  const chunks: Buffer[] = [];
  // 适度超限时排空并丢弃剩余字节以返回结构化错误；超过 2 倍上限直接断开避免无限排空。
  for await (const chunk of req as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > limit * 2) {
      req.destroy();
      throw new ApiError(40001, '请求体过大');
    }
    if (total <= limit) chunks.push(chunk);
  }
  if (total > limit) throw new ApiError(40001, '请求体过大');
  let body: unknown = {};
  if (total) {
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw badRequest();
    }
  }
  const result = schema.safeParse(body);
  if (!result.success) throw badRequest();
  return result.data;
}

export function allowOrigin(origin: string) {
  if (origin === 'null') return true;
  try {
    const url = new URL(origin);
    return ['http:', 'https:'].includes(url.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.origin === origin;
  } catch {
    return false;
  }
}

export function validToken(token: string, supplied: string | null | undefined) {
  if (!supplied || token.length !== supplied.length) return false;
  const expected = Buffer.from(token);
  const actual = Buffer.from(supplied);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function parseByteRange(header: string | undefined, size: number): { start: number; end: number } | 'invalid' | undefined {
  if (!header) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(header.trim());
  if (!match || size <= 0) return 'invalid';
  const [, first, last] = match;
  if (!first && !last) return 'invalid';
  if (!first) {
    const suffix = Number(last);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return 'invalid';
  if (!last) return { start, end: size - 1 };
  const requestedEnd = Number(last);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) return 'invalid';
  return { start, end: Math.min(requestedEnd, size - 1) };
}

export async function serveDeliverableVideo(
  req: IncomingMessage,
  res: ServerResponse,
  file: Awaited<ReturnType<typeof resolveDeliverableWithJobs>>,
  mime: string,
  revision: string | null,
) {
  if (!revision || revision.length > 512) throw new ApiError(40001, '视频文件地址缺少有效版本，请重新打开文件');
  if (revision !== deliverableFileRevision(file.stat)) throw new ApiError(40901, '视频文件已变动，请重新获取预览');
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(file.target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new ApiError(40401, '文件不存在或已移动');
    if (code === 'ELOOP') throw new ApiError(40301, '文件路径未授权或越界');
    throw error;
  }
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.nlink !== 1 ||
        current.dev !== file.stat.dev || current.ino !== file.stat.ino ||
        current.size !== file.stat.size || current.mtimeMs !== file.stat.mtimeMs) {
      throw new ApiError(40901, '文件已变动，请重新打开');
    }
    if (revision !== deliverableFileRevision(current)) throw new ApiError(40901, '视频文件已变动，请重新获取预览');
    const size = current.size;
    const range = parseByteRange(req.headers.range, size);
    const headers = {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-cache',
      'Last-Modified': current.mtime.toUTCString(),
      'X-Content-Type-Options': 'nosniff',
    };
    if (range === 'invalid') {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}`, 'Content-Length': '0' });
      res.end();
      await handle.close();
      return;
    }
    const start = range?.start ?? 0;
    const end = range?.end ?? (size > 0 ? size - 1 : 0);
    const length = size > 0 ? end - start + 1 : 0;
    res.writeHead(range ? 206 : 200, {
      ...headers,
      'Content-Length': String(length),
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
    });
    if (req.method === 'HEAD' || length === 0) {
      await handle.close();
      res.end();
      return;
    }
    if (res.destroyed) {
      await handle.close();
      return;
    }
    const stream = handle.createReadStream({ start, end, autoClose: true });
    stream.on('error', () => {
      if (!res.destroyed) res.destroy();
    });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}
