/**
 * 跨引擎统一的会话标题自动总结服务。
 * 触发条件：仅当会话标题仍处于「自动总结」状态（title_auto=1）时触发；写入前经 assignTitle CAS（AND title_auto=1）
 * 保证与用户手动改名并发时不覆盖。生成策略：短单行需求确定性提炼；其余异步调用模型（6s 超时 + 关闭信号联动中止），
 * 无内置模型供应商、模型返回空串或调用异常（非关闭中止）时降级为从首条需求提炼，严禁回退为「新会话」。
 * 生成成功后写入 events 表并广播 session_title_updated SSE 实时更新。
 */

import { randomUUID } from 'node:crypto';
import { generateText } from 'ai';
import type { ModelProvider, Publish } from '../shared/contract.ts';
import type { DatabaseWriter } from '../storage/database-writer.ts';
import type { Store } from '../storage/db.ts';
import type { Models } from './models.ts';

/** 标题最大长度（与 schema.sessionUpdate 的 title 上限一致） */
export const TITLE_MAX_LENGTH = 80;
/** 降级提炼标题最大长度 */
export const FALLBACK_TITLE_MAX_LENGTH = 32;
/** 无任何需求文本时的默认语义标题（严禁回退为「新会话」） */
export const DEFAULT_FALLBACK_TITLE = '对话记录';
const titleGenerationTimeoutMs = 6_000;

export interface SessionTitleSelection {
  id: string;
  provider: ModelProvider;
}

export interface SessionTitleRequest {
  /** 首条需求/提示词文本（降级提炼来源） */
  prompt: string;
  /** 已生成的答复文本，供模型提炼主题 */
  answer?: string;
  /** 需求文本为空（如纯附件、review_only 空提示词）时的语义化标题，如「附件分析」「工作区代码审测」 */
  fallbackLabel?: string;
  /** 优先使用的模型选择（如内置引擎当前轮次的选中模型） */
  selection?: SessionTitleSelection;
}

export interface SessionTitleServiceOptions {
  store: Store;
  /** 可选专用 SQLite 写入 Worker：标题分配与事件落库异步串行执行。 */
  writer?: DatabaseWriter;
  /** 内置模型供应商注册表；缺省（仅外部引擎）时直接降级提炼 */
  models?: Pick<Models, 'select' | 'utility' | 'connect'>;
  publish: Publish;
  /** 运行时关闭信号：中止模型生成，关闭中止时不做降级写入 */
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** 清洗模型输出：压缩空白、先去尾部标点再剥引号（如「修复登录」。→ 修复登录），截断至 80 字 */
export function sanitizeSessionTitle(raw: string): string {
  return String(raw ?? '').trim().replace(/\s+/gu, ' ')
    .replace(/[。．.、,，]+$/u, '')
    .replace(/^[「【"“‘'`]+|[」】"”’'`]+$/gu, '')
    .replace(/[。．.、,，]+$/u, '')
    .slice(0, TITLE_MAX_LENGTH).trim();
}

/**
 * 从首条需求提炼降级标题：先按行/句切分提取首行或首句核心片段（多行提示词不得混入正文），
 * 再剥离 Markdown 标题符/列表符/代码块标记并压缩空白，截断至 32 字（超出追加 …）；
 * 需求文本为空时回退语义化标题（严禁回退为「新会话」）。
 */
export function deriveFallbackSessionTitle(prompt: string, fallbackLabel: string): string {
  let fragment = '';
  for (const part of String(prompt ?? '').replace(/```[\w-]*/gu, ' ').split(/\r?\n|。|！|？|!|\?|；|;/u)) {
    const candidate = part
      .replace(/^\s*(?:#{1,6}|>|[-*+])(?:\s+|$)/u, ' ')
      .replace(/\*\*|__|~~|`/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim();
    if (candidate) {
      fragment = candidate;
      break;
    }
  }
  const label = String(fallbackLabel ?? '').trim();
  const derived = [...fragment];
  if (!derived.length) return (label && label !== '新会话' ? label : DEFAULT_FALLBACK_TITLE).slice(0, TITLE_MAX_LENGTH);
  return derived.length <= FALLBACK_TITLE_MAX_LENGTH ? fragment : derived.slice(0, FALLBACK_TITLE_MAX_LENGTH).join('') + '…';
}

/**
 * 首条需求本身已经是单行、短且明确的主题时，直接本地提炼即可形成可用标题；
 * 只有长文本、多行上下文或空正文附件才值得消耗一次辅助模型调用。
 */
export function shouldUseDeterministicSessionTitle(prompt: string, fallbackLabel = ''): boolean {
  const text = String(prompt ?? '').trim();
  if (!text) return true;
  if (text.includes('\n') || [...text].length > FALLBACK_TITLE_MAX_LENGTH) return false;
  return Boolean(deriveFallbackSessionTitle(text, fallbackLabel));
}

export class SessionTitleService {
  private readonly options: SessionTitleServiceOptions;
  private readonly pending = new Set<Promise<void>>();
  private readonly inFlightBySession = new Map<string, Promise<void>>();

  constructor(options: SessionTitleServiceOptions) {
    this.options = options;
  }

  /** 异步触发标题总结并纳入跟踪集合，同会话并发请求去重，关闭前统一等待。 */
  schedule(sessionId: string, request: SessionTitleRequest) {
    const existing = this.inFlightBySession.get(sessionId);
    if (existing) return existing;
    const task = this.summarize(sessionId, request).catch(() => {
      // 标题总结失败时保留原名，不影响已完成的轮次。
    }).finally(() => {
      this.pending.delete(task);
      if (this.inFlightBySession.get(sessionId) === task) this.inFlightBySession.delete(sessionId);
    });
    this.pending.add(task);
    this.inFlightBySession.set(sessionId, task);
    return task;
  }

  /** 等待全部在途标题任务结束 */
  async waitIdle() {
    await Promise.allSettled([...this.pending]);
  }

  private async summarize(sessionId: string, { prompt, answer = '', fallbackLabel }: SessionTitleRequest) {
    const { store, publish, signal } = this.options;
    if (!store.isSessionTitleAuto(sessionId)) return;
    let title = '';
    const deterministic = shouldUseDeterministicSessionTitle(prompt, fallbackLabel);
    if (deterministic) {
      title = deriveFallbackSessionTitle(prompt, fallbackLabel ?? '');
    } else {
      try {
        title = sanitizeSessionTitle(await this.generate(sessionId, prompt, answer));
      } catch {
        if (signal?.aborted) return;
      }
    }
    if (!title) {
      if (signal?.aborted) return;
      title = deriveFallbackSessionTitle(prompt, fallbackLabel ?? '');
    }
    if (!title) return;
    const event = { sessionId, title };
    let saved: boolean;
    let eventId: string | undefined;
    if (this.options.writer) {
      eventId = randomUUID();
      saved = await this.options.writer.run<boolean>({
        type: 'assignSessionTitle',
        sessionId,
        title,
        eventId,
        createdAt: new Date().toISOString(),
      });
    } else {
      saved = store.transaction(() => {
        if (!store.assignTitle(sessionId, title)) return false;
        eventId = store.append(sessionId, 'system', 'session_title_updated', event);
        return true;
      });
    }
    if (saved) publish('session_title_updated', event, undefined, eventId);
  }

  private async generate(sessionId: string, prompt: string, answer: string) {
    const { store, models, signal, timeoutMs = titleGenerationTimeoutMs } = this.options;
    if (!models) throw new Error('未配置内置模型供应商');
    const target = models.utility();
    if (!target) throw new Error('全局辅助模型未配置或不可用');
    const startedAt = performance.now();
    try {
      const result = await generateText({
        model: models.connect(target), maxOutputTokens: 80, maxRetries: 0,
        abortSignal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeoutMs)]),
        system: '用简短中文描述会话主题，建议不超过 20 个字。只输出标题，不加引号。',
        prompt: '用户：' + prompt.slice(0, 2000) + '\n助手：' + answer.slice(0, 2000),
      });
      store.recordUtilityUsage({
        kind: 'session_title', sessionId, workspaceId: null,
        providerId: target.provider.id, modelId: target.id, route: 'utility', status: 'ok',
        inputTokens: result.usage?.inputTokens ?? null,
        outputTokens: result.usage?.outputTokens ?? null,
        cachedInputTokens: result.usage?.cachedInputTokens ?? null,
        firstTokenMs: null, latencyMs: performance.now() - startedAt,
      });
      return result.text;
    } catch (error) {
      store.recordUtilityUsage({
        kind: 'session_title', sessionId, workspaceId: null,
        providerId: target.provider.id, modelId: target.id, route: 'utility',
        status: signal?.aborted ? 'aborted' : 'error',
        inputTokens: null, outputTokens: null, cachedInputTokens: null,
        firstTokenMs: null, latencyMs: performance.now() - startedAt,
      });
      throw error;
    }
  }
}
