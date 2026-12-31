/**
 * 跨引擎统一的会话标题自动总结服务。
 * 首条消息受理后由 prime() 立即写入本地临时标题（title_auto 保持 1），再异步提炼最终标题并锁定 title_auto=0；
 * 所有写入均带 title_auto=1 CAS，与用户手动改名并发时不覆盖。短单行明确主题直接本地定稿，其余调用辅助模型
 * （6s 超时 + 关闭信号联动中止）；无内置模型、模型返回空串或调用异常（非关闭中止）时保留本地临时标题，
 * 严禁回退为「新会话」，也不在续发或切换引擎后重复请求模型。标题变更写入 events 表并广播 session_title_updated。
 */

import { randomUUID } from 'node:crypto';
import { generateText } from 'ai';
import { DEFAULT_TITLE, type HistoryEvent, type ModelProvider, type Publish } from '../shared/contract.ts';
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
const TITLE_CONTEXT_MESSAGES = 6;
const TITLE_CONTEXT_MESSAGE_MAX = 400;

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
  /** 最近对话上下文（已格式化），用于把「继续执行」等承接性指令还原为实际任务主题 */
  context?: string;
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

function normalizeTitleSource(value: string): string {
  return String(value ?? '').replace(/\s+/gu, ' ').trim();
}

function firstTitleFragment(source: string): string {
  for (const part of String(source ?? '').replace(/```[\w-]*/gu, ' ').split(/\r?\n|。|！|？|!|\?|；|;/u)) {
    const candidate = part
      .replace(/^\s*(?:#{1,6}|>|[-*+])(?:\s+|$)/u, ' ')
      .replace(/\*\*|__|~~|`/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim();
    if (candidate) return candidate;
  }
  return '';
}

/**
 * 判断短消息是否只是承接性/过程性指令（如「继续完成」「请继续执行上面尚未完成的任务」）。
 * 这类消息本身不是任务主题，不能直接作为标题，需要结合最近对话上下文提炼。
 */
export function isContinuationInstruction(prompt: string): boolean {
  const text = String(prompt ?? '').replace(/\s+/gu, '').replace(/[。．.,，!！?？~～…;；:：]+/gu, '');
  if (!text || [...text].length > 48) return false;
  if (!/(?:继续|接着|尚未完成|未完成|未做完|没做完|待完成|未结束|上面|上述|上一轮|上一步|之前|刚才|前面)/u.test(text)) {
    return false;
  }
  const rest = text
    .replace(/^(?:请你帮我|请你|请|麻烦你|麻烦|帮我|帮忙|接下来|现在|你)+/u, '')
    .replace(/(?:继续执行|继续完成|继续处理|继续推进|继续做|继续弄|继续|接着继续|接着执行|接着完成|接着处理|接着做|接着)/gu, '')
    .replace(/(?:上面|上述|之前|刚才|前面|上一步|上一轮|此前|当前|现有|原有|原本|原来)(?:的)?/gu, '')
    .replace(/(?:尚未完成|未完成|未做完|没做完|待完成|未结束|剩下的|剩余的|剩余|剩下)(?:的)?/gu, '')
    .replace(/(?:任务|工作|内容|事情|步骤|部分|进度|结果|方案|计划|要求|安排|指令|目标)/gu, '')
    .replace(/(?:按|按照|照着|沿用|基于)(?:上面|上述|之前|刚才|前面|原|这个|该)?/gu, '')
    .replace(/(?:的|地|得|把|将|它|这个|那个|下去|吧|一下|即可|就行|就好)/gu, '');
  return rest.length <= 1;
}

function deriveTitleFromContext(context: string, prompt: string): string {
  const current = normalizeTitleSource(prompt);
  const lines = context.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index--) {
    const match = /^(?:用户|需求|User)\s*[:：]\s*(.+)$/u.exec(lines[index]);
    if (!match) continue;
    const content = match[1].trim();
    if (!content || normalizeTitleSource(content) === current || isContinuationInstruction(content)) continue;
    const fragment = firstTitleFragment(content);
    if (fragment) return fragment;
  }
  return '';
}

/** 从事件时间线提取最近几条对话文本，供承接性指令还原真实任务主题。 */
export function formatSessionTitleContext(
  events: readonly HistoryEvent[] | undefined,
  currentPrompt = '',
  limit = TITLE_CONTEXT_MESSAGES,
): string {
  if (!events?.length) return '';
  const current = normalizeTitleSource(currentPrompt);
  const lines: string[] = [];
  for (let index = events.length - 1; index >= 0 && lines.length < limit; index--) {
    const event = events[index];
    if (event.type !== 'user_message' && event.type !== 'assistant_message' && event.type !== 'turn_instruction') continue;
    const content = normalizeTitleSource(typeof event.payload?.content === 'string' ? event.payload.content : '');
    if (!content) continue;
    if (event.type !== 'assistant_message' && content === current) continue;
    const speaker = event.type === 'assistant_message' ? '助手' : '用户';
    lines.unshift(`${speaker}：${content.slice(0, TITLE_CONTEXT_MESSAGE_MAX)}`);
  }
  return lines.join('\n');
}

/**
 * 从首条需求提炼降级标题：先按行/句切分提取首行或首句核心片段（多行提示词不得混入正文），
 * 再剥离 Markdown 标题符/列表符/代码块标记并压缩空白，截断至 32 字（超出追加 …）；
 * 需求文本是承接性指令时优先从最近对话上下文提取实际任务主题；
 * 需求文本为空时回退语义化标题（严禁回退为「新会话」）。
 */
export function deriveFallbackSessionTitle(prompt: string, fallbackLabel: string, context = ''): string {
  const label = String(fallbackLabel ?? '').trim();
  let fragment: string;
  if (isContinuationInstruction(prompt)) {
    fragment = context.trim() ? deriveTitleFromContext(context, prompt) : '';
    if (!fragment) return (label && label !== '新会话' ? label : '继续任务').slice(0, TITLE_MAX_LENGTH);
  } else {
    fragment = firstTitleFragment(prompt);
  }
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
  if (isContinuationInstruction(text)) return false;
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

  /** 会话是否仍处于初始「新会话」且未被用户锁定，供首轮自动命名判断。 */
  private autoTitlePending(sessionId: string): boolean {
    const { store } = this.options;
    if (!store.isSessionTitleAuto(sessionId)) return false;
    return store.session(sessionId).title === DEFAULT_TITLE;
  }

  /**
   * 首条消息受理后立即写入本地临时标题，再异步提炼最终标题。
   * 不等待任务完成、不阻塞调用方；同会话并发调用去重，失败时保留临时标题，不影响主任务。
   */
  prime(sessionId: string, request: SessionTitleRequest) {
    const existing = this.inFlightBySession.get(sessionId);
    if (existing) return existing;
    const task = this.primeTitle(sessionId, request).catch(() => {
      // 标题命名失败时保留原/临时标题，不影响主任务。
    }).finally(() => {
      this.pending.delete(task);
      if (this.inFlightBySession.get(sessionId) === task) this.inFlightBySession.delete(sessionId);
    });
    this.pending.add(task);
    this.inFlightBySession.set(sessionId, task);
    return task;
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

  private async primeTitle(sessionId: string, request: SessionTitleRequest) {
    const { signal } = this.options;
    if (!this.autoTitlePending(sessionId)) return;
    const prompt = String(request.prompt ?? '');
    const fallbackLabel = request.fallbackLabel ?? '';
    const context = (request.context ?? '').trim();
    const provisional = deriveFallbackSessionTitle(prompt, fallbackLabel, context);
    if (!provisional) return;
    if (!await this.writeProvisionalTitle(sessionId, provisional)) return;
    if (shouldUseDeterministicSessionTitle(prompt, fallbackLabel)) {
      await this.finalizeTitle(sessionId);
      return;
    }
    let title = '';
    try {
      title = sanitizeSessionTitle(await this.generate(sessionId, prompt, request.answer ?? '', context));
    } catch {
      if (signal?.aborted) return;
    }
    if (signal?.aborted) return;
    if (!title || title === DEFAULT_TITLE || title === provisional) {
      // 辅助模型不可用/失败/无更优结果：保留并锁定本地临时标题，避免续发或切换引擎后重复请求。
      await this.finalizeTitle(sessionId);
      return;
    }
    await this.assignFinalTitle(sessionId, title);
  }

  private async summarize(sessionId: string, { prompt, answer = '', fallbackLabel, context = '' }: SessionTitleRequest) {
    const { signal } = this.options;
    if (!this.autoTitlePending(sessionId)) return;
    let title = '';
    const deterministic = shouldUseDeterministicSessionTitle(prompt, fallbackLabel);
    if (deterministic) {
      title = deriveFallbackSessionTitle(prompt, fallbackLabel ?? '', context);
    } else {
      try {
        title = sanitizeSessionTitle(await this.generate(sessionId, prompt, answer, context));
      } catch {
        if (signal?.aborted) return;
      }
    }
    if (!title || title === DEFAULT_TITLE) {
      if (signal?.aborted) return;
      title = deriveFallbackSessionTitle(prompt, fallbackLabel ?? '', context);
    }
    if (!title) return;
    await this.assignFinalTitle(sessionId, title);
  }

  private async writeProvisionalTitle(sessionId: string, title: string): Promise<boolean> {
    const { store, writer, publish } = this.options;
    const event = { sessionId, title };
    if (writer) {
      const eventId = randomUUID();
      const saved = await writer.run<boolean>({
        type: 'assignProvisionalSessionTitle',
        sessionId,
        title,
        eventId,
        createdAt: new Date().toISOString(),
      });
      if (saved) publish('session_title_updated', event, undefined, eventId);
      return saved;
    }
    let eventId: string | undefined;
    const saved = store.transaction(() => {
      if (!store.assignProvisionalTitle(sessionId, title)) return false;
      eventId = store.append(sessionId, 'system', 'session_title_updated', event);
      return true;
    });
    if (saved) publish('session_title_updated', event, undefined, eventId);
    return saved;
  }

  private async finalizeTitle(sessionId: string): Promise<boolean> {
    const { store, writer } = this.options;
    if (writer) {
      return writer.run<boolean>({ type: 'finalizeSessionTitle', sessionId });
    }
    return store.finalizeTitle(sessionId);
  }

  private async assignFinalTitle(sessionId: string, title: string): Promise<boolean> {
    const { store, writer, publish } = this.options;
    const event = { sessionId, title };
    let saved: boolean;
    let eventId: string | undefined;
    if (writer) {
      eventId = randomUUID();
      saved = await writer.run<boolean>({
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
    return saved;
  }

  private async generate(sessionId: string, prompt: string, answer: string, context = '') {
    const { store, models, signal, timeoutMs = titleGenerationTimeoutMs } = this.options;
    if (!models) throw new Error('未配置内置模型供应商');
    const target = models.utility();
    if (!target) throw new Error('全局辅助模型未配置或不可用');
    const startedAt = performance.now();
    try {
      const contextBlock = context.trim()
        ? '最近对话：\n' + context.trim().slice(0, 2400) + '\n\n'
        : '';
      const assistantBlock = answer.trim() ? '\n当前助手：' + answer.slice(0, 1500) : '';
      const result = await generateText({
        model: models.connect(target), maxOutputTokens: 80, maxRetries: 0,
        abortSignal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeoutMs)]),
        system: '用简短中文准确概括会话的实际任务主题，建议不超过 20 个字。当前用户消息若只是「继续」「请继续执行上面尚未完成的任务」等过程性指令，请根据最近对话概括真实任务，不要照抄这类指令。只输出标题，不加引号、书名号或句末标点。',
        prompt: contextBlock + '当前用户：' + prompt.slice(0, 2000) + assistantBlock,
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
