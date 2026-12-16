import { readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve, win32 } from 'node:path';
import { fileInfo, isPortablePathSegment, within, workspacePath } from '../platform/paths.ts';
import { runProcess } from '../platform/process.ts';
import { projectActionIdSchema, saveWorkspaceProjectActionsSchema } from '../shared/contract.ts';
import type {
  ProjectActionEnvironmentCheck, ProjectActionId, ProjectActionPresetSummary, ProjectActionResult, ProjectActionStatus,
  ProjectActionTestStats, SaveWorkspaceProjectActionsInput, WorkspaceProjectActionsResponse,
} from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';

export type ProjectActionExecutor = typeof runProcess;

const windows = process.platform === 'win32';
const javaFile = windows ? 'java.exe' : 'java';
const probeTimeoutMs = 5_000;
const presets = {
  compile: { label: '编译（test-compile）', description: '编译主代码与测试代码。' },
  test_class: { label: '运行指定测试类（test）', description: '运行本机配置中固定的测试类或方法。' },
} as const;

function isFile(path: string) {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

function childNames(path: string) {
  try { return readdirSync(path).sort(); } catch { return []; }
}

export function normalizeMavenHome(path: string): string {
  const paths = windows || /^(?:[a-z]:[\\/]|\\\\)/iu.test(path) ? win32 : { dirname, basename };
  const parent = paths.dirname(path);
  if (/^mvn(?:\.cmd|\.bat)?$/iu.test(paths.basename(path)) && paths.basename(parent).toLowerCase() === 'bin') {
    return paths.dirname(parent);
  }
  return path;
}

function installationPath(path: string) {
  return isAbsolute(path) && (!windows || /^(?:[a-z]:[\\/]|[\\/]{2}[^?.\\/])/iu.test(path)) &&
    !/\p{Cc}/u.test(path) ? resolve(path) : null;
}

function mavenLauncher(home: string | null) {
  if (!home) return null;
  const boot = join(home, 'boot');
  const jar = childNames(boot).filter(name => /^plexus-classworlds-.+\.jar$/u.test(name))
    .map(name => join(boot, name)).find(isFile);
  const conf = [join(home, 'bin', 'm2.conf'), join(home, 'conf', 'm2.conf')].find(isFile);
  return jar && conf ? { home, jar, conf } : null;
}

function launcherArgs(launcher: NonNullable<ReturnType<typeof mavenLauncher>>, root: string) {
  return [
    '-Dfile.encoding=UTF-8', '-Dclassworlds.conf=' + launcher.conf, '-Dmaven.home=' + launcher.home,
    '-Dmaven.multiModuleProjectDirectory=' + root, '-classpath', launcher.jar, 'org.codehaus.plexus.classworlds.launcher.Launcher',
  ];
}

const allowedEnvironment = new Set([
  'PATH', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'LANG', 'LC_ALL', 'LC_CTYPE',
]);

function envValue(env: NodeJS.ProcessEnv, name: string) {
  return env[name] ?? (windows ? Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1] : undefined);
}

function projectEnvironment(jdkHome: string, mavenHome: string, host: NodeJS.ProcessEnv) {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(host)) {
    const upper = key.toUpperCase();
    if (!allowedEnvironment.has(upper) || /KEY|TOKEN|SECRET|PASSWORD|^(?:CREAONE_|OPENAI_|ANTHROPIC_)/u.test(upper)) continue;
    if (windows || key === upper) env[upper] = value;
  }
  return {
    ...env, JAVA_HOME: jdkHome, MAVEN_HOME: mavenHome, M2_HOME: mavenHome,
    PATH: [join(jdkHome, 'bin'), envValue(host, 'PATH')].filter(Boolean).join(delimiter),
  };
}

/** 先检查选择器语法，再逐段检查链接和真实路径。保存时可预填尚未创建的模块。 */
export function validateProjectActionModule(root: string, modulePath: string, requirePom = false) {
  const parts = modulePath.split(/[\\/]/u);
  if (modulePath && (/^[\\/!+?-]/u.test(modulePath.trimStart()) || /[,:]/u.test(modulePath) ||
    parts.some(part => part && part !== '.' && !isPortablePathSegment(part)))) {
    throw new ApiError(40001, '模块目录必须是安全的单个项目相对路径');
  }
  try {
    const target = workspacePath(root, parts.join('/') || '.', !requirePom);
    if (fileInfo(target)?.isFile()) throw new Error();
    if (requirePom && modulePath && !fileInfo(workspacePath(root, join(target, 'pom.xml')))?.isFile()) throw new Error();
  } catch {
    throw new ApiError(40001, requirePom && modulePath
      ? '模块目录必须在工作空间内、不得经过链接，且须包含 pom.xml'
      : '目录必须位于工作空间内且不得经过链接');
  }
}

const plainLog = (output: string) => output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, '');
const processLog = ({ stdout, stderr, combinedOutput }: Awaited<ReturnType<ProjectActionExecutor>>) =>
  combinedOutput ?? [stdout, stderr].filter(Boolean).join('\n');

async function probeJava(home: string, cwd: string, signal: AbortSignal, run: ProjectActionExecutor, env: NodeJS.ProcessEnv) {
  const executable = join(home, 'bin', javaFile);
  if (!isFile(executable)) return null;
  try {
    const result = await run(executable, ['-version'], cwd, signal, probeTimeoutMs, env);
    if (!result.timedOut && result.exitCode === 0) {
      return /^\s*(?:java|openjdk)(?:\s+version)?\s+"?([0-9][\w.+-]*)/imu.exec(plainLog(processLog(result)))?.[1] ?? null;
    }
  } catch {
    signal.throwIfAborted();
  }
  return null;
}

function isJava8(version: string | null) {
  return version !== null && /^(?:1\.8\.|8(?:[.+_-]|$))/u.test(version);
}

function hostPrograms(env: NodeJS.ProcessEnv, names: string[]) {
  return (envValue(env, 'PATH') ?? '').split(delimiter).flatMap(item => {
    const directory = installationPath(item.replace(/^"(.*)"$/u, '$1'));
    if (!directory) return [];
    return names.flatMap(name => {
      try { return [realpathSync.native(join(directory, name))]; } catch { return []; }
    });
  });
}

function commonInstallations(env: NodeJS.ProcessEnv, names: string[], matches: RegExp) {
  const programDirs = ['PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432']
    .flatMap(key => envValue(env, key) || []).filter(isAbsolute);
  const dirs = windows
    ? programDirs.flatMap(base => ['', ...names].map(name => join(base, name)))
    : ['/usr/lib/jvm', '/opt', '/usr/share'];
  dirs.push(join(envValue(env, 'USERPROFILE') || envValue(env, 'HOME') || homedir(), '.jdks'));
  return [...new Set(dirs)].flatMap(dir => [dir, ...childNames(dir).filter(name => matches.test(name)).map(name => join(dir, name))]);
}

export async function detectHostJavaAndMaven(
  root: string | null, signal: AbortSignal, run: ProjectActionExecutor = runProcess, env: NodeJS.ProcessEnv = process.env,
): Promise<WorkspaceProjectActionsResponse['detected']> {
  const candidates = (paths: (string | undefined)[]) => [...new Set(paths.flatMap(path => {
    const home = path && installationPath(path);
    if (!home) return [];
    try {
      const real = realpathSync.native(home);
      return root && within(root, real) ? [] : [real];
    } catch { return []; }
  }))];
  const javaHomes = candidates([
    envValue(env, 'JAVA_HOME'), ...hostPrograms(env, [javaFile]).map(path => dirname(dirname(path))),
    ...commonInstallations(env, ['Java', 'Eclipse Adoptium', 'AdoptOpenJDK', 'Amazon Corretto', 'Zulu', 'BellSoft'], /jdk|jre|java|zulu|corretto/iu),
  ]);
  const mavenHomes = candidates([
    ...['MAVEN_HOME', 'M2_HOME'].map(key => normalizeMavenHome(envValue(env, key) ?? '')),
    ...hostPrograms(env, ['mvn.cmd', 'mvn.bat', 'mvn']).map(normalizeMavenHome),
    ...commonInstallations(env, ['Apache', 'Apache Software Foundation', 'Maven'], /maven/iu),
  ]);
  let jdkHome: string | null = null;
  for (const home of javaHomes) {
    signal.throwIfAborted();
    try {
      const java = realpathSync.native(join(home, 'bin', javaFile));
      if (root && within(root, java)) continue;
      if (isJava8(await probeJava(home, home, signal, run, projectEnvironment(home, '', env)))) {
        jdkHome = home;
        break;
      }
    } catch {
      signal.throwIfAborted();
      // 继续检查其它本机安装目录。
    }
  }
  const mavenHome = mavenHomes.find(home => {
    try { return Boolean(mavenLauncher(home)); } catch { return false; }
  }) ?? null;
  return { jdkHome, mavenHome };
}

type EnvironmentInput = Pick<SaveWorkspaceProjectActionsInput, 'jdkHome' | 'mavenHome' | 'modulePath'>;

export async function checkProjectActionsEnvironment(
  root: string | null, input: EnvironmentInput, signal: AbortSignal, run: ProjectActionExecutor = runProcess,
): Promise<ProjectActionEnvironmentCheck> {
  return (await checkEnvironment(root, input, signal, run)).check;
}

async function checkEnvironment(root: string | null, input: EnvironmentInput, signal: AbortSignal, run: ProjectActionExecutor) {
  signal.throwIfAborted();
  const jdkHome = installationPath(input.jdkHome);
  const mavenHome = installationPath(normalizeMavenHome(input.mavenHome));
  const check: ProjectActionEnvironmentCheck = {
    ok: false, jdkVersion: null, mavenVersion: null, normalizedJdkHome: jdkHome, normalizedMavenHome: mavenHome, errors: [],
  };
  let launcher: ReturnType<typeof mavenLauncher> = null;
  try {
    launcher = mavenLauncher(mavenHome);
    if (!launcher) check.errors.push('未找到 Maven 的 plexus-classworlds 启动器与 m2.conf，请检查安装目录');
  } catch {
    check.errors.push('无法读取 Maven 安装目录');
  }
  try {
    if (root) validateProjectActionModule(root, input.modulePath ?? '', true);
    else if (input.modulePath) check.errors.push('模块目录需要编码工作空间');
  } catch (error) {
    check.errors.push((error as ApiError).message);
  }
  const env = projectEnvironment(jdkHome ?? '', mavenHome ?? '', process.env);
  try {
    if (jdkHome) check.jdkVersion = await probeJava(jdkHome, jdkHome, signal, run, env);
    if (!check.jdkVersion) check.errors.push('未找到可用的 Java，请检查 JDK 8 安装目录');
    else if (!isJava8(check.jdkVersion)) check.errors.push('项目验证动作要求 JDK 8');
  } catch {
    signal.throwIfAborted();
    check.errors.push('无法读取或运行 JDK 8 安装目录中的 Java');
  }
  if (launcher && jdkHome && isJava8(check.jdkVersion) && !check.errors.length) {
    try {
      // 版本探测在安装目录进行，避免加载项目中的 Maven 配置及扩展。
      const version = await run(join(jdkHome, 'bin', javaFile), [...launcherArgs(launcher, launcher.home), '--version'],
        launcher.home, signal, probeTimeoutMs, env);
      if (!version.timedOut && version.exitCode === 0) {
        check.mavenVersion = /^\s*Apache Maven\s+([^\s(]+)/imu.exec(plainLog(processLog(version)))?.[1] ?? null;
      }
    } catch {
      signal.throwIfAborted();
    }
    if (!check.mavenVersion) check.errors.push('无法读取 Maven 版本，请检查 Maven 是否兼容 JDK 8');
  }
  check.ok = Boolean(check.jdkVersion && check.mavenVersion && !check.errors.length);
  return { check, launcher, env };
}

export function projectActionMavenArgs(actionId: ProjectActionId, config: SaveWorkspaceProjectActionsInput) {
  const { modulePath, testClass } = config;
  const moduleArgs = modulePath ? ['-pl', modulePath] : [];
  return actionId === 'compile'
    ? ['-B', '-Dstyle.color=never', 'test-compile', ...moduleArgs, ...(modulePath ? ['-am'] : [])]
    : ['-B', '-Dstyle.color=never', 'test', '-DfailIfNoTests=true', '-Dtest=' + (testClass || '<未配置测试类>'), ...moduleArgs];
}

function commandPreview(executable: string, args: string[]) {
  return [executable, ...args].map(arg => /[\s"'&|<>;()$`*?[\]]/u.test(arg)
    ? '"' + arg.replaceAll('"', '\\"') + '"' : arg).join(' ');
}

function projectActionCommand(actionId: ProjectActionId, config: SaveWorkspaceProjectActionsInput, root: string) {
  const jdkHome = installationPath(config.jdkHome);
  let launcher: ReturnType<typeof mavenLauncher> = null;
  try { launcher = mavenLauncher(installationPath(normalizeMavenHome(config.mavenHome))); } catch { /* 环境检测会报告安装错误。 */ }
  const fixed = projectActionMavenArgs(actionId, config);
  const preview = jdkHome && launcher
    ? commandPreview(join(jdkHome, 'bin', javaFile), [...launcherArgs(launcher, root), ...fixed])
    : commandPreview('mvn', fixed);
  return { jdkHome: jdkHome ?? config.jdkHome, preview };
}

/** 设置页与计划卡展示用的命令预览；执行授权必须使用 projectActionExecutionCommand，不能回退 PATH。 */
export function projectActionCommandPreview(
  actionId: ProjectActionId, config: SaveWorkspaceProjectActionsInput, root: string,
) {
  return projectActionCommand(actionId, config, root).preview;
}

/** 执行授权必须指向配置的完整 JDK/Maven 启动命令；缺少安装时返回空值，不能回退到 PATH。 */
export function projectActionExecutionCommand(
  actionId: ProjectActionId, config: SaveWorkspaceProjectActionsInput, root: string,
) {
  const jdkHome = installationPath(config.jdkHome);
  const mavenHome = installationPath(normalizeMavenHome(config.mavenHome));
  const launcher = mavenHome ? mavenLauncher(mavenHome) : null;
  const java = jdkHome ? join(jdkHome, 'bin', javaFile) : null;
  if (!java || !isFile(java) || !launcher) return undefined;
  return commandPreview(java, [...launcherArgs(launcher, root), ...projectActionMavenArgs(actionId, config)]);
}

export function projectActionPresets(config: SaveWorkspaceProjectActionsInput, root: string | null): ProjectActionPresetSummary[] {
  return projectActionIdSchema.options.map(id => ({
    id, ...presets[id], commandPreview: projectActionCommand(id, config, root ?? '').preview,
    enabled: Boolean(root && config.jdkHome && config.mavenHome && (id === 'compile' || config.testClass)),
  }));
}

export function projectActionResult(
  actionId: ProjectActionId, config: SaveWorkspaceProjectActionsInput, root: string,
  status: ProjectActionStatus, summary: string, started = Date.now(),
): ProjectActionResult {
  const { jdkHome, preview } = projectActionCommand(actionId, config, root);
  return {
    kind: 'project_action_result', actionId, actionLabel: presets[actionId].label, status, commandPreview: preview, workingDir: root,
    jdkHome, jdkVersion: null, exitCode: null, durationMs: Date.now() - started, truncated: false,
    summary, logExcerpt: '', executedAt: new Date(started).toISOString(),
  };
}

export function parseSurefireSummary(output: string): ProjectActionTestStats | undefined {
  const totals: ProjectActionTestStats[] = [];
  const suites: ProjectActionTestStats[] = [];
  for (const match of plainLog(output).matchAll(
    /Tests run:\s*(\d+),\s*Failures:\s*(\d+),\s*Errors:\s*(\d+),\s*Skipped:\s*(\d+)([^\r\n]*)/gu,
  )) {
    const [run, failures, errors, skipped] = match.slice(1, 5).map(Number);
    if (![run, failures, errors, skipped].every(Number.isSafeInteger)) continue;
    const stats = { run, failures, errors, skipped };
    (/Time elapsed:/u.test(match[5]) ? suites : totals).push(stats);
  }
  const reports = totals.length ? totals : suites;
  return reports.length ? reports.reduce((a, b) => ({
    run: a.run + b.run, failures: a.failures + b.failures, errors: a.errors + b.errors, skipped: a.skipped + b.skipped,
  })) : undefined;
}

const statusSummary = {
  passed: '项目验证通过', failed: '项目编译或测试失败', no_tests: '未命中指定测试',
  timed_out: '项目验证超时', aborted: '项目验证已取消',
};

export async function executeProjectAction(
  actionId: ProjectActionId, config: SaveWorkspaceProjectActionsInput, root: string, signal: AbortSignal,
  run: ProjectActionExecutor = runProcess, isCurrent: (preview: string) => boolean = () => true,
): Promise<ProjectActionResult> {
  const started = Date.now();
  const base = projectActionResult(actionId, config, root, 'env_error', '', started);
  const result = (status: ProjectActionStatus, summary: string, extra: Partial<ProjectActionResult> = {}): ProjectActionResult => ({
    ...base, ...extra, status, summary, durationMs: Date.now() - started,
  });
  if (signal.aborted) return result('aborted', statusSummary.aborted);
  if (config.trusted !== true) return result('env_error', '此工作空间尚未开启本机项目信任');
  if (actionId === 'test_class' && !config.testClass) return result('env_error', '请先配置要运行的固定测试类');
  if (!saveWorkspaceProjectActionsSchema.safeParse({
    trusted: config.trusted, jdkHome: config.jdkHome, mavenHome: config.mavenHome,
    modulePath: config.modulePath, testClass: config.testClass, timeoutSec: config.timeoutSec,
  }).success) return result('env_error', '本机项目验证配置无效，请在设置中重新保存');
  let jdkVersion: string | null = null;
  try {
    validateProjectActionModule(root, config.modulePath ?? '', true);
    const { check, launcher, env } = await checkEnvironment(root, config, signal, run);
    jdkVersion = check.jdkVersion;
    if (!check.ok || !launcher || !check.normalizedJdkHome) return result('env_error', check.errors.join('；'), { jdkVersion });
    signal.throwIfAborted();
    validateProjectActionModule(root, config.modulePath ?? '', true);
    const java = join(check.normalizedJdkHome, 'bin', javaFile);
    const args = [...launcherArgs(launcher, root), ...projectActionMavenArgs(actionId, config)];
    const preview = commandPreview(java, args);
    if (!isCurrent(preview)) return result('env_error', '本机项目验证配置已变化，请重新发起审批', { jdkVersion });
    const output = await run(java, args, root, signal, (config.timeoutSec ?? 180) * 1000, env, { outputPolicy: 'head_tail' });
    const logExcerpt = plainLog(processLog(output));
    const fields = { jdkVersion, commandPreview: preview, exitCode: output.exitCode, truncated: output.truncated, logExcerpt };
    if (signal.aborted) return result('aborted', statusSummary.aborted, fields);
    if (output.timedOut) return result('timed_out', output.treeTerminated === false
      ? '项目验证超时，未能确认子进程树已全部回收' : statusSummary.timed_out, fields);
    const testStats = actionId === 'test_class' ? parseSurefireSummary(logExcerpt) : undefined;
    const withStats = testStats ? { ...fields, testStats } : fields;
    const executedTests = testStats ? Math.max(0, testStats.run - testStats.skipped) : 0;
    const testFailures = testStats ? testStats.failures + testStats.errors : 0;
    if (actionId === 'test_class' && testFailures === 0 &&
      (testStats?.run === 0 || (testStats && executedTests === 0)
        || /No tests (?:matching pattern [^\r\n]+ )?were executed/iu.test(logExcerpt))) {
      const allSkipped = Boolean(testStats && testStats.run > 0 && executedTests === 0);
      return result('no_tests', allSkipped ? '测试全部被跳过，没有实际执行测试' : statusSummary.no_tests, withStats);
    }
    if (output.exitCode === 0 && (actionId === 'compile' || (testStats && executedTests > 0 && testFailures === 0))) {
      return result('passed', statusSummary.passed, withStats);
    }
    return result('failed', actionId === 'test_class' && output.exitCode === 0 && !testStats
      ? '未获得 Surefire 测试统计，无法确认验证通过' : statusSummary.failed, withStats);
  } catch (error) {
    return signal.aborted ? result('aborted', statusSummary.aborted, { jdkVersion })
      : result('env_error', error instanceof ApiError ? error.message : '无法启动本机 Maven 验证，请检查 Java、Maven 和项目目录', { jdkVersion });
  }
}
