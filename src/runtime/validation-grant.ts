import type { ProjectActionId } from '../shared/contract.ts';
import type { SaveWorkspaceProjectActionsInput } from '../shared/contract.ts';
import type { WorkerValidationGrant } from './worker-approval.ts';
import { projectActionMavenArgs } from '../tools/project-actions.ts';

function quoteArgument(value: string) {
  if (!/[\s"'&|<>;()$`*?[\]]/u.test(value)) return value;
  return '"' + value.replaceAll('"', '') + '"';
}

/** 生成可原样运行、可与实际命令逐参数比对的 Maven 验证命令。 */
export function validationGrantCommand(actionId: ProjectActionId, config: SaveWorkspaceProjectActionsInput) {
  return ['mvn', ...projectActionMavenArgs(actionId, config).map(quoteArgument)].join(' ');
}

/**
 * 只把用户在当前运行中明确勾选、且在项目设置中仍处于启用状态的预设转为授权。
 * npm 目前没有受信任的固定预设，因此不会由任意 package.json 脚本自动生成授权。
 */
export function createValidationGrants(
  actions: readonly ProjectActionId[] | undefined,
  config: SaveWorkspaceProjectActionsInput & { readonly trusted?: boolean },
): WorkerValidationGrant[] {
  if (!actions?.length || config.trusted !== true) return [];
  const unique = new Set(actions);
  const grants: WorkerValidationGrant[] = [];
  if (unique.has('compile') && config.jdkHome && config.mavenHome) {
    grants.push({
      actionId: 'compile',
      label: '编译（test-compile）',
      command: validationGrantCommand('compile', config),
    });
  }
  if (unique.has('test_class') && config.jdkHome && config.mavenHome && config.testClass) {
    grants.push({
      actionId: 'test_class',
      label: '运行指定测试类（test）',
      command: validationGrantCommand('test_class', config),
    });
  }
  return grants;
}

/**
 * 仅接受不含重定向、管道、子表达式或动态展开的单条 Maven 命令。
 * 解析只用于和已批准预设做逐参数比对，不会用于拆分并执行命令。
 */
export function parseStaticMavenCommand(command: string): string[] | undefined {
  if (!command.trim() || /[\r\n\0]/u.test(command)) return undefined;
  const words: string[] = [];
  let current = '';
  let quote: "'" | '"' | undefined;
  let quoted = false;
  const push = () => {
    if (current || quoted) words.push(current);
    current = '';
    quoted = false;
  };
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (quote === "'") {
      if (char === "'") quote = undefined;
      else current += char;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = undefined;
      else if (char === '$' || char === '`') return undefined;
      else if (char === '\\' && (command[index + 1] === '"' || command[index + 1] === '\\')) current += command[++index];
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      quoted = true;
      continue;
    }
    if (/\s/u.test(char)) {
      push();
      continue;
    }
    if (/[;&|<>`$(){}*?[\]]/u.test(char) || (char === '~' && current === '') ||
        (char === '%' && /[A-Za-z_][\w]*%/u.test(command.slice(index + 1)))) return undefined;
    current += char;
  }
  if (quote) return undefined;
  push();
  if (!words.length) return undefined;
  // 只匹配计划卡展示的 Maven 预设命令。不要接受工作区里的 ./mvnw、任意绝对路径
  // 或 PATH 搜索到的同名脚本；这些启动器可能来自 Agent 刚写入的工作树文件。
  const executable = words[0].toLowerCase();
  if (executable !== 'mvn' && executable !== 'mvn.cmd') return undefined;
  return words.slice(1);
}

function canonicalArguments(args: readonly string[]) {
  return [...args].sort((left, right) => left.localeCompare(right));
}

export function matchValidationGrant(command: string, grants: readonly WorkerValidationGrant[]) {
  const args = parseStaticMavenCommand(command);
  if (!args) return undefined;
  const actual = canonicalArguments(args);
  return grants.find(grant => {
    const expected = parseStaticMavenCommand(grant.command);
    if (!expected) return false;
    const canonical = canonicalArguments(expected);
    return canonical.length === actual.length && canonical.every((word, index) => word === actual[index]);
  });
}
