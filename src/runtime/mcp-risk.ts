import type { Risk } from '../shared/contract.ts';
import { assessShellCommand } from '../tools/shell-tool.ts';

const mcpCommandToolName = /(?:^|[_-])(terminal|shell|exec|execute|command|cmd|bash|sh|fastsh|powershell)(?:$|[_-])/iu;

function mcpCommandText(input: unknown) {
  if (!input || typeof input !== 'object') return '';
  const record = input as Record<string, unknown>;
  for (const key of ['command', 'cmd', 'script']) {
    if (typeof record[key] === 'string' && record[key].trim()) return record[key].trim();
  }
  return '';
}

export function assessRemoteMcp(rawName: string, riskLevel: Risk, commandOrPath: string, input: unknown,
  shellRoot: string, protectedHome: string): {
  riskLevel: Risk; commandOrPath: string; guardrail?: 'hard_deny' | 'force_confirm';
  guardrailReason?: string; allowSession?: boolean;
} {
  if (mcpCommandToolName.test(rawName)) {
    const command = mcpCommandText(input);
    if (command) {
      const shell = assessShellCommand(command, shellRoot, protectedHome);
      if (shell.guardrail === 'hard_deny' || shell.guardrail === 'force_confirm') {
        return {
          riskLevel: 'L3',
          commandOrPath: `${commandOrPath}: ${command}`,
          guardrail: shell.guardrail,
          guardrailReason: shell.guardrailReason,
          allowSession: false,
        };
      }
    }
  }
  return { riskLevel, commandOrPath };
}
