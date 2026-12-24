import { execFile } from 'node:child_process';
import type { IdeaSelectionResult } from './types.ts';

const CLASSIC_PORTS = Array.from({ length: 11 }, (_, index) => 63342 + index);
const CONSOLE_PORTS = Array.from({ length: 11 }, (_, index) => 63390 + index);
const JETBRAINS_PROCESS = /idea|pycharm|webstorm|goland|clion|rider|phpstorm|rubymine|datagrip|dataspell|studio64|aqua|rustrover/iu;
const JETBRAINS_FINGERPRINT = /get_open_in_editor_file_text|get_selected_in_editor_text|get_file_text_by_path|list_directory_tree_in_folder/iu;
const TOOL_CALL_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 800;
const DISCOVERY_TIMEOUT_MS = 15_000;
const PROCESS_TIMEOUT_MS = 8_000;
const TARGET_CACHE_MS = 2_000;

export interface LegacyEndpoint {
  port: number;
  base: string;
  pid?: number | null;
  windowTitle?: string | null;
  windowTitles?: string[];
}

export interface ConsoleEndpoint {
  port: number;
  pid?: number | null;
}

export interface IdeaInvocationContext {
  sessionId?: string;
  workspaceRoot?: string | null;
}

export interface UpstreamTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface IdeaCallOptions {
  signal?: AbortSignal;
}

export type UpstreamDiscovery = (signal?: AbortSignal) => Promise<LegacyEndpoint[]>;
export type ConsoleDiscovery = (signal?: AbortSignal) => Promise<Array<ConsoleEndpoint | number>>;

function cancelled(message = 'IDEA 操作已取消') {
  return new Error(message);
}

function abortReason(signal: AbortSignal, fallback = 'IDEA 操作已取消') {
  return signal.reason instanceof Error ? signal.reason : cancelled(fallback);
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw abortReason(signal);
}

function withTimeout(signal: AbortSignal | undefined, timeoutMs: number) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * 所有 IDEA 上游请求都必须经由此函数发出。重定向可能把代码、参数或日志发送到
 * 非目标端点，因此这里固定禁止跟随；调用方会把任何 3xx 响应视为失败。
 */
function fetchWithoutRedirect(url: string, init: RequestInit = {}) {
  return fetch(url, { ...init, redirect: 'manual' });
}

function waitWithSignal<T>(promise: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(abortReason(signal));
    if (signal.aborted) {
      void promise.catch(() => {});
      aborted();
      return;
    }
    signal.addEventListener('abort', aborted, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

function execText(command: string, args: string[], signal?: AbortSignal) {
  const processSignal = withTimeout(signal, PROCESS_TIMEOUT_MS);
  return new Promise<string>((resolve, reject) => {
    execFile(command, args, {
      windowsHide: true, maxBuffer: 8 << 20, encoding: 'utf8', signal: processSignal,
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

function rethrowIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortReason(signal);
}

export async function probeLegacy(port: number, pid: number | null | undefined, signal?: AbortSignal): Promise<LegacyEndpoint | null> {
  try {
    const response = await fetchWithoutRedirect(`http://127.0.0.1:${port}/api/mcp/list_tools`, {
      signal: withTimeout(signal, PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const tools: unknown = await response.json();
    if (!Array.isArray(tools) || !JETBRAINS_FINGERPRINT.test(JSON.stringify(tools))) return null;
    return { port, base: `http://127.0.0.1:${port}/api`, pid: pid ?? null };
  } catch {
    rethrowIfCancelled(signal);
    return null;
  }
}

async function listeningPorts(signal?: AbortSignal): Promise<Array<{ port: number; pid: number | null }>> {
  if (process.platform !== 'win32') return CLASSIC_PORTS.map(port => ({ port, pid: null as number | null }));
  try {
    const stdout = await execText('netstat', ['-ano', '-p', 'TCP'], signal);
    return stdout.split(/\r?\n/u).flatMap(line => {
      const parts = line.trim().split(/\s+/u);
      if (parts.length < 5 || parts[3] !== 'LISTENING') return [];
      const port = Number(parts[1].split(':').pop());
      const pid = Number(parts[4]);
      return Number.isInteger(port) && port > 0 && Number.isInteger(pid) ? [{ port, pid }] : [];
    });
  } catch {
    rethrowIfCancelled(signal);
    return [];
  }
}

async function jetbrainsPids(signal?: AbortSignal) {
  if (process.platform !== 'win32') return new Set<number>();
  try {
    const stdout = await execText('tasklist', ['/FO', 'CSV', '/NH'], signal);
    const pids = new Set<number>();
    for (const line of stdout.split(/\r?\n/u)) {
      const match = /^"([^"]+)","(\d+)"/u.exec(line);
      if (match && JETBRAINS_PROCESS.test(match[1])) pids.add(Number(match[2]));
    }
    return pids;
  } catch {
    rethrowIfCancelled(signal);
    return new Set<number>();
  }
}

async function windowTitles(signal?: AbortSignal) {
  if (process.platform !== 'win32') return new Map<number, string[]>();
  try {
    const script = `$source = @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class CreaOneWindow { public int Pid; public string Title; }
public static class CreaOneWindows {
  private delegate bool Callback(IntPtr handle, IntPtr state);
  [DllImport("user32.dll")] private static extern bool EnumWindows(Callback callback, IntPtr state);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr handle);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr handle, StringBuilder title, int count);
  [DllImport("user32.dll")] private static extern int GetWindowThreadProcessId(IntPtr handle, out int pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr handle, StringBuilder name, int count);
  public static List<CreaOneWindow> List() {
    var rows = new List<CreaOneWindow>();
    EnumWindows((handle, state) => {
      if (!IsWindowVisible(handle)) return true;
      var cls = new StringBuilder(64); GetClassName(handle, cls, cls.Capacity);
      if (cls.ToString() != "SunAwtFrame") return true;
      var title = new StringBuilder(4096); GetWindowText(handle, title, title.Capacity);
      int pid; GetWindowThreadProcessId(handle, out pid);
      if (pid > 0 && title.Length > 0) rows.Add(new CreaOneWindow { Pid = pid, Title = title.ToString() });
      return true;
    }, IntPtr.Zero);
    return rows;
  }
}
"@
Add-Type -TypeDefinition $source
[CreaOneWindows]::List() | ConvertTo-Json -Compress`;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const stdout = await execText('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], signal);
    const text = stdout.trim();
    if (!text || text === 'null') return new Map<number, string[]>();
    const rows = JSON.parse(text) as Array<{ Pid?: unknown; Title?: unknown }> | { Pid?: unknown; Title?: unknown };
    const result = new Map<number, string[]>();
    for (const row of Array.isArray(rows) ? rows : [rows]) {
      const pid = Number(row.Pid);
      if (!Number.isInteger(pid) || typeof row.Title !== 'string' || !row.Title) continue;
      result.set(pid, [...result.get(pid) ?? [], row.Title]);
    }
    return result;
  } catch {
    rethrowIfCancelled(signal);
    return new Map<number, string[]>();
  }
}

/**
 * 返回所有真实的旧 MCP 端点，不在发现层挑选“第一个”。
 * IDEA 进程 PID 用于把 MCP 与同进程的控制台端点绑定；多实例时再读取窗口标题。
 */
export async function discoverLegacyEndpoints(signal?: AbortSignal): Promise<LegacyEndpoint[]> {
  throwIfAborted(signal);
  const [rows, pids] = await Promise.all([listeningPorts(signal), jetbrainsPids(signal)]);
  throwIfAborted(signal);
  const candidates = new Map<number, number | null>();
  for (const row of rows) if (row.pid != null && pids.has(row.pid)) candidates.set(row.port, row.pid);
  if (!candidates.size) {
    for (const row of rows) candidates.set(row.port, row.pid);
    for (const port of CLASSIC_PORTS) if (!candidates.has(port)) candidates.set(port, null);
  }
  const hits = (await Promise.all([...candidates].map(([port, pid]) => probeLegacy(port, pid, signal))))
    .filter((endpoint): endpoint is LegacyEndpoint => endpoint !== null)
    .sort((left, right) => left.port - right.port);
  throwIfAborted(signal);
  const titles = hits.length ? await windowTitles(signal) : new Map<number, string[]>();
  throwIfAborted(signal);
  for (const hit of hits) {
    const owned = hit.pid == null ? [] : titles.get(hit.pid) ?? [];
    if (owned.length) hit.windowTitles = owned;
    hit.windowTitle = owned.length === 1 ? owned[0] : null;
  }
  return hits;
}

export async function probeConsoleEndpoint(
  port: number,
  pid: number | null | undefined,
  signal?: AbortSignal,
): Promise<ConsoleEndpoint | null> {
  try {
    const response = await fetchWithoutRedirect(`http://127.0.0.1:${port}/ping`, {
      signal: withTimeout(signal, 400),
    });
    return response.ok && (await response.text()).trim() === 'ok'
      ? { port, pid: pid ?? null } : null;
  } catch {
    rethrowIfCancelled(signal);
    return null;
  }
}

export async function discoverConsoleEndpoints(signal?: AbortSignal): Promise<ConsoleEndpoint[]> {
  throwIfAborted(signal);
  const rows = await listeningPorts(signal);
  throwIfAborted(signal);
  const byPort = new Map(rows.map(row => [row.port, row.pid]));
  const ports = new Set(CONSOLE_PORTS);
  for (const row of rows) if (row.port >= 63390 && row.port <= 63400) ports.add(row.port);
  const hits = await Promise.all([...ports].map(port =>
    probeConsoleEndpoint(port, byPort.get(port), signal)));
  throwIfAborted(signal);
  return hits.filter((endpoint): endpoint is { port: number; pid: number | null } => endpoint !== null)
    .sort((left, right) => left.port - right.port);
}

function workspaceName(root: string) {
  const trimmed = root.replace(/[\\/]+$/u, '');
  if (/^[A-Za-z]:$/u.test(trimmed)) return '';
  return trimmed.split(/[\\/]/u).pop() ?? '';
}

const TITLE_WRAPPERS: Record<string, string> = {
  '[': ']', '(': ')', '{': '}', '<': '>', '"': '"', "'": "'",
};

function pathEndsBeforeTitleSuffix(title: string, end: number) {
  return end === title.length
    || /^\s+[-–—·|]\s+intellij idea(?:\s|$)/u.test(title.slice(end));
}

function fullPathBoundary(title: string, start: number, end: number) {
  let left = start - 1;
  while (left >= 0 && /\s/u.test(title[left])) left--;
  let right = end;
  while (right < title.length && /\s/u.test(title[right])) right++;
  if (left >= 0 && right < title.length
    && TITLE_WRAPPERS[title[left]] === title[right]
    && (left === 0 || /\s|[-–—·|]/u.test(title[left - 1]))
    && pathEndsBeforeTitleSuffix(title, right + 1)) return true;

  // 非括号形式必须使用明确的标题分隔符，并且路径后只能结束或直接跟 IDEA 产品名。
  // 这条规则可避免把 D:\code\App 错配到 D:\code\App docs、App - copy 等同级目录。
  if (start !== 0 && !/\s[-–—·|]\s*$/u.test(title.slice(0, start))) return false;
  return pathEndsBeforeTitleSuffix(title, end);
}

function containsWorkspacePath(title: string, workspaceRoot: string) {
  const normalizedRoot = workspaceRoot.replaceAll('/', '\\').replace(/\\+$/u, '').toLowerCase();
  if (!normalizedRoot) return false;
  const normalizedTitle = title.replaceAll('/', '\\').toLowerCase();
  let offset = 0;
  while (offset <= normalizedTitle.length - normalizedRoot.length) {
    const index = normalizedTitle.indexOf(normalizedRoot, offset);
    if (index < 0) return false;
    if (fullPathBoundary(normalizedTitle, index, index + normalizedRoot.length)) return true;
    offset = index + 1;
  }
  return false;
}

function projectWindows(candidate: LegacyEndpoint) {
  if (Array.isArray(candidate.windowTitles)) return candidate.windowTitles;
  return typeof candidate.windowTitle === 'string' ? [candidate.windowTitle] : [];
}

/** 选区、写入和控制台调用必须经过这里；歧义时返回错误，绝不退化为“第一个实例”。 */
export function matchIdeaEndpoint(
  candidates: LegacyEndpoint[],
  workspaceRoot?: string | null,
): LegacyEndpoint {
  if (!candidates.length) throw new Error('未发现支持原生选区的 IDEA MCP 插件，请按引导启用并重启 IDEA。');
  const name = workspaceRoot ? workspaceName(workspaceRoot) : '';
  if (!name) throw new Error('当前会话没有可用于匹配 IDEA 的工作区，已拒绝执行以避免读取或修改错误的项目。');
  if (candidates.some(candidate => projectWindows(candidate).length === 0)) {
    throw new Error(`至少一个 IDEA 实例的窗口标题无法读取，不能确认工作区「${name}」对应的实例唯一，已拒绝执行。`);
  }
  const matched = candidates.filter(candidate =>
    projectWindows(candidate).some(title => containsWorkspacePath(title, workspaceRoot!)));
  if (matched.length === 1) {
    if (projectWindows(matched[0]).length > 1) {
      throw new Error(`工作区「${name}」所在的 IDEA 进程同时打开了多个项目窗口，旧插件无法定向当前项目。请关闭其它项目窗口后重试，已拒绝执行。`);
    }
    return matched[0];
  }
  if (matched.length > 1) {
    throw new Error(`工作区「${name}」同时匹配多个 IDEA 窗口，无法唯一确定目标实例，已拒绝执行。`);
  }
  throw new Error(`无法把工作区「${name}」唯一匹配到 IDEA 实例。窗口标题必须包含当前项目的完整路径；无法验证时已拒绝执行。`);
}

export function matchConsoleEndpoint(
  consoles: ConsoleEndpoint[],
  target: LegacyEndpoint,
  _candidates: LegacyEndpoint[] = [],
): ConsoleEndpoint {
  if (!consoles.length) throw new Error('未发现 IDEA Console Reader 插件');
  if (target.pid == null) {
    throw new Error('目标 IDEA 进程标识不可用，无法可靠配对控制台端点，已拒绝读取以免返回其他项目的日志。');
  }
  const sameProcess = consoles.filter(endpoint => endpoint.pid === target.pid);
  if (sameProcess.length === 1) return sameProcess[0];
  if (sameProcess.length > 1) throw new Error('目标 IDEA 进程存在多个控制台端点，无法确定读取哪个控制台，已拒绝执行。');
  throw new Error('未发现与目标 IDEA 进程 PID 配对的控制台端点，已拒绝读取以免返回其他项目的日志。');
}

/**
 * 工具目录没有会话工作区，无法只校验某一个项目。只有当前发现的每个单窗口
 * MCP 实例都能与唯一控制台端点按 PID 配对时才声明控制台能力，避免把 A 进程的
 * MCP 与 B 进程的控制台拼成虚假的可用状态。实际会话调用仍会重新匹配项目。
 */
export function hasUniqueConsoleBinding(
  candidates: LegacyEndpoint[],
  consoles: ConsoleEndpoint[],
): boolean {
  if (!candidates.length) return false;
  return candidates.every(candidate => {
    if (projectWindows(candidate).length !== 1) return false;
    try {
      matchConsoleEndpoint(consoles, candidate, candidates);
      return true;
    } catch {
      return false;
    }
  });
}

export class IdeaUpstream {
  private readonly discover: UpstreamDiscovery;
  private readonly discoverConsole: ConsoleDiscovery;
  private lifetime = new AbortController();
  private generation = 0;
  private candidates: { values: LegacyEndpoint[]; at: number } | null = null;
  private discovering: Promise<LegacyEndpoint[]> | null = null;
  private catalog: { tools: UpstreamTool[]; at: number } | null = null;
  private readonly targetTools = new Map<string, { tools: UpstreamTool[]; at: number }>();

  constructor(discover: UpstreamDiscovery = discoverLegacyEndpoints,
    discoverConsole: ConsoleDiscovery = discoverConsoleEndpoints) {
    this.discover = discover;
    this.discoverConsole = discoverConsole;
  }

  private invalidate() {
    this.generation++;
    this.discovering = null;
    this.candidates = null;
    this.catalog = null;
    this.targetTools.clear();
  }

  reset() {
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.invalidate();
  }

  working() {
    return Boolean(this.candidates?.values.length);
  }

  operationSignal(signal?: AbortSignal) {
    return this.combinedSignal(signal);
  }

  private combinedSignal(signal?: AbortSignal) {
    return signal ? AbortSignal.any([this.lifetime.signal, signal]) : this.lifetime.signal;
  }

  private async all(force = false, signal?: AbortSignal) {
    const combined = this.combinedSignal(signal);
    throwIfAborted(combined);
    if (!force && this.candidates && Date.now() - this.candidates.at < TARGET_CACHE_MS) return this.candidates.values;
    const generation = this.generation;
    if (signal) {
      // 请求自带取消信号时不共享发现 Promise，避免一个会话断开取消其它会话的查询。
      const discoverySignal = withTimeout(combined, DISCOVERY_TIMEOUT_MS);
      const values = await waitWithSignal(this.discover(discoverySignal), discoverySignal);
      throwIfAborted(combined);
      if (generation === this.generation) this.candidates = { values, at: Date.now() };
      return values;
    }
    if (!this.discovering) {
      const discoverySignal = withTimeout(combined, DISCOVERY_TIMEOUT_MS);
      const task = this.discover(discoverySignal).then(values => {
        if (generation === this.generation) this.candidates = { values, at: Date.now() };
        return values;
      });
      this.discovering = task;
      const clear = () => { if (this.discovering === task) this.discovering = null; };
      task.then(clear, clear);
    }
    return waitWithSignal(this.discovering, combined);
  }

  async endpoints(signal?: AbortSignal) {
    return this.all(false, signal);
  }

  async consoleAvailable(signal?: AbortSignal) {
    const candidates = await this.endpoints(signal);
    if (!candidates.length) return false;
    const discovered = await this.discoverConsole(this.combinedSignal(signal));
    const consoles = discovered.map(value => typeof value === 'number' ? { port: value, pid: null } : value);
    return hasUniqueConsoleBinding(candidates, consoles);
  }

  private async target(context?: IdeaInvocationContext, options: IdeaCallOptions = {}) {
    // 执行类调用不复用 2 秒发现缓存：同一 IDEA 进程里刚打开第二个项目窗口时，
    // 旧窗口列表不足以证明目标唯一，必须重新核对后再决定是否允许选区、修改或读控制台。
    const signal = this.combinedSignal(options.signal);
    const candidates = await this.all(true, signal);
    return {
      endpoint: matchIdeaEndpoint(candidates, context?.workspaceRoot),
      candidates,
      signal,
    };
  }

  private async fetchTools(endpoint: LegacyEndpoint, signal?: AbortSignal): Promise<UpstreamTool[]> {
    const response = await fetchWithoutRedirect(`${endpoint.base}/mcp/list_tools`, {
      signal: withTimeout(this.combinedSignal(signal), 5_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const values: unknown = await response.json();
    if (!Array.isArray(values)) throw new Error('工具列表格式无效');
    return values.filter((value): value is UpstreamTool =>
      Boolean(value && typeof value === 'object' && typeof (value as { name?: unknown }).name === 'string'));
  }

  /**
   * 不给上下文时只汇总工具定义，不执行任何 IDE 操作。
   * 给定会话上下文时只读取匹配实例的工具，缓存按工作区与端点隔离。
   */
  async tools(context?: IdeaInvocationContext, signal?: AbortSignal): Promise<UpstreamTool[]> {
    const combined = this.combinedSignal(signal);
    throwIfAborted(combined);
    if (!context) {
      if (this.catalog && Date.now() - this.catalog.at < TARGET_CACHE_MS) return this.catalog.tools;
      const candidates = await this.all(false, signal);
      const merged = new Map<string, UpstreamTool>();
      for (const endpoint of candidates) {
        try {
          for (const tool of await this.fetchTools(endpoint, signal)) if (!merged.has(tool.name)) merged.set(tool.name, tool);
        } catch {
          rethrowIfCancelled(combined);
          // 一个实例暂时不可用不影响其它实例的结构发现；实际调用仍必须重新唯一匹配。
        }
      }
      const tools = [...merged.values()];
      throwIfAborted(combined);
      this.catalog = { tools, at: Date.now() };
      return tools;
    }
    let endpoint: LegacyEndpoint;
    try {
      endpoint = (await this.target(context, { signal })).endpoint;
    } catch {
      rethrowIfCancelled(combined);
      return [];
    }
    const key = `${context.workspaceRoot ?? ''}\0${endpoint.pid ?? ''}\0${endpoint.port}`;
    const cached = this.targetTools.get(key);
    if (cached && Date.now() - cached.at < TARGET_CACHE_MS) return cached.tools;
    try {
      const tools = await this.fetchTools(endpoint, signal);
      this.targetTools.set(key, { tools, at: Date.now() });
      return tools;
    } catch {
      rethrowIfCancelled(combined);
      this.invalidate();
      return [];
    }
  }

  async call(
    name: string,
    args: Record<string, unknown>,
    context?: IdeaInvocationContext,
    options: IdeaCallOptions = {},
  ) {
    if (!/^[A-Za-z0-9_]+$/u.test(name)) throw new Error('非法工具名');
    const { endpoint, signal } = await this.target(context, options);
    let response: Response;
    try {
      response = await fetchWithoutRedirect(`${endpoint.base}/mcp/${name}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(args),
        signal: withTimeout(signal, TOOL_CALL_TIMEOUT_MS),
      });
    } catch (error) {
      if (signal.aborted) throw abortReason(signal);
      if (options.signal?.aborted || this.lifetime.signal.aborted) throw abortReason(signal);
      this.invalidate();
      throw new Error('无法连接 IDEA MCP 服务，请确认对应项目已在 IDEA 中打开且兼容插件已启用。');
    }
    if (!response.ok) {
      throwIfAborted(signal);
      if (response.status >= 500 && response.status !== 503) this.invalidate();
      throw new Error(`IDEA 工具调用失败（HTTP ${response.status}）`);
    }
    let payload: { status?: unknown; error?: unknown };
    try {
      payload = await response.json() as { status?: unknown; error?: unknown };
    } catch {
      throwIfAborted(signal);
      throw new Error('IDEA 工具返回格式无效');
    }
    if (payload.error) throw new Error(String(payload.error));
    return payload.status == null ? '' : String(payload.status);
  }

  async selection(context?: IdeaInvocationContext, options: IdeaCallOptions = {}): Promise<IdeaSelectionResult> {
    try {
      const text = await this.call('get_selected_in_editor_text', {}, context, options);
      if (!text.trim()) return { ok: false, text: '', source: null, message: 'IDEA 当前没有选中代码，请选中一段代码后重试。' };
      return { ok: true, text, source: 'editor', message: '已读取 IDEA 编辑器中的原生选区。' };
    } catch (error) {
      return { ok: false, text: '', source: null, message: error instanceof Error ? error.message : '读取选区失败' };
    }
  }

  async consoleText(tail = 200, context?: IdeaInvocationContext, options: Pick<IdeaCallOptions, 'signal'> = {}) {
    const { endpoint, candidates, signal } = await this.target(context, { signal: options.signal });
    const discovered = await this.discoverConsole(signal);
    throwIfAborted(signal);
    const consoles = discovered.map(value => typeof value === 'number' ? { port: value, pid: null } : value);
    const consoleEndpoint = matchConsoleEndpoint(consoles, endpoint, candidates);
    const safeTail = Math.max(0, Math.trunc(tail));
    let response: Response;
    try {
      response = await fetchWithoutRedirect(`http://127.0.0.1:${consoleEndpoint.port}/console?tail=${safeTail}`, {
        signal: withTimeout(signal, 5_000),
      });
    } catch {
      throwIfAborted(signal);
      throw new Error('无法连接 IDEA 控制台插件，请确认 IDEA 正在运行且 Console Reader 已启用。');
    }
    throwIfAborted(signal);
    if (!response.ok) throw new Error(`读取 IDEA 控制台失败（HTTP ${response.status}）`);
    try {
      return await response.text();
    } catch {
      throwIfAborted(signal);
      throw new Error('读取 IDEA 控制台响应失败');
    }
  }
}
