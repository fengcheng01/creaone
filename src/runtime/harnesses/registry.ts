import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { resolveCliExecutable, runProcess } from '../../platform/process.ts';
import { NATIVE_HARNESS } from '../../shared/contract.ts';
import type { HarnessCapabilities, HarnessId, HarnessInfo, HarnessModelOption, UpdateHarnessConfigInput } from '../../shared/contract.ts';
import { ApiError } from '../../shared/errors.ts';
import type { HarnessAdapter } from './types.ts';

export class HarnessRegistry {
  private readonly adapters: Map<HarnessId, HarnessAdapter>;
  private readonly cache = new Map<HarnessId, Promise<HarnessInfo>>();
  private readonly configFor: (id: HarnessId) => UpdateHarnessConfigInput;
  private readonly shutdown = new AbortController();
  private readonly users = new Map<HarnessAdapter, { count: number; idle: PromiseWithResolvers<void> }>();
  private readonly retiring = new Set<Promise<void>>();

  constructor(adapters: HarnessAdapter[], configFor: (id: HarnessId) => UpdateHarnessConfigInput) {
    this.adapters = new Map(adapters.map(adapter => [adapter.id, adapter]));
    this.configFor = configFor;
  }

  get(id: HarnessId) {
    const adapter = this.adapters.get(id);
    if (!adapter) throw new ApiError(40401, '引擎不存在');
    return adapter;
  }

  has(id: HarnessId) {
    return this.adapters.has(id);
  }

  register(adapter: HarnessAdapter) {
    if (this.has(adapter.id)) throw new ApiError(40901, '引擎标识已存在');
    this.adapters.set(adapter.id, adapter);
  }

  replace(adapter: HarnessAdapter) {
    const old = this.get(adapter.id);
    this.adapters.set(adapter.id, adapter);
    this.retire(old);
  }

  unregister(id: HarnessId) {
    const old = this.get(id);
    this.adapters.delete(id);
    this.retire(old);
  }

  retain(adapter: HarnessAdapter) {
    const usage = this.users.get(adapter) ?? { count: 0, idle: Promise.withResolvers<void>() };
    this.users.set(adapter, usage);
    usage.count++;
    return () => {
      if (--usage.count) return;
      this.users.delete(adapter);
      usage.idle.resolve();
    };
  }

  private retire(adapter: HarnessAdapter) {
    this.cache.delete(adapter.id);
    const closed = (this.users.get(adapter)?.idle.promise ?? Promise.resolve())
      .then(() => adapter.close?.()).catch(() => {}).finally(() => this.retiring.delete(closed));
    this.retiring.add(closed);
  }

  probe(id: HarnessId, force = false): Promise<HarnessInfo> {
    const adapter = this.get(id);
    const cached = !force && this.cache.get(id);
    if (cached) return cached;
    const pending = adapter.probe(this.configFor(id), this.shutdown.signal)
      .then(info => ({ ...info, kind: info.kind ?? adapter.kind ?? 'builtin' as const }));
    this.cache.set(id, pending);
    void pending.catch(() => {
      if (this.cache.get(id) === pending) this.cache.delete(id);
    });
    return pending;
  }

  list() {
    return Promise.all([...this.adapters.keys()].map(id => this.probe(id, id === NATIVE_HARNESS)));
  }

  async close() {
    this.shutdown.abort();
    await Promise.allSettled([...this.cache.values(), ...this.retiring, ...[...this.adapters.values()].map(adapter => adapter.close?.())]);
  }
}

const BUILTIN_COMMANDS: Record<string, string> = {
  'claude-code': 'claude',
  codex: 'codex',
  'deepseek-harness': 'dsh',
  opencode: 'opencode',
  'mimo-code': 'mimo',
  antigravity: 'agy',
  zcode: 'acp-extension-zcode',
};

export function resolveHarnessExecutable(id: HarnessId, config?: UpdateHarnessConfigInput) {
  return resolveCliExecutable(config?.command ?? BUILTIN_COMMANDS[id] ?? id, config?.executablePath);
}

export function modelOptions(models: HarnessModelOption[], defaultModel: string) {
  const byId = new Map(models.map(model => [model.id, model]));
  if (defaultModel && !byId.has(defaultModel)) byId.set(defaultModel, { id: defaultModel, label: defaultModel });
  return [...byId.values()].map(model => ({ ...model, isDefault: model.id === defaultModel }));
}

export function hasCredentials(filename: string, matches: (auth: Record<string, unknown>) => boolean) {
  try {
    const parsed = JSON.parse(readFileSync(filename, 'utf8').replace(/^\uFEFF/u, ''));
    return Boolean(parsed && typeof parsed === 'object' && matches(parsed));
  } catch {
    return false;
  }
}

export async function probeCli(
  adapter: { id: HarnessId; name: string; capabilities: HarnessCapabilities }, command: string,
  config: UpdateHarnessConfigInput, authenticated: boolean, signal: AbortSignal,
): Promise<HarnessInfo> {
  const configuredPath = config.executablePath ?? '';
  const executablePath = resolveCliExecutable(command, configuredPath);
  let output = '';
  try {
    if (executablePath) {
      const result = await runProcess(executablePath, ['--version'], homedir(), signal, 3500);
      if (result.exitCode === 0) output = result.stdout.trim();
    }
  } catch {
    signal.throwIfAborted();
  }
  const defaultModel = config.defaultModel ?? '';
  return {
    id: adapter.id, name: adapter.name, capabilities: adapter.capabilities, executablePath, configuredPath, defaultModel,
    available: Boolean(output), authenticated, version: output.match(/\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?/u)?.[0] ?? (output || null),
    reason: !executablePath ? '未找到可执行文件，请安装引擎或设置路径'
      : !output ? '无法运行引擎，请检查可执行文件' : !authenticated ? '未检测到引擎登录态' : null,
    models: modelOptions([], defaultModel), checkedAt: new Date().toISOString(),
  };
}

export function engineConfigFile(envKey: string, directory: string, file: string) {
  return resolve(process.env[envKey] || resolve(homedir(), directory), file);
}
