import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { ORCHESTRATOR_MCP_NAME } from '../orchestrator-mcp.ts';
import { nonNegativeInt } from '../usage-normalize.ts';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPortablePathSegment, workspacePath } from '../../platform/paths.ts';
import { cliCandidateEntriesAsync, removePathWhenReleased, spawnCliProcess } from '../../platform/process.ts';
import type { ExplicitReasoningLevel, HarnessModelOption, ReasoningLevel, UpdateHarnessConfigInput } from '../../shared/contract.ts';
import { EXPLICIT_REASONING_LEVELS, normalizeExplicitReasoningLevels } from '../../shared/reasoning-capabilities.ts';
import { ApiError, providerFailure } from '../../shared/errors.ts';
import { nativeConfigRevision, nativeConfigRevisionAsync } from './native-config.ts';
import { stopCli } from './jsonrpc-stdio.ts';
import { modelOptions, probeCli } from './registry.ts';
import { ompForeignPiEntryMessage, ompMessages, ompVersionFromOutput } from './omp-acp.ts';
import { externalCapabilities, object, string, turnPrompt } from './types.ts';
import type {
  HarnessAdapter, HarnessSteer, HarnessSteerOutcome, HarnessSteerReceipt, HarnessTurnCallbacks, HarnessTurnRequest,
} from './types.ts';
import { isSideEffectToolName } from './turn-outcome.ts';

export const PI_RPC_ARGS = ['--mode', 'rpc', '--offline', '--no-approve', '--no-extensions', '--no-mcp',
  '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files'];
const ready = 'creaone-pi-approval-ready';
const reads = ['read', 'ls', 'find', 'grep'];
const writes = ['edit', 'write'];
const tools = [...reads, ...writes, 'bash'];

// Pi 的 tool_execution_start 只是通知。必须在 tool_call 中等待宿主审批，并在发送提示前确认扩展已加载。
const mcpReady = 'creaone-pi-mcp-ready';
// 只交给受控扩展脱敏的清单。扩展经 RPC 请求宿主执行，令牌与连接始终留在宿主。
function approvalExtension(shared: Pick<Tool, 'name' | 'description' | 'inputSchema'>[]) {
  return `
export default function (pi) {
  const shared = JSON.parse(${JSON.stringify(JSON.stringify(shared))});
  const registered = new Set();
  if (typeof pi.registerTool === 'function') {
    for (const tool of shared) {
      pi.registerTool({
        name: tool.name, label: tool.name, description: tool.description || tool.name, parameters: tool.inputSchema,
        async execute(_id, input, _signal, _update, ctx) {
          const raw = await ctx.ui.input('creaone-mcp', JSON.stringify({ name: tool.name, input }));
          if (!raw) throw new Error('MCP 调用未完成');
          const result = JSON.parse(raw);
          if (result.isError) throw new Error(result.content[0]?.text || 'MCP 调用失败');
          return { content: result.content, details: result.structuredContent };
        },
      });
      registered.add(tool.name);
    }
  }
  pi.on('session_start', (_event, ctx) => {
    ctx.ui.notify('${ready}', 'info');
    if (shared.length && shared.every(t => registered.has(t.name) && pi.getActiveTools?.().includes(t.name))) {
      ctx.ui.notify('${mcpReady}', 'info');
    }
  });
  pi.on('tool_call', async (event, ctx) => {
    try {
      const { toolName, toolCallId, input } = event;
      if (registered.has(toolName)) return;
      const detail = JSON.stringify({ toolName, toolCallId, path: input.path, command: input.command });
      if (await ctx.ui.confirm('creaone-tool', detail)) return;
    } catch {}
    return { block: true, reason: '操作未获批准' };
  });
}`;
}

type Frame = Record<string, unknown>;
type Send = (frame: Frame) => void;

async function rpc(executable: string, cwd: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal,
  handle: (event: Frame, send: Send) => Promise<boolean>, softFail?: (id: unknown) => boolean) {
  signal.throwIfAborted();
  const child = spawnCliProcess(executable, [...PI_RPC_ARGS, ...args], { cwd, env });
  const failed = () => new ApiError(50001, 'Pi RPC 已中断，请检查 Pi 版本、配置和会话后重试');
  const fail = () => child.stdout.destroy(failed());
  let timer = setTimeout(fail, 20_000);
  let promptAccepted = false;
  const resetIdleTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(fail, 15 * 60_000);
  };
  const abort = () => child.stdout.destroy(signal.reason);
  const send: Send = frame => {
    signal.throwIfAborted();
    child.stdin.write(JSON.stringify(frame) + '\n');
  };
  child.once('error', fail);
  child.stdin.on('error', fail);
  child.stderr.resume();
  signal.addEventListener('abort', abort, { once: true });
  try {
    send({ type: 'get_state', id: 'state' });
    // Pi 只以 LF 分帧，JSON 字符串内允许出现 U+2028 / U+2029。
    let buffer = '';
    for await (const chunk of child.stdout.setEncoding('utf8')) {
      buffer += chunk;
      let offset = 0;
      for (;;) {
        const end = buffer.indexOf('\n', offset);
        if (end < 0) break;
        const line = buffer.slice(offset, end).trim();
        offset = end + 1;
        if (!line) continue;
        let event: Frame;
        try { event = object(JSON.parse(line)); } catch { throw failed(); }
        // 失败的辅助请求（如引导）交给处理器了结，不中断正在执行的主轮。
        if (event.type === 'response' && event.success !== true && !softFail?.(event.id)) {
          throw providerFailure(event.error, 'Pi 拒绝了请求，请检查登录状态与所选模型');
        }
        if (event.type === 'response' && event.id === 'prompt') {
          promptAccepted = true;
          resetIdleTimer();
        } else if (promptAccepted) {
          resetIdleTimer();
        }
        if (await handle(event, send)) return;
      }
      buffer = buffer.slice(offset);
      if (buffer.length > 32 * 1024 * 1024) throw failed();
    }
    throw failed();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    await stopCli(child);
  }
}

function modelKey(model: Frame) {
  return model.provider && model.id ? string(model.provider) + '/' + string(model.id) : '';
}

/** Pi 的消息正文可能是字符串或内容块数组；引导送达时以一条用户消息事件出现。 */
function messageText(message: Frame) {
  const content = message.content;
  if (typeof content === 'string') return content;
  return (Array.isArray(content) ? content : [])
    .map(block => object(block).type === 'text' ? string(block.text) : '').join('');
}

type PendingSteer = {
  content: string;
  /** 被输入处理器消费的引导不会再出现用户消息事件，无法按送达确认。 */
  consumed: boolean;
  settled: PromiseWithResolvers<HarnessSteerOutcome>;
  reply?: { resolve: (receipt: HarnessSteerReceipt) => void; reject: (error: unknown) => void };
};

function toolMeta(name: string) {
  if (name === 'bash') return { toolName: 'run_shell', riskLevel: 'L3' as const };
  return { toolName: name, riskLevel: reads.includes(name) ? 'L1' as const : 'L2' as const };
}

async function approve(event: Frame, request: HarnessTurnRequest, callbacks: HarnessTurnCallbacks) {
  if (event.method !== 'confirm' || event.title !== 'creaone-tool') return false;
  try {
    const tool = object(JSON.parse(string(event.message)));
    const name = string(tool.toolName);
    const callId = string(tool.toolCallId);
    if (!callId || !tools.includes(name) || (request.worker?.mode === 'read_only' && !reads.includes(name))) return false;
    const shell = name === 'bash';
    let path = string(tool.path);
    if (!shell) {
      if (!path && ['ls', 'find', 'grep'].includes(name)) path = '.';
      // 与 Pi 的路径展开一致，避免审批和实际执行指向不同文件。
      path = path.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/gu, ' ').replace(/^@/u, '')
        .replace(/^~(?=\/|$)/u, () => homedir());
      if (!path || /[\r\n\0]/u.test(path)) return false;
    }
    const commandOrPath = shell ? string(tool.command) : path;
    if (!commandOrPath) return false;
    return await callbacks.approve({
      callId, ...toolMeta(name), commandOrPath, allowSession: true, outsideWorkspace: false,
      ...(writes.includes(name) ? { writePaths: [path] } : {}),
    }, request.signal);
  } catch {
    return false;
  }
}

function piSupportedReasoningLevels(model: Frame): ExplicitReasoningLevel[] | undefined {
  if (model.reasoning !== true) return undefined;
  const map = object(model.thinkingLevelMap);
  if (Object.keys(map).length > 0) {
    const supported = EXPLICIT_REASONING_LEVELS.filter(level => map[level] !== null && map[level] !== undefined);
    return supported.length ? supported : undefined;
  }
  return [...EXPLICIT_REASONING_LEVELS];
}

function sharedConfig(
  directory: string,
  route: NonNullable<HarnessTurnRequest['modelRoute']>,
  reasoning?: ReasoningLevel,
) {
  if (route.protocol !== 'anthropic-messages') throw new ApiError(40001, 'Pi 需要 Anthropic Messages 模型连接');
  const env: NodeJS.ProcessEnv = { CREAONE_PI_TOKEN: route.token };
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(?:PATH|PATHEXT|HOME|USERPROFILE|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|LANG|LC_\w+|APPDATA|LOCALAPPDATA|SHELL)$/iu.test(key)) {
      env[key] = value;
    }
  }
  const explicitReasoning = Boolean(reasoning && reasoning !== 'auto');
  const model = {
    id: route.modelId,
    name: route.modelId,
    // 仅在显式选择思考等级时开启 reasoning：避免 auto 模式下 Pi 自行下发默认 budget_tokens 覆盖。
    ...(explicitReasoning ? { reasoning: true } : {}),
    ...(typeof route.contextWindow === 'number' && Number.isSafeInteger(route.contextWindow) && route.contextWindow > 0
      ? { contextWindow: route.contextWindow } : {}),
    ...(typeof route.maxOutputTokens === 'number' && Number.isSafeInteger(route.maxOutputTokens) && route.maxOutputTokens > 0
      ? { maxTokens: route.maxOutputTokens } : {}),
  };
  writeFileSync(join(directory, 'models.json'), JSON.stringify({
    providers: { creaone: { baseUrl: route.baseUrl, api: route.protocol, apiKey: '$CREAONE_PI_TOKEN',
      models: [model] } },
  }), { mode: 0o600 });
  return env;
}

function piModelFailure(
  error: unknown,
  fallback: string,
  model: string | undefined,
  route: HarnessTurnRequest['modelRoute'],
) {
  const failure = providerFailure(error, fallback);
  const target = route ? `CreaOne 模型「${route.modelId}」` : `原生模型「${model || '当前模型'}」`;
  const recovery = !route && failure.message.includes('鉴权')
    ? '。请检查该模型在 Pi 中的 API Key，或在「设置 → Agent 引擎」将 Pi Agent 的模型来源改为 CreaOne 模型'
    : '';
  return new ApiError(failure.code, `Pi Agent 使用${target}失败：${failure.message}${recovery}`);
}

export class PiAdapter implements HarnessAdapter {
  readonly id = 'pi';
  readonly name = 'Pi Agent';
  readonly resumeFallbackHandoff = true;
  readonly capabilities = { ...externalCapabilities, supportsSteering: true };
  private readonly home: string;

  constructor(home: string) {
    this.home = home;
  }

  nativeConfigRevision() {
    return nativeConfigRevision(this.id);
  }

  nativeConfigRevisionAsync(_config: UpdateHarnessConfigInput, timeoutMs?: number) {
    return nativeConfigRevisionAsync(this.id, process.env, timeoutMs);
  }

  async probe(config: UpdateHarnessConfigInput, signal: AbortSignal) {
    // Pi 只按实际 CLI 身份判断：--version 输出 omp/<版本> 的入口是 Oh My Pi，不启动 Pi RPC。
    // 没有手动路径时继续在其余候选里找官方 Pi；手动路径选错则如实报告，不静默换路径。
    let foreignVersion: string | null = null;
    const info = await probeCli(this, 'pi', config, false, signal, {
      foreign: raw => {
        const version = ompVersionFromOutput(raw);
        if (!version) return undefined;
        foreignVersion ??= version;
        return ompMessages.piEntryIsOmp;
      },
      moreCandidates: () => cliCandidateEntriesAsync('pi'),
      foreignOnly: () => ompForeignPiEntryMessage(foreignVersion ?? '未知版本'),
    });
    if (!info.available || !info.executablePath) return info;
    const models: HarnessModelOption[] = [];
    const probeDir = mkdtempSync(join(tmpdir(), 'creaone-pi-probe-'));
    const extension = join(probeDir, 'probe.mjs');
    let canInjectMcp = false;
    let current = '';
    try {
      writeFileSync(extension, approvalExtension([{ name: 'mcp__probe', inputSchema: { type: 'object', properties: {} } }]), { mode: 0o600 });
      await rpc(info.executablePath, homedir(), ['--no-session', '--tools', 'mcp__probe', '--extension', extension],
        process.env, signal, async (event, send) => {
        if (event.type === 'extension_ui_request' && event.method === 'notify' && event.message === mcpReady) canInjectMcp = true;
        if (event.type !== 'response') return false;
        const data = object(event.data);
        if (event.id === 'state') {
          current = modelKey(object(data.model));
          send({ type: 'get_available_models', id: 'models' });
        }
        if (event.id !== 'models') return false;
        for (const raw of Array.isArray(data.models) ? data.models : []) {
          const model = object(raw);
          const id = modelKey(model);
          const supportedReasoningLevels = normalizeExplicitReasoningLevels(piSupportedReasoningLevels(model));
          if (id) {
            models.push({
              id, label: id,
              ...(typeof model.contextWindow === 'number' ? { contextWindow: model.contextWindow } : {}),
              ...(supportedReasoningLevels.length ? { supportedReasoningLevels } : {}),
            });
          }
        }
        return true;
      });
    } catch {
      signal.throwIfAborted();
      return { ...info, available: false, reason: '无法连接 Pi RPC，请检查 CLI 路径并更新 Pi' };
    } finally {
      await removePathWhenReleased(probeDir);
    }
    const defaultModel = config.defaultModel || models.find(model => model.id === current)?.id || models[0]?.id || '';
    return { ...info, capabilities: { ...info.capabilities, canInjectMcp, supportsOfficeAndBrowser: canInjectMcp }, defaultModel, authenticated: models.length > 0, models: modelOptions(models, defaultModel),
      reason: models.length ? null : '请在 Pi 中登录或选择 CreaOne 共享模型' };
  }

  async run(request: HarnessTurnRequest, callbacks: HarnessTurnCallbacks) {
    if (!request.executablePath) throw new ApiError(40001, '未找到 Pi，请先安装或配置可执行文件');
    const directory = mkdtempSync(join(tmpdir(), 'creaone-pi-'));
    // Pi 的 steer 只是把消息排进它的队列，回执 queued / handled 都不代表送达；引导进入上下文时
    // Pi 会补发一条用户消息事件，看到它才算送达。每轮都是一个新进程，停止时整棵进程树被结束，
    // 本轮结束时仍在队列里的引导不会被续接：正常收尾按未送达了结，中途断开则无法确认。
    const steers = new Map<string, PendingSteer>();
    let steerSender: Send | undefined;
    const finishSteers = (outcome: HarnessSteerOutcome) => {
      for (const pending of steers.values()) {
        if (pending.reply) {
          // 已写入 Pi 的输入通道却没有等到回执：Pi 可能已经读到并处理了这条引导，不能按拒绝处理。
          // 按结果未知返回，原文交由用户核对，不自动重发。
          pending.settled.resolve('uncertain');
          pending.reply.resolve({ receipt: 'unknown', settled: pending.settled.promise });
        } else {
          pending.settled.resolve(pending.consumed ? 'uncertain' : outcome);
        }
      }
      steers.clear();
    };
    let steerSequence = 0;
    const steer: HarnessSteer = content => new Promise((resolve, reject) => {
      if (!steerSender) return void reject(new ApiError(40901, 'Pi 本轮已结束，无法继续接收引导'));
      const id = 'steer-' + (++steerSequence);
      steers.set(id, { content, consumed: false, settled: Promise.withResolvers<HarnessSteerOutcome>(), reply: { resolve, reject } });
      try {
        steerSender({ type: 'steer', id, message: content });
      } catch (error) {
        steers.delete(id);
        reject(error);
      }
    });
    let client: Client | undefined;
    try {
      const server = !request.worker && !request.depth && request.mcpServers?.[ORCHESTRATOR_MCP_NAME];
      let shared: Tool[] = [];
      if (server) {
        client = new Client({ name: 'CreaOne-Pi', version: '1' });
        const options = { signal: request.signal, timeout: 20_000 };
        await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
          requestInit: { headers: server.headers },
        }), options);
        shared = (await client.listTools(undefined, options)).tools;
      }
      const names = new Set(shared.map(tool => tool.name));
      if (!names.has('load_skill')) request.hostSkillGuidance = undefined;
      const extension = join(directory, 'approval.mjs');
      writeFileSync(extension, approvalExtension(shared), { mode: 0o600 });
      const allowed = request.worker?.mode === 'read_only' ? reads : [...tools, ...names];
      const args = ['--extension', extension, '--tools', allowed.join(',')];
      const route = request.modelRoute;
      const env = route ? sharedConfig(directory, route, request.reasoning) : process.env;
      if (route) args.push('--agent-dir', directory);
      if (request.reasoning && request.reasoning !== 'auto') args.push('--thinking', request.reasoning);
      let resume = request.externalSessionId;
      let prompt = turnPrompt(request);
      if (request.worker || request.depth) {
        args.push('--no-session');
        resume = undefined;
      } else {
        if (!isPortablePathSegment(request.sessionId)) throw new ApiError(40001, '无效的 Pi 会话标识');
        const sessions = workspacePath(this.home, join('pi-sessions', request.sessionId), true);
        mkdirSync(sessions, { recursive: true, mode: 0o700 });
        args.push('--session-dir', sessions);
        if (resume) {
          const file = readdirSync(sessions).find(name => name.endsWith('_' + resume + '.jsonl'));
          if (file) args.push('--session', workspacePath(sessions, file));
          else {
            if (request.fallbackRequiresHandoff && !request.resumeFallbackPrefix) {
              throw new ApiError(40901, 'Pi 会话文件已丢失，当前模型无法容纳交接上下文');
            }
            callbacks.resumeFallback?.();
            prompt = turnPrompt({ ...request, handoffPrefix: request.resumeFallbackPrefix ?? request.handoffPrefix });
            resume = undefined;
          }
        }
      }
      const model = route ? 'creaone/' + route.modelId : request.modelId;
      let approvedBridge = false;
      let sharedReady = !shared.length;
      let sessionId = '';
      let accepted = false;
      let settled = false;
      let failure: ApiError | undefined;
      let inputTokens = 0, outputTokens = 0, cachedInputTokens = 0, cacheCreationInputTokens = 0;
      let anyCacheReported = false, anyCreationReported = false;
      let messageSequence = 0;
      let streamed = false;
      let answered = false;
      let effectiveTextLength = 0;
      let effectiveReasoningLength = 0;
      let toolCallCount = 0;
      let toolResultCount = 0;
      let sideEffectToolCount = 0;
      let lastStopReason: string | undefined;
      const eventCounts: Record<string, number> = {};
      const emitOutcome = (isError?: boolean) => {
        callbacks.reportOutcome?.({
          confirmedStarted: accepted,
          eventCounts: { ...eventCounts },
          effectiveTextLength,
          effectiveReasoningLength,
          toolCallCount,
          toolResultCount,
          sideEffectToolCount,
          ...(lastStopReason ? { stopReason: lastStopReason } : {}),
          ...(isError !== undefined ? { isError } : {}),
        });
      };
      const submit = (send: Send) => send({ type: 'prompt', id: 'prompt', message: prompt });
      await rpc(request.executablePath, request.cwd, args, env, request.signal, async (event, send) => {
        steerSender = send;
        const evType = string(event.type);
        if (evType) eventCounts[evType] = (eventCounts[evType] ?? 0) + 1;
        const data = object(event.data);
        if (event.type === 'response' && typeof event.id === 'string' && event.id.startsWith('steer-')) {
          const pending = steers.get(event.id);
          if (!pending) return false;
          if (event.success !== true) {
            // 引导被拒绝只了结这一条，主轮继续执行。
            steers.delete(event.id);
            pending.reply?.reject(providerFailure(event.error, 'Pi 未接受这条引导'));
            pending.settled.resolve('missed');
            return false;
          }
          pending.consumed = data.disposition === 'handled';
          pending.reply?.resolve({ receipt: 'accepted', settled: pending.settled.promise });
          pending.reply = undefined;
        } else if (event.type === 'extension_ui_request') {
          if (event.method === 'notify' && event.message === ready) approvedBridge = true;
          if (event.method === 'notify' && event.message === mcpReady) sharedReady = true;
          if (event.method === 'input' && event.title === 'creaone-mcp' && client && accepted) {
            try {
              const payload = object(JSON.parse(string(event.placeholder)));
              const name = string(payload.name);
              if (!names.has(name)) throw new ApiError(40301, '未授权工具');
              const result = await client.callTool({ name, arguments: object(payload.input) }, undefined,
                { signal: request.signal, timeout: 250_000 });
              send({ type: 'extension_ui_response', id: event.id, value: JSON.stringify(result) });
            } catch {
              send({ type: 'extension_ui_response', id: event.id, cancelled: true });
            }
          } else if (event.method === 'confirm') {
            send({ type: 'extension_ui_response', id: event.id, confirmed: await approve(event, request, callbacks) });
          } else if (['input', 'select', 'editor'].includes(string(event.method))) {
            send({ type: 'extension_ui_response', id: event.id, cancelled: true });
          }
        } else if (event.type === 'response' && event.id === 'state') {
          if (!approvedBridge) throw new ApiError(40301, 'Pi 审批扩展未就绪，已停止发送');
          if (!sharedReady) throw new ApiError(40301, '当前 Pi 版本暂不支持 CreaOne MCP 共享');
          sessionId = string(data.sessionId);
          if (!sessionId || (resume && sessionId !== resume)) throw new ApiError(40901, 'Pi 会话标识不一致');
          if (model && model !== 'default') {
            const slash = model.indexOf('/');
            if (slash <= 0) throw new ApiError(40001, 'Pi 原生模型请使用 provider/model 格式');
            send({ type: 'set_model', id: 'model', provider: model.slice(0, slash), modelId: model.slice(slash + 1) });
          } else submit(send);
        } else if (event.type === 'response' && event.id === 'model') {
          if (modelKey(data) !== model) throw new ApiError(40901, 'Pi 未选中指定模型');
          submit(send);
        } else if (event.type === 'response' && event.id === 'prompt') {
          if (data.disposition !== 'started') throw new ApiError(40901, 'Pi 未启动本轮对话，请检查 CLI 版本');
          accepted = true;
          if (!request.worker && !request.depth) callbacks.bind(sessionId);
          callbacks.delivered?.();
          // Pi 确认启动本轮后才注册引导：此前排入的引导会被留到下一次提示，跨轮消费。
          callbacks.setSteer?.(steer);
        } else if (event.type === 'message_update') {
          const part = object(event.assistantMessageEvent);
          const delta = string(part.delta);
          if (part.type === 'text_delta' && delta) {
            effectiveTextLength += delta.trim().length;
            callbacks.emit('text_delta', { delta });
            streamed = true;
          }
          if (part.type === 'thinking_delta' && delta) {
            effectiveReasoningLength += delta.trim().length;
            callbacks.emit('reasoning_delta', { delta });
          }
        } else if (event.type === 'message_end' && object(event.message).role === 'assistant') {
          const message = object(event.message);
          const usage = object(message.usage);
          const count = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0;
          if (message.usage) {
            const rawCacheRead = nonNegativeInt(usage.cacheRead);
            const rawCacheWrite = nonNegativeInt(usage.cacheWrite);
            const stepCreationReported = rawCacheWrite !== undefined;
            // 缓存读取与缓存创建独立判定：仅上报 cacheWrite 不能证明 cacheRead 为 0。
            const stepCacheReported = rawCacheRead !== undefined;
            const stepCacheRead = rawCacheRead;
            const stepInput = count(usage.input) + (rawCacheWrite ?? 0) + (stepCacheRead ?? 0);
            const stepOutput = count(usage.output);
            const stepContextTokens = count(usage.totalTokens);
            if (stepCacheReported) {
              anyCacheReported = true;
              cachedInputTokens += stepCacheRead ?? 0;
            }
            if (stepCreationReported) {
              anyCreationReported = true;
              cacheCreationInputTokens += rawCacheWrite!;
            }
            inputTokens += stepInput;
            outputTokens += stepOutput;
            const requestId = string(message.id) || `pi-msg-${++messageSequence}`;
            callbacks.usage?.({
              inputTokens,
              outputTokens,
              ...(anyCacheReported ? { cachedInputTokens, cacheReported: true } : {}),
              ...(anyCreationReported ? { cacheCreationInputTokens, cacheCreationReported: true } : {}),
              contextTokens: stepContextTokens,
              requestUsage: {
                requestId,
                source: 'pi',
                inputTokens: stepInput,
                outputTokens: stepOutput,
                ...(stepCacheReported ? { cacheReadInputTokens: stepCacheRead ?? 0 } : {}),
                ...(stepCreationReported ? { cacheCreationInputTokens: rawCacheWrite!, cacheCreationReported: true } : {}),
                uncachedInputTokens: count(usage.input),
                cacheReported: stepCacheReported,
                contextTokens: stepContextTokens,
                final: true,
              },
            });
          }
          const text = (Array.isArray(message.content) ? message.content : [])
            .filter(block => block.type === 'text').map(block => string(block.text)).join('');
          if (!streamed && text) {
            effectiveTextLength += text.trim().length;
            callbacks.emit('text_delta', { delta: text });
          }
          answered = answered || streamed || Boolean(text.trim());
          streamed = false;
          lastStopReason = string(message.stopReason) || lastStopReason;
          failure = message.stopReason === 'length'
            ? new ApiError(50001, 'Pi 模型达到输出长度限制，本轮回复不完整')
            : ['error', 'aborted'].includes(string(message.stopReason))
              ? piModelFailure(message.errorMessage, 'Pi 模型请求失败，请检查模型和凭据', model, request.modelRoute) : undefined;
        } else if (event.type === 'message_end' && object(event.message).role === 'user') {
          const text = messageText(object(event.message));
          for (const [id, pending] of steers) {
            if (pending.consumed || pending.content !== text) continue;
            steers.delete(id);
            pending.settled.resolve('delivered');
            pending.reply?.resolve({ receipt: 'delivered', settled: Promise.resolve('delivered') });
            break;
          }
        } else if (event.type === 'tool_execution_start') {
          const meta = toolMeta(string(event.toolName));
          toolCallCount += 1;
          if (isSideEffectToolName(meta.toolName)) sideEffectToolCount += 1;
          callbacks.emit('tool_call', { callId: string(event.toolCallId), ...meta, args: object(event.args) });
        } else if (event.type === 'tool_execution_end') {
          const ok = event.isError !== true;
          toolResultCount += 1;
          callbacks.emit('tool_result', { callId: string(event.toolCallId), toolName: toolMeta(string(event.toolName)).toolName,
            ok, summary: ok ? '工具执行完成' : '工具执行未完成', output: event.result, durationMs: Number(event.durationMs) || 0 });
        } else if (event.type === 'agent_settled') {
          // Pi 不会再自动处理队列：仍未出现送达事件的引导就是未送达。
          finishSteers('missed');
          const toolOnlyCompleted = toolCallCount > 0 && toolResultCount > 0;
          if (failure) {
            emitOutcome(true);
            throw failure;
          }
          if (event.aborted || (!answered && !toolOnlyCompleted)) {
            emitOutcome(Boolean(event.aborted));
            throw new ApiError(50001, 'Pi 本轮已结束，但未返回完整回答');
          }
          emitOutcome(false);
          settled = true;
        }
        return accepted && settled;
      }, id => typeof id === 'string' && id.startsWith('steer-'));
    } finally {
      // 主动停止后不再读取 Pi 的事件，进程随即被结束，队列里的引导不会被续接；停止前是否已送达无法确认。
      // 其他中断同样可能丢失送达事件。两者都交由用户核对，不按未送达或被拒绝处理。
      callbacks.setSteer?.(undefined);
      steerSender = undefined;
      finishSteers('uncertain');
      await client?.close().catch(() => {});
      await removePathWhenReleased(directory);
    }
  }
}
