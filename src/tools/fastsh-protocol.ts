export const FASTSH_TOOL_NAMES = ['run', 'run_batch', 'session'] as const;
export type FastshToolName = typeof FASTSH_TOOL_NAMES[number];

export type FastshToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export type FastshProtocolIdentity = {
  protocol: 'fastsh-mcp';
  schemaRevision: '1.5-2.x';
};

export type FastshBatchJob = {
  index: number;
  id?: string;
  command: string;
  cwd?: string;
  timeoutMs?: number;
  after: string[];
  afterAny: string[];
};

export type ParsedFastshCall =
  | { kind: 'run'; command: string; cwd?: string; timeoutMs?: number }
  | { kind: 'run_batch'; cwd?: string; timeoutMs?: number; jobs: FastshBatchJob[] }
  | {
    kind: 'session';
    action: 'start' | 'read' | 'write' | 'kill' | 'list';
    id?: string;
    command?: string;
    cwd?: string;
    input?: string;
    timeoutMs?: number;
  };

export type ParsedFastshToolCall =
  | { ok: true; call: ParsedFastshCall }
  | { ok: false; reason: string };

const runKeys = new Set(['cmd', 'cwd', 'timeout_ms', 'compact', 'max_output_bytes']);
const batchKeys = new Set([
  'cmds', 'jobs', 'cwd', 'timeout_ms', 'max_concurrency', 'max_output_bytes', 'compact', 'fail_fast',
]);
const batchJobKeys = new Set([
  'id', 'cmd', 'cwd', 'timeout_ms', 'after', 'after_any', 'reserve_output_bytes',
]);
const sessionKeys = new Set([
  'action', 'id', 'cmd', 'cwd', 'input', 'wait_ms', 'wait_for', 'timeout_ms', 'max_output_bytes',
]);
const sessionActions = ['start', 'read', 'write', 'kill', 'list'] as const;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function schemaTypeMatches(schema: unknown, expected: 'string' | 'boolean' | 'number' | 'integer' | 'array' | 'object') {
  const value = object(schema);
  if (!value) return false;
  const types = Array.isArray(value.type) ? value.type : [value.type];
  if (expected === 'number') return types.includes('number') || types.includes('integer');
  return types.includes(expected);
}

function properties(schema: Record<string, unknown>) {
  return object(schema.properties) ?? {};
}

function requiredFields(schema: Record<string, unknown>) {
  return Array.isArray(schema.required) ? schema.required.filter((item): item is string => typeof item === 'string') : [];
}

function exactKeys(actual: Record<string, unknown>, allowed: Set<string>) {
  return Object.keys(actual).every(key => allowed.has(key));
}

function stringArraySchema(schema: unknown) {
  const value = object(schema);
  return schemaTypeMatches(value, 'array') && schemaTypeMatches(value?.items, 'string');
}

function validateToolSchemas(tools: Map<string, FastshToolDefinition>) {
  const run = tools.get('run');
  const batch = tools.get('run_batch');
  const session = tools.get('session');
  if (!run || !batch || !session) return false;

  const runSchema = object(run.inputSchema);
  const batchSchema = object(batch.inputSchema);
  const sessionSchema = object(session.inputSchema);
  if (!runSchema || !batchSchema || !sessionSchema ||
      !schemaTypeMatches(runSchema, 'object') || !schemaTypeMatches(batchSchema, 'object') ||
      !schemaTypeMatches(sessionSchema, 'object')) return false;

  const runProps = properties(runSchema);
  const batchProps = properties(batchSchema);
  const sessionProps = properties(sessionSchema);
  if (!exactKeys(runProps, runKeys) || !exactKeys(batchProps, batchKeys) || !exactKeys(sessionProps, sessionKeys) ||
      !requiredFields(runSchema).includes('cmd') || !schemaTypeMatches(runProps.cmd, 'string') ||
      runProps.cwd !== undefined && !schemaTypeMatches(runProps.cwd, 'string') ||
      runProps.timeout_ms !== undefined && !schemaTypeMatches(runProps.timeout_ms, 'integer') ||
      runProps.compact !== undefined && !schemaTypeMatches(runProps.compact, 'boolean') ||
      runProps.max_output_bytes !== undefined && !schemaTypeMatches(runProps.max_output_bytes, 'integer')) return false;

  if (batchProps.cmds !== undefined && !stringArraySchema(batchProps.cmds) ||
      batchProps.cwd !== undefined && !schemaTypeMatches(batchProps.cwd, 'string') ||
      batchProps.timeout_ms !== undefined && !schemaTypeMatches(batchProps.timeout_ms, 'integer') ||
      batchProps.max_concurrency !== undefined && !schemaTypeMatches(batchProps.max_concurrency, 'integer') ||
      batchProps.max_output_bytes !== undefined && !schemaTypeMatches(batchProps.max_output_bytes, 'integer') ||
      batchProps.compact !== undefined && !schemaTypeMatches(batchProps.compact, 'boolean') ||
      batchProps.fail_fast !== undefined && !schemaTypeMatches(batchProps.fail_fast, 'boolean')) return false;
  if (batchProps.jobs !== undefined) {
    const jobs = object(batchProps.jobs);
    const job = object(jobs?.items);
    if (!schemaTypeMatches(jobs, 'array') || !job || !schemaTypeMatches(job, 'object')) return false;
    const jobProps = properties(job);
    if (!exactKeys(jobProps, batchJobKeys) || !requiredFields(job).includes('cmd') ||
        !schemaTypeMatches(jobProps.cmd, 'string') ||
        jobProps.id !== undefined && !schemaTypeMatches(jobProps.id, 'string') ||
        jobProps.cwd !== undefined && !schemaTypeMatches(jobProps.cwd, 'string') ||
        jobProps.timeout_ms !== undefined && !schemaTypeMatches(jobProps.timeout_ms, 'integer') ||
        jobProps.after !== undefined && !stringArraySchema(jobProps.after) ||
        jobProps.after_any !== undefined && !stringArraySchema(jobProps.after_any) ||
        jobProps.reserve_output_bytes !== undefined && !schemaTypeMatches(jobProps.reserve_output_bytes, 'integer')) return false;
  }

  const action = object(sessionProps.action);
  const actionValues = Array.isArray(action?.enum) ? action.enum : [];
  if (!requiredFields(sessionSchema).includes('action') || !schemaTypeMatches(action, 'string') ||
      actionValues.length !== sessionActions.length ||
      !sessionActions.every(value => actionValues.includes(value)) ||
      sessionProps.id !== undefined && !schemaTypeMatches(sessionProps.id, 'string') ||
      sessionProps.cmd !== undefined && !schemaTypeMatches(sessionProps.cmd, 'string') ||
      sessionProps.cwd !== undefined && !schemaTypeMatches(sessionProps.cwd, 'string') ||
      sessionProps.input !== undefined && !schemaTypeMatches(sessionProps.input, 'string') ||
      sessionProps.wait_ms !== undefined && !schemaTypeMatches(sessionProps.wait_ms, 'integer') ||
      sessionProps.wait_for !== undefined && !schemaTypeMatches(sessionProps.wait_for, 'string') ||
      sessionProps.timeout_ms !== undefined && !schemaTypeMatches(sessionProps.timeout_ms, 'integer') ||
      sessionProps.max_output_bytes !== undefined && !schemaTypeMatches(sessionProps.max_output_bytes, 'integer')) return false;

  return true;
}

/**
 * fastsh 的 MCP 握手不暴露版本号，因此身份来自三个官方工具同时匹配的输入 schema 与行为描述。
 * 服务显示名和命令名都不参与判断，避免把同名的普通 exec MCP 当作 fastsh。
 */
export function identifyFastshTools(tools: readonly FastshToolDefinition[]): FastshProtocolIdentity | undefined {
  const byName = new Map(tools.map(tool => [tool.name, tool]));
  if (byName.size !== FASTSH_TOOL_NAMES.length || !FASTSH_TOOL_NAMES.every(name => byName.has(name))) return undefined;
  const run = byName.get('run')!;
  const batch = byName.get('run_batch')!;
  const session = byName.get('session')!;
  if (!/(?:posix|bash|multi-line script)/iu.test(run.description) ||
      !/(?:fast|built-ins?|windows program)/iu.test(run.description) ||
      !/(?:commands? in parallel|parallel .*commands)/iu.test(batch.description) ||
      !/(?:dag|dependenc|cmds)/iu.test(batch.description) ||
      !/(?:servers?|repl|jobs?)/iu.test(session.description) ||
      !/(?:start|read|write|kill|list)/iu.test(session.description)) return undefined;
  if (!validateToolSchemas(byName)) return undefined;
  return { protocol: 'fastsh-mcp', schemaRevision: '1.5-2.x' };
}

function positiveInteger(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;
}

function supplied(value: unknown) {
  return value !== undefined && value !== null;
}

function validCommand(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 16_384 && !value.includes('\0');
}

function invalid(reason: string): ParsedFastshToolCall {
  return { ok: false, reason };
}

export function parseFastshToolCall(toolName: string, input: unknown): ParsedFastshToolCall {
  const args = object(input);
  if (!args) return invalid('参数不是对象');
  if (toolName === 'run') {
    if (!exactKeys(args, runKeys) || !validCommand(args.cmd) ||
        supplied(args.cwd) && typeof args.cwd !== 'string' ||
        supplied(args.timeout_ms) && !positiveInteger(args.timeout_ms, 24 * 60 * 60_000) ||
        supplied(args.compact) && typeof args.compact !== 'boolean' ||
        supplied(args.max_output_bytes) && !positiveInteger(args.max_output_bytes, 16 * 1024 * 1024)) {
      return invalid('run 参数与官方 schema 不匹配');
    }
    return { ok: true, call: {
      kind: 'run', command: args.cmd,
      ...(supplied(args.cwd) ? { cwd: args.cwd as string } : {}),
      ...(supplied(args.timeout_ms) ? { timeoutMs: args.timeout_ms as number } : {}),
    } };
  }
  if (toolName === 'run_batch') {
    if (!exactKeys(args, batchKeys) ||
        supplied(args.cwd) && typeof args.cwd !== 'string' ||
        supplied(args.timeout_ms) && !positiveInteger(args.timeout_ms, 24 * 60 * 60_000) ||
        supplied(args.max_concurrency) && !positiveInteger(args.max_concurrency, 256) ||
        supplied(args.max_output_bytes) && !positiveInteger(args.max_output_bytes, 16 * 1024 * 1024) ||
        supplied(args.compact) && typeof args.compact !== 'boolean' ||
        supplied(args.fail_fast) && typeof args.fail_fast !== 'boolean') {
      return invalid('run_batch 参数与官方 schema 不匹配');
    }
    const jobs: FastshBatchJob[] = [];
    if (supplied(args.cmds)) {
      if (!Array.isArray(args.cmds)) return invalid('run_batch.cmds 必须是字符串数组');
      for (const command of args.cmds) {
        if (!validCommand(command)) return invalid('run_batch 包含无效命令');
        jobs.push({ index: jobs.length, command, after: [], afterAny: [] });
      }
    }
    if (supplied(args.jobs)) {
      if (!Array.isArray(args.jobs)) return invalid('run_batch.jobs 必须是数组');
      for (const value of args.jobs) {
        const job = object(value);
        if (!job || !exactKeys(job, batchJobKeys) || !validCommand(job.cmd) ||
            supplied(job.id) && typeof job.id !== 'string' ||
            supplied(job.cwd) && typeof job.cwd !== 'string' ||
            supplied(job.timeout_ms) && !positiveInteger(job.timeout_ms, 24 * 60 * 60_000) ||
            supplied(job.after) && (!Array.isArray(job.after) || !job.after.every(item => typeof item === 'string')) ||
            supplied(job.after_any) && (!Array.isArray(job.after_any) || !job.after_any.every(item => typeof item === 'string')) ||
            supplied(job.reserve_output_bytes) && !positiveInteger(job.reserve_output_bytes, 16 * 1024 * 1024)) {
          return invalid('run_batch.jobs 参数与官方 schema 不匹配');
        }
        jobs.push({
          index: jobs.length,
          command: job.cmd,
          ...(supplied(job.id) ? { id: job.id as string } : {}),
          ...(supplied(job.cwd) ? { cwd: job.cwd as string } : {}),
          ...(supplied(job.timeout_ms) ? { timeoutMs: job.timeout_ms as number } : {}),
          after: job.after ? [...job.after] : [],
          afterAny: job.after_any ? [...job.after_any] : [],
        });
      }
    }
    if (!jobs.length || jobs.length > 256) return invalid('run_batch 需要 1 到 256 条命令');
    const ids = new Set<string>();
    const caseInsensitiveIds = new Set<string>();
    for (const job of jobs) {
      if (job.id === undefined) continue;
      const lower = job.id.toLowerCase();
      if (!/^[A-Za-z0-9_]{1,64}$/u.test(job.id) || caseInsensitiveIds.has(lower)) {
        return invalid('run_batch 任务 id 无效或重复');
      }
      ids.add(job.id);
      caseInsensitiveIds.add(lower);
    }
    const graph = new Map<string, string[]>();
    for (const job of jobs) {
      const deps = [...job.after, ...job.afterAny];
      if (deps.length && !job.id || deps.some(id => !ids.has(id) || id === job.id)) {
        return invalid('run_batch 包含无效或自引用的任务依赖');
      }
      if (job.id !== undefined) graph.set(job.id, deps);
    }
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const cyclic = (id: string): boolean => {
      if (visiting.has(id)) return true;
      if (visited.has(id)) return false;
      visiting.add(id);
      if ((graph.get(id) ?? []).some(cyclic)) return true;
      visiting.delete(id);
      visited.add(id);
      return false;
    };
    if ([...graph.keys()].some(cyclic)) return invalid('run_batch 任务依赖存在环');
    return { ok: true, call: {
      kind: 'run_batch', jobs,
      ...(supplied(args.cwd) ? { cwd: args.cwd as string } : {}),
      ...(supplied(args.timeout_ms) ? { timeoutMs: args.timeout_ms as number } : {}),
    } };
  }
  if (toolName === 'session') {
    if (!exactKeys(args, sessionKeys) || typeof args.action !== 'string' ||
        !(sessionActions as readonly string[]).includes(args.action) ||
        supplied(args.id) && typeof args.id !== 'string' ||
        supplied(args.cmd) && typeof args.cmd !== 'string' ||
        supplied(args.cwd) && typeof args.cwd !== 'string' ||
        supplied(args.input) && typeof args.input !== 'string' ||
        supplied(args.wait_ms) && !positiveInteger(args.wait_ms, 170_000) ||
        supplied(args.wait_for) && typeof args.wait_for !== 'string' ||
        supplied(args.timeout_ms) && !positiveInteger(args.timeout_ms, 170_000) ||
        supplied(args.max_output_bytes) && !positiveInteger(args.max_output_bytes, 16 * 1024 * 1024)) {
      return invalid('session 参数与官方 schema 不匹配');
    }
    const action = args.action as 'start' | 'read' | 'write' | 'kill' | 'list';
    if (action === 'start' && !validCommand(args.cmd) ||
        (action === 'read' || action === 'write' || action === 'kill') &&
          (typeof args.id !== 'string' || !/^s\d+$/u.test(args.id)) ||
        action === 'write' && typeof args.input !== 'string') return invalid('session 操作缺少必需参数');
    return { ok: true, call: {
      kind: 'session', action,
      ...(supplied(args.id) ? { id: args.id as string } : {}),
      ...(supplied(args.cmd) ? { command: args.cmd as string } : {}),
      ...(supplied(args.cwd) ? { cwd: args.cwd as string } : {}),
      ...(supplied(args.input) ? { input: args.input as string } : {}),
      ...(supplied(args.timeout_ms) ? { timeoutMs: args.timeout_ms as number } : {}),
    } };
  }
  return invalid('不是 fastsh 工具');
}

/** 调用方未提供 cwd 时显式固定到当前 CreaOne 工作目录，绝不依赖 MCP 进程启动目录。 */
export function normalizeFastshInput(toolName: string, input: unknown, defaultCwd: string): Record<string, unknown> {
  const source = object(input);
  if (!source || (toolName !== 'run' && toolName !== 'run_batch' && toolName !== 'session')) return object(input) ?? {};
  const normalized = { ...source };
  if (normalized.cwd === null) delete normalized.cwd;
  if (toolName === 'session' && normalized.action !== 'start') return normalized;
  if (typeof normalized.cwd === 'string') return normalized;
  return { ...normalized, cwd: defaultCwd };
}

export type FastshRootConfiguration =
  | { kind: 'none' }
  | { kind: 'absolute'; root: string }
  | { kind: 'invalid'; reason: string };

export function extractFastshRootConfiguration(args: readonly string[], env: Record<string, string> | undefined): FastshRootConfiguration {
  let value: string | undefined;
  let source = 'FASTSH_ROOT';
  let rootFlagSeen = false;
  const mcp = args.findIndex(arg => arg.toLowerCase() === 'mcp');
  const serverArgs = mcp >= 0 ? args.slice(mcp + 1) : args;
  for (let index = 0; index < serverArgs.length; index++) {
    const arg = serverArgs[index];
    if (arg === '--root') {
      rootFlagSeen = true;
      value = serverArgs[index + 1];
      source = '--root';
      index++;
    } else if (arg.startsWith('--root=')) {
      rootFlagSeen = true;
      value = arg.slice('--root='.length);
      source = '--root';
    }
  }
  if (rootFlagSeen && value === undefined) return { kind: 'invalid', reason: '--root 缺少参数值' };
  if (value === undefined) {
    const entry = Object.entries(env ?? {}).find(([key]) => key.toLowerCase() === 'fastsh_root');
    value = entry?.[1];
  }
  if (value === undefined) return { kind: 'none' };
  if (!value || value.includes('\0')) return { kind: 'invalid', reason: `${source} 为空或包含空字符` };
  const normalized = normalizeWindowsPath(value, undefined);
  if (!normalized.ok) return { kind: 'invalid', reason: `${source} 不是可验证的 Windows 绝对路径：${normalized.reason}` };
  if (!normalized.path) return { kind: 'invalid', reason: `${source} 不是绝对路径` };
  return { kind: 'absolute', root: normalized.path };
}

type NormalizedWindowsPath = { ok: true; path?: string } | { ok: false; reason: string };

function splitWindowsPath(path: string): { drive: string; segments: string[] } | undefined {
  const portable = path.replaceAll('\\', '/');
  const drive = /^([A-Za-z]):\/(.*)$/u.exec(portable);
  let driveName: string;
  let rest: string;
  if (drive) {
    driveName = drive[1].toUpperCase();
    rest = drive[2];
  } else {
    const msys = /^\/([A-Za-z])\/(.*)$/u.exec(portable);
    if (!msys) return undefined;
    driveName = msys[1].toUpperCase();
    rest = msys[2];
  }
  const segments: string[] = [];
  for (const raw of rest.split('/')) {
    if (!raw || raw === '.') continue;
    if (raw === '..') {
      if (!segments.length) return undefined;
      segments.pop();
      continue;
    }
    if (/[\x00-\x1f<>:"|?*]/u.test(raw) || /[. ]$/u.test(raw) ||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(raw)) return undefined;
    segments.push(raw);
  }
  return { drive: driveName, segments };
}

/**
 * 仅做词法级 Windows 路径归一化，不访问磁盘。盘符大小写无关，保留空格和 Unicode；
 * UNC、设备路径、盘符相对路径和无法判断的根相对路径会被拒绝。
 */
export function normalizeWindowsPath(input: string, base: string | undefined): NormalizedWindowsPath {
  const value = input;
  if (!value.trim()) return base ? normalizeWindowsPath(base, undefined) : { ok: false, reason: '路径为空' };
  if (input.includes('\0') || /[\r\n]/u.test(input) || /^(?:\\\\|\\\/|\/\/|[\\/]{2}[?.][\\/])/u.test(value)) {
    return { ok: false, reason: '不支持 UNC、设备路径或控制字符' };
  }
  if (/^[A-Za-z]:(?![\\/])/u.test(value) || /^[\\/](?![A-Za-z][\\/])/u.test(value)) {
    return { ok: false, reason: '不支持盘符相对或无线索的根相对路径' };
  }
  const absolute = /^(?:[A-Za-z]:[\\/]|\/[A-Za-z]\/)/u.test(value);
  if (!absolute) {
    if (!base) return { ok: false, reason: '缺少绝对基准目录' };
    const normalizedBase = splitWindowsPath(base);
    if (!normalizedBase) return { ok: false, reason: '基准目录不是绝对 Windows 路径' };
    const relative = value.replaceAll('\\', '/');
    const parts = relative.split('/');
    const segments = [...normalizedBase.segments];
    for (const part of parts) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (!segments.length) return { ok: false, reason: '路径越过盘符根目录' };
        segments.pop();
      } else {
        if (/[\x00-\x1f<>:"|?*]/u.test(part) || /[. ]$/u.test(part) ||
            /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part)) {
          return { ok: false, reason: '路径包含无效 Windows 段' };
        }
        segments.push(part);
      }
    }
    return { ok: true, path: `${normalizedBase.drive}:\\${segments.join('\\')}` };
  }
  const parsed = splitWindowsPath(value);
  return parsed ? { ok: true, path: `${parsed.drive}:\\${parsed.segments.join('\\')}` } : { ok: false, reason: '路径格式无效' };
}

export function isWindowsPathWithin(root: string, candidate: string) {
  const parsedRoot = splitWindowsPath(root);
  const parsedCandidate = splitWindowsPath(candidate);
  if (!parsedRoot || !parsedCandidate || parsedRoot.drive !== parsedCandidate.drive) return false;
  if (parsedCandidate.segments.length < parsedRoot.segments.length) return false;
  return parsedRoot.segments.every((segment, index) =>
    segment.toLocaleLowerCase('en-US') === parsedCandidate.segments[index].toLocaleLowerCase('en-US'));
}

export function resolveFastshCwd(input: string | undefined, base: string): NormalizedWindowsPath {
  return normalizeWindowsPath(input ?? base, base);
}

export function countFastshCommands(call: ParsedFastshCall): number {
  if (call.kind === 'run') return 1;
  if (call.kind === 'run_batch') return call.jobs.length;
  return call.action === 'start' ? 1 : 0;
}

/** 提取 fastsh MCP 结果中的正文文本。 */
export function fastshResultText(result: unknown): string {
  const content = (result as { content?: Array<{ type?: string; text?: string }> } | null)?.content;
  if (!Array.isArray(content)) return '';
  return content.filter(item => item?.type === 'text').map(item => item.text ?? '').join('\n');
}

/** 取 fastsh 追加在结果末尾的最后一个计时页脚（`[<ms>ms · ...]`）的内容。 */
function fastshLastTimingFooter(text: string): string | undefined {
  let footer: string | undefined;
  for (const match of text.matchAll(/\[\d+(?:\.\d+)?ms\s+·([^\]]*)\]/gu)) footer = match[1].trim();
  return footer;
}

/** 官方 v2.x 的 `run` 转交通知，只出现在结果最前面（命令输出之前）。 */
const fastshRunHandoverNotice =
  /^NOT FINISHED: still running as session (s\d+) after \d+(?:\.\d+)? s\. Do not run it again, and start nothing that writes the same files before it ends\./u;

/** 官方 v2.x 的 `run_batch` 转交通知，同样只出现在结果最前面。 */
const fastshBatchHandoverNotice =
  /^NOT FINISHED: still running: ((?:#\d+ as session s\d+)(?:, #\d+ as session s\d+)*)(?: \(jobs:[^\n]*?\))?\. Do not run it again, and start nothing that writes the same files before it ends\./u;

/**
 * 只有「官方转交通知前缀」与「fastsh 追加的最后一个计时页脚里的转交提示」同时成立时才算后台会话。
 * 命令输出（例如检索结果或读出的历史日志）里出现的同类文字不会同时占据这两个协议位置。
 */
function fastshHandoverSession(text: string, footer: string | undefined) {
  const id = fastshRunHandoverNotice.exec(text)?.[1];
  if (!id || !footer) return undefined;
  return new RegExp(`(?:^|\\s·\\s)still running as session ${id}(?=\\s·|$)`, 'u').test(footer) ? id : undefined;
}

/** fastsh 在每次工具结果尾部报告内部执行耗时；取最后一个标记以覆盖批量的汇总行。 */
export function fastshReportedDurationMs(result: unknown): number | undefined {
  const text = fastshResultText(result);
  let duration: number | undefined;
  for (const match of text.matchAll(/\[(\d+(?:\.\d+)?)ms\s+·/giu)) {
    duration = Math.round(Number(match[1]));
  }
  return Number.isFinite(duration) ? duration : undefined;
}

/** v2.x 的批次页脚包含总任务数、失败数和跳过数；逐项内容与状态仍保留在原始输出中。 */
export function fastshBatchOutcome(result: unknown): {
  totalCount: number; failedCount: number; skippedCount: number;
} | undefined {
  const text = fastshResultText(result);
  const matches = [...text.matchAll(/\[(\d+(?:\.\d+)?)ms\s+·\s+(\d+)\s+jobs([^\]]*)\]/giu)];
  const match = matches.at(-1);
  if (!match) return undefined;
  const tail = match[3];
  return {
    totalCount: Number(match[2]),
    failedCount: Number(/(?:^|\s·\s)(\d+)\s+failed(?=\s·|$)/iu.exec(tail)?.[1] ?? 0),
    skippedCount: Number(/(?:^|\s·\s)(\d+)\s+skipped(?=\s·|$)/iu.exec(tail)?.[1] ?? 0),
  };
}

/** 输出被截断、裁剪或转存到溢出文件时 fastsh 会写入的标记。 */
const fastshTruncatedMarker =
  /\[(?:truncated|showing lines|capped:|batch output capped|output capped|full (?:output|batch) saved to:|slice output truncated)/iu;

/**
 * 按官方 v2.x 回执解析 run 结果：
 * - 尾部 `[<ms>ms · ... · exit N]` 给出真实退出码；`isError=false` 也可能是 `rg` 无匹配的 exit 1。
 * - `timed out` 表示被超时终止，此时不伪造退出码。
 * - `still running as session sN` 表示命令被转交为后台会话，本次调用未完成。
 * - 无法确认的状态一律保留为 null / 未知，不默认成功。
 */
export function parseFastshRunResult(result: unknown): {
  text: string;
  exitCode: number | null;
  timedOut: boolean;
  truncated: boolean;
  sessionId?: string;
} {
  const text = fastshResultText(result);
  const isError = (result as { isError?: boolean } | null)?.isError === true;
  const footer = fastshLastTimingFooter(text);
  const sessionId = fastshHandoverSession(text, footer);
  const truncated = fastshTruncatedMarker.test(text);
  const timedOutFooter = footer !== undefined && /(?:^|\s·\s)timed out(?=\s·|$)/u.test(footer);
  const exit = footer !== undefined ? /(?:^|\s·\s)exit (\d+)(?=\s·|$)/u.exec(footer) : undefined;
  const errorFooter = footer !== undefined && /(?:^|\s·\s)error(?=\s·|$)/u.test(footer);
  let exitCode: number | null;
  if (exit) exitCode = Number(exit[1]);
  else if (timedOutFooter || sessionId || isError) exitCode = null;
  else if (footer !== undefined && !errorFooter) exitCode = 0;
  else exitCode = null;
  return {
    text, exitCode, timedOut: timedOutFooter || Boolean(sessionId), truncated,
    ...(sessionId ? { sessionId } : {}),
  };
}

/**
 * 从 `run_batch` 回执中提取被转交为后台会话的任务。
 * 复核官方批量页脚（最后一个计时页脚是 `[<ms>ms · N jobs · ...]`），避免把普通输出里的同名文字当成回执。
 */
export function fastshBatchSessions(result: unknown): Array<{ index: number; sessionId: string }> {
  const text = fastshResultText(result);
  const notice = fastshBatchHandoverNotice.exec(text);
  if (!notice) return [];
  const footer = fastshLastTimingFooter(text);
  if (!footer || !/^\d+ jobs(?:\s·\s|$)/u.test(footer)) return [];
  const sessions: Array<{ index: number; sessionId: string }> = [];
  for (const match of notice[1].matchAll(/#(\d+) as session (s\d+)/gu)) {
    sessions.push({ index: Number(match[1]), sessionId: match[2] });
  }
  return sessions;
}

/**
 * 官方 session kill 回执把确认信息作为最后一块页脚追加在结果末尾：
 * `session <id> (pid N) killed\n[<ms>ms · session <id> killed...]`。
 * 只认结尾的完整页脚，避免会话输出、历史日志或错误文本里的同名句子被当成清理确认。
 */
export function fastshKillConfirmed(result: unknown, sessionId: string): boolean {
  if (!/^s\d+$/u.test(sessionId)) return false;
  const text = fastshResultText(result).trimEnd();
  return new RegExp(
    `(?:^|\\n)session ${sessionId} \\(pid \\d+\\) killed\\n` +
    `\\[\\d+(?:\\.\\d+)?ms\\s+·\\s+session ${sessionId} killed(?:\\s·[^\\]]*)?\\]$`,
    'u',
  ).test(text);
}
