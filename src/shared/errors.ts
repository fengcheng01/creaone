const statuses = {
  40001: 400, 40100: 401, 40301: 403, 40401: 404, 40901: 409, 50001: 500,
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

export function apiError(error: unknown): ApiError {
  return error instanceof ApiError ? error : new ApiError(50001, '运行时或模型请求失败');
}
