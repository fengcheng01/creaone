import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, apiError, classifyProviderError, providerFailure } from '../src/shared/errors.ts';

test('模型错误按 HTTP、超时、断流、网络与 SDK 类型返回固定文案', () => {
  const secret = 'Authorization: Bearer test-secret https://name:password@example.test/private';
  const cases = [
    [{ name: 'TimeoutError' }, '模型响应超时，请稍后重试'],
    ...['ETIMEDOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT']
      .map(code => [{ code }, '模型响应超时，请稍后重试']),
    ...[401, 403].map(statusCode => [{ statusCode }, `模型接口鉴权失败（HTTP ${statusCode}），请检查 API Key 或权限配置`]),
    [{ statusCode: 429 }, '模型接口触发限流或配额不足（HTTP 429），请稍后重试'],
    [{ statusCode: 413 }, '模型上下文超出上限（HTTP 413），请压缩会话或切换模型'],
    [{ statusCode: 400, message: "This model's maximum context length is 128000 tokens." }, '模型上下文超出上限（HTTP 400），请压缩会话或切换模型'],
    ...[400, 422].map(statusCode => [{ statusCode }, `模型接口拒绝了本次请求（HTTP ${statusCode}），可能是参数不兼容或上下文超限`]),
    [{ statusCode: 503 }, '模型服务暂时异常（HTTP 503），请稍后重试'],
    [{ statusCode: 404 }, '模型请求失败（HTTP 404）'],
    ...['UND_ERR_SOCKET', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE', 'ECONNABORTED']
      .map(code => [{ code }, '模型连接意外中断，请检查网络或稍后重试']),
    ...['terminated', 'other side closed', 'socket hang up', 'premature close']
      .map(message => [{ message }, '模型连接意外中断，请检查网络或稍后重试']),
    ...['ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET', 'EAI_AGAIN', 'EHOSTUNREACH']
      .map(code => [{ code }, '无法连接模型服务，请检查网络或供应商地址配置']),
    [new TypeError('fetch failed'), '无法连接模型服务，请检查网络或供应商地址配置'],
    [{ name: 'AI_InvalidToolInputError' }, '模型调用工具参数格式不符合要求，请重试或切换模型'],
    [{ name: 'AI_TypeValidationError' }, '模型调用工具参数格式不符合要求，请重试或切换模型'],
    [{ message: 'Invalid input for tool mcp_upsert' }, '模型调用工具参数格式不符合要求，请重试或切换模型'],
    [{ name: 'AI_NoSuchToolError' }, '模型尝试调用不可用工具，请重试'],
    [{ name: 'AI_NoOutputGeneratedError' }, '模型未生成有效输出，请稍后重试'],
    [{ name: 'AI_JSONParseError' }, '模型返回的数据格式解析失败，请稍后重试'],
    [{ name: 'AI_InvalidPromptError' }, '请求上下文格式不被当前模型接口接受，请尝试压缩会话或切换模型'],
    [{ name: 'AI_LoadAPIKeyError' }, '模型 API Key 缺失或配置无效，请检查模型设置'],
    [{ name: 'AI_UnsupportedFunctionalityError' }, '当前模型或接口不支持此功能，请切换兼容模型'],
    [{ name: 'AI_InvalidResponseDataError' }, '模型响应流异常中断或返回数据不完整，请稍后重试'],
    [{ name: 'AI_InvalidStreamPartError' }, '模型流式响应片段异常，请稍后重试'],
    [{ name: 'AI_MissingToolResultsError' }, '工具执行结果缺失导致对话上下文不完整，请重试'],
    [{ name: 'AI_MessageConversionError' }, '对话消息格式转换失败，请尝试压缩会话或新建会话'],
    [{ name: 'AI_ToolCallRepairError' }, '模型工具调用参数修复失败，请重试'],
    [{ name: 'AI_NoObjectGeneratedError' }, '模型未能生成符合要求的结构化结果，请稍后重试'],
    [{ name: 'AI_InvalidArgumentError' }, '模型请求参数无效，请检查模型配置后重试'],
    [{ message: 'Response stream ended without a finish reason.' }, '模型连接意外中断，请检查网络或稍后重试'],
    [{ name: 'AI_RetryError' }, '模型请求多次重试后仍失败，请稍后重试'],
    [{ statusCode: '503' }, '运行时或模型请求失败'],
  ];
  for (const [details, expected] of cases) {
    const error = Object.assign(new Error((details.message ?? '') + ' ' + secret), {
      name: details.name ?? 'Error', code: details.code, statusCode: details.statusCode,
      url: secret, requestBodyValues: { secret }, responseHeaders: { Authorization: secret },
    });
    const result = apiError(error);
    assert.equal(result.code, 50001);
    assert.equal(result.message, expected);
  }
  const local = new ApiError(40301, '用户拒绝了该操作');
  assert.equal(apiError(local), local);
});

test('模型错误递归解包 retry、cause、error 和 errors，限制深度且抵御循环引用', () => {
  const secret = 'C:\\private\\user\\api-key';
  const retry = { name: 'AI_RetryError', message: secret, lastError: new Error(secret) };
  const wrapped = { error: retry };
  retry.errors = [wrapped, { cause: { statusCode: 422, message: secret } }];
  assert.equal(apiError(wrapped).message, '模型接口拒绝了本次请求（HTTP 422），可能是参数不兼容或上下文超限');
  retry.lastError = new TypeError('fetch failed', { cause: { code: 'UND_ERR_SOCKET' } });
  retry.errors.pop();
  assert.equal(apiError(wrapped).message, '模型连接意外中断，请检查网络或稍后重试');
  retry.lastError = { error: { name: 'AI_JSONParseError', message: secret } };
  assert.equal(apiError(wrapped).message, '模型返回的数据格式解析失败，请稍后重试');
  retry.lastError = { cause: { code: 'ENOTFOUND', message: secret } };
  assert.equal(apiError(wrapped).message, '无法连接模型服务，请检查网络或供应商地址配置');
  retry.lastError = { cause: { code: 'UND_ERR_CONNECT_TIMEOUT', message: secret } };
  assert.equal(apiError(wrapped).message, '模型响应超时，请稍后重试');
  retry.lastError = new Error(secret);
  assert.equal(apiError(wrapped).message, '模型请求多次重试后仍失败，请稍后重试');
  assert.equal(apiError(Array.from({ length: 20 }).reduce(value => ({ cause: value }), {
    statusCode: 500, message: secret,
  })).message, '运行时或模型请求失败');
});

test('供应商与引擎错误按状态码、错误码和固定特征归入统一分类', () => {
  const cases = [
    [[{ statusCode: 401 }], 'auth_failed'],
    [[new Error('403 {"error":{"message":"Invalid API key provided","type":"invalid_request_error"}}')], 'auth_failed'],
    [[{ errors: ['API Error: 401 {"error":{"type":"authentication_error","message":"请检查密钥"}}'] }], 'auth_failed'],
    [[{ statusCode: 429, message: 'x' }], 'rate_limited'],
    [[{ name: 'AI_APICallError', statusCode: 400,
      responseBody: '{"error":{"message":"Your credit balance is too low to access the Anthropic API"}}' }], 'rate_limited'],
    [[{ errors: ['API Error: 429 {"error":{"type":"rate_limit_error","message":"Number of requests has exceeded your rate limit"}}'] }],
      'rate_limited'],
    [[{ statusCode: 400, message: "This model's maximum context length is 128000 tokens. However, you requested 150000 tokens" }],
      'context_overflow'],
    [[{ statusCode: 400, responseBody: '{"error":{"message":"prompt is too long: 250000 tokens > 200000 maximum"}}' }], 'context_overflow'],
    [[{ statusCode: 422, data: { error: { code: 'context_length_exceeded', message: 'input length and `max_tokens` exceed context limit' } } }],
      'context_overflow'],
    [[{ statusCode: 413 }], 'context_overflow'],
    [[{ statusCode: 400, message: "Invalid value for 'content[..]': image_url is not supported" }], 'unsupported_vision'],
    [[{ statusCode: 400, data: { error: { message: 'messages.1.content.0.type: input_image is not allowed for this model' } } }],
      'unsupported_vision'],
    [[Object.assign(new Error('Response stream ended without a finish reason.'), { name: 'AI_InvalidResponseDataError' })],
      'retryable_stream'],
    [[{ name: 'AI_RetryError', lastError: { cause: { code: 'UND_ERR_SOCKET' } } }], 'retryable_stream'],
    [['Error: socket hang up'], 'retryable_stream'],
    [[{ error: new Error('other side closed') }], 'retryable_stream'],
    [[{ statusCode: 500, message: 'Internal Server Error' }], undefined],
    [[new Error('something went wrong')], undefined],
    [[undefined], undefined],
  ];
  for (const [[error], expected] of cases) {
    assert.equal(classifyProviderError(error), expected, JSON.stringify(error));
  }
  // 多个特征同时出现时按鉴权、限流、上下文、图片、断流的顺序取第一个。
  assert.equal(classifyProviderError({ statusCode: 429, errors: ['socket hang up'] }), 'rate_limited');
  // 鉴权、限流等响应的正文不参与图片不兼容判断。
  assert.equal(classifyProviderError({ statusCode: 401, message: 'invalid api key: image input is not supported' }), 'auth_failed');
  assert.equal(classifyProviderError({ statusCode: 429, responseBody: '{"message":"image_url is not supported"}' }), 'rate_limited');
  // 响应正文里的断流描述不算断流，只有错误自身 message 或错误链中的纯文本才算。
  assert.equal(classifyProviderError({ statusCode: 400, responseBody: 'The connection was terminated' }), undefined);
  assert.equal(classifyProviderError({ cause: 'other side closed' }), 'retryable_stream');
  // 对象上的 terminated 不视为断流，与原主循环判断保持一致。
  assert.equal(classifyProviderError({ message: 'terminated' }), undefined);
  const cyclic = { message: 'cyclic' };
  cyclic.cause = cyclic;
  assert.equal(classifyProviderError(cyclic), undefined);
});

test('供应商或引擎失败按分类返回固定文案，无法归类时沿用兜底文案且不外泄原始错误', () => {
  assert.equal(providerFailure({ statusCode: 401 }, '兜底文案').message, '模型或引擎鉴权失败，请检查 API Key、登录态或权限配置');
  assert.equal(providerFailure({ errors: ['API Error: 429 too many requests'] }, '兜底文案').message,
    '模型或引擎触发限流或额度不足，请稍后重试并检查用量');
  assert.equal(providerFailure({ errors: ['prompt is too long'] }, '兜底文案').message,
    '请求内容超出模型上下文上限，请压缩会话、减少附件或切换模型');
  assert.equal(providerFailure(new Error('unknown failure'), '兜底文案').message, '兜底文案');
  const secret = 'sk-live-secret';
  const failure = providerFailure({ statusCode: 401, message: 'invalid api key ' + secret, responseBody: secret }, '兜底文案');
  assert.equal(failure.code, 50001);
  assert.equal(failure.message.includes(secret), false);
});
