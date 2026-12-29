import type { PromptPolishReasonCode, TurnErrorCategory, TurnInputReasonCode, TurnRecoveryMode } from './contract.ts';

const statuses = {
  40001: 400, 40100: 401, 40301: 403, 40302: 403, 40401: 404, 40901: 409, 40902: 409,
  40910: 409, 40911: 409, 42201: 422, 42901: 429, 50001: 500, 50201: 502, 50401: 504,
} as const;

export class ApiError extends Error {
  readonly code: keyof typeof statuses;
  /** 轮次输入与提示词润色等接口的稳定原因码，界面据此给出可执行的下一步；其他接口保持缺省。 */
  readonly reason?: TurnInputReasonCode | PromptPolishReasonCode;
  /** 可选的结构化错误附带载荷（如 40911 回退确认时的候选模型信息），绝不包含密钥或草稿原文。 */
  readonly data?: unknown;

  constructor(
    code: keyof typeof statuses,
    message: string,
    reason?: TurnInputReasonCode | PromptPolishReasonCode,
    data?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.reason = reason;
    if (data !== undefined) this.data = data;
  }

  get status(): number {
    return statuses[this.code];
  }
}

/**
 * 路由身份与登记时不一致。这条输入没有发出，原文保留，等用户核对后再决定；
 * 协调器、会话路由与共享连接派发前共用同一原因码。
 */
export function routeChanged(message = '等待期间执行配置、模型连接或权限已变化，没有发送这条消息。请核对后重试、转为排队或撤回') {
  return new ApiError(40901, message, 'ROUTE_CHANGED');
}

/**
 * 判断一次 RPC 失败是否发生在请求已经写出之后、且没有收到明确的错误响应。
 * 这种结果无法确认对端是否执行，调用方必须保留原文并进入待核对，不能按明确拒绝删除记录。
 */
export function rpcDeliveryUnknown(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { rpcWritten?: unknown; rpcResponse?: unknown };
  return record.rpcWritten === true && record.rpcResponse !== true;
}

const timeoutCodes = new Set(['ETIMEDOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT']);
const interruptedCodes = new Set(['UND_ERR_SOCKET', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE', 'ECONNABORTED']);
const networkCodes = new Set(['ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET', 'EAI_AGAIN', 'EHOSTUNREACH']);

const sdkMessages = new Map([
  ['AI_NoOutputGeneratedError', '模型未生成有效输出，请稍后重试'],
  ['AI_JSONParseError', '模型返回的数据格式解析失败，请稍后重试'],
  ['AI_InvalidPromptError', '请求上下文格式不被当前模型接口接受，请尝试压缩会话或切换模型'],
  ['AI_LoadAPIKeyError', '模型 API Key 缺失或配置无效，请检查模型设置'],
  ['AI_UnsupportedFunctionalityError', '当前模型或接口不支持此功能，请切换兼容模型'],
  ['AI_InvalidResponseDataError', '模型响应流异常中断或返回数据不完整，请稍后重试'],
  ['AI_InvalidStreamPartError', '模型流式响应片段异常，请稍后重试'],
  ['AI_MissingToolResultsError', '工具执行结果缺失导致对话上下文不完整，请重试'],
  ['AI_MessageConversionError', '对话消息格式转换失败，请尝试压缩会话或新建会话'],
  ['AI_ToolCallRepairError', '模型工具调用参数修复失败，请重试'],
  ['AI_NoObjectGeneratedError', '模型未能生成符合要求的结构化结果，请稍后重试'],
  ['AI_InvalidArgumentError', '模型请求参数无效，请检查模型配置后重试'],
]);

type ErrorDetails = { name: string; code: string; statusCode?: number; message: string };
const maxErrorDepth = 5;

function* errorDetails(error: unknown, depth = 0, seen = new WeakSet<object>()): Generator<ErrorDetails> {
  if (depth > maxErrorDepth) return;
  if (typeof error === 'string') {
    yield { name: '', code: '', message: error };
    return;
  }
  if (!error || typeof error !== 'object' || seen.has(error)) return;
  seen.add(error);
  if (Array.isArray(error)) {
    for (const entry of error) yield* errorDetails(entry, depth + 1, seen);
    return;
  }
  const { name, code, statusCode, message, lastError, cause, error: wrapped, errors } = error as Record<string, unknown>;
  yield {
    name: typeof name === 'string' ? name : '',
    code: typeof code === 'string' ? code : '',
    statusCode: typeof statusCode === 'number' && Number.isInteger(statusCode) ? statusCode : undefined,
    message: typeof message === 'string' ? message : '',
  };
  for (const entry of [lastError, cause, wrapped, errors]) yield* errorDetails(entry, depth + 1, seen);
}

function toolErrorKind({ name, message }: ErrorDetails, streamError = false) {
  if (/^(?:AI_)?NoSuchToolError$/u.test(name)) return 'unavailable';
  if (/^(?:AI_)?(?:InvalidToolInputError|TypeValidationError)$/u.test(name) ||
      /Invalid input for tool|InvalidToolInputError|TypeValidationError/iu.test(message)) return 'invalid-input';
  if (/NoSuchToolError|unavailable tool/iu.test(message) || (streamError && /not found/iu.test(message))) return 'unavailable';
}

export function toolFailureSummary(error: unknown): string {
  for (const details of errorDetails(error)) {
    switch (toolErrorKind(details, true)) {
      case 'unavailable': return '模型调用了不可用工具，已反馈模型修正';
      case 'invalid-input': return '工具参数格式不符合要求，已反馈模型自动修正';
    }
  }
  return '工具调用失败，已反馈模型处理';
}

/** 模型供应商与外部引擎失败的统一分类，主循环、模型层与 Harness 适配层共用。 */
export type ProviderErrorKind =
  | 'retryable_stream'
  | 'unsupported_vision'
  | 'rate_limited'
  | 'context_overflow'
  | 'auth_failed'
  | 'model_mismatch'
  | 'protocol_incompatible';

const maxProviderErrorNodes = 16;
// 仅这些状态码的响应正文可能是输入类错误（图片不兼容、模型不匹配等），鉴权、限流等响应不读取正文以免误判。
const inputErrorStatuses = new Set([400, 404, 415, 422]);
const authPattern = /invalid[_ ]api[_ ]key|incorrect api key|authentication_error|authentication failed|unauthori[sz]ed|invalid x-api-key|(?:no|missing) api key|api key not valid|account (?:deactivated|disabled|suspended)/iu;
const rateLimitPattern = /rate[_ ]?limit|too many requests|quota|credit balance|billing|usage limit|overloaded|resource(?: has been|_)exhausted/iu;
const contextOverflowPattern = /context[_ ]?(?:length|window|size|limit)|maximum context|prompt is too long|(?:input|prompt|request) (?:is )?too long|too many tokens|exceeds? (?:the )?(?:model'?s? )?(?:maximum|context)|input length/iu;
const imagePattern = /image|vision|multimodal|image_url|media_type|content[_ ]?type|input_image/iu;
const imageUnsupportedPattern = /not\s+support|unsupported|does\s+not\s+support|cannot\s+(?:read|process|accept)|invalid|only\s+text|text\s+only|not\s+allowed|unknown\s+part/iu;
const modelMismatchPattern = /supported\s+api\s+model\s+names?|but\s+you\s+passed|model[_ ]?not[_ ]?found|unknown\s+model|invalid\s+model|is\s+not\s+a\s+valid\s+model|no\s+such\s+model|unsupported\s+model|model\s+.{1,120}\s+(?:does\s+not\s+exist|not\s+supported)|模型不存在|不支持此模型|所选模型不在|模型与当前请求渠道不匹配/iu;
const protocolIncompatiblePattern = /协议.*不兼容|protocol.*incompatible|unsupported.*protocol|请选择\s+\S+\s+协议连接|当前版本不能把\s+\S+\s+转换为|需要\s+Anthropic\s+Messages\s+协议连接|需要\s+OpenAI\s+Responses\s+协议连接|需要\s+OpenAI\s+Chat\s+Completions\s+协议连接/iu;
const interruptedTextPattern = /ended without a finish reason|other side closed|socket hang up|premature close|terminated/iu;

type ProviderErrorNode = {
  plain: boolean;
  /** 纯文本或输入类状态码的节点才读取 message，与响应正文读取规则保持一致。 */
  readable: boolean;
  name: string;
  code: string;
  statusCode?: number;
  message: string;
  text: string[];
};

/** 广度遍历错误链（cause / lastError / error / data / errors），逐个取出状态码、错误码与可读文本。 */
function* providerErrorNodes(error: unknown): Generator<ProviderErrorNode> {
  const seen = new Set<unknown>();
  const queue: unknown[] = [error];
  for (let visited = 0; queue.length > 0 && visited < maxProviderErrorNodes; visited++) {
    const current = queue.shift();
    if (!current || seen.has(current)) continue;
    seen.add(current);
    if (typeof current === 'string') {
      yield { plain: true, readable: true, name: '', code: '', message: current, text: [] };
      continue;
    }
    if (typeof current !== 'object') continue;
    const obj = current as Record<string, unknown>;
    const statusCode = typeof obj.statusCode === 'number' ? obj.statusCode : typeof obj.status === 'number' ? obj.status : undefined;
    const text: string[] = [];
    const readable = statusCode === undefined || inputErrorStatuses.has(statusCode);
    if (readable) {
      for (const field of ['responseBody', 'result']) {
        const value = obj[field];
        if (typeof value === 'string' && value) text.push(value);
      }
      if (obj.data && typeof obj.data === 'object') {
        try {
          text.push(JSON.stringify(obj.data));
        } catch { /* 忽略不可序列化的错误载荷。 */ }
      }
    }
    yield {
      plain: false,
      readable,
      name: typeof obj.name === 'string' ? obj.name : '',
      code: typeof obj.code === 'string' ? obj.code : '',
      statusCode,
      message: typeof obj.message === 'string' ? obj.message : '',
      text,
    };
    for (const next of [obj.lastError, obj.cause, obj.error, obj.data, ...(Array.isArray(obj.errors) ? obj.errors : [])]) {
      if (next !== undefined) queue.push(next);
    }
  }
}

/** 错误对象自身的断流特征：SDK 类型、网络错误码或固定的连接中断描述。 */
function isInterruptedNode({ name, code, message }: ProviderErrorNode) {
  if (name === 'AI_InvalidResponseDataError' && /ended without a finish reason/iu.test(message)) return true;
  if (code === 'UND_ERR_SOCKET' || code === 'ERR_STREAM_PREMATURE_CLOSE') return true;
  return /other side closed|socket hang up|premature close/iu.test(message);
}

/**
 * 把供应商或外部引擎的原始失败归入统一分类。分类只依据状态码、错误码与固定特征，
 * 原始文本不会进入返回值；循环引用与过深的错误链会被截断。
 */
export function classifyProviderError(error: unknown): ProviderErrorKind | undefined {
  const nodes = [...providerErrorNodes(error)];
  const hasStatus = (...statuses: number[]) => nodes.some(node => node.statusCode !== undefined && statuses.includes(node.statusCode));
  const text = nodes.map(node => [node.message, ...node.text].join('\n')).join('\n');
  if (hasStatus(401, 403) || authPattern.test(text)) return 'auth_failed';
  if (hasStatus(429, 529) || rateLimitPattern.test(text)) return 'rate_limited';
  if (hasStatus(413) || contextOverflowPattern.test(text)) return 'context_overflow';
  const inputText = nodes.filter(node => node.readable).map(node => [node.message, ...node.text].join('\n')).join('\n');
  if (imagePattern.test(inputText) && imageUnsupportedPattern.test(inputText)) return 'unsupported_vision';
  if (protocolIncompatiblePattern.test(inputText)) return 'protocol_incompatible';
  if (modelMismatchPattern.test(inputText)) return 'model_mismatch';
  // 响应正文不作为断流特征：只看错误自身的 message 与错误链中的纯文本。
  if (nodes.some(node => node.plain ? interruptedTextPattern.test(node.message) : isInterruptedNode(node))) return 'retryable_stream';
  return undefined;
}

const providerFailureMessages: Record<ProviderErrorKind, string> = {
  auth_failed: '模型或引擎鉴权失败，请检查 API Key、登录态或权限配置',
  rate_limited: '模型或引擎触发限流或额度不足，请稍后重试并检查用量',
  context_overflow: '请求内容超出模型上下文上限，请压缩会话、减少附件或切换模型',
  unsupported_vision: '当前模型或引擎不支持图片输入',
  model_mismatch: '模型与当前请求渠道不匹配（HTTP 400）：所选模型不被当前接口支持，请检查模型来源（Agent 原生 / CreaOne 模型）与厂商连接后重试',
  protocol_incompatible: '模型连接协议与当前引擎不兼容，请切换兼容连接或引擎后重试',
  retryable_stream: '模型或引擎连接意外中断，请重试',
};

/** 供应商或引擎的原始失败按统一分类给出可读原因，无法归类时沿用调用方的兜底文案。 */
/** RPC 层在失败对象上附带的引擎错误分类（非枚举属性）；没有分类时返回 undefined。 */
export function providerErrorKind(error: unknown): string | undefined {
  return error && typeof error === 'object'
    ? (error as { providerErrorKind?: unknown }).providerErrorKind as string | undefined
    : undefined;
}

export function providerFailure(error: unknown, fallback: string): ApiError {
  const kind = classifyProviderError(error);
  return new ApiError(50001, kind ? providerFailureMessages[kind] : fallback);
}

export function apiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  const details = [...errorDetails(error)];
  if (details.some(({ name, code }) => name === 'TimeoutError' || timeoutCodes.has(code))) {
    return new ApiError(50001, '模型响应超时，请稍后重试');
  }
  const statusCode = details.find(({ statusCode }) => statusCode !== undefined && statusCode >= 400 && statusCode <= 599)?.statusCode;
  if (statusCode !== undefined) {
    if (statusCode === 401 || statusCode === 403) {
      return new ApiError(50001, `模型接口鉴权失败（HTTP ${statusCode}），请检查 API Key 或权限配置`);
    }
    if (statusCode === 429) {
      return new ApiError(50001, '模型接口触发限流或配额不足（HTTP 429），请稍后重试');
    }
    if (statusCode === 413 || ((statusCode === 400 || statusCode === 422) && classifyProviderError(error) === 'context_overflow')) {
      return new ApiError(50001, `模型上下文超出上限（HTTP ${statusCode}），请压缩会话或切换模型`);
    }
    if (statusCode === 400 || statusCode === 422) {
      const kind = classifyProviderError(error);
      if (kind === 'model_mismatch') {
        return new ApiError(50001, providerFailureMessages.model_mismatch);
      }
      if (kind === 'protocol_incompatible') {
        return new ApiError(50001, providerFailureMessages.protocol_incompatible);
      }
      return new ApiError(50001, `模型接口拒绝了本次请求（HTTP ${statusCode}），可能是参数不兼容或上下文超限`);
    }
    if (statusCode >= 500) {
      return new ApiError(50001, `模型服务暂时异常（HTTP ${statusCode}），请稍后重试`);
    }
    return new ApiError(50001, `模型请求失败（HTTP ${statusCode}）`);
  }
  for (const detail of details) {
    const sdkMessage = sdkMessages.get(detail.name);
    if (sdkMessage) return new ApiError(50001, sdkMessage);
    switch (toolErrorKind(detail)) {
      case 'invalid-input': return new ApiError(50001, '模型调用工具参数格式不符合要求，请重试或切换模型');
      case 'unavailable': return new ApiError(50001, '模型尝试调用不可用工具，请重试');
    }
  }
  if (details.some(({ code, message }) => interruptedCodes.has(code) ||
      /terminated|other side closed|socket hang up|premature close|ended without a finish reason/iu.test(message))) {
    return new ApiError(50001, '模型连接意外中断，请检查网络或稍后重试');
  }
  if (details.some(({ code, name, message }) => networkCodes.has(code) || (name === 'TypeError' && /fetch failed/iu.test(message)))) {
    return new ApiError(50001, '无法连接模型服务，请检查网络或供应商地址配置');
  }
  if (details.some(({ name }) => name === 'AI_RetryError')) {
    return new ApiError(50001, '模型请求多次重试后仍失败，请稍后重试');
  }
  return new ApiError(50001, '运行时或模型请求失败');
}

export function staleObservation() {
  return new ApiError(40902, 'stale_observation: 页面观察已过期，动作没有发出，请先重新执行 browser_observe 定位目标');
}

/**
 * 上一个相同的点击、按键或输入已经交给页面，或结果未知。替模型重放可能造成重复提交或重复发送，
 * 所以只拦不猜：要求先重新观察，确认未生效后由调用方显式重试。
 */
export function replayBlockedAction() {
  return new ApiError(40902, 'action_replay_blocked: 上一个相同动作已经发出或结果未知，没有自动重放。'
    + '请先重新 browser_observe 确认它是否生效；确认未生效后传 retry: true 显式重试，无法确认时请用户人工检查');
}

/** 统一轮次错误分类结果：用于前后端错误提示、重试策略与脱敏诊断。 */
export interface ClassifiedTurnError {
  category: TurnErrorCategory;
  recoveryMode: TurnRecoveryMode;
  message: string;
}

const modelConfigPattern = /model[_ ]?not[_ ]?found|unknown model|invalid model|does not exist|unsupported model|not supported by|模型不存在|不支持此模型|所选模型不在/iu;
const processCrashPattern = /\b(?:ENOENT|ENOEXEC|EACCES|EPERM|SIGKILL|SIGTERM|SIGSEGV|SIGABRT|SIGILL)\b|spawn |exited with code|process crashed|进程异常退出|无法启动|未找到.*可执行文件|原生二进制未就绪|占位文件|exec format error|bad cpu type/iu;
const apiErrorPattern = /invalid[_ ]?request|bad request|http\s*(?:4\d\d|5\d\d)|api[_ ]?error|internal server error|service unavailable|bad gateway|gateway timeout|overloaded_error/iu;
const emptyResultPattern = /未生成有效输出|未返回内容|空终态|zero execution|empty result|num_turns\s*=\s*0/iu;

function collectErrorText(error: unknown, detail?: string): string {
  const parts: string[] = [];
  if (detail && detail.trim()) parts.push(detail.trim());
  for (const item of errorDetails(error)) {
    if (item.name) parts.push(item.name);
    if (item.code) parts.push(item.code);
    if (item.statusCode !== undefined) parts.push(`HTTP ${item.statusCode}`);
    if (item.message) parts.push(item.message);
  }
  return parts.join('\n');
}

/** 细粒度错误子分类，严格区分本地成本上限、真实厂商429限流、余额不足、认证、模型不匹配与网络异常。 */
export type DetailedErrorKind =
  | 'task_budget_exhausted'
  | 'ticket_request_limit'
  | 'ticket_count_limit'
  | 'ticket_concurrency_limit'
  | 'insufficient_balance'
  | 'rate_limited'
  | 'context_overflow'
  | 'auth_failed'
  | 'model_mismatch'
  | 'protocol_incompatible'
  | 'network'
  | 'unknown';

const localBudgetExhaustedPattern = /task_budget_exhausted|任务级.*硬上限|任务预算已耗尽/iu;
const localTicketRequestLimitPattern = /ticket_request_limit|本次任务的模型生成请求次数已达上限|本机模型转发.*请求次数已达上限/iu;
const localTicketCountLimitPattern = /ticket_count_limit|上下文计数请求次数已达上限/iu;
const localTicketConcurrencyPattern = /ticket_concurrency_limit|该模型路由的并发请求已达上限/iu;
const insufficientBalancePattern = /insufficient[_ ]?quota|insufficient[_ ]?balance|credit balance|billing|余额不足|账户余额|额度已用尽|欠费/iu;

/** 解析 Retry-After 响应头或文本（秒数或 HTTP 日期），返回安全上限内的毫秒等待时间。 */
export function parseRetryAfterMs(raw: unknown, maxMs = 30_000): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const text = String(raw).trim();
  if (!text) return undefined;
  const seconds = Number(text);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(maxMs, Math.round(seconds * 1000));
  }
  const dateMs = Date.parse(text);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta >= 0) return Math.min(maxMs, delta);
  }
  const embedded = text.match(/retry[- ]after\s*[:=]\s*(\d+(?:\.\d+)?)/iu);
  if (embedded) {
    const val = Number(embedded[1]);
    if (Number.isFinite(val) && val >= 0) return Math.min(maxMs, Math.round(val * 1000));
  }
  return undefined;
}

/** 对错误对象或文本执行细粒度分类，不吞掉既有 classifyProviderError 兼容语义。 */
export function classifyDetailedErrorKind(error: unknown, detail?: string): DetailedErrorKind {
  const combined = collectErrorText(error, detail);
  const name = error && typeof error === 'object' && 'name' in error ? String((error as { name?: unknown }).name ?? '') : '';
  const relayCode = error && typeof error === 'object' && 'relayCode' in error ? String((error as { relayCode?: unknown }).relayCode ?? '') : '';
  if (name === 'BudgetExhaustedError' || relayCode === 'task_budget_exhausted' || localBudgetExhaustedPattern.test(combined)) {
    return 'task_budget_exhausted';
  }
  if (relayCode === 'ticket_request_limit' || localTicketRequestLimitPattern.test(combined)) {
    return 'ticket_request_limit';
  }
  if (relayCode === 'ticket_count_limit' || localTicketCountLimitPattern.test(combined)) {
    return 'ticket_count_limit';
  }
  if (relayCode === 'ticket_concurrency_limit' || localTicketConcurrencyPattern.test(combined)) {
    return 'ticket_concurrency_limit';
  }
  if (insufficientBalancePattern.test(combined)) {
    return 'insufficient_balance';
  }
  const providerKind = classifyProviderError(error ?? detail);
  if (providerKind === 'auth_failed') return 'auth_failed';
  if (providerKind === 'rate_limited') return 'rate_limited';
  if (providerKind === 'context_overflow') return 'context_overflow';
  if (providerKind === 'model_mismatch') return 'model_mismatch';
  if (providerKind === 'protocol_incompatible') return 'protocol_incompatible';
  if (providerKind === 'retryable_stream') return 'network';
  if ([...errorDetails(error)].some(({ name: n, code }) => n === 'TimeoutError' || timeoutCodes.has(code) || networkCodes.has(code) || interruptedCodes.has(code)) ||
      /超时|timeout|timed out|无法连接|econn|enotfound|fetch failed/iu.test(combined)) {
    return 'network';
  }
  return 'unknown';
}

/**
 * 将引擎/模型/进程异常统一归类为面向用户的类别与恢复模式。
 * 保留既有 ApiError 的中文消息（不吞掉上游真实错误），仅补充结构化分类信息。
 */
export function classifyTurnError(
  error: unknown,
  detail?: string,
  fallbackMessage = '执行过程中出现异常，请稍后重试',
): ClassifiedTurnError {
  const existingCode = error instanceof ApiError ? error.code : undefined;
  const existingMessage = error instanceof ApiError ? error.message : '';
  const combined = collectErrorText(error, detail);
  const detailed = classifyDetailedErrorKind(error, detail);
  const providerKind = classifyProviderError(error ?? detail);
  const defaultMessage = existingMessage || apiError(error ?? new Error(fallbackMessage)).message || fallbackMessage;

  if (detailed === 'task_budget_exhausted') {
    return {
      category: 'budget_exhausted',
      recoveryMode: 'resume_or_inspect',
      message: existingMessage || '本次任务已达到预算保护上限，已暂停后续请求并保留当前改动与检查点；请确认增加预算后继续',
    };
  }
  if (detailed === 'ticket_request_limit') {
    return {
      category: 'budget_exhausted',
      recoveryMode: 'resume_or_inspect',
      message: existingMessage || '本机模型转发票据的生成请求次数已达上限（本地保护限制，非厂商登录态问题）',
    };
  }
  if (detailed === 'ticket_count_limit') {
    return {
      category: 'budget_exhausted',
      recoveryMode: 'fix_config',
      message: existingMessage || '本机模型转发票据的上下文计数请求次数已达上限（本地保护限制）',
    };
  }
  if (detailed === 'insufficient_balance') {
    return {
      category: 'insufficient_balance',
      recoveryMode: 'fix_config',
      message: existingMessage || '模型服务账户余额或配额不足，请检查计费状态后重试',
    };
  }
  if (detailed === 'rate_limited' && providerKind === 'rate_limited') {
    const retryMs = parseRetryAfterMs(combined);
    const waitHint = retryMs !== undefined ? `（建议等待 ${Math.ceil(retryMs / 1000)} 秒）` : '';
    return {
      category: 'rate_limited',
      recoveryMode: 'retry_original',
      message: existingMessage || `模型服务返回限流（HTTP 429）${waitHint}，请稍后重试`,
    };
  }
  if (providerKind === 'auth_failed' || existingCode === 40100 || /鉴权|认证|登录态|api key|unauthori[sz]ed|forbidden|invalid x-api-key|auth login/iu.test(combined)) {
    return {
      category: 'auth',
      recoveryMode: 'fix_config',
      message: existingMessage || '模型或引擎认证失败，请检查登录态、API Key 或权限配置后重试',
    };
  }
  if (providerKind === 'rate_limited' || existingCode === 42901 || /限流|额度|配额|余额|billing|quota|rate[_ ]?limit|too many requests|credit balance|usage limit/iu.test(combined)) {
    return {
      category: 'quota',
      recoveryMode: 'fix_config',
      message: existingMessage || '触发限流或额度不足，请检查账户用量并稍后重试',
    };
  }
  if (providerKind === 'context_overflow' || /上下文.*(?:超|上限|限制|不足)|context[_ ]?(?:length|window|overflow)|prompt is too long|too many tokens/iu.test(combined)) {
    return {
      category: 'context_overflow',
      recoveryMode: 'fix_config',
      message: existingMessage || '请求内容超出模型上下文上限，请压缩会话、减少附件或切换模型',
    };
  }
  if (providerKind === 'unsupported_vision' || providerKind === 'model_mismatch' || providerKind === 'protocol_incompatible' || modelConfigPattern.test(combined)) {
    return {
      category: 'model',
      recoveryMode: 'fix_config',
      message: existingMessage || (providerKind ? providerFailureMessages[providerKind] : '当前模型不可用或不支持本次请求配置，请检查模型设置后重试'),
    };
  }
  if (processCrashPattern.test(combined)) {
    return {
      category: 'process',
      recoveryMode: 'fix_config',
      message: existingMessage || '引擎进程异常退出或无法启动，请检查安装状态后重试',
    };
  }
  if (
    providerKind === 'retryable_stream' ||
    [...errorDetails(error)].some(({ name, code }) => name === 'TimeoutError' || timeoutCodes.has(code) || networkCodes.has(code) || interruptedCodes.has(code)) ||
    /超时|timeout|timed out|无法连接|网络|连接意外中断|socket hang up|econn|enotfound|fetch failed|premature close|other side closed/iu.test(combined)
  ) {
    return {
      category: 'network',
      recoveryMode: 'retry_original',
      message: existingMessage || '网络或流连接异常中断，请检查网络状态后重试',
    };
  }
  if (emptyResultPattern.test(combined)) {
    return {
      category: 'empty_result',
      recoveryMode: 'retry_original',
      message: existingMessage || '引擎未返回有效内容即结束（确认零执行），请直接重试原消息',
    };
  }
  if (apiErrorPattern.test(combined) || existingCode === 50201 || existingCode === 50401) {
    return {
      category: 'api',
      recoveryMode: 'retry_original',
      message: defaultMessage,
    };
  }
  return {
    category: 'unknown',
    recoveryMode: 'retry_original',
    message: defaultMessage,
  };
}

/** 编排阶段/节点失败的结构化分类，用于界面精准提示与引导对应修复入口。 */
export type WorkflowFailureKind =
  | 'model_mismatch'
  | 'auth'
  | 'connection_missing'
  | 'protocol_incompatible'
  | 'route_changed'
  | 'budget_exhausted'
  | 'rate_limited'
  | 'insufficient_balance'
  | 'other';

export function classifyWorkflowFailure(error: unknown, detail?: string): WorkflowFailureKind {
  const combined = collectErrorText(error, detail);
  const name = error && typeof error === 'object' && 'name' in error ? String((error as { name?: unknown }).name ?? '') : '';
  const detailed = classifyDetailedErrorKind(error, detail);
  if (detailed === 'task_budget_exhausted' || detailed === 'ticket_request_limit' || detailed === 'ticket_count_limit') {
    return 'budget_exhausted';
  }
  if (detailed === 'insufficient_balance') {
    return 'insufficient_balance';
  }
  if (/连接不存在|连接已删除|供应商已删除|缺少.*连接/iu.test(combined)) {
    return 'connection_missing';
  }
  if (name === 'ModelRouteChangedError' || /已变更|连接版本|model_route_changed/iu.test(combined)) {
    return 'route_changed';
  }
  if (protocolIncompatiblePattern.test(combined)) {
    return 'protocol_incompatible';
  }
  const providerKind = classifyProviderError(error ?? detail);
  if (providerKind === 'model_mismatch' || modelMismatchPattern.test(combined)) {
    return 'model_mismatch';
  }
  if (providerKind === 'auth_failed' || /鉴权|认证失败|登录态|HTTP 401|HTTP 403|api key/iu.test(combined)) {
    return 'auth';
  }
  if (detailed === 'rate_limited') {
    return 'rate_limited';
  }
  return 'other';
}
