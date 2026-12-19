import type {
  WorkflowOperationKind, WorkflowReviewIssue, WorkflowReviewIssueImpact, WorkflowTraceEntry,
} from '../src/shared/contract.ts';

export type WorkflowReviewSeverity = WorkflowReviewIssue['severity'] | 'unknown';
export type WorkflowReviewOwner = WorkflowReviewIssue['owner'] | 'unknown';

export interface WorkflowReviewIssueView {
  id: string;
  severity: WorkflowReviewSeverity;
  owner: WorkflowReviewOwner;
  file?: string;
  /** 问题所在行号（从 1 开始）；审测没有给出时缺省。 */
  line?: number;
  /** 审测引用的代码、日志或测试输出片段。 */
  evidence?: string;
  /** 问题影响面；旧记录或模型未标明时缺省。 */
  impact?: WorkflowReviewIssueImpact;
  summary: string;
  suggestion?: string;
  sourceNodeId?: string;
  sourceTitle?: string;
}

export interface WorkflowReviewOutputView {
  passed: boolean;
  summary: string;
  issues: WorkflowReviewIssueView[];
}

export interface WorkflowReviewIssueSummary {
  total: number;
  actionable: number;
  blocker: number;
  major: number;
  minor: number;
  unknown: number;
  owners: Array<{ owner: WorkflowReviewOwner; label: string; count: number }>;
}

const severities = new Set<WorkflowReviewSeverity>(['blocker', 'major', 'minor']);
const owners = new Set<WorkflowReviewOwner>(['frontend', 'backend', 'contract', 'unknown']);

export function workflowIssueSeverityLabel(value: WorkflowReviewSeverity) {
  if (value === 'blocker') return '阻断';
  if (value === 'major') return '严重';
  if (value === 'minor') return '次要';
  return '待分级';
}

/** 是否阻塞交付只看严重级别：blocker 阻塞，major 须处理后才能放行，minor 不阻塞。 */
export function workflowIssueBlockingLabel(value: WorkflowReviewSeverity) {
  if (value === 'blocker') return '阻塞交付';
  if (value === 'major') return '须处理';
  if (value === 'minor') return '不阻塞';
  return '待分级';
}

export function workflowIssueImpactLabel(value: WorkflowReviewIssueImpact | undefined) {
  if (value === 'style') return '仅样式';
  if (value === 'behavior') return '影响运行行为';
  if (value === 'contract') return '影响接口契约';
  return '影响面未标明';
}

/** 问题的位置：文件加行号；两者都没有时如实说明审测没有给出位置。 */
export function workflowIssueLocation(issue: Pick<WorkflowReviewIssueView, 'file' | 'line'>) {
  if (issue.file) return issue.file + (issue.line ? ':' + issue.line : '');
  return '位置未标明';
}

export function workflowIssueOwnerLabel(value: WorkflowReviewOwner) {
  if (value === 'frontend') return '前端';
  if (value === 'backend') return '后端';
  if (value === 'contract') return '契约';
  return '未标明责任方';
}

/** 把运行时保存或模型输出的审测问题归一为同一种展示结构；无法识别责任方时明确标为未知。 */
export function toWorkflowReviewIssueView(value: Partial<WorkflowReviewIssue>): WorkflowReviewIssueView | null {
  const summary = typeof value.summary === 'string' ? value.summary.trim() : '';
  if (!summary) return null;
  const severity = value.severity && severities.has(value.severity) ? value.severity : 'unknown';
  const owner = value.owner && owners.has(value.owner) ? value.owner : 'unknown';
  const file = typeof value.file === 'string' ? value.file.trim() : '';
  const line = typeof value.line === 'number' && Number.isInteger(value.line) && value.line > 0 ? value.line : undefined;
  const evidence = typeof value.evidence === 'string' ? value.evidence.trim() : '';
  const suggestion = typeof value.suggestion === 'string' ? value.suggestion.trim() : '';
  const sourceTitle = typeof value.sourceTitle === 'string' ? value.sourceTitle.trim() : '';
  return {
    id: typeof value.id === 'string' && value.id.trim() ? value.id.trim() : 'issue',
    severity,
    owner,
    summary,
    ...(file && { file }),
    ...(line && { line }),
    ...(evidence && { evidence }),
    ...(value.impact && { impact: value.impact }),
    ...(suggestion && { suggestion }),
    ...(value.sourceNodeId && { sourceNodeId: value.sourceNodeId }),
    ...(sourceTitle && { sourceTitle })
  };
}

function parseCandidate(candidate: string): WorkflowReviewOutputView | null {
  try {
    const parsed = JSON.parse(candidate) as {
      passed?: unknown;
      summary?: unknown;
      issues?: unknown;
    };
    if (!parsed || typeof parsed !== 'object' || typeof parsed.summary !== 'string' || !Array.isArray(parsed.issues)) {
      return null;
    }
    const issues = parsed.issues
      .filter((item): item is Partial<WorkflowReviewIssue> => Boolean(item && typeof item === 'object'))
      .map(toWorkflowReviewIssueView)
      .filter((item): item is WorkflowReviewIssueView => Boolean(item));
    return {
      passed: parsed.passed === true,
      summary: parsed.summary,
      issues
    };
  } catch {
    return null;
  }
}

/** 从审测阶段的原始输出中解析结构化结论，兼容 JSON 围栏和模型附带的前后说明。 */
export function parseWorkflowReviewOutput(raw: string): WorkflowReviewOutputView | null {
  const text = raw.trim();
  if (!text) return null;
  const candidates: string[] = [];
  const fenced = /```(?:json)?\s*\n([\s\S]*?)```/iu.exec(text);
  if (fenced?.[1]) candidates.push(fenced[1]);
  candidates.push(text);
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) candidates.push(text.slice(start, end + 1));
  for (const candidate of candidates) {
    const parsed = parseCandidate(candidate.trim());
    if (parsed) return parsed;
  }
  return null;
}

/** 汇总需处理数量、严重程度和责任方，供横幅、问题单和导出共用。 */
export function summarizeWorkflowReviewIssues(
  issues: readonly WorkflowReviewIssueView[]
): WorkflowReviewIssueSummary {
  const counts = new Map<WorkflowReviewOwner, number>();
  let blocker = 0;
  let major = 0;
  let minor = 0;
  let unknown = 0;
  for (const issue of issues) {
    if (issue.severity === 'blocker') blocker += 1;
    else if (issue.severity === 'major') major += 1;
    else if (issue.severity === 'minor') minor += 1;
    else unknown += 1;
    counts.set(issue.owner, (counts.get(issue.owner) ?? 0) + 1);
  }
  return {
    total: issues.length,
    actionable: blocker + major,
    blocker,
    major,
    minor,
    unknown,
    owners: [...counts.entries()]
      .map(([owner, count]) => ({ owner, label: workflowIssueOwnerLabel(owner), count }))
      .sort((left, right) => right.count - left.count || left.label.localeCompare(right.label, 'zh-CN'))
  };
}

const operationKindSet = new Set<WorkflowOperationKind>(['install', 'build', 'test', 'other', 'unknown']);

export const workflowOperationGroups: ReadonlyArray<{
  kind: WorkflowOperationKind;
  label: string;
}> = [
  { kind: 'install', label: '安装相关失败' },
  { kind: 'build', label: '构建相关失败' },
  { kind: 'test', label: '测试相关失败' },
  { kind: 'other', label: '其他工具失败' },
  { kind: 'unknown', label: '操作类型未知' },
];

export function workflowOperationLabel(kind: WorkflowOperationKind) {
  if (kind === 'install') return '安装';
  if (kind === 'build') return '构建';
  if (kind === 'test') return '测试';
  if (kind === 'other') return '其他';
  return '未知';
}

/** 读取 Worker 保存的结构化操作类型；旧记录不做文本猜测，统一视为未知。 */
export function workflowTraceOperationKind(
  trace: Pick<WorkflowTraceEntry, 'operationKind'>
): WorkflowOperationKind {
  return trace.operationKind && operationKindSet.has(trace.operationKind) ? trace.operationKind : 'unknown';
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function nestedArguments(value: unknown): unknown[] {
  const item = record(value);
  if (!item) return [value];
  return [
    value,
    item.rawInput,
    item.input,
    item.arguments,
    record(item.arguments)?.rawInput
  ].filter((entry): entry is Exclude<typeof entry, null | undefined> => entry !== undefined && entry !== null);
}

function textField(value: unknown, keys: readonly string[]): string {
  for (const candidate of nestedArguments(value)) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (parsed !== candidate) {
            const nested = textField(parsed, keys);
            if (nested) return nested;
          }
        } catch {
          // 非 JSON 字符串可能本身就是终端命令。
        }
      }
    }
    const item = record(candidate);
    if (!item) continue;
    for (const key of keys) {
      const found = item[key];
      if (typeof found === 'string' && found.trim()) return found.trim();
    }
  }
  return '';
}

function shellCommandFromArgs(args: unknown) {
  const command = textField(args, ['command', 'cmd', 'CommandLine', 'commandLine']);
  if (command) return command;
  if (typeof args === 'string' && !args.trim().startsWith('{')) return args.trim();
  return '';
}

function commandTokens(command: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let token = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;
  const pushToken = () => {
    if (token) tokens.push(token);
    token = '';
  };
  const pushSegment = () => {
    pushToken();
    if (tokens.length) segments.push(tokens);
    tokens = [];
  };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (escaped) {
      token += char;
      escaped = false;
      continue;
    }
    if (char === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      else token += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === '#' && !token) break;
    if (char === '&' || char === '|' || char === ';' || char === '\n' || char === '\r') {
      pushSegment();
      continue;
    }
    if (/\s/u.test(char)) {
      pushToken();
      continue;
    }
    if (char === '(' || char === ')') {
      pushSegment();
      continue;
    }
    token += char;
  }
  pushSegment();
  return segments;
}

function executableName(value: string) {
  const base = value.split(/[\\/]/u).at(-1)?.toLowerCase() ?? '';
  return base.replace(/\.(?:exe|cmd|bat)$/u, '');
}

function scriptKind(script: string): WorkflowOperationKind {
  const name = script.toLowerCase();
  if (/^(?:pre|post)?(?:install|prepare)(?:[:._-]|$)/u.test(name)) return 'install';
  if (/^(?:pre|post)?(?:build|compile)(?:[:._-]|$)/u.test(name)) return 'build';
  if (/^(?:pre|post)?(?:test|coverage)(?:[:._-]|$)/u.test(name)) return 'test';
  return 'other';
}

function packageManagerKind(manager: string, args: readonly string[]): WorkflowOperationKind {
  const values = args.map(item => item.toLowerCase());
  const direct = new Map<string, WorkflowOperationKind>([
    ['install', 'install'], ['i', 'install'], ['ci', 'install'], ['add', 'install'],
    ['uninstall', 'install'], ['remove', 'install'], ['rm', 'install'], ['update', 'install'],
    ['build', 'build'], ['compile', 'build'],
    ['test', 'test'], ['t', 'test'], ['tst', 'test'],
  ]);
  const optionsWithValue = new Set([
    '--prefix', '-c', '--dir', '--cwd', '--filter', '-w', '--workspace',
    '--config', '--registry', '--cache', '--userconfig', '--loglevel'
  ]);
  let commandIndex = 0;
  while (commandIndex < values.length && values[commandIndex].startsWith('-')) {
    commandIndex += optionsWithValue.has(values[commandIndex]) ? 2 : 1;
  }
  if (commandIndex >= values.length) return 'unknown';
  const command = values[commandIndex];
  if (!direct.has(command) && command !== 'run' && command !== 'run-script') return 'unknown';
  if (command === 'run' || command === 'run-script') {
    const script = values.slice(commandIndex + 1).find(value => !value.startsWith('-'));
    if (!script) return 'unknown';
    if (manager === 'bun' && direct.has(script)) return direct.get(script)!;
    return scriptKind(script);
  }
  return direct.get(command) ?? 'unknown';
}

function taskRunnerKind(tokens: readonly string[]): WorkflowOperationKind {
  const tasks = tokens.slice(1).map(item => item.toLowerCase()).filter(item => !item.startsWith('-'));
  if (tasks.some(task => task === 'test' || task === 'check' || task.endsWith(':test') || task.startsWith('test'))) {
    return 'test';
  }
  if (tasks.some(task => task === 'build' || task === 'assemble' || task.startsWith('compile') || task === 'classes')) {
    return 'build';
  }
  if (tasks.some(task => task.startsWith('install'))) return 'install';
  return tasks.length ? 'other' : 'unknown';
}

function mavenKind(tokens: readonly string[]): WorkflowOperationKind {
  const phases: string[] = [];
  const optionsWithValue = new Set(['-f', '--file', '-s', '--settings', '-gs', '--global-settings', '-t', '--toolchains', '-pl', '--projects']);
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index].toLowerCase();
    if (optionsWithValue.has(token)) {
      index += 1;
      continue;
    }
    if (token.startsWith('-')) continue;
    phases.push(token);
  }
  if (phases.some(phase => ['test', 'verify', 'integration-test'].includes(phase) || phase.includes('failsafe:integration-test'))) {
    return 'test';
  }
  if (phases.some(phase => phase === 'install')) return 'install';
  if (phases.some(phase => ['compile', 'test-compile', 'package'].includes(phase)
    || phase.startsWith('resources:') || phase.startsWith('compiler:'))) return 'build';
  return 'unknown';
}

function pythonKind(tokens: readonly string[]): WorkflowOperationKind {
  const lower = tokens.slice(1).map(item => item.toLowerCase());
  const moduleIndex = lower.findIndex(item => item === '-m');
  if (moduleIndex >= 0) {
    const moduleName = lower[moduleIndex + 1];
    if (moduleName === 'pytest' || moduleName === 'unittest') return 'test';
    if (moduleName === 'pip') {
      const action = lower.slice(moduleIndex + 2).find(item => !item.startsWith('-'));
      return action === 'install' ? 'install' : action === 'wheel' ? 'build' : 'other';
    }
    if (moduleName === 'build') return 'build';
  }
  return lower.some(item => /^(?:pytest|py\.test)$/u.test(executableName(item))) ? 'test' : 'other';
}

function classifyCommandTokens(input: readonly string[]): WorkflowOperationKind {
  let tokens = [...input];
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(token)
      || ['env', 'command', 'exec', 'time', 'nohup'].includes(executableName(token))) {
      index += 1;
      continue;
    }
    if (executableName(token) === 'timeout') {
      index += 2;
      while (tokens[index]?.startsWith('-')) index += 1;
      continue;
    }
    if (executableName(token) === 'corepack') {
      index += 1;
      continue;
    }
    break;
  }
  tokens = tokens.slice(index);
  if (!tokens.length) return 'unknown';
  const executable = executableName(tokens[0]);

  if (['bash', 'sh', 'zsh', 'pwsh', 'powershell', 'cmd'].includes(executable)) {
    const flagIndex = tokens.findIndex((token, idx) => idx > 0
      && /^(?:-c|-lc|\/c|-command)$/iu.test(token));
    if (flagIndex >= 0 && tokens[flagIndex + 1]) return classifyShellCommand(tokens.slice(flagIndex + 1).join(' '));
    return 'unknown';
  }

  if (['npx', 'bunx'].includes(executable)) {
    const next = tokens.findIndex((token, idx) => idx > 0 && !token.startsWith('-'));
    return next < 0 ? 'unknown' : classifyCommandTokens(tokens.slice(next));
  }
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(executable)) {
    return packageManagerKind(executable, tokens.slice(1));
  }
  if (['mvn', 'mvnw'].includes(executable)) return mavenKind(tokens);
  if (['gradle', 'gradlew'].includes(executable)) return taskRunnerKind(tokens);
  if (['pytest', 'jest', 'vitest', 'playwright', 'mocha', 'ava'].includes(executable)) return 'test';
  if (['tsc', 'webpack', 'rollup', 'esbuild'].includes(executable)) return 'build';
  if (['vite', 'next', 'ng'].includes(executable)) {
    return tokens.slice(1).some(token => token.toLowerCase() === 'build') ? 'build' : 'other';
  }
  if (['pip', 'pip3', 'uv'].includes(executable)) {
    return tokens.slice(1).some(token => token.toLowerCase() === 'install')
      ? 'install'
      : tokens.slice(1).some(token => token.toLowerCase() === 'wheel') ? 'build' : 'other';
  }
  if (executable.startsWith('python')) return pythonKind(tokens);
  if (executable === 'cargo') {
    const command = tokens.slice(1).find(token => !token.startsWith('-'))?.toLowerCase();
    if (command === 'test') return 'test';
    if (command === 'build' || command === 'check') return 'build';
    if (command === 'install') return 'install';
    return command ? 'other' : 'unknown';
  }
  if (executable === 'go') {
    const command = tokens.slice(1).find(token => !token.startsWith('-'))?.toLowerCase();
    if (command === 'test') return 'test';
    if (command === 'build') return 'build';
    if (command === 'install' || command === 'get' || command === 'mod') return 'install';
    return command ? 'other' : 'unknown';
  }
  if (executable === 'dotnet') {
    const command = tokens.slice(1).find(token => !token.startsWith('-'))?.toLowerCase();
    if (command === 'test') return 'test';
    if (command === 'build' || command === 'publish') return 'build';
    if (command === 'restore') return 'install';
    return command ? 'other' : 'unknown';
  }
  if (executable === 'make') return taskRunnerKind(tokens);
  if (['git', 'rg', 'grep', 'find', 'ls', 'dir', 'cat', 'type', 'echo', 'sed', 'awk', 'javac'].includes(executable)) {
    return executable === 'javac' ? 'build' : 'other';
  }
  return 'unknown';
}

function classifyShellCommand(command: string): WorkflowOperationKind {
  const kinds = commandTokens(command).map(classifyCommandTokens);
  const primary = new Set(kinds.filter((kind): kind is 'install' | 'build' | 'test' =>
    kind === 'install' || kind === 'build' || kind === 'test'));
  if (primary.size === 1) return [...primary][0];
  if (primary.size > 1) return 'unknown';
  return kinds.includes('other') ? 'other' : 'unknown';
}

/**
 * 根据结构化的项目动作或真实命令参数判断操作类型，不从失败标题和日志文本猜测。
 * 仅用于失败证据分组，不改变任务状态或交付结论。
 */
export function classifyWorkflowToolOperation(toolName: string, args: unknown): WorkflowOperationKind {
  const name = executableName(toolName.replace(/([a-z])([A-Z])/gu, '$1_$2')).replace(/_/gu, '');
  if (/^(?:run)?projectaction$/u.test(name)) {
    const actionId = textField(args, ['actionId', 'action_id']).toLowerCase();
    if (actionId === 'npm_ci') return 'install';
    if (actionId === 'compile' || actionId === 'npm_build') return 'build';
    if (actionId === 'test_class' || actionId === 'npm_test') return 'test';
    return 'unknown';
  }
  if (/^(?:bash|shell|runshell|runcommand|commandexecution|powershell)$/u.test(name)) {
    const command = shellCommandFromArgs(args);
    return command ? classifyShellCommand(command) : 'unknown';
  }
  if (/^(?:read|readfile|viewfile|write|writefile|edit|editfile|multiedit|patchfile|applypatch|deletefile|movefile|search|searchfiles|searchtext|grep|ripgrep|glob|listdir|listdirectory|browser|websearch|webfetch)$/u.test(name)) {
    return 'other';
  }
  return 'unknown';
}
