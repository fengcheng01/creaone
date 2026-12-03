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

const timeoutCodes = new Set(['ETIMEDOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
const networkCodes = new Set(['ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET', 'EAI_AGAIN', 'EHOSTUNREACH']);

function errorObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? value as Record<string, unknown> : null;
}

function readStatusCode(error: unknown): number | undefined {
  const obj = errorObject(error);
  if (!obj) return undefined;
  if (typeof obj.statusCode === 'number' && Number.isInteger(obj.statusCode)) return obj.statusCode;
  const last = errorObject(obj.lastError);
  if (last && typeof last.statusCode === 'number' && Number.isInteger(last.statusCode)) return last.statusCode;
  return undefined;
}

function readErrorCode(error: unknown): string | undefined {
  const obj = errorObject(error);
  if (!obj) return undefined;
  if (typeof obj.code === 'string') return obj.code;
  const cause = errorObject(obj.cause);
  return cause && typeof cause.code === 'string' ? cause.code : undefined;
}

export function apiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  const obj = errorObject(error);
  const name = typeof obj?.name === 'string' ? obj.name : '';
  const message = typeof obj?.message === 'string' ? obj.message : '';
  const errCode = readErrorCode(error);
  if (name === 'TimeoutError' || (errCode && timeoutCodes.has(errCode))) {
    return new ApiError(50001, '模型响应超时，请稍后重试');
  }
  const statusCode = readStatusCode(error);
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
    if (statusCode >= 500 && statusCode <= 599) {
      return new ApiError(50001, `模型服务暂时异常（HTTP ${statusCode}），请稍后重试`);
    }
    if (statusCode >= 400 && statusCode < 500) {
      return new ApiError(50001, `模型请求失败（HTTP ${statusCode}）`);
    }
  }
  if ((errCode && networkCodes.has(errCode)) || (name === 'TypeError' && /fetch failed/iu.test(message))) {
    return new ApiError(50001, '无法连接模型服务，请检查网络或供应商地址配置');
  }
  return new ApiError(50001, '运行时或模型请求失败');
}

export function staleObservation() {
  return new ApiError(40902, 'stale_observation: 页面观察已过期，请先重新执行 browser_observe');
}
