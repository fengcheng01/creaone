import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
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
  npm_ci: { label: '安装依赖（npm ci）', description: '按项目根 package-lock.json 安装依赖；需要与构建或测试分开批准。' },
  npm_build: { label: '构建（npm run build）', description: '运行项目根 package.json 中的 build 脚本。' },
  npm_test: { label: '测试（npm run test）', description: '运行项目根 package.json 中的 test 脚本。' },
} as const;

export type NpmProjectActionId = 'npm_ci' | 'npm_build' | 'npm_test';

export interface NpmProjectActionContext {
  actionId: NpmProjectActionId;
  script: 'build' | 'test' | null;
  scriptCommand: string;
  packageDigest: string;
  lockfileDigest?: string;
  configurationDigest: string;
  nodePath: string;
  npmCliPath: string;
  preview: string;
  command: string;
  timeoutSec: number;
}

export const isNpmProjectAction = (actionId: ProjectActionId): actionId is NpmProjectActionId =>
  actionId === 'npm_ci' || actionId === 'npm_build' || actionId === 'npm_test';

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
    PATH: [jdkHome ? join(jdkHome, 'bin') : '', envValue(host, 'PATH')].filter(Boolean).join(delimiter),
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

function hostExecutableOutsideWorkspace(root: string | null, path: string) {
  try {
    const real = realpathSync.native(path);
    if (!statSync(real).isFile() || (root && within(root, real))) return null;
    return real;
  } catch {
    return null;
  }
}

const versionCollator = new Intl.Collator('en', { numeric: true });

function npmRuntimeDirectories(env: NodeJS.ProcessEnv) {
  const hostHome = envValue(env, 'USERPROFILE') || envValue(env, 'HOME') || homedir();
  const directories = new Set<string>();
  const add = (path: string | undefined) => {
    const directory = path && installationPath(path);
    if (directory) directories.add(directory);
  };
  for (const item of (envValue(env, 'PATH') ?? '').split(delimiter)) {
    add(item.replace(/^"(.*)"$/u, '$1'));
  }
  add(envValue(env, 'NVM_BIN'));
  add(envValue(env, 'NVM_SYMLINK'));
  const voltaHome = envValue(env, 'VOLTA_HOME');
  if (voltaHome) add(join(voltaHome, 'bin'));
  const addVersions = (base: string, suffix: string[]) => {
    for (const name of childNames(base).sort((left, right) => versionCollator.compare(right, left))) {
      add(join(base, name, ...suffix));
    }
  };
  const profile = envValue(env, 'USERPROFILE');
  if (profile) {
    add(join(profile, '.volta', 'bin'));
    add(join(profile, 'scoop', 'apps', 'nodejs', 'current'));
    add(join(profile, 'scoop', 'apps', 'nodejs', 'current', 'bin'));
  }
  add(join(hostHome, '.volta', 'bin'));
  add(join(hostHome, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'));
  addVersions(join(envValue(env, 'NVM_DIR') ?? join(hostHome, '.nvm'), 'versions', 'node'), ['bin']);
  addVersions(join(hostHome, '.fnm', 'node-versions'), ['installation', 'bin']);
  addVersions(join(hostHome, '.local', 'share', 'fnm', 'node-versions'), ['installation', 'bin']);
  addVersions(join(hostHome, '.asdf', 'installs', 'nodejs'), ['bin']);
  if (windows) {
    for (const key of ['PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432']) {
      const base = envValue(env, key);
      if (base) add(join(base, 'nodejs'));
    }
    const local = envValue(env, 'LOCALAPPDATA');
    if (local) {
      add(join(local, 'Programs', 'nodejs'));
      add(join(local, 'Volta', 'bin'));
    }
  } else {
    for (const directory of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']) add(directory);
  }
  return [...directories];
}

function npmLauncher(root: string, env: NodeJS.ProcessEnv) {
  const nodeNames = windows ? ['node.exe', 'node'] : ['node'];
  const npmNames = windows ? ['npm.cmd', 'npm'] : ['npm', 'npm-cli.js'];
  const directories = npmRuntimeDirectories(env);
  const hostNodes = directories.flatMap(directory => nodeNames.flatMap(name =>
    hostExecutableOutsideWorkspace(root, join(directory, name)) ?? []));
  for (const directory of directories) {
    for (const name of npmNames) {
      const npmPath = hostExecutableOutsideWorkspace(root, join(directory, name));
      if (!npmPath) continue;
      const cliCandidate = basename(npmPath).toLowerCase() === 'npm-cli.js'
        ? npmPath
        : windows && /^npm\.cmd$/iu.test(basename(npmPath))
          ? join(dirname(npmPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
          : null;
      const npmCliPath = cliCandidate ? hostExecutableOutsideWorkspace(root, cliCandidate) : null;
      if (!npmCliPath) continue;
      const nearbyNode = nodeNames.flatMap(nodeName =>
        hostExecutableOutsideWorkspace(root, join(directory, nodeName)) ?? [])[0];
      const nodePath = nearbyNode ?? hostNodes[0];
      if (nodePath) return { nodePath, npmCliPath };
    }
  }
  return null;
}

function npmActionScript(actionId: ProjectActionId) {
  return actionId === 'npm_build' ? 'build' as const : actionId === 'npm_test' ? 'test' as const : null;
}

const npmPackageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/iu;

function requiredNpmDependencies(root: string) {
  try {
    const bytes = readFileSync(workspacePath(root, 'package.json'));
    const parsed = parseJsonObject(bytes);
    if (!parsed) return [];
    const names = new Set<string>();
    for (const field of ['dependencies', 'devDependencies'] as const) {
      const values = parsed[field];
      if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
      for (const name of Object.keys(values)) {
        if (npmPackageName.test(name)) names.add(name);
      }
    }
    return [...names];
  } catch {
    return [];
  }
}

/** 只核对声明的直接依赖，并遵循 Node 的向上 node_modules 解析；不根据脚本名猜测依赖是否必需。 */
function missingNpmDependencies(root: string) {
  const missing: string[] = [];
  for (const name of requiredNpmDependencies(root)) {
    let current = resolve(root);
    let installed = false;
    while (true) {
      try {
        if (statSync(join(current, 'node_modules', ...name.split('/'))).isDirectory()) {
          installed = true;
          break;
        }
      } catch {
        // 继续按 Node 的模块解析顺序检查父目录。
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
    if (!installed) missing.push(name);
  }
  return missing;
}

function parseJsonObject(bytes: Buffer) {
  const parsed = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u, '')) as unknown;
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : undefined;
}

/** 读取项目根固定 npm 动作。npm ci 额外冻结 package-lock.json，构建/测试则冻结脚本正文。 */
export function npmProjectActionContext(
  actionId: ProjectActionId, root: string | null, env: NodeJS.ProcessEnv = process.env,
): NpmProjectActionContext | undefined {
  if (!isNpmProjectAction(actionId)) return undefined;
  const script = npmActionScript(actionId);
  if (!root) return undefined;
  try {
    const packagePath = workspacePath(root, 'package.json');
    const info = fileInfo(packagePath);
    if (!info?.isFile() || info.size > 512 * 1024) return undefined;
    const bytes = readFileSync(packagePath);
    const parsed = parseJsonObject(bytes);
    if (!parsed) return undefined;
    const scripts = parsed.scripts && typeof parsed.scripts === 'object' && !Array.isArray(parsed.scripts)
      ? parsed.scripts as Record<string, unknown>
      : {};
    const scriptCommand = script && Object.hasOwn(scripts, script) ? scripts[script] : null;
    if (script && (typeof scriptCommand !== 'string' || !scriptCommand.trim() || scriptCommand.length > 2_000 ||
        /[\0\r\n]/u.test(scriptCommand))) return undefined;
    let lockfileDigest: string | undefined;
    if (actionId === 'npm_ci') {
      const lockPath = workspacePath(root, 'package-lock.json');
      const lockInfo = fileInfo(lockPath);
      if (!lockInfo?.isFile() || lockInfo.size > 16 * 1024 * 1024) return undefined;
      const lockBytes = readFileSync(lockPath);
      const lock = parseJsonObject(lockBytes);
      if (!lock || !(typeof lock.lockfileVersion === 'number' || typeof lock.lockfileVersion === 'string')) return undefined;
      lockfileDigest = createHash('sha256').update(lockBytes).digest('hex');
    }
    const launcher = npmLauncher(root, env);
    if (!launcher) return undefined;
    const packageDigest = createHash('sha256').update(bytes).digest('hex');
    const configurationDigest = createHash('sha256').update(JSON.stringify([
      actionId, packageDigest, lockfileDigest ?? '', launcher.nodePath, launcher.npmCliPath, script ?? '',
    ])).digest('hex');
    const preview = script ? `npm run ${script}` : 'npm ci';
    return {
      actionId,
      script,
      scriptCommand: typeof scriptCommand === 'string' ? scriptCommand.trim() : 'npm ci',
      packageDigest,
      ...(lockfileDigest && { lockfileDigest }),
      configurationDigest,
      nodePath: launcher.nodePath,
      npmCliPath: launcher.npmCliPath,
      preview,
      command: commandPreview(launcher.nodePath,
        script ? [launcher.npmCliPath, 'run', script] : [launcher.npmCliPath, 'ci']),
      timeoutSec: 180,
    };
  } catch {
    return undefined;
  }
}

function projectActionCommand(actionId: ProjectActionId, config: SaveWorkspaceProjectActionsInput, root: string) {
  const npm = npmProjectActionContext(actionId, root);
  if (isNpmProjectAction(actionId)) {
    return {
      jdkHome: '',
      preview: npm?.preview ?? (actionId === 'npm_ci' ? 'npm ci' : `npm run ${npmActionScript(actionId) ?? ''}`),
    };
  }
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
  if (isNpmProjectAction(actionId)) return npmProjectActionContext(actionId, root)?.command;
  const jdkHome = installationPath(config.jdkHome);
  const mavenHome = installationPath(normalizeMavenHome(config.mavenHome));
  const launcher = mavenHome ? mavenLauncher(mavenHome) : null;
  const java = jdkHome ? join(jdkHome, 'bin', javaFile) : null;
  if (!java || !isFile(java) || !launcher) return undefined;
  return commandPreview(java, [...launcherArgs(launcher, root), ...projectActionMavenArgs(actionId, config)]);
}

export function projectActionPresets(config: SaveWorkspaceProjectActionsInput, root: string | null): ProjectActionPresetSummary[] {
  return projectActionIdSchema.options.map(id => {
    const npm = npmProjectActionContext(id, root);
    const description = npm && id !== 'npm_ci'
      ? `${presets[id].description} package.json: ${npm.script} = ${npm.scriptCommand.slice(0, 180)}`
      : presets[id].description;
    return {
      id, label: presets[id].label, description,
      commandPreview: projectActionCommand(id, config, root ?? '').preview,
      enabled: isNpmProjectAction(id)
        ? Boolean(npm)
        : Boolean(root && config.jdkHome && config.mavenHome && (id === 'compile' || config.testClass)),
    };
  });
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
  dependencies_missing: '当前工作目录尚未准备 npm 依赖',
  timed_out: '项目验证超时', aborted: '项目验证已取消',
};

async function executeNpmProjectAction(
  actionId: NpmProjectActionContext['actionId'], baseConfig: SaveWorkspaceProjectActionsInput,
  root: string, signal: AbortSignal, run: ProjectActionExecutor, isCurrent: (preview: string) => boolean,
  started: number,
): Promise<ProjectActionResult> {
  const context = npmProjectActionContext(actionId, root);
  const base = projectActionResult(actionId, baseConfig, root, 'env_error', '', started);
  const result = (status: ProjectActionStatus, summary: string, extra: Partial<ProjectActionResult> = {}): ProjectActionResult => ({
    ...base, ...extra, status, summary, durationMs: Date.now() - started,
  });
  if (signal.aborted) return result('aborted', statusSummary.aborted);
  if (!context) {
    return result('env_error', actionId === 'npm_ci'
      ? '项目根 package.json/package-lock.json 不可用，或本机 Node/npm 不可用'
      : `项目根 package.json 缺少可用的 ${actionId === 'npm_build' ? 'build' : 'test'} 脚本，或本机 Node/npm 不可用`);
  }
  if (!isCurrent(context.preview)) return result('env_error', 'package.json、Node 或 npm 已变化，请重新批准验证动作');
  if (actionId !== 'npm_ci') {
    const missing = missingNpmDependencies(root);
    if (missing.length) {
      const sample = missing.slice(0, 3).join('、') + (missing.length > 3 ? ` 等 ${missing.length} 个依赖` : '');
      return result('dependencies_missing',
        `当前工作目录尚未准备 npm 依赖（缺少 ${sample}）；请单独批准并运行 npm ci 后再执行 npm run ${context.script}`);
    }
  }
  try {
    const env = {
      ...projectEnvironment('', '', process.env),
      PATH: [dirname(context.nodePath), projectEnvironment('', '', process.env).PATH].filter(Boolean).join(delimiter),
      NPM_CONFIG_UPDATE_NOTIFIER: 'false',
      NO_UPDATE_NOTIFIER: '1',
    };
    const args = context.script ? [context.npmCliPath, 'run', context.script] : [context.npmCliPath, 'ci'];
    const output = await run(context.nodePath, args, root, signal,
      context.timeoutSec * 1000, env, { outputPolicy: 'head_tail' });
    const fields = {
      commandPreview: context.preview,
      exitCode: output.exitCode,
      truncated: output.truncated,
      logExcerpt: plainLog(processLog(output)),
    };
    if (signal.aborted) return result('aborted', statusSummary.aborted, fields);
    if (output.timedOut) return result('timed_out', output.treeTerminated === false
      ? '项目验证超时，未能确认子进程树已全部回收' : statusSummary.timed_out, fields);
    if (output.exitCode === 0) {
      return result('passed', context.script === 'test'
        ? 'npm run test 已成功退出，未解析测试框架统计'
        : context.script === 'build' ? 'npm run build 已成功退出' : 'npm ci 已成功完成', fields);
    }
    return result('failed', context.script ? `npm run ${context.script} 失败` : 'npm ci 失败', fields);
  } catch (error) {
    return signal.aborted ? result('aborted', statusSummary.aborted)
      : result('env_error', error instanceof ApiError ? error.message : '无法启动本机 Node/npm 验证，请检查 Node 和 npm 安装');
  }
}

export async function executeProjectAction(
  actionId: ProjectActionId, config: SaveWorkspaceProjectActionsInput, root: string, signal: AbortSignal,
  run: ProjectActionExecutor = runProcess, isCurrent: (preview: string) => boolean = () => true,
): Promise<ProjectActionResult> {
  const started = Date.now();
  if (isNpmProjectAction(actionId)) {
    return executeNpmProjectAction(actionId, config, root, signal, run, isCurrent, started);
  }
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
