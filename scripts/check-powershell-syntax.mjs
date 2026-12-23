import { mkdir, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import {
  collectPowerShellSources,
  validateRepositoryWorkflowSafety,
} from './workflow-safety.mjs';

const output = resolve(process.argv[2] || 'qa-tmp/powershell-check/sources.json');
await validateRepositoryWorkflowSafety(process.cwd());
const sources = await collectPowerShellSources(process.cwd());
await mkdir(dirname(output), { recursive: true });
await writeFile(output, JSON.stringify(sources, null, 2) + '\n');

const executable = process.env.CREAONE_WINDOWS_POWERSHELL || 'powershell.exe';
const helper = resolve('scripts/check-powershell-syntax.ps1');
const result = spawnSync(executable, [
  '-NoLogo',
  '-NoProfile',
  '-NonInteractive',
  '-ExecutionPolicy',
  'Bypass',
  '-File',
  helper,
  output,
], { stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
console.log(`PowerShell 5.1 已解析 ${sources.length} 个脚本与工作流命令`);
