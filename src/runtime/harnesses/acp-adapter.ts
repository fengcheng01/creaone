import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { homedir } from 'node:os';
import { resolveCliExecutable, spawnCliProcess } from '../../platform/process.ts';
import { VERSION } from '../../shared/contract.ts';
import type { AcpHarnessPreset, HarnessInfo, HarnessModelOption, UpdateHarnessConfigInput } from '../../shared/contract.ts';
import { ApiError } from '../../shared/errors.ts';
import { ORCHESTRATOR_MCP_NAME } from '../orchestrator-mcp.ts';
import { JsonRpcStdio } from './jsonrpc-stdio.ts';
import { modelOptions } from './registry.ts';
import type { HarnessAdapter, HarnessToolApproval, HarnessTurnCallbacks, HarnessTurnRequest } from './types.ts';
import { externalCapabilities, object, string, turnPrompt } from './types.ts';

export const ACP_HARNESS_PRESETS: AcpHarnessPreset[] = [
  { id: 'deepseek-harness', name: 'DeepSeek Harness (ACP)', description: 'DeepSeek 官方编码 Agent Harness（dsh --profile acp）',
    command: 'dsh', args: ['--profile', 'acp'], defaultModel: '' },
  { id: 'opencode', name: 'OpenCode (ACP)', description: 'OpenCode 终端编程 Agent（opencode acp）',
    command: 'opencode', args: ['acp'], defaultModel: '' },
  { id: 'antigravity', name: 'Antigravity (ACP)', description: 'Google Antigravity CLI（agy acp）',
    command: 'agy', args: ['acp'], defaultModel: '' },
  { id: 'gemini-cli', name: 'Gemini CLI (ACP)', description: 'Google Gemini CLI（通过 ACP 协议接入）',
    command: 'gemini', args: ['--experimental-acp'], defaultModel: '' },
  { id: 'custom', name: '自定义本地 ACP Agent', description: '使用本机命令启动支持 ACP 的 Agent',
    command: '', args: [], defaultModel: '' },
];

type AcpConfig = Pick<Required<UpdateHarnessConfigInput>, 'name' | 'command' | 'args'> & {
  id: string; presetId?: string; envKeys?: string[]; readEnv?: () => Record<string, string>;
  initializeTimeoutMs?: number;
};
type ProcessFactory = (executable: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcessWithoutNullStreams;
type RpcHandlers = ConstructorParameters<typeof JsonRpcStdio>[1];
type ToolCall = { data: Record<string, unknown>; started: number; finished?: boolean };

const protocolVersion = 1;
const initializeTimeout = 12_000;
const probeSessionTimeout = 12_000;
const closeTimeout = 2_000;
const cancellationGrace = 1000;
const promptTimeout = 30 * 60_000;
const cancelled = { outcome: { outcome: 'cancelled' } } as const;
const records = (value: unknown) => Array.isArray(value) ? value.map(object) : [];

/** 从 ACP session/new 或 session/load 响应中提取模型列表（兼容分组/扁平 configOptions 与 models.availableModels）。 */
export function extractAcpModels(session: Record<string, unknown>): { models: HarnessModelOption[]; currentModel: string } {
  const seen = new Map<string, HarnessModelOption>();
  const add = (id: string, label: string) => {
    if (!id || seen.has(id)) return;
    seen.set(id, { id, label: label || id });
  };
  let currentModel = '';
  const selection = records(session.configOptions).find(option => option.category === 'model' && option.type === 'select');
  if (selection) {
    currentModel = string(selection.currentValue);
    for (const item of records(selection.options)) {
      if (Array.isArray(item.options)) {
        const groupName = string(item.name) || string(item.group);
        for (const sub of records(item.options)) {
          const id = string(sub.value);
          const subName = string(sub.name) || id;
          add(id, groupName ? `${groupName} · ${subName}` : subName);
        }
      } else {
        const id = string(item.value);
        add(id, string(item.name) || id);
      }
    }
  } else if (session.models) {
    const modelsObj = object(session.models);
    currentModel = string(modelsObj.currentModelId);
    for (const item of records(modelsObj.availableModels)) {
      const id = string(item.modelId) || string(item.id);
      add(id, string(item.name) || id);
    }
  }
  return { models: [...seen.values()], currentModel };
}

/** 创建随 CreaOne 随附启用的内置 ACP 引擎实例（DeepSeek Harness、OpenCode、Antigravity CLI）。 */
export function createBuiltinAcpHarnesses(): AcpAdapter[] {
  return [
    new AcpAdapter({ id: 'deepseek-harness', name: 'DeepSeek Harness', command: 'dsh', args: ['--profile', 'acp'], presetId: 'deepseek-harness' }),
    new AcpAdapter({ id: 'opencode', name: 'OpenCode', command: 'opencode', args: ['acp'], presetId: 'opencode' }),
    new AcpAdapter({ id: 'antigravity', name: 'Antigravity', command: 'agy', args: ['acp'], presetId: 'antigravity' }),
  ];
}

function toolDetails(tool: Record<string, unknown>): { name: string; args: object; approval: Omit<HarnessToolApproval, 'callId'> } {
  const raw = object(tool.rawInput);
  const meta = object(tool._meta);
  const kind = string(tool.kind);
  const named = string(tool.name) || string(raw.toolName);
  const name = named || string(tool.title) || 'ACP 工具';
  const command = string(raw.command) || (kind === 'execute' ? string(tool.rawInput) : '');
  const shell = kind === 'execute' || Boolean(command) || /^(?:bash|shell|run_shell|run_command)$/iu.test(named);
  const write = ['edit', 'delete', 'move'].includes(kind);
  const paths = [...new Set([
    ...records(tool.locations).map(location => string(location.path)),
    ...records(tool.content).filter(item => item.type === 'diff').map(item => string(item.path)),
    ...['path', 'filePath', 'filepath', 'file_path', 'oldPath', 'newPath', 'source', 'destination'].map(key => string(raw[key])),
    ...(Array.isArray(raw.paths) ? raw.paths.map(string) : []),
  ].filter(Boolean))];
  const unknownWrite = write && !shell && paths.length === 0;
  const server = string(raw.serverName) || string(raw.mcpServerName) || string(meta.serverName) || string(meta.mcpServerName) ||
    /^mcp__(.+?)__/u.exec(named)?.[1] ||
    (named.startsWith(ORCHESTRATOR_MCP_NAME + '_') ? ORCHESTRATOR_MCP_NAME : '');
  const read = !server && !shell && !write && ['read', 'search'].includes(kind);
  return {
    name,
    args: command ? { ...raw, command } : raw,
    approval: {
      toolName: shell ? 'run_shell' : named || (write ? 'apply_patch' : name),
      riskLevel: read ? 'L1' : write && !shell && !server && !unknownWrite ? 'L2' : 'L3',
      commandOrPath: shell ? command : unknownWrite ? `${name}（目标路径未知）` : paths.join('\n') || name,
      cwd: string(raw.cwd) || undefined,
      ...(write && !shell && { writePaths: paths }),
      ...(unknownWrite && {
        allowSession: false,
        guardrail: 'force_confirm' as const,
        guardrailReason: 'ACP 引擎未提供明确的写入文件路径，属于高风险操作，须逐次确认',
      }),
      ...(server && { kind: 'mcp', mcpServerId: server }),
    },
  };
}

function environment(overrides: Record<string, string>): NodeJS.ProcessEnv {
  if (process.platform !== 'win32') return { ...process.env, ...overrides };
  const entries = [...Object.entries(process.env), ...Object.entries(overrides)];
  return Object.fromEntries(new Map(entries.map(entry => [entry[0].toUpperCase(), entry])).values());
}

export class AcpAdapter implements HarnessAdapter {
  readonly kind = 'acp' as const;
  readonly id: string;
  readonly name: string;
  capabilities = { ...externalCapabilities, supportsResume: false };
  private readonly config: AcpConfig;
  private readonly processFactory: ProcessFactory;
  private readonly connections = new Set<JsonRpcStdio>();
  private stopped = false;

  constructor(config: AcpConfig, processFactory: ProcessFactory = spawnCliProcess) {
    this.config = config;
    this.id = config.id;
    this.name = config.name;
    this.processFactory = processFactory;
  }

  private connect(executable: string, cwd: string, handlers: RpcHandlers) {
    if (this.stopped) throw new ApiError(40301, 'ACP 引擎已关闭');
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.processFactory(executable, this.config.args, {
        cwd, env: environment(this.config.readEnv?.() ?? {}),
      });
    } catch {
      throw new ApiError(50001, '无法启动 ACP 引擎，请检查命令和系统钥匙串');
    }
    const rpc = new JsonRpcStdio(child, handlers);
    this.connections.add(rpc);
    return rpc;
  }

  private async disconnect(rpc: JsonRpcStdio) {
    try { await rpc.close(); } finally { this.connections.delete(rpc); }
  }

  private async initialize(rpc: JsonRpcStdio, signal: AbortSignal) {
    const result = object(await rpc.request('initialize', {
      protocolVersion, clientCapabilities: {}, clientInfo: { name: 'creaone', title: 'CreaOne', version: VERSION },
    }, signal, this.config.initializeTimeoutMs ?? initializeTimeout));
    if (result.protocolVersion !== protocolVersion) throw new ApiError(50001, 'ACP 引擎使用了不支持的协议版本');
    const agent = object(result.agentCapabilities);
    const sessionCaps = object(agent.sessionCapabilities);
    const canLoad = agent.loadSession === true;
    const canResume = Boolean(sessionCaps.resume);
    const canClose = Boolean(sessionCaps.close);
    const capabilities = {
      ...externalCapabilities, supportsResume: canLoad || canResume,
      canInjectMcp: object(agent.mcpCapabilities).http === true,
    };
    this.capabilities = capabilities;
    return { capabilities, version: string(object(result.agentInfo).version) || null, canLoad, canResume, canClose };
  }

  async probe(config: UpdateHarnessConfigInput, signal: AbortSignal): Promise<HarnessInfo> {
    signal.throwIfAborted();
    const configuredPath = config.executablePath ?? '';
    const defaultModel = config.defaultModel ?? '';
    const executablePath = resolveCliExecutable(this.config.command, configuredPath);
    let result: Awaited<ReturnType<AcpAdapter['initialize']>> | undefined;
    let discoveredModels: HarnessModelOption[] = [];
    let currentModel = '';
    let authenticated = false;
    let reason: string | null = '未找到 ACP 引擎程序，请检查命令和路径';
    if (executablePath) {
      let rpc: JsonRpcStdio | undefined;
      try {
        rpc = this.connect(executablePath, homedir(), { notify: () => {}, request: async () => cancelled, closed: () => {} });
        result = await this.initialize(rpc, signal);
        reason = null;
        // 协议握手只能确认引擎可运行，能创建会话才表示当前可执行任务。
        try {
          const session = object(await rpc.request('session/new', { cwd: homedir(), mcpServers: [] }, signal, probeSessionTimeout));
          const extracted = extractAcpModels(session);
          discoveredModels = extracted.models;
          currentModel = extracted.currentModel;
          const sid = string(session.sessionId);
          authenticated = Boolean(sid);
          if (result.canClose && sid) {
            await rpc.request('session/close', { sessionId: sid }, signal, closeTimeout).catch(() => {});
          }
        } catch {
          signal.throwIfAborted();
        }
        if (!authenticated) reason = 'ACP 引擎无法创建会话，请检查登录状态与引擎设置';
      } catch {
        signal.throwIfAborted();
        reason = 'ACP 引擎握手失败，请检查命令、参数和协议版本';
      } finally {
        if (rpc) await this.disconnect(rpc);
      }
      signal.throwIfAborted();
    }
    return {
      id: this.id, name: this.name, kind: this.kind, command: this.config.command, args: this.config.args,
      presetId: this.config.presetId, envKeys: this.config.envKeys ?? [],
      executablePath, configuredPath, defaultModel, models: modelOptions(discoveredModels, defaultModel || currentModel),
      available: Boolean(result), authenticated, reason, version: result?.version ?? null,
      capabilities: result?.capabilities ?? { ...externalCapabilities, supportsResume: false },
      checkedAt: new Date().toISOString(),
    };
  }

  private update(calls: Map<string, ToolCall>, callbacks: HarnessTurnCallbacks, data: Record<string, unknown>) {
    const type = data.sessionUpdate;
    const content = object(data.content);
    if (type === 'agent_message_chunk' || type === 'agent_thought_chunk') {
      const delta = content.type === 'text' ? string(content.text) : '';
      if (delta) callbacks.emit(type === 'agent_message_chunk' ? 'text_delta' : 'reasoning_delta', { delta });
      return;
    }
    const callId = string(data.toolCallId);
    if (!callId || (type !== 'tool_call' && type !== 'tool_call_update')) return;
    const current = calls.get(callId);
    const call = current ?? { data: {}, started: Date.now() };
    call.data = { ...call.data, ...data };
    calls.set(callId, call);
    const { name, args, approval } = toolDetails(call.data);
    if (!current) callbacks.emit('tool_call', { callId, toolName: name, args, riskLevel: approval.riskLevel });
    if (call.finished || (call.data.status !== 'completed' && call.data.status !== 'failed')) return;
    call.finished = true;
    const ok = call.data.status === 'completed';
    const output = call.data.rawOutput ?? call.data.content ?? null;
    const text = records(call.data.content).map(entry => string(object(entry.content).text)).filter(Boolean).join('\n');
    callbacks.emit('tool_result', { callId, toolName: name, ok, output,
      summary: text.slice(0, 500) || (ok ? '工具执行完成' : '工具执行失败'), durationMs: Date.now() - call.started });
  }

  private async approve(params: Record<string, unknown>, calls: Map<string, ToolCall>, callbacks: HarnessTurnCallbacks,
    request: HarnessTurnRequest, localMcp: boolean, signal: AbortSignal) {
    const incoming = object(params.toolCall);
    const callId = string(incoming.toolCallId);
    if (!callId || signal.aborted) return cancelled;
    const previous = calls.get(callId)?.data;
    const tool = { ...previous, ...incoming };
    if (previous) {
      tool.locations = [...records(previous.locations), ...records(incoming.locations)];
      tool.content = [...records(previous.content), ...records(incoming.content)];
      if (typeof incoming.rawInput !== 'string' && typeof previous.rawInput !== 'string') {
        tool.rawInput = { ...object(previous.rawInput), ...object(incoming.rawInput) };
      }
    }
    const { approval } = toolDetails(tool);
    const options = records(params.options);
    const once = (kind: 'allow_once' | 'reject_once') => options.find(option => option.kind === kind && string(option.optionId));
    const allow = once('allow_once');
    const reject = once('reject_once');
    if (!allow && !reject) return cancelled;
    let approved = false;
    if (localMcp && approval.mcpServerId === ORCHESTRATOR_MCP_NAME &&
      approval.toolName !== 'run_shell' && !approval.writePaths) {
      approved = true;
    } else if (allow && !((request.depth ?? 0) > 0 && (request.worker?.mode ?? 'read_only') === 'read_only' &&
      approval.riskLevel !== 'L1')) {
      try { approved = await callbacks.approve({ callId, ...approval }, signal); } catch { /* 审批异常按拒绝处理。 */ }
    }
    if (signal.aborted) return cancelled;
    // CreaOne 的会话放行范围小于 ACP 引擎自行保存的永久规则。
    const selected = approved ? allow : reject;
    return selected ? { outcome: { outcome: 'selected', optionId: selected.optionId } } : cancelled;
  }

  async run(request: HarnessTurnRequest, callbacks: HarnessTurnCallbacks) {
    const { signal, cwd, externalSessionId } = request;
    signal.throwIfAborted();
    const executable = request.executablePath ?? resolveCliExecutable(this.config.command);
    if (!executable) throw new ApiError(40001, '未找到 ACP 引擎程序，请检查命令和路径');
    const approvals = new AbortController();
    const approvalSignal = AbortSignal.any([signal, approvals.signal]);
    const calls = new Map<string, ToolCall>();
    let sessionId = '';
    let prompting = false;
    let localMcp = false;
    const handlers: RpcHandlers = {
      notify: (method, params) => {
        if (prompting && method === 'session/update' && params.sessionId === sessionId && !approvalSignal.aborted) {
          this.update(calls, callbacks, object(params.update));
        }
      },
      request: async (method, params) => {
        if (method !== 'session/request_permission') throw new ApiError(40001, 'ACP 客户端不支持此请求');
        if (!prompting || params.sessionId !== sessionId) return cancelled;
        return this.approve(params, calls, callbacks, request, localMcp, approvalSignal);
      },
      closed: () => { if (prompting) approvals.abort(); },
    };
    let rpc = this.connect(executable, cwd, handlers);
    let offeredServers: HarnessTurnRequest['mcpServers'];
    const setupSession = (canInjectMcp: boolean) => {
      const servers = request.depth === 0 && canInjectMcp
        ? offeredServers ??= request.mcpServers ?? request.enableMcp?.() ?? {} : {};
      localMcp = Object.hasOwn(servers, ORCHESTRATOR_MCP_NAME);
      const mcpServers = Object.entries(servers).map(([name, server]) => ({
        name, type: server.type, url: server.url,
        headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value })),
      }));
      return { cwd, mcpServers };
    };
    try {
      let init = await this.initialize(rpc, signal);
      signal.throwIfAborted();
      let setup = setupSession(init.capabilities.canInjectMcp);
      let session: Record<string, unknown> = {};
      let resumed = false;
      if (externalSessionId && init.capabilities.supportsResume && !(request.depth && request.depth > 0)) {
        try {
          const resumeMethod = init.canLoad ? 'session/load' : 'session/resume';
          session = object(await rpc.request(resumeMethod, { ...setup, sessionId: externalSessionId }, signal));
          sessionId = externalSessionId;
          resumed = true;
        } catch (error) {
          if (signal.aborted || this.stopped) throw error;
          if (!rpc.alive) {
            await this.disconnect(rpc);
            signal.throwIfAborted();
            rpc = this.connect(executable, cwd, handlers);
            init = await this.initialize(rpc, signal);
            setup = setupSession(init.capabilities.canInjectMcp);
          }
        }
      }
      if (!resumed) {
        session = object(await rpc.request('session/new', setup, signal));
        sessionId = string(session.sessionId);
        if (!sessionId) throw new ApiError(50001, 'ACP 引擎未返回有效的会话标识');
      }
      callbacks.bind(sessionId);
      if (request.modelId && request.modelId !== 'default') {
        const selection = records(session.configOptions).find(option => option.category === 'model' && option.type === 'select');
        if (selection && selection.id && selection.currentValue !== request.modelId) {
          await rpc.request('session/set_config_option', { sessionId, configId: selection.id, value: request.modelId }, signal);
        } else if (!selection && session.models && object(session.models).currentModelId !== request.modelId) {
          await rpc.request('session/set_model', { sessionId, modelId: request.modelId }, signal);
        }
      }
      signal.throwIfAborted();
      const promptSignal = new AbortController();
      let cancelDeadline: NodeJS.Timeout | undefined;
      const abort = () => {
        if (rpc.alive) rpc.notify('session/cancel', { sessionId });
        cancelDeadline = setTimeout(() => promptSignal.abort(signal.reason), cancellationGrace);
      };
      signal.addEventListener('abort', abort, { once: true });
      prompting = true;
      try {
        const handoffPrefix = !resumed && externalSessionId ? request.resumeFallbackPrefix ?? request.handoffPrefix : request.handoffPrefix;
        await rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: turnPrompt({ ...request, handoffPrefix }) }] },
          promptSignal.signal, promptTimeout);
        signal.throwIfAborted();
      } finally {
        clearTimeout(cancelDeadline);
        signal.removeEventListener('abort', abort);
      }
    } finally {
      prompting = false;
      approvals.abort();
      await this.disconnect(rpc);
    }
  }

  async close() {
    this.stopped = true;
    await Promise.allSettled([...this.connections].map(rpc => this.disconnect(rpc)));
  }
}
