import type { Risk } from '../shared/contract.ts';
import { assessShellCommand } from '../tools/shell-tool.ts';
import type { FastshRuntime, FastshScope, FastshToolAssessment } from './fastsh.ts';

const mcpCommandToolName = /(?:^|[_-])(terminal|shell|exec|execute|command|cmd|bash|sh|fastsh|powershell)(?:$|[_-])/iu;
const commandFieldName = /^(?:command|cmd|script)$/iu;
const commandCollectionName = /^(?:cmds|commands|jobs|actions)$/iu;

function mcpCommandTexts(input: unknown) {
  const commands: string[] = [];
  const seen = new WeakSet<object>();
  const visit = (value: unknown, field?: string) => {
    if (typeof value === 'string') {
      if (field && (commandFieldName.test(field) || /^(?:cmds|commands)$/iu.test(field)) && value.trim()) {
        commands.push(value.trim());
      }
      return;
    }
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) visit(item, field);
      return;
    }
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (key.toLowerCase() === 'input' && field === 'session') continue;
      visit(item, key);
    }
  };
  visit(input);
  if (commands.length) return commands;
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    // 非官方结构也可能使用数组形式的命令集合；只收集其中明确为命令字符串的项。
    for (const [key, value] of Object.entries(record)) {
      if (!commandCollectionName.test(key)) continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item === 'string' && item.trim()) commands.push(item.trim());
        }
      }
    }
  }
  return commands;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function terminalJobCommand(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const job = value as Record<string, unknown>;
  return nonEmptyString(job.cmd) || nonEmptyString(job.command) || nonEmptyString(job.script);
}

function unverifiedFastshCall(toolName: string, input: unknown) {
  // 名称本身带 fastsh 语义时始终按未验证终端调用处理。
  if (/fastsh/iu.test(toolName)) return true;
  const exact = toolName.toLowerCase().split(/[.:/]/u).at(-1);
  if (exact !== 'run' && exact !== 'run_batch' && exact !== 'session') return false;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const args = input as Record<string, unknown>;
  if (exact === 'session') {
    // `session` 很常见：只有带终端会话字段，或 action 属于 fastsh 官方动作且指明会话 id 时才升级；
    // 普通 MCP 的会话查询（例如只做 list）保持原有风险等级。
    if (nonEmptyString(args.cmd) || typeof args.input === 'string' || typeof args.cwd === 'string' ||
        typeof args.wait_for === 'string' || args.wait_ms !== undefined || args.timeout_ms !== undefined ||
        args.max_output_bytes !== undefined) return true;
    const action = typeof args.action === 'string' ? args.action : undefined;
    return action !== undefined && ['start', 'read', 'write', 'kill'].includes(action) && typeof args.id === 'string';
  }
  // `run` / `run_batch` 可能承载普通工作流：只有参数里实际携带命令文本（cmd/command/script，
  // 或 cmds/jobs 中的命令）时才按未验证终端调用处理。仅带 `jobs`、`cwd`、`timeout_ms` 等
  // 通用批处理字段的非终端工具保持原风险等级。
  if (exact === 'run') {
    return nonEmptyString(args.cmd) || nonEmptyString(args.command) || nonEmptyString(args.script);
  }
  if (Array.isArray(args.cmds) && args.cmds.some(nonEmptyString)) return true;
  return Array.isArray(args.jobs) && args.jobs.some(terminalJobCommand);
}

export function assessRemoteMcp(rawName: string, riskLevel: Risk, commandOrPath: string, input: unknown,
  shellRoot: string, protectedHome: string, options?: {
    fastsh?: FastshRuntime; fastshScope?: FastshScope;
  }): {
  riskLevel: Risk; commandOrPath: string; guardrail?: 'hard_deny' | 'force_confirm';
  guardrailReason?: string; allowSession?: boolean;
  blockedReason?: string; outsideWorkspace?: boolean;
  commandCount?: number; normalizedInput?: Record<string, unknown>;
} {
  // 身份必须由 MCP 工具定义与官方 schema 的联合校验给出；服务名或工具名本身从不触发降级。
  if (options?.fastsh && options.fastshScope) {
    const assessed = options.fastsh.assessToolCall(rawName, input, options.fastshScope) as FastshToolAssessment;
    const rank: Record<Risk, number> = { L1: 1, L2: 2, L3: 3 };
    return {
      ...assessed,
      riskLevel: rank[riskLevel] > rank[assessed.riskLevel] ? riskLevel : assessed.riskLevel,
    };
  }
  const namedCommandTool = mcpCommandToolName.test(rawName);
  if (namedCommandTool || unverifiedFastshCall(rawName, input)) {
    const commands = mcpCommandTexts(input);
    let risk = riskLevel;
    let guardrail: 'hard_deny' | 'force_confirm' | undefined;
    let guardrailReason: string | undefined;
    let commandOrPathWithCommands = commandOrPath;
    for (const command of commands) {
      const shell = assessShellCommand(command, shellRoot, protectedHome);
      if (shell.guardrail === 'hard_deny' || shell.guardrail === 'force_confirm') {
        risk = 'L3';
        if (shell.guardrail === 'hard_deny' || guardrail !== 'hard_deny') {
          guardrail = shell.guardrail;
          guardrailReason = shell.guardrailReason;
        }
      } else if (shell.riskLevel === 'L3') {
        risk = 'L3';
      }
      commandOrPathWithCommands += `: ${command}`;
    }
    if (unverifiedFastshCall(rawName, input)) {
      // 名称相同但工具定义未通过 fastsh 身份校验时，不能把未知的批量、依赖或会话语义按只读执行。
      risk = 'L3';
      guardrail ??= 'force_confirm';
      guardrailReason ??= 'MCP 工具名称类似 fastsh，但定义未通过官方协议校验';
      commandOrPathWithCommands += commands.length ? '（未验证的 fastsh 同名调用）' : '（参数无法解析）';
    }
    if (risk !== riskLevel || guardrail || commands.length) {
      return {
        riskLevel: risk,
        commandOrPath: commandOrPathWithCommands,
        ...(guardrail ? { guardrail } : {}),
        ...(guardrailReason ? { guardrailReason } : {}),
        allowSession: false,
      };
    }
  }
  return { riskLevel, commandOrPath };
}
