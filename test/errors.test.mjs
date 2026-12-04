import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, apiError } from '../src/shared/errors.ts';

test('模型错误按 HTTP、超时、断流、网络与 SDK 类型返回固定文案', () => {
  const secret = 'Authorization: Bearer test-secret https://name:password@example.test/private';
  const cases = [
    [{ name: 'TimeoutError' }, '模型响应超时，请稍后重试'],
    ...['ETIMEDOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT']
      .map(code => [{ code }, '模型响应超时，请稍后重试']),
    ...[401, 403].map(statusCode => [{ statusCode }, `模型接口鉴权失败（HTTP ${statusCode}），请检查 API Key 或权限配置`]),
    [{ statusCode: 429 }, '模型接口触发限流或配额不足（HTTP 429），请稍后重试'],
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
