import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

export function parseArgs(argv) {
  const options = { report: '', stage: '', platform: process.platform };
  let command;
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (value === '--') {
      command = argv.slice(index + 1);
      break;
    }
    if (value === '--report' || value === '--stage' || value === '--platform') {
      options[value.slice(2)] = argv[++index] ?? '';
    } else {
      throw new Error(`未知参数：${value}`);
    }
  }
  if (!command?.length || !options.stage || !options.report) {
    throw new Error('用法：node scripts/run-stage.mjs --stage <阶段> --report <文件> -- <命令...>');
  }
  return { ...options, command };
}

export function firstFailure(output) {
  const lines = output.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  const testLine = lines.find(line =>
    /^(?:not ok \d+|✖)\s*[-:]?\s*/u.test(line)
    || /^(.+: )?(?:AssertionError|Error \[[^\]]+\]|Error):/u.test(line));
  const detail = testLine
    ? lines.slice(lines.indexOf(testLine), lines.indexOf(testLine) + 8).join('\n')
    : lines.filter(line => /error|failed|失败|异常/iu.test(line)).slice(0, 8).join('\n');
  return {
    testName: testLine?.replace(/^(?:not ok \d+\s*-?\s*|✖\s*)/u, '').split(/\s+\(\d/)[0] || null,
    firstError: detail || `命令以退出码结束，未输出可识别的错误摘要`,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const [command, ...args] = options.command;
  const startedAt = new Date();
  const started = performance.now();
  let output = '';
  const capture = chunk => {
    const text = String(chunk);
    output = (output + text).slice(-256 * 1024);
    process.stdout.write(text);
  };

  const result = await new Promise(resolve => {
    let child;
    try {
      child = spawn(command, args, {
        env: process.env,
        stdio: ['inherit', 'pipe', 'pipe'],
        shell: process.platform === 'win32' &&
          (/\.(?:cmd|bat)$/iu.test(command) || ['npm', 'npx'].includes(command)),
        windowsHide: true,
      });
    } catch (error) {
      resolve({ exitCode: 1, signal: null, spawnError: error });
      return;
    }
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    child.once('error', error => resolve({ exitCode: 1, signal: null, spawnError: error }));
    child.once('close', (exitCode, signal) => resolve({ exitCode: exitCode ?? 1, signal }));
  });

  const completedAt = new Date();
  const durationMs = Math.round(performance.now() - started);
  const failure = result.exitCode === 0 ? null : firstFailure(result.spawnError?.message || output);
  const report = {
    schemaVersion: 1,
    stage: options.stage,
    platform: options.platform,
    command: [command, ...args].join(' '),
    status: result.exitCode === 0 ? 'passed' : 'failed',
    exitCode: result.exitCode,
    signal: result.signal,
    startedAt: startedAt.toISOString(),
    completedAt: completedAt.toISOString(),
    durationMs,
    ...(failure ?? {}),
  };
  mkdirSync(dirname(options.report), { recursive: true });
  writeFileSync(options.report, JSON.stringify(report, null, 2) + '\n');
  if (failure) {
    console.error(`\n[stage:${options.stage}] ${options.platform} 失败：${failure.testName || '命令失败'}\n${failure.firstError}`);
  }
  process.exitCode = result.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
