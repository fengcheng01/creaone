const statuses = {
  40001: 400, 40100: 401, 40301: 403, 40401: 404, 40901: 409, 40902: 409, 50001: 500, 50201: 502,
} as const;

export class ApiError extends Error {
  readonly code: keyof typeof statuses;

  constructor(code: keyof typeof statuses, message: string) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
  }

  get status(): number {
    return statuses[this.code];
  }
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

export function isUnsupportedImageInput(error: unknown): boolean {
  for (const { name, code, statusCode, message } of errorDetails(error)) {
    if (statusCode === 400 || statusCode === 415 || /unsupported|not supported|does not support/iu.test(name + ' ' + code + ' ' + message)) {
      return true;
    }
  }
  return false;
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
    if (statusCode === 400 || statusCode === 422) {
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
  return new ApiError(40902, 'stale_observation: 页面观察已过期，请先重新执行 browser_observe');
}
