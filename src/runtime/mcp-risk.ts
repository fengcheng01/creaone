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

function unverifiedFastshCall(toolName: string, input: unknown) {
  const exact = toolName.toLowerCase().split(/[.:/]/u).at(-1);
  if (exact === 'run_batch' || exact === 'session') return true;
  if (exact !== 'run' || !input || typeof input !== 'object' || Array.isArray(input)) return false;
  // 普通 `run` MCP 可能承载工作流。只有出现命令参数，或带 fastsh 常见参数时才按终端调用处理。
  return Object.keys(input as Record<string, unknown>).some(key =>
    /^(?:cmd|cwd|timeout_ms|compact|max_output_bytes)$/iu.test(key));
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
