import { createHash } from 'node:crypto';
import type { ProjectActionId, SaveWorkspaceProjectActionsInput } from '../shared/contract.ts';
import {
  isNpmProjectAction,
  npmProjectActionContext,
  projectActionExecutionCommand,
  projectActionMavenArgs
} from '../tools/project-actions.ts';
import type { WorkerValidationGrant } from './worker-approval.ts';

function quoteArgument(value: string) {
  if (!/[\s"'&|<>;()$`*?[\]]/u.test(value)) return value;
  // 含 $ 或 ` 时优先使用单引号包裹，与 parseStaticCommand 对双引号内动态展开的拒绝语义保持一致。
  if (/[$`]/u.test(value) && !value.includes("'")) return "'" + value + "'";
  if (/[$`]/u.test(value)) {
    return "'" + value.replaceAll("'", `'"'"'`) + "'";
  }
  return '"' + value.replaceAll('"', '') + '"';
}

/** 生成可原样运行、可与实际命令逐参数比对的验证命令；已知工作树时直接指向配置的 JDK/Maven。 */
export function validationGrantCommand(
  actionId: ProjectActionId, config: SaveWorkspaceProjectActionsInput, root?: string,
) {
  if (isNpmProjectAction(actionId)) return root ? projectActionExecutionCommand(actionId, config, root) ?? '' : '';
  if (root && config.jdkHome && config.mavenHome) return projectActionExecutionCommand(actionId, config, root) ?? '';
  return ['mvn', ...projectActionMavenArgs(actionId, config).map(quoteArgument)].join(' ');
}

export function validationGrantConfigDigest(config: SaveWorkspaceProjectActionsInput) {
  return createHash('sha256').update(JSON.stringify([
    config.trusted === true,
    config.jdkHome ?? '',
    config.mavenHome ?? '',
    config.modulePath ?? '',
    config.testClass ?? '',
    config.timeoutSec ?? 180,
  ])).digest('hex');
}

/** 外部 Worker 拿到的是当前实际工作树中的完整命令；计划批准时冻结的参数不会因配置变化而扩大。 */
export function bindValidationGrantsToRoot(grants: readonly WorkerValidationGrant[], root: string) {
  return grants.map(grant => {
    if (isNpmProjectAction(grant.actionId)) {
      const current = npmProjectActionContext(grant.actionId, root);
      const matched = current && current.configurationDigest === grant.configurationDigest;
      return {
        ...grant,
        command: matched ? current.command : '',
        ...(matched ? {
          npmConfiguration: {
            packageDigest: current.packageDigest,
            ...(current.lockfileDigest && { lockfileDigest: current.lockfileDigest }),
            nodePath: current.nodePath,
            npmCliPath: current.npmCliPath,
            script: current.script,
            timeoutSec: current.timeoutSec,
          },
        } : {
          unavailableReason: 'package.json 脚本或本机 Node/npm 已变化，需要重新批准验证动作',
        }),
      };
    }
    if (!grant.configuration) return grant;
    const command = projectActionExecutionCommand(grant.actionId, grant.configuration, root);
    return {
      ...grant, command: command ?? '',
      ...(command ? {} : { unavailableReason: '配置的 JDK 或 Maven 安装不完整，请检查项目验证设置' }),
    };
  });
}

/** 只把用户在当前运行中明确勾选的固定预设转为授权；npm ci、build、test 各自绑定，不互相继承。 */
export function createValidationGrants(
  actions: readonly ProjectActionId[] | undefined,
  config: SaveWorkspaceProjectActionsInput & { readonly trusted?: boolean },
  root?: string | null,
): WorkerValidationGrant[] {
  if (!actions?.length) return [];
  const configuration = {
    trusted: true as const,
    jdkHome: config.jdkHome ?? '',
    mavenHome: config.mavenHome ?? '',
    modulePath: config.modulePath ?? '',
    testClass: config.testClass ?? '',
    timeoutSec: config.timeoutSec ?? 180,
  };
  const configurationDigest = validationGrantConfigDigest(configuration);
  const unique = new Set(actions);
  const grants: WorkerValidationGrant[] = [];
  if (config.trusted === true && unique.has('compile') && config.jdkHome && config.mavenHome) {
    grants.push({
      actionId: 'compile',
      label: '编译（test-compile）',
      command: validationGrantCommand('compile', config),
      configuration,
      configurationDigest,
    });
  }
  if (config.trusted === true && unique.has('test_class') && config.jdkHome && config.mavenHome && config.testClass) {
    grants.push({
      actionId: 'test_class',
      label: '运行指定测试类（test）',
      command: validationGrantCommand('test_class', config),
      configuration,
      configurationDigest,
    });
  }
  for (const actionId of ['npm_ci', 'npm_build', 'npm_test'] as const) {
    if (!unique.has(actionId) || !root) continue;
    const current = npmProjectActionContext(actionId, root);
    if (!current) continue;
    grants.push({
      actionId,
      label: actionId === 'npm_ci'
        ? '安装依赖（npm ci）'
        : actionId === 'npm_build' ? '构建（npm run build）' : '测试（npm run test）',
      command: current.command,
      configurationDigest: current.configurationDigest,
      npmConfiguration: {
        packageDigest: current.packageDigest,
        ...(current.lockfileDigest && { lockfileDigest: current.lockfileDigest }),
        nodePath: current.nodePath,
        npmCliPath: current.npmCliPath,
        script: current.script,
        timeoutSec: current.timeoutSec,
      },
    });
  }
  return grants;
}

/**
 * 仅接受不含重定向、管道、子表达式或动态展开的单条静态命令。
 * 解析只用于和已批准预设做逐参数比对，不会用于拆分并执行命令。
 */
function parseStaticCommand(command: string): string[] | undefined {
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
  return words.length ? words : undefined;
}

export function parseStaticMavenCommand(command: string): string[] | undefined {
  const words = parseStaticCommand(command);
  if (!words) return undefined;
  // 只匹配计划卡展示的 Maven 预设命令。不要接受工作区里的 ./mvnw、任意绝对路径
  // 或 PATH 搜索到的同名脚本；这些启动器可能来自 Agent 刚写入的工作树文件。
  const executable = words[0].toLowerCase();
  if (executable !== 'mvn' && executable !== 'mvn.cmd') return undefined;
  return words.slice(1);
}

/**
 * 将 Maven 参数规范化为结构化条目并按确定性码点比较，
 * 绑定选项与参数值为不可拆分二元组且保留 goal 的相对顺序，防止 `-pl deploy` 被重排为生命周期目标。
 */
function canonicalArguments(args: readonly string[]) {
  const options: string[] = [];
  const goals: string[] = [];
  const pairsWithValue = new Set([
    '-pl', '--projects', '-f', '--file', '-s', '--settings', '-gs', '--global-settings',
    '-T', '--threads', '-P', '--activate-profiles', '-rf', '--resume-from',
  ]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (pairsWithValue.has(arg)) {
      const value = i + 1 < args.length ? args[++i] : '';
      options.push(`opt:${arg}\0${value}`);
    } else if (arg.startsWith('-')) {
      options.push(`flag:${arg}`);
    } else {
      goals.push(`goal:${arg}`);
    }
  }
  options.sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
  return [...options, ...goals];
}

export function matchValidationGrant(command: string, grants: readonly WorkerValidationGrant[]) {
  const words = parseStaticCommand(command);
  if (!words) return undefined;
  const mavenArgs = parseStaticMavenCommand(command);
  const actualMaven = mavenArgs ? canonicalArguments(mavenArgs) : undefined;
  return grants.find(grant => {
    if (actualMaven) {
      const expected = parseStaticMavenCommand(grant.command);
      if (expected) {
        const canonical = canonicalArguments(expected);
        if (canonical.length === actualMaven.length &&
            canonical.every((word, index) => word === actualMaven[index])) return true;
      }
    }
    // 配置了 JDK/Maven 的授权会直接携带完整启动命令。仅接受与授权命令逐参数一致的形式，
    // 仍禁止追加参数、管道或改写可执行文件。
    const expected = parseStaticCommand(grant.command);
    return Boolean(expected && expected.length === words.length &&
      expected.every((word, index) => word === words[index]));
  });
}
