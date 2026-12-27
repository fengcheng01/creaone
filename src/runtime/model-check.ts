import { streamText, tool } from 'ai';
import type { LanguageModel, ModelMessage } from 'ai';
import { z } from 'zod';
import type {
  AgentModelProtocol, ApiType, HarnessId, ModelCheckClient, ModelCheckErrorKind, ModelCheckOutcome, ModelCheckPhaseResult,
  ModelCheckPhases, ModelCheckReport, ModelCheckTarget, ModelProvider,
} from '../shared/contract.ts';
import { classifyProviderError } from '../shared/errors.ts';

/**
 * 模型验真：只由用户在设置里点「测试」时触发，不在启动或刷新时自动运行。
 * 每次最多发送三次极短的真实请求（可能计费），内容只有一句固定提示和一个无副作用的工具定义；
 * 不发送项目内容，返回值只保留类别、固定文案与抹掉密钥后的回复预览。
 */
export const modelCheckToolName = 'creaone_ping';
export const modelCheckPrompt = '调用 creaone_ping 工具，参数为 {"ok":true}。收到工具结果后用一句话确认。';
const requestTimeoutMs = 30_000;
const previewLimit = 160;

/** 不提供 execute：SDK 只把模型给出的名称与参数交给下面校验，不会执行任何文件、命令或网络动作。 */
const pingTool = tool({
  description: 'CreaOne 连接测试专用无副作用工具，只返回确认信息。',
  inputSchema: z.object({ ok: z.boolean() }),
});

export interface ModelCheckFailure {
  kind: ModelCheckErrorKind;
  /** 完整的可读原因（固定文案或 HTTP 状态码，不含供应商原始报文）；省略时用类别文案。 */
  message?: string;
  /** 请求没有等到模型服务的响应（连接或超时失败）。 */
  beforeResponse?: true;
  /** 接口明确拒绝了工具调用参数。 */
  rejectsToolChoice?: true;
  /** 接口在输入校验阶段明确拒绝了图片/视觉输入（不携带任何原始响应报文）。 */
  rejectsVision?: true;
}

const failureMessages: Record<ModelCheckErrorKind, string> = {
  auth: '鉴权失败或无权访问，请检查密钥、权限与登录态',
  model_not_found: '模型不存在或当前密钥无权访问该模型，请核对模型 ID',
  rate_limited: '被限流或额度不足，请稍后重试并检查余额',
  protocol_incompatible: '接口与所选协议不兼容，请检查接口类型与地址',
  invalid_response: '返回内容不符合协议约定',
  timeout: '响应超时，请稍后重试或检查网络',
  network: '无法连接模型服务，请检查地址、网络与证书',
  server_error: '模型服务异常，请稍后重试',
  unknown: '测试未通过，原因无法归类',
};

export function modelCheckFailed(failure: ModelCheckFailure): ModelCheckPhaseResult {
  return {
    verdict: 'failed',
    error: {
      kind: failure.kind,
      message: failure.message ?? failureMessages[failure.kind],
    },
  };
}

export function modelCheckPassed(latencyMs: number): ModelCheckPhaseResult {
  return { verdict: 'passed', latencyMs: Math.max(0, latencyMs) };
}

export function emptyModelCheckPhases(): ModelCheckPhases {
  const skipped = (): ModelCheckPhaseResult => ({ verdict: 'skipped' });
  return { reachable: skipped(), streaming: skipped(), toolCalling: skipped() };
}

// 分类只看状态码与固定特征；供应商返回的原文只在这里参与匹配，不会进入返回值。
const authText = new RegExp([
  'invalid[_ ]api[_ ]?key', 'incorrect api key', 'authentication_error', 'authentication failed', 'unauthori[sz]ed',
  'invalid x-api-key', '(?:no|missing) api[_-]?key', 'api key not valid', 'api key expired', 'permission denied', 'forbidden',
  '密钥', '令牌', '鉴权', '未授权', '无权',
].join('|'), 'iu');
const rateLimitText = /rate[_ ]?limit|too many requests|quota|credit balance|billing|usage limit|overloaded|exhausted|限流|额度|余额|配额|过载/iu;
const modelMissingText = new RegExp([
  'model[_ ]?not[_ ]?found',
  '(?:the\\s+)?model[^\\n]{0,80}(?:not found|not exist|does not exist|unknown|decommissioned|not available|no access|does not have access|is invalid)',
  '(?:unknown|invalid|decommissioned)\\s+model',
  '模型(?:不存在|未知|已下线|已停用|无权)',
].join('|'), 'iu');
const toolRejectedText = /tool[_ ]?choice|function[_ ]call|tools?\b|函数调用|工具/iu;
const unsupportedText = /not support|unsupported|invalid|unknown|not allowed|不支持|无效|未知|不允许/iu;
const visionUnsupportedZhText = /(?:不支持|无法处理|不接受|禁用).{0,12}(?:图片|图像|视觉|多模态)|仅支持文本/iu;
const interruptedText = /other side closed|socket hang up|premature close|terminated/iu;

/** HTTP 状态码加（可能存在的）响应正文，归入稳定类别。 */
export function httpFailure(status: number, body: string): Omit<ModelCheckFailure, 'beforeResponse'> {
  const text = body.slice(0, 8192);
  const withStatus = (kind: ModelCheckErrorKind, prefix = `模型服务返回 HTTP ${status}`) =>
    ({ kind, message: `${prefix}：${failureMessages[kind]}` });
  if (status === 401 || status === 403) return withStatus('auth');
  if (status === 402 || status === 429 || status === 529) return withStatus('rate_limited');
  if (status === 408 || status === 504) return withStatus('timeout');
  if (status >= 300 && status < 400) return withStatus('protocol_incompatible', '接口要求重定向');
  const rejected = (status >= 400 && status < 500 && status !== 413) || status === 501;
  if (rejected) {
    if ((status === 400 || status === 404 || status === 422) && modelMissingText.test(text)) return withStatus('model_not_found');
    if (authText.test(text)) return withStatus('auth');
    if (rateLimitText.test(text)) return withStatus('rate_limited');
    // 在脱敏丢弃响应正文前保留明确的图片输入不支持分类标记，避免共享连接误判为响应异常。
    const isInputStatus = status === 400 || status === 415 || status === 422;
    const rejectsVision = isInputStatus && (
      classifyProviderError({ statusCode: status, responseBody: text }) === 'unsupported_vision'
      || visionUnsupportedZhText.test(text)
    );
    if (rejectsVision) {
      return {
        ...withStatus('protocol_incompatible', `模型服务返回 HTTP ${status}（不支持图片输入）`),
        rejectsVision: true as const,
      };
    }
    const rejectsToolChoice = toolRejectedText.test(text) && unsupportedText.test(text);
    return {
      ...withStatus('protocol_incompatible', rejectsToolChoice ? `模型服务返回 HTTP ${status}（未接受工具调用参数）` : undefined),
      ...(rejectsToolChoice ? { rejectsToolChoice: true as const } : {}),
    };
  }
  if (status >= 500) return withStatus('server_error');
  return withStatus('unknown');
}

/** 2xx 流里出现的错误事件：接口已应答，只能按事件文本归类。 */
export function streamEventFailure(text: string): ModelCheckFailure {
  if (authText.test(text)) return { kind: 'auth' };
  if (rateLimitText.test(text)) return { kind: 'rate_limited' };
  if (modelMissingText.test(text)) return { kind: 'model_not_found' };
  return { kind: 'invalid_response', message: '流中返回了错误事件' };
}

const timeoutNames = new Set(['TimeoutError', 'AbortError']);
const timeoutCodes = new Set(['ETIMEDOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT']);
const networkCodes = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'EHOSTUNREACH', 'ECONNABORTED', 'EPIPE', 'UND_ERR_SOCKET',
  'ERR_STREAM_PREMATURE_CLOSE',
]);
const responseShapeErrors = new Set([
  'AI_InvalidResponseDataError', 'AI_JSONParseError', 'AI_InvalidStreamPartError', 'AI_TypeValidationError', 'AI_ParseError',
]);

interface ErrorFacts { names: string[]; codes: string[]; texts: string[]; status?: number; responded: boolean }

/** 沿 cause 链取出状态码、错误码与可读文本，只用于分类。 */
function errorFacts(error: unknown): ErrorFacts {
  const facts: ErrorFacts = { names: [], codes: [], texts: [], responded: false };
  const seen = new Set<unknown>();
  for (let node: unknown = error, depth = 0; node !== undefined && node !== null && depth < 8; depth++) {
    if (typeof node === 'string') {
      facts.texts.push(node);
      break;
    }
    if (typeof node !== 'object' || seen.has(node)) break;
    seen.add(node);
    const record = node as Record<string, unknown>;
    const status = record.statusCode;
    if (typeof status === 'number') {
      if (status >= 300) facts.status ??= status;
      else if (status >= 200) facts.responded = true;
    }
    for (const field of ['name', 'code']) {
      const value = record[field];
      if (typeof value === 'string') (field === 'name' ? facts.names : facts.codes).push(value);
    }
    for (const field of ['message', 'responseBody', 'result']) {
      const value = record[field];
      if (typeof value === 'string') facts.texts.push(value);
    }
    if (record.data && typeof record.data === 'object') {
      try {
        facts.texts.push(JSON.stringify(record.data));
      } catch { /* 不可序列化的错误载荷不参与分类。 */ }
    }
    node = record.cause ?? record.error ?? record.lastError;
  }
  return facts;
}

function timedOut({ names, codes }: ErrorFacts) {
  return names.some(name => timeoutNames.has(name)) || codes.some(code => timeoutCodes.has(code));
}

/** 直接发请求时连接阶段的失败：fetch 只区分超时与其他连接问题。调用方主动中止时原样抛出。 */
export function transportFailure(error: unknown, signal: AbortSignal): ModelCheckFailure {
  if (signal.aborted) throw signal.reason;
  return { kind: timedOut(errorFacts(error)) ? 'timeout' : 'network', beforeResponse: true };
}

function sdkFailure(error: unknown, sawContent: boolean): ModelCheckFailure {
  const facts = errorFacts(error);
  if (facts.status !== undefined) return { ...httpFailure(facts.status, facts.texts.join('\n')) };
  const joined = facts.texts.join('\n');
  if (timedOut(facts)) return { kind: 'timeout', ...(facts.responded ? {} : { beforeResponse: true as const }) };
  const offline = facts.codes.some(code => networkCodes.has(code)) ||
    (facts.names.includes('AI_APICallError') && /^Cannot connect to API/u.test(joined)) ||
    (facts.names.includes('TypeError') && /fetch failed|certificate|cert_|ssl|tls/iu.test(joined));
  // 已经读到过内容，说明连接是通的：之后的断开属于响应不完整，而不是连不上。
  if (offline && !sawContent) return { kind: 'network', ...(facts.responded ? {} : { beforeResponse: true as const }) };
  // 已收到响应但流没有正常结束或无法解析：响应本身不合规，而不是连不上。
  if (sawContent || facts.responded || interruptedText.test(joined) || facts.names.some(name => responseShapeErrors.has(name))) {
    const message = sawContent ? '流式响应中途断开，没有正常结束'
      : /finish reason/iu.test(joined) ? '流式响应没有正常结束' : undefined;
    return { kind: 'invalid_response', ...(message ? { message } : {}) };
  }
  return { kind: 'unknown' };
}

export interface ModelCheckAttempt {
  failure: ModelCheckFailure;
  firstByteAt: number;
  sawContent: boolean;
}

/** 没等到响应记在「连接可达」，之后的失败记在发生它的阶段；后面的阶段保持 skipped。 */
export function failModelCheckPhase(phases: ModelCheckPhases, phase: 'streaming' | 'toolCalling', attempt: ModelCheckAttempt, startedAt: number) {
  if (attempt.failure.beforeResponse && !attempt.sawContent) {
    phases.reachable = modelCheckFailed(attempt.failure);
    return;
  }
  if (phases.reachable.verdict === 'skipped') {
    phases.reachable = modelCheckPassed((attempt.firstByteAt || Date.now()) - startedAt);
  }
  // 应答已经收到却什么内容都没读到：按「200 但没有有效流」说明，比底层的结束帧缺失更准确。
  const { kind, message } = attempt.failure;
  const generic = message === undefined || message === '流式响应没有正常结束';
  phases[phase] = modelCheckFailed(phase === 'streaming' && !attempt.sawContent && generic &&
    (kind === 'invalid_response' || kind === 'unknown')
    ? { kind, message: '返回了 HTTP 200，但流里没有有效内容' } : attempt.failure);
}

export function pingArgsValid(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  return (input as Record<string, unknown>).ok === true;
}

interface StreamResult {
  startedAt: number;
  endedAt: number;
  firstByteAt: number;
  sawContent: boolean;
  text: string;
  finished: boolean;
  toolCall?: { id: string; toolName: string; input: unknown };
  failure: ModelCheckFailure | undefined;
}

type PingToolChoice = 'auto' | { type: 'tool'; toolName: typeof modelCheckToolName };

async function streamModel(model: LanguageModel, messages: ModelMessage[], toolChoice: PingToolChoice, signal: AbortSignal,
  timeoutMs: number): Promise<StreamResult> {
  const now = Date.now();
  const result: StreamResult = {
    startedAt: now, endedAt: now, firstByteAt: 0, sawContent: false, finished: false, text: '', failure: undefined,
  };
  const stream = streamText({
    model, messages, tools: { [modelCheckToolName]: pingTool }, toolChoice, maxOutputTokens: 512, maxRetries: 0,
    abortSignal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    onError: () => { /* 原始供应商错误可能回显密钥，统一按类别返回。 */ },
  });
  try {
    for await (const part of stream.fullStream) {
      if (part.type !== 'start') result.firstByteAt ||= Date.now();
      switch (part.type) {
        case 'error': result.failure = sdkFailure(part.error, result.sawContent); break;
        case 'abort': result.failure = { kind: 'timeout', ...(result.sawContent ? {} : { beforeResponse: true as const }) }; break;
        case 'text-delta': result.text += part.text; result.sawContent = true; break;
        case 'reasoning-delta': case 'tool-input-start': case 'tool-input-delta': result.sawContent = true; break;
        case 'tool-call':
          result.sawContent = true;
          result.toolCall ??= { id: part.toolCallId, toolName: part.toolName, input: part.input };
          break;
        case 'finish': result.finished = true; break;
      }
      if (result.failure) break;
    }
  } catch (error) {
    signal.throwIfAborted();
    result.failure = sdkFailure(error, result.sawContent);
  }
  result.endedAt = Date.now();
  return result;
}

/** 内置引擎使用的链路：与正式对话相同的 SDK 与流式接口，依次验证可达、流式与工具调用。 */
export async function checkSdkModel(model: LanguageModel, signal: AbortSignal, timeoutMs = requestTimeoutMs): Promise<ModelCheckOutcome> {
  signal.throwIfAborted();
  const started = Date.now();
  const phases = emptyModelCheckPhases();
  const done = (reply: string): ModelCheckOutcome => {
    const preview = reply.trim().slice(0, previewLimit);
    return { phases, latencyMs: Date.now() - started, ...(preview ? { replyPreview: preview } : {}) };
  };
  const user = { role: 'user' as const, content: modelCheckPrompt };

  // 第一次请求：强制模型调用测试工具，验证流式响应与工具调用。
  let first = await streamModel(model, [user], { type: 'tool', toolName: modelCheckToolName }, signal, timeoutMs);
  let forced = true;
  if (first.failure?.rejectsToolChoice) {
    // 接口不接受强制工具调用参数：改由提示词要求调用工具再试一次，同样不执行工具。
    forced = false;
    first = await streamModel(model, [user], 'auto', signal, timeoutMs);
  }
  const reached = () => {
    if (phases.reachable.verdict === 'skipped') phases.reachable = modelCheckPassed(first.firstByteAt - started);
  };
  if (first.failure) {
    failModelCheckPhase(phases, 'streaming', { failure: first.failure, firstByteAt: first.firstByteAt, sawContent: first.sawContent }, started);
    return done(first.text);
  }
  reached();
  if (!first.sawContent) {
    phases.streaming = modelCheckFailed({ kind: 'invalid_response', message: '返回了 HTTP 200，但流里没有有效内容' });
    return done('');
  }
  if (!first.finished) {
    phases.streaming = modelCheckFailed({ kind: 'invalid_response', message: '流式响应中途断开，没有正常结束' });
    return done(first.text);
  }
  phases.streaming = modelCheckPassed(first.endedAt - started);

  const call = first.toolCall;
  const rejectTool = (failure: ModelCheckFailure): ModelCheckOutcome => {
    phases.toolCalling = modelCheckFailed(failure);
    return done(first.text);
  };
  if (!call) {
    return rejectTool(forced
      ? { kind: 'protocol_incompatible', message: '接口没有执行强制工具调用，只返回了文本' }
      : { kind: 'invalid_response', message: '模型没有调用工具，只返回了文本' });
  }
  if (call.toolName !== modelCheckToolName) return rejectTool({ kind: 'invalid_response', message: '模型调用了约定之外的工具' });
  if (!pingArgsValid(call.input)) return rejectTool({ kind: 'invalid_response', message: '工具调用参数不符合约定' });

  // 第二次请求：把工具结果回传，确认对话能在工具调用之后正常继续。
  const toolCallId = call.id || modelCheckToolName;
  const second = await streamModel(model, [user,
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId, toolName: modelCheckToolName, input: { ok: true } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId, toolName: modelCheckToolName, output: { type: 'json', value: { ok: true } } }] },
  ], 'auto', signal, timeoutMs);
  if (second.failure) {
    failModelCheckPhase(phases, 'toolCalling', { failure: second.failure, firstByteAt: second.firstByteAt, sawContent: second.sawContent },
      second.startedAt);
    return done(first.text + second.text);
  }
  if (!second.finished) {
    phases.toolCalling = modelCheckFailed({ kind: 'invalid_response', message: '工具结果回传后流式响应没有正常结束' });
    return done(first.text + second.text);
  }
  if (!second.text.trim()) {
    phases.toolCalling = modelCheckFailed({ kind: 'invalid_response', message: '工具结果回传后没有返回可用的文本回复' });
    return done(first.text);
  }
  phases.toolCalling = modelCheckPassed(second.endedAt - second.startedAt);
  return done(first.text + second.text);
}

export function maskModelCheckSecret(outcome: ModelCheckOutcome, secret?: string): ModelCheckOutcome {
  if (!secret || !outcome.replyPreview?.includes(secret)) return outcome;
  return { ...outcome, replyPreview: outcome.replyPreview.replaceAll(secret, '••••••••') };
}

export function modelCheckReport(outcome: ModelCheckOutcome, target: ModelCheckTarget, clients: ModelCheckClient[]): ModelCheckReport {
  return { ...outcome, target, clients, checkedAt: new Date().toISOString() };
}

/** 去掉查询串、片段与凭证的接口地址；解析不了的地址如实标注。 */
export function endpointLabel(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.origin === 'null' ? '(无法识别的地址)' : parsed.origin + parsed.pathname.replace(/\/+$/u, '');
  } catch {
    return '(无效地址)';
  }
}

/** 内置引擎实际发请求所用的协议。 */
export function providerWireProtocol(apiType: ApiType): AgentModelProtocol {
  return apiType === 'anthropic' ? 'anthropic-messages' : 'openai-chat-completions';
}

/** 供应商在当前版本里经本机转发器供哪些外部 Agent 使用；与自动派生的模型连接一致。 */
export function sharedHarnessesForProvider(provider: Pick<ModelProvider, 'id' | 'apiType' | 'baseUrl'>): HarnessId[] {
  if (provider.apiType === 'openai') {
    return ['claude-code', 'codex', 'pi', 'mimo-code', 'opencode', 'omp', 'deepseek-harness'];
  }
  if (provider.apiType === 'openai-compatible') {
    return ['claude-code', 'pi', 'mimo-code', 'opencode', 'omp', 'deepseek-harness'];
  }
  return ['claude-code', 'pi'];
}

/** 上游链路通过不代表客户端已通过：可供使用的标为未验证，其余如实标为不经这条链路。 */
export function modelCheckClients(available: readonly HarnessId[]): ModelCheckClient[] {
  return (['claude-code', 'codex', 'pi', 'mimo-code', 'opencode', 'omp', 'deepseek-harness'] as const).map(harness => ({
    harness, status: available.includes(harness) ? 'unverified' as const : 'unavailable' as const,
  }));
}
