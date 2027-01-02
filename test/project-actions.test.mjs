import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createKeychain } from '../electron/keychain.ts';
import { stream } from '../scripts/verify-smoke.mjs';
import { runProcess } from '../src/platform/process.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { projectActionInputSchema, teamBundleSchema } from '../src/shared/contract.ts';
import { Store } from '../src/storage/db.ts';
import { syncTeamBundle } from '../src/tools/plugin-loader.ts';
import {
  checkProjectActionsEnvironment,
  detectHostJavaAndMaven,
  executeProjectAction,
  normalizeMavenHome,
  npmProjectActionContext,
  parseSurefireSummary
} from '../src/tools/project-actions.ts';
import { startFakeModel, writeToolCalls } from './fixtures/fake-model.mjs';
import { matchValidationGrant } from '../src/runtime/validation-grant.ts';

function fixture(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-验证 动作-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, '项目 根');
  const jdkHome = join(home, 'JDK 8');
  const mavenHome = join(home, 'Maven 安装');
  const modulePath = '测试 模块';
  const java = process.platform === 'win32' ? 'java.exe' : 'java';
  for (const dir of [join(root, modulePath), join(jdkHome, 'bin'), join(mavenHome, 'bin'), join(mavenHome, 'boot')]) {
    mkdirSync(dir, { recursive: true });
  }
  for (const file of [join(root, 'pom.xml'), join(root, modulePath, 'pom.xml'), join(jdkHome, 'bin', java),
    join(mavenHome, 'bin', 'm2.conf'), join(mavenHome, 'boot', 'plexus-classworlds-2.6.0.jar')]) writeFileSync(file, '');
  const config = { trusted: true, jdkHome, mavenHome, modulePath, testClass: 'com.acme.DemoTest#caseOne', timeoutSec: 45 };
  return { home, root, java, config };
}

const signal = new AbortController().signal;
const processResult = (stdout = '', exitCode = 0, overrides = {}) => ({
  stdout, stderr: '', exitCode, timedOut: false, truncated: false, treeTerminated: null, ...overrides,
});
const passed = 'Tests run: 2, Failures: 0, Errors: 0, Skipped: 1';
const failed = 'Tests run: 2, Failures: 1, Errors: 0, Skipped: 0\n断言失败：期望 2，实际 1';

function executor(run, jdkVersion = '1.8.0_402') {
  return async (...[program, args, cwd, activeSignal, timeoutMs, env, options]) => {
    if (args.length === 1 && args[0] === '-version') return processResult('', 0, { stderr: `openjdk version "${jdkVersion}"` });
    if (args.at(-1) === '--version') return processResult('\u001b[1mApache Maven 3.9.9\u001b[0m');
    return run?.(program, args, cwd, activeSignal, timeoutMs, env, options) ?? processResult(passed);
  };
}

function npmFixture(t, scripts = { build: 'node scripts/build.mjs', test: 'node scripts/test.mjs' }) {
  const files = fixture(t);
  const runtime = join(files.home, 'Node Runtime');
  const bin = join(runtime, process.platform === 'win32' ? '' : 'bin');
  mkdirSync(bin, { recursive: true });
  const nodePath = join(bin, process.platform === 'win32' ? 'node.exe' : 'node');
  const npmCliPath = process.platform === 'win32'
    ? join(bin, 'node_modules', 'npm', 'bin', 'npm-cli.js')
    : join(bin, 'npm-cli.js');
  mkdirSync(dirname(npmCliPath), { recursive: true });
  writeFileSync(nodePath, '');
  writeFileSync(npmCliPath, '');
  if (process.platform === 'win32') writeFileSync(join(bin, 'npm.cmd'), '');
  writeFileSync(join(files.root, 'package.json'), JSON.stringify({ scripts }));
  const env = { ...process.env, PATH: bin + delimiter + (process.env.PATH ?? '') };
  return { ...files, env, nodePath, npmCliPath };
}

const defaults = workspaceId => ({ workspaceId, trusted: false, jdkHome: '', mavenHome: '', modulePath: '',
  testClass: '', timeoutSec: 180, updatedAt: '' });

test('本机配置跨重启保存、工作空间删除级联清理且团队包无权同步配置', async t => {
  const { home, root, config } = fixture(t);
  const data = join(home, 'data');
  let store = new Store(data);
  try {
    const { id } = store.createWorkspace({ name: '编码', kind: 'coding', rootPath: root });
    assert.deepEqual(store.getWorkspaceProjectActions(id), defaults(id));
    const saved = store.saveWorkspaceProjectActions(id, config);
    assert.deepEqual(saved, { ...config, workspaceId: id, updatedAt: saved.updatedAt });
    assert.ok(Date.parse(saved.updatedAt));
    store.close();
    store = new Store(data);
    const incoming = { teamName: '团队', workspaceProjectActions: [{ ...saved, trusted: false }], projectActions: saved };
    const result = await syncTeamBundle(store, createKeychain(), { bundleJson: JSON.stringify(incoming) });
    for (const value of [store.teamBundleConfig(), result, teamBundleSchema.parse(incoming)]) {
      assert.doesNotMatch(JSON.stringify(value), /jdkHome|mavenHome|trusted|workspaceProjectActions/u);
    }
    assert.deepEqual(store.getWorkspaceProjectActions(id), saved);
    store.deleteWorkspace(id);
    assert.equal(store.get('SELECT count(*) AS count FROM workspace_project_actions').count, 0);
  } finally {
    store.close();
  }
});

test('项目动作只接收固定 ID，并按参数数组启动且不会继承密钥和 JVM 注入入口', async t => {
  const { root, config, java } = fixture(t);
  for (const input of [{ actionId: 'shell' }, { actionId: 'compile', command: '任意命令' }, { actionId: 'test_class', testClass: '*' }]) {
    assert.equal(projectActionInputSchema.safeParse(input).success, false);
  }
  const env = process.env;
  const keys = ['OPENAI_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CREAONE_HOME', 'DemoPassword', 'SECRET_VALUE', 'JAVA_TOOL_OPTIONS', 'MAVEN_OPTS'];
  const previous = keys.map(key => env[key]);
  keys.forEach(key => { env[key] = '测试环境敏感值'; });
  try {
    const run = executor((program, args, cwd, activeSignal, timeoutMs, childEnv, options) => {
      assert.equal(program, join(config.jdkHome, 'bin', java));
      assert.equal(cwd, root);
      assert.equal(activeSignal, signal);
      assert.equal(timeoutMs, 45_000);
      assert.equal(childEnv.PATH.split(delimiter)[0], join(config.jdkHome, 'bin'));
      assert.equal(childEnv.JAVA_HOME, config.jdkHome);
      assert.equal(childEnv.MAVEN_HOME, config.mavenHome);
      assert.equal(childEnv.M2_HOME, config.mavenHome);
      for (const key of keys) assert.equal(childEnv[key], undefined);
      assert.equal(options.outputPolicy, 'head_tail');
      assert.ok(args.includes('-Dclassworlds.conf=' + join(config.mavenHome, 'bin', 'm2.conf')));
      const phase = args.indexOf('-B');
      assert.deepEqual(args.slice(phase), args.includes('test-compile')
        ? ['-B', '-Dstyle.color=never', 'test-compile', '-pl', config.modulePath, '-am']
        : ['-B', '-Dstyle.color=never', 'test', '-DfailIfNoTests=true', '-Dtest=' + config.testClass, '-pl', config.modulePath]);
      return processResult(passed);
    });
    for (const id of ['compile', 'test_class']) {
      const result = await executeProjectAction(id, config, root, signal, run);
      assert.equal(result.status, 'passed', result.summary);
      assert.match(result.commandPreview, /-pl "测试 模块"/u);
    }
  } finally {
    keys.forEach((key, i) => { if (previous[i] === undefined) delete env[key]; else env[key] = previous[i]; });
  }
});

test('npm 预设只读取项目根 build/test 脚本，并冻结运行时与 package.json 摘要', async t => {
  const { home, root, env, nodePath, npmCliPath } = npmFixture(t);
  const build = npmProjectActionContext('npm_build', root, env);
  const test = npmProjectActionContext('npm_test', root, env);
  assert.equal(build?.scriptCommand, 'node scripts/build.mjs');
  assert.equal(test?.scriptCommand, 'node scripts/test.mjs');
  assert.equal(build?.nodePath, realpathSync.native(nodePath));
  assert.equal(build?.npmCliPath, realpathSync.native(npmCliPath));
  assert.equal(build?.command,
    [realpathSync.native(nodePath), realpathSync.native(npmCliPath), 'run', 'build']
      .map(value => /[\s"'&|<>;()$`*?[\]]/u.test(value) ? `"${value.replaceAll('"', '\\"')}"` : value).join(' '));
  assert.equal(build?.preview, 'npm run build');
  assert.equal(build?.timeoutSec, 180);
  assert.equal(npmProjectActionContext('compile', root, env), undefined);

  const fallbackBin = join(home, 'nvm-runtime');
  mkdirSync(fallbackBin, { recursive: true });
  const fallbackNode = join(fallbackBin, process.platform === 'win32' ? 'node.exe' : 'node');
  const fallbackCli = process.platform === 'win32'
    ? join(fallbackBin, 'node_modules', 'npm', 'bin', 'npm-cli.js')
    : join(fallbackBin, 'npm-cli.js');
  mkdirSync(dirname(fallbackCli), { recursive: true });
  writeFileSync(fallbackNode, '');
  writeFileSync(fallbackCli, '');
  if (process.platform === 'win32') writeFileSync(join(fallbackBin, 'npm.cmd'), '');
  const fallbackEnv = process.platform === 'win32'
    ? { USERPROFILE: home, NVM_SYMLINK: fallbackBin, PATH: '' }
    : { HOME: home, NVM_BIN: fallbackBin, PATH: '' };
  const discovered = npmProjectActionContext('npm_build', root, fallbackEnv);
  assert.equal(discovered?.nodePath, realpathSync.native(fallbackNode));
  assert.equal(discovered?.npmCliPath, realpathSync.native(fallbackCli));

  const original = build.packageDigest;
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: {
    build: 'node scripts/build-2.mjs', test: 'node scripts/test.mjs',
  } }));
  assert.notEqual(npmProjectActionContext('npm_build', root, env)?.packageDigest, original);
  assert.notEqual(npmProjectActionContext('npm_build', root, env)?.configurationDigest, build.configurationDigest);

  for (const scripts of [{}, { build: '' }, { build: 'x'.repeat(2001) }, { build: 'node build.js\nwhoami' }]) {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts }));
    assert.equal(npmProjectActionContext('npm_build', root, env), undefined);
  }
});

test('隔离工作目录缺 npm 依赖时返回依赖未准备，不启动构建或测试脚本', async t => {
  const { root, config } = npmFixture(t);
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    dependencies: { 'demo-runtime': '1.0.0' },
    scripts: { build: 'node scripts/build.mjs', test: 'node scripts/test.mjs' },
  }));
  const run = t.mock.fn(async () => processResult('不应启动'));
  const missing = await executeProjectAction('npm_test', config, root, signal, run);
  assert.equal(missing.status, 'dependencies_missing');
  assert.match(missing.summary, /尚未准备 npm 依赖/u);
  assert.match(missing.summary, /demo-runtime/u);
  assert.match(missing.summary, /npm ci/u);
  assert.equal(run.mock.callCount(), 0);

  mkdirSync(join(root, 'node_modules', 'demo-runtime'), { recursive: true });
  const ready = await executeProjectAction('npm_test', config, root, signal, run);
  assert.equal(ready.status, 'passed');
  assert.equal(run.mock.callCount(), 1);
});

test('npm ci 是独立准备动作，冻结 lockfile 并只执行安装命令', async t => {
  const { root, config, env, nodePath, npmCliPath } = npmFixture(t);
  const previousPath = process.env.PATH;
  process.env.PATH = env.PATH;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
  });
  writeFileSync(join(root, 'package-lock.json'), JSON.stringify({
    name: 'demo', lockfileVersion: 3, packages: {},
  }));
  const ci = npmProjectActionContext('npm_ci', root, env);
  assert.equal(ci?.script, null);
  assert.equal(ci?.preview, 'npm ci');
  assert.match(ci?.lockfileDigest ?? '', /^[a-f0-9]{64}$/u);

  let invocation;
  const run = t.mock.fn(async (program, args, cwd, activeSignal, timeoutMs, childEnv, options) => {
    invocation = { program, args, cwd, activeSignal, timeoutMs, childEnv, options };
    return processResult('added 1 package');
  });
  const result = await executeProjectAction('npm_ci', config, root, signal, run);
  assert.equal(result.status, 'passed', result.summary);
  assert.equal(result.summary, 'npm ci 已成功完成');
  assert.equal(invocation.program, realpathSync.native(nodePath));
  assert.deepEqual(invocation.args, [realpathSync.native(npmCliPath), 'ci']);
  assert.equal(invocation.cwd, root);
  assert.equal(invocation.activeSignal, signal);
  assert.equal(invocation.timeoutMs, 180_000);
  assert.equal(invocation.childEnv.OPENAI_API_KEY, undefined);
  assert.equal(invocation.options.outputPolicy, 'head_tail');

  writeFileSync(join(root, 'package-lock.json'), JSON.stringify({
    name: 'demo', lockfileVersion: 3, packages: { changed: true },
  }));
  assert.notEqual(npmProjectActionContext('npm_ci', root, env)?.configurationDigest, ci?.configurationDigest);
});

test('npm 预设使用固定 Node/npm 和脱敏环境，并准确返回成功、失败与超时', async t => {
  const { root, config, env, nodePath, npmCliPath } = npmFixture(t);
  const previousPath = process.env.PATH;
  const previousSecret = process.env.OPENAI_API_KEY;
  process.env.PATH = env.PATH;
  process.env.OPENAI_API_KEY = '不应传给项目脚本';
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousSecret === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = previousSecret;
  });
  let testCalls = 0;
  const run = t.mock.fn(async (program, args, cwd, activeSignal, timeoutMs, childEnv, options) => {
    assert.equal(program, realpathSync.native(nodePath));
    assert.deepEqual(args, [realpathSync.native(npmCliPath), 'run', args[2]]);
    assert.equal(cwd, root);
    assert.equal(activeSignal, signal);
    assert.equal(timeoutMs, 180_000);
    assert.equal(childEnv.OPENAI_API_KEY, undefined);
    assert.equal(childEnv.NPM_CONFIG_UPDATE_NOTIFIER, 'false');
    assert.equal(childEnv.NO_UPDATE_NOTIFIER, '1');
    assert.equal(childEnv.PATH.split(delimiter)[0], dirname(realpathSync.native(nodePath)));
    assert.equal(options.outputPolicy, 'head_tail');
    if (args[2] === 'build') return processResult('构建通过');
    testCalls++;
    if (testCalls === 1) return processResult('断言失败', 1);
    return processResult('', null, { timedOut: true, treeTerminated: true });
  });

  const built = await executeProjectAction('npm_build', config, root, signal, run);
  assert.deepEqual([built.status, built.summary, built.commandPreview], ['passed', 'npm run build 已成功退出', 'npm run build']);
  const failedTest = await executeProjectAction('npm_test', config, root, signal, run);
  assert.deepEqual([failedTest.status, failedTest.summary], ['failed', 'npm run test 失败']);
  assert.match(failedTest.logExcerpt, /断言失败/u);
  const timedOut = await executeProjectAction('npm_test', config, root, signal, run);
  assert.equal(timedOut.status, 'timed_out');
  assert.doesNotMatch(timedOut.summary, /未能确认/u);
});

test('环境检测规范化 Maven 路径、拒绝非 JDK 8 或缺失的安装与模块', async t => {
  const { root, config, home } = fixture(t);
  for (const script of ['mvn', 'mvn.bat', 'mvn.cmd']) {
    assert.equal(normalizeMavenHome(join(config.mavenHome, 'bin', script)), config.mavenHome);
  }
  assert.deepEqual(await checkProjectActionsEnvironment(root, { ...config, mavenHome: join(config.mavenHome, 'bin', 'mvn.cmd') }, signal, executor()), {
    ok: true, jdkVersion: '1.8.0_402', mavenVersion: '3.9.9', normalizedJdkHome: config.jdkHome,
    normalizedMavenHome: config.mavenHome, errors: [],
  });
  const env = { JAVA_HOME: config.jdkHome, MAVEN_HOME: config.mavenHome };
  assert.deepEqual(await detectHostJavaAndMaven(root, signal, executor(), env), { jdkHome: config.jdkHome, mavenHome: config.mavenHome });
  const invalid = await checkProjectActionsEnvironment(root, { ...config, mavenHome: join(home, '不存在'), modulePath: '不存在' },
    signal, executor(undefined, '17.0.1'));
  assert.equal(invalid.ok, false);
  assert.equal(invalid.errors.length, 3);
});

test('未信任、缺少测试类、模块越界或参数注入时停止执行', async t => {
  const { root, config, home } = fixture(t);
  symlinkSync(join(root, config.modulePath), join(root, '链接'), 'junction');
  const never = async () => { assert.fail('没有授权或参数非法时不应启动任何进程'); };
  for (const patch of [{ trusted: false }, { testClass: '' }, { testClass: 'Demo --offline' },
    { modulePath: '../outside' }, { modulePath: 'C:relative' }, { modulePath: '\\服务器\\项目' },
    { modulePath: join(home, '绝对目录') }, { modulePath: '链接' }, { modulePath: '-DskipTests' }, { modulePath: 'one,two' }]) {
    const run = t.mock.fn(never);
    assert.equal((await executeProjectAction('test_class', { ...config, ...patch }, root, signal, run)).status, 'env_error');
    assert.equal(run.mock.callCount(), 0);
  }
  const run = t.mock.fn(executor(() => assert.fail('环境无效时不应启动 Maven 构建'), '11.0.25'));
  assert.equal((await executeProjectAction('compile', config, root, signal, run)).status, 'env_error');
  assert.equal(run.mock.callCount(), 1);
});

test('Surefire 汇总优先于逐类统计且各种执行结果精确分类', async t => {
  const { root, config } = fixture(t);
  assert.deepEqual(parseSurefireSummary(`\u001b[32m${passed}, Time elapsed: 1 s - in DemoTest\u001b[0m\n[INFO] ${passed}`),
    { run: 2, failures: 0, errors: 0, skipped: 1 });
  for (const [status, output] of [
    ['no_tests', processResult('No tests were executed!', 1)],
    ['no_tests', processResult('No tests matching pattern "Demo" were executed!', 1)],
    ['no_tests', processResult('Tests run: 0, Failures: 0, Errors: 0, Skipped: 0')],
    ['no_tests', processResult('Tests run: 2, Failures: 0, Errors: 0, Skipped: 2')],
    ['failed', processResult(failed)],
    ['failed', processResult('BUILD SUCCESS')],
    ['failed', processResult('编译失败', 1)],
    ['timed_out', processResult(failed, null, { timedOut: true, treeTerminated: true, truncated: true })],
  ]) {
    const result = await executeProjectAction('test_class', config, root, signal, executor(() => output));
    assert.equal(result.kind, 'project_action_result');
    assert.equal(result.status, status);
    assert.equal(result.truncated, output.truncated);
    assert.equal(result.exitCode, output.exitCode);
    assert.match(result.workingDir, /项目 根/u);
  }
  const skipped = await executeProjectAction('test_class', config, root, signal,
    executor(() => processResult('Tests run: 2, Failures: 0, Errors: 0, Skipped: 2')));
  assert.equal(skipped.status, 'no_tests');
  assert.match(skipped.summary, /全部被跳过，没有实际执行测试/u);
  assert.deepEqual(skipped.testStats, { run: 2, failures: 0, errors: 0, skipped: 2 });
  const controller = new AbortController();
  const aborted = await executeProjectAction('test_class', config, root, controller.signal, executor(() => {
    controller.abort();
    throw controller.signal.reason;
  }));
  assert.equal(aborted.status, 'aborted');
});

test('日志只在超过共享上限时保留头尾并标记截断', async t => {
  const { root } = fixture(t);
  const script = "process.stdout.write('头部编译报错\\n' + 'x'.repeat(80000)); setTimeout(() => process.stderr.write('尾部 Surefire 断言'), 100);";
  const result = await runProcess(process.execPath, ['-e', script], root, signal, 10_000, undefined, { outputPolicy: 'head_tail' });
  assert.equal(result.exitCode, 0);
  assert.equal(result.truncated, true);
  assert.match(result.stdout, /^头部编译报错/u);
  assert.match(result.stdout + result.stderr, /日志已截断，已保留首部与尾部/u);
  assert.match(result.stderr, /尾部 Surefire 断言$/u);
  assert.ok(Buffer.byteLength(result.stdout + result.stderr) < 66 * 1024);
  const mixed = await runProcess(process.execPath, ['-e',
    "process.stderr.write('头部错误\\n'); setTimeout(() => process.stdout.write('x'.repeat(80000) + '尾部测试'), 100);",
  ], root, signal, 10_000, undefined, { outputPolicy: 'head_tail' });
  assert.match(mixed.combinedOutput, /^头部错误\nx+/u);
  assert.match(mixed.combinedOutput, /日志已截断，已保留首部与尾部[\s\S]+尾部测试$/u);
  const exact = await runProcess(process.execPath, ['-e', "process.stdout.write('x'.repeat(65536))"], root, signal, 10_000,
    undefined, { outputPolicy: 'head_tail' });
  assert.equal(exact.truncated, false);
  assert.equal(exact.stdout.length, 65536);
});

test('Windows 超时和主动取消返回时父子进程树均已退出', { skip: process.platform !== 'win32', timeout: 25_000 }, async t => {
  const { root } = fixture(t);
  for (const mode of ['超时', '取消']) {
    const marker = join(root, mode + '.json');
    const controller = new AbortController();
    const childCode = "setInterval(() => {}, 1000)";
    const middleCode = `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}], { stdio: 'ignore' });
      child.on('spawn', () => { const fs = require('node:fs'); fs.writeFileSync(process.argv[2], JSON.stringify([Number(process.argv[1]), process.pid, child.pid])); });
      setInterval(() => {}, 1000);`;
    const mainCode = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(middleCode)}, String(process.pid), process.argv[1]], { stdio: 'ignore' });
      setInterval(() => {}, 1000);`;
    const running = runProcess(process.execPath, ['-e', mainCode, marker], root, controller.signal,
      mode === '超时' ? 4_000 : 10_000, undefined, { outputPolicy: 'head_tail' });
    const outcome = running.catch(error => error);
    for (let i = 0; i < 100 && !existsSync(marker); i++) await delay(20);
    assert.ok(existsSync(marker), '子进程应在终止前启动');
    const pids = JSON.parse(readFileSync(marker, 'utf8'));
    t.after(() => {
      for (const pid of pids) { try { process.kill(pid); } catch {} }
    });
    if (mode === '取消') controller.abort();
    const result = await outcome;
    if (mode === '取消') assert.equal(result, controller.signal.reason);
    else assert.equal(result.timedOut && result.treeTerminated, true);
    for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `${mode}后仍有进程 ${pid}`);
  }
});

async function runtimeFixture(t, run) {
  let runtime;
  t.after(async () => runtime?.close());
  const files = fixture(t);
  runtime = await startRuntime({ home: join(files.home, 'data'), host: createKeychain(), projectActionExecutor: run });
  async function request(path, method = 'GET', body) {
    const { baseUrl, token } = runtime.config;
    return fetch(baseUrl + path, { method, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } });
  }
  async function api(path, method, body, errorCode = 0) {
    const response = await request(path, method, body);
    assert.equal(response.status, errorCode ? Math.floor(errorCode / 100) : 200);
    const result = await response.json();
    assert.equal(result.code, errorCode, result.message);
    return result.data;
  }
  const workspace = await api('/workspaces', 'POST', { name: '验证项目', kind: 'coding', rootPath: files.root });
  return { ...files, request, api, workspaceId: workspace.id, path: '/workspaces/' + workspace.id + '/project-actions' };
}

test('REST 读写默认值、校验模块和参数、检测时读取覆盖值且保持已保存配置', async t => {
  const { api, path, config, workspaceId, root } = await runtimeFixture(t, executor());
  const result = await api(path);
  assert.deepEqual(result.config, defaults(workspaceId));
  assert.deepEqual(result.presets.map(preset => [preset.id, preset.enabled]),
    [['compile', false], ['test_class', false], ['npm_ci', false], ['npm_build', false], ['npm_test', false]]);
  assert.ok(Object.hasOwn(result.detected, 'jdkHome') && Object.hasOwn(result.detected, 'mavenHome'));
  await api('/workspaces/missing/project-actions', 'GET', undefined, 40401);
  await api('/workspaces/personal/project-actions', 'PATCH', config, 40001);
  symlinkSync(join(root, config.modulePath), join(root, '模块链接'), 'junction');
  for (const patch of [{ modulePath: '模块链接' }, { modulePath: '../外部' }, { modulePath: 'a/../b' }, { modulePath: 'C:relative' },
    { modulePath: 'a,b' }, { jdkHome: "JDK\n" }, { mavenHome: 'Maven\u0000' }, { timeoutSec: 14 }, { timeoutSec: 18.5 },
    { timeoutSec: 601 }, { testClass: 'DemoTest --offline' }, { testClass: "DemoTest\n" }, { command: 'mvn package' }]) {
    await api(path, 'PATCH', { ...config, ...patch }, 40001);
  }
  const saved = await api(path, 'PATCH', config);
  assert.deepEqual(saved.config, { workspaceId, ...config, updatedAt: saved.config.updatedAt });
  assert.ok(saved.presets.slice(0, 2).every(item => item.enabled));
  assert.ok(saved.presets.slice(2).every(item => !item.enabled));
  assert.match(saved.presets[1].commandPreview, /-DfailIfNoTests=true -Dtest=com\.acme\.DemoTest#caseOne/u);
  assert.equal((await api(path + '/check', 'POST')).ok, true);
  const checked = await api(path + '/check', 'POST', { modulePath: '模块链接', mavenHome: join(config.mavenHome, 'bin', 'mvn.bat') });
  assert.equal(checked.ok, false);
  assert.equal(checked.normalizedMavenHome, config.mavenHome);
  assert.match(checked.errors.join('\n'), /pom\.xml/u);
  assert.equal((await api(path + '/check', 'POST', { modulePath: '../项目外' })).ok, false);
  assert.deepEqual((await api(path)).config, saved.config);
  const cleared = await api(path, 'PATCH', { trusted: false, jdkHome: '', mavenHome: '' });
  assert.deepEqual(cleared.config, { ...defaults(workspaceId), updatedAt: cleared.config.updatedAt });
});

async function runTurn(env, route, content, onEvent) {
  const response = await env.request(route + '/stream');
  const { turnId } = await env.api(route + '/messages', 'POST', { content });
  const events = [];
  for await (const event of stream(response)) {
    if (event.data.turnId !== turnId) continue;
    events.push(event);
    assert.notEqual(event.type, 'turn_error', JSON.stringify(event.data));
    await onEvent?.(event);
    if (event.type === 'turn_completed') return events;
  }
  assert.fail('未收到轮次完成事件');
}

test('标准与工作区模式逐次审批并拒绝落盘，完整访问直接执行，修复后重跑通过', async t => {
  let probes = 0;
  let builds = 0;
  const run = executor((_program, _args, cwd) => {
    builds++;
    return readFileSync(join(cwd, 'Demo.java'), 'utf8') === 'return 2;'
      ? processResult(passed) : processResult(failed, 1);
  });
  const env = await runtimeFixture(t, (...args) => { probes++; return run(...args); });
  await env.api(env.path, 'PATCH', env.config);
  writeFileSync(join(env.root, 'Demo.java'), 'return 1;');
  const fake = await startFakeModel({ respond({ body, toolCount, task, write }) {
    const tools = body.messages.filter(message => message.role === 'tool');
    if (toolCount === 0) writeToolCalls(write, ['run_project_action', { actionId: 'test_class' }]);
    else if (task === '拒绝验证') {
      const rejected = tools.at(-1).content.includes('"status":"rejected"');
      write({ content: rejected ? '已收到拒绝结果' : '未收到拒绝结果' }, 'stop');
    } else if (toolCount === 1 && tools[0].content.includes('断言失败：期望 2，实际 1')) {
      writeToolCalls(write, ['write_file', { path: 'Demo.java', content: 'return 2;' }]);
    } else if (toolCount === 2) writeToolCalls(write, ['run_project_action', { actionId: 'test_class' }]);
    else {
      const success = tools.at(-1).content.includes('"status":"passed"');
      write({ content: success ? '修复后的测试通过' : '测试尚未通过' }, 'stop');
    }
    return true;
  } });
  t.after(() => fake.close());
  await env.api('/models', 'POST', { name: '模拟主模型', apiType: 'openai-compatible', baseUrl: fake.baseUrl,
    apiKey: 'smoke-secret', models: ['primary'], isDefault: true });
  const approval = data => {
    assert.equal(data.toolName, 'run_project_action');
    assert.equal(data.riskLevel, 'L3');
    assert.equal(data.allowSession, false);
    assert.equal(data.title, '允许运行项目验证动作？');
    assert.equal(data.detail, '将在受信任的本机项目目录执行预设 Maven 动作（每次均需审批，不传递模型密钥）。');
    assert.match(data.commandOrPath, /-Dtest=com\.acme\.DemoTest#caseOne/u);
    assert.ok(data.commandOrPath.includes(env.root));
    assert.ok(data.commandOrPath.includes(env.config.jdkHome));
    return '/approvals/' + data.approvalId + '/resolve';
  };
  let workspaceRoute;
  for (const permissionMode of ['standard', 'workspace']) {
    const session = await env.api('/sessions', 'POST', { workspaceId: env.workspaceId, permissionMode });
    const route = '/sessions/' + session.id;
    if (permissionMode === 'workspace') workspaceRoute = route;
    const before = probes;
    const events = await runTurn(env, route, '拒绝验证', async ({ type, data }) => {
      if (type !== 'approval_required') return;
      const path = approval(data);
      await env.api(path, 'POST', { decision: 'allow_session' }, 40001);
      await env.api(path, 'POST', { decision: 'reject', reason: '本次拒绝' });
    });
    const outputs = events.filter(event => event.type === 'tool_result');
    assert.equal(outputs.length, 1);
    assert.equal(outputs[0].data.ok, false);
    assert.equal(outputs[0].data.output.status, 'rejected');
    assert.match(outputs[0].data.summary, /本次拒绝/u);
    assert.ok(events.some(event => event.type === 'text_delta' && event.data.delta.includes('已收到拒绝结果')));
    assert.deepEqual((await env.api(route + '/events')).find(event => event.type === 'tool_result').payload, outputs[0].data);
    assert.equal(probes, before);
  }
  const fullSession = await env.api('/sessions', 'POST', {
    workspaceId: env.workspaceId, permissionMode: 'full',
  });
  const buildsBeforeFull = builds;
  const fullEvents = await runTurn(env, '/sessions/' + fullSession.id, '拒绝验证', ({ type }) => {
    if (type === 'approval_required') assert.fail('完整访问不应为项目验证动作弹出审批');
  });
  const fullOutput = fullEvents.find(event => event.type === 'tool_result')?.data.output;
  assert.equal(fullOutput?.status, 'failed');
  assert.equal(builds, buildsBeforeFull + 1);

  const buildsBeforeRepair = builds;
  let approvals = 0;
  const events = await runTurn(env, workspaceRoute, '修复验证', async ({ type, data }) => {
    if (type !== 'approval_required') return;
    approvals++;
    assert.equal(builds, buildsBeforeRepair + approvals - 1);
    await env.api(approval(data), 'POST', { decision: 'allow_once' });
  });
  assert.equal(approvals, 2);
  const results = events.filter(event => event.type === 'tool_result' && event.data.toolName === 'run_project_action');
  assert.deepEqual(results.map(({ data }) => [data.ok, data.output.status]), [[false, 'failed'], [true, 'passed']]);
  assert.match(results[0].data.output.logExcerpt, /断言失败/u);
  assert.equal(readFileSync(join(env.root, 'Demo.java'), 'utf8'), 'return 2;');
  assert.ok(events.some(event => event.type === 'text_delta' && event.data.delta.includes('修复后的测试通过')));
});

test('Agent 取消验证时等候执行器清理并落盘，再结束轮次', async t => {
  const { promise: started, resolve: begin } = Promise.withResolvers();
  const env = await runtimeFixture(t, executor(async (_program, _args, _cwd, activeSignal) => {
    begin();
    if (!activeSignal.aborted) await new Promise(resolve => activeSignal.addEventListener('abort', resolve, { once: true }));
    await delay(150);
    throw activeSignal.reason;
  }));
  await env.api(env.path, 'PATCH', env.config);
  const fake = await startFakeModel({ respond({ write }) {
    writeToolCalls(write, ['run_project_action', { actionId: 'compile' }]);
    return true;
  } });
  t.after(() => fake.close());
  await env.api('/models', 'POST', { name: '模拟主模型', apiType: 'openai-compatible', baseUrl: fake.baseUrl,
    apiKey: 'smoke-secret', models: ['primary'], isDefault: true });
  const session = await env.api('/sessions', 'POST', { workspaceId: env.workspaceId });
  const route = '/sessions/' + session.id;
  const events = await runTurn(env, route, '取消项目动作', async ({ type, data }) => {
    if (type !== 'approval_required') return;
    await env.api('/approvals/' + data.approvalId + '/resolve', 'POST', { decision: 'allow_once' });
    await started;
    assert.equal((await env.api(route + '/abort', 'POST')).aborted, true);
  });
  const output = events.find(event => event.type === 'tool_result')?.data.output;
  assert.equal(output?.status, 'aborted');
  assert.equal(events.at(-1).data.finishReason, 'aborted');
  assert.deepEqual((await env.api(route + '/events')).find(event => event.type === 'tool_result').payload.output, output);
});

test('验证授权 Maven 参数绑定 -pl 选项值，拒绝目标重排为生命周期 goal', () => {
  const grants = [{
    actionId: 'compile',
    label: '编译',
    command: 'mvn -B test-compile -pl deploy -am',
  }];
  assert.ok(matchValidationGrant('mvn -B -am -pl deploy test-compile', grants));
  assert.equal(matchValidationGrant('mvn -B -pl test-compile deploy -am', grants), undefined);
});
