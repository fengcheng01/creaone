import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';

export function validatePowerShellEncoding(content, file = 'PowerShell 脚本') {
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
  const hasBom = bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF;
  const ascii = [...bytes].every(byte => byte < 0x80);
  assert.ok(hasBom || ascii,
    `${file} 含非 ASCII 字符时必须带 UTF-8 BOM，否则 Windows PowerShell 5.1 会按本地代码页错误解析`);
}

export function validatePowerShellRun(run, file = '工作流', name = 'PowerShell 步骤') {
  assert.equal(typeof run, 'string', `${file} 的${name}缺少命令文本`);
  assert.doesNotMatch(run, /\\[ \t]*\r?\n/u,
    `${file} 的${name}使用反斜杠续行；PowerShell 5.1 会把该参数截断`);
  assert.doesNotMatch(run, /`[ \t]+\r?\n/u,
    `${file} 的${name}的反引号续行后存在空白；PowerShell 不会把它当作续行`);
  assert.doesNotMatch(run, /(?:^|\s)--[ \t]*\r?\n/u,
    `${file} 的${name}存在悬空的 -- 续行，打包参数可能被拆到下一行执行`);
}

function workflowSteps(workflow, file, steps = []) {
  for (const [jobName, job] of Object.entries(workflow.jobs || {})) {
    for (const [index, step] of (job?.steps || []).entries()) {
      const shell = String(step.shell || '').toLowerCase();
      if (shell === 'pwsh' || shell === 'powershell') {
        steps.push({
          run: step.run,
          label: `${file} / ${jobName} / ${step.name || `step ${index + 1}`}`,
        });
      }
    }
  }
  return steps;
}

export function validateWorkflowText(text, file = 'workflow.yml') {
  let workflow;
  try {
    workflow = parse(text);
  } catch (error) {
    throw new Error(`${file} 不是合法 YAML：${error.message}`, { cause: error });
  }
  const steps = workflowSteps(workflow, file);
  for (const step of steps) validatePowerShellRun(step.run, file, step.label);
  for (const [jobName, job] of Object.entries(workflow.jobs || {})) {
    for (const [index, step] of (job?.steps || []).entries()) {
      const script = String(step?.run || '');
      if (String(step?.shell || '').toLowerCase() === 'pwsh') continue;
      const match = /\$[A-Za-z_][A-Za-z0-9_]*(?=[^\x00-\x7F])/u.exec(script);
      assert.ok(!match,
        `${file} / ${jobName} / ${step.name || `step ${index + 1}`} 的 shell 变量紧跟非 ASCII 字符（如 $${match?.[0]?.slice(1)}），请写成 \${VAR} 避免被 Bash 并入变量名`);
    }
  }
  return { file, powershellSteps: steps.length };
}

export async function collectPowerShellSources(root) {
  const scriptsDirectory = join(root, 'scripts');
  const workflowsDirectory = join(root, '.github', 'workflows');
  const scriptNames = (await readdir(scriptsDirectory)).filter(name => name.endsWith('.ps1')).sort();
  const workflowNames = (await readdir(workflowsDirectory)).filter(name => /\.ya?ml$/u.test(name)).sort();
  const sources = [];
  for (const name of scriptNames) {
    const path = join(scriptsDirectory, name);
    const content = await readFile(path, 'utf8');
    sources.push({ source: relative(root, path), content });
  }
  for (const name of workflowNames) {
    const path = join(workflowsDirectory, name);
    const text = await readFile(path, 'utf8');
    validateWorkflowText(text, relative(root, path));
    const workflow = parse(text);
    for (const step of workflowSteps(workflow, name)) {
      if (typeof step.run === 'string') sources.push({ source: step.label, content: step.run });
    }
  }
  return sources;
}

export async function validateRepositoryWorkflowSafety(root = process.cwd()) {
  const repository = resolve(root);
  const scriptsDirectory = join(repository, 'scripts');
  const workflowsDirectory = join(repository, '.github', 'workflows');
  const counts = { ps1Files: 0, workflows: 0, powershellSteps: 0 };
  for (const name of (await readdir(scriptsDirectory)).filter(item => item.endsWith('.ps1')).sort()) {
    const raw = await readFile(join(scriptsDirectory, name));
    validatePowerShellEncoding(raw, relative(repository, join(scriptsDirectory, name)));
    counts.ps1Files += 1;
  }
  for (const name of (await readdir(workflowsDirectory)).filter(item => /\.ya?ml$/u.test(item)).sort()) {
    const file = join(workflowsDirectory, name);
    const result = validateWorkflowText(await readFile(file, 'utf8'), relative(repository, file));
    counts.workflows += 1;
    counts.powershellSteps += result.powershellSteps;
  }
  return counts;
}

async function main() {
  const root = process.argv[2] ? resolve(process.argv[2]) : process.cwd();
  const counts = await validateRepositoryWorkflowSafety(root);
  console.log(JSON.stringify({
    ok: true,
    ...counts,
    checked: [
      'PowerShell 5.1 编码（UTF-8 BOM 或纯 ASCII）',
      'PowerShell 反斜杠与悬空 -- 续行',
      'workflow 内嵌 PowerShell 命令结构',
    ],
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
