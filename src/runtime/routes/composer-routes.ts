import type { IncomingMessage, ServerResponse } from 'node:http';
import { PROMPT_POLISH_MAX_DRAFT_CHARS } from '../../../common/prompt-polish.ts';
import { promptPolishSchema, type HostBridge, type PromptPolishRequest } from '../../shared/contract.ts';
import { ApiError } from '../../shared/errors.ts';
import type { Store } from '../../storage/db.ts';
import { maxBodyBytes, send } from '../http-helpers.ts';
import type { Models } from '../models.ts';
import { polishPrompt } from '../prompt-polish.ts';
import type { SharedModelRouter } from '../shared-model-router.ts';

export interface ComposerRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  method: string | undefined;
  resource: string | undefined;
  id: string | undefined;
  count: number;
  store: Store;
  host: HostBridge;
  models: Models;
  sharedModels: SharedModelRouter;
  shutdownSignal: AbortSignal;
}

/** 读取并校验润色请求体，精确区分草稿超限与其他非法参数。 */
async function readPolishRequest(req: IncomingMessage): Promise<PromptPolishRequest> {
  let total = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > maxBodyBytes * 2) {
      req.destroy();
      throw new ApiError(40001, '请求体过大', 'draft_too_long');
    }
    if (total <= maxBodyBytes) chunks.push(chunk);
  }
  if (total > maxBodyBytes) {
    throw new ApiError(40001, '请求体过大', 'draft_too_long');
  }
  let raw: unknown;
  try {
    raw = total ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  } catch {
    throw new ApiError(40001, '润色请求参数无效', 'invalid_draft');
  }

  if (
    raw
    && typeof raw === 'object'
    && typeof (raw as { draft?: unknown }).draft === 'string'
    && (raw as { draft: string }).draft.length > PROMPT_POLISH_MAX_DRAFT_CHARS
  ) {
    throw new ApiError(
      40001,
      `草稿超出润色输入上限（最多 ${PROMPT_POLISH_MAX_DRAFT_CHARS.toLocaleString('en-US')} 字符）`,
      'draft_too_long',
    );
  }

  const parsed = promptPolishSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError(40001, '润色请求参数无效', 'invalid_draft');
  }
  return parsed.data;
}

/** 处理输入舱辅助功能路由（提示词润色与独立辅助模型用量查询）。 */
export async function handleComposerRoutes(ctx: ComposerRouteContext): Promise<boolean> {
  const { req, res, url, method, resource, id, count, store, host, models, sharedModels, shutdownSignal } = ctx;

  if (resource === 'composer' && count === 2 && id === 'polish' && method === 'POST') {
    const input = await readPolishRequest(req);
    // Node.js HTTP 读取完 POST body 后 req 会触发 close，因此必须监听 res.on('close') 判断客户端提前断连。
    const clientAbort = new AbortController();
    const onResClose = () => {
      if (!res.writableEnded) {
        clientAbort.abort(new DOMException('Client disconnected', 'AbortError'));
      }
    };
    res.on('close', onResClose);
    try {
      const result = await polishPrompt(
        { store, host, models, sharedModels },
        input,
        AbortSignal.any([shutdownSignal, clientAbort.signal]),
      );
      if (!clientAbort.signal.aborted && !res.destroyed) {
        send(res, result);
      }
    } catch (error) {
      if (clientAbort.signal.aborted || res.destroyed) {
        return true;
      }
      throw error;
    } finally {
      res.off('close', onResClose);
    }
    return true;
  }

  if (resource === 'utility-usage' && count === 2 && id === 'summary' && method === 'GET') {
    const kind = url.searchParams.get('kind') ?? undefined;
    const rawLimit = url.searchParams.get('limit');
    const limit = rawLimit !== null ? Number(rawLimit) : undefined;
    send(res, store.utilityUsageSummary({ kind, limit }));
    return true;
  }

  return false;
}
