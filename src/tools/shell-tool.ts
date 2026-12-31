import { accessSync, constants, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { dataHome, expandHostPath, fileInfo, hostPathProtection, realHostPath, resolveHostPath, within, workspacePath } from '../platform/paths.ts';
import { findExecutable, runProcess, runWindowsScript } from '../platform/process.ts';
import { ApiError } from '../shared/errors.ts';
import type { Risk } from '../shared/contract.ts';
import { readFileState } from '../storage/snapshots.ts';
import type { FileTools } from './fs-tools.ts';

const readCommands = new Set('ls dir pwd cat type head tail wc stat file tree rg grep get-childitem get-content select-string find fd findstr select-object sort-object measure-object sort uniq cut test-path resolve-path split-path join-path get-item get-location get-filehash which'.split(' '));
const developmentCommands = new Set('npm pnpm yarn npx bun tsc vite vitest jest eslint prettier pytest pip pip3 uv mvn gradle cargo go make cmake dotnet mkdir md touch cp copy mv move tsx ts-node biome oxlint ruff mypy'.split(' '));
const projectCodeCommands = new Set([
  ...developmentCommands,
  'mvnw', 'mvnw.cmd', 'mvnw.bat', 'gradlew', 'gradlew.bat', 'java', 'javac', 'node', 'tsx', 'ts-node',
].filter(name => !['mkdir', 'md', 'touch', 'cp', 'copy', 'mv', 'move'].includes(name)));
const gitReads = new Set('status log diff show rev-parse ls-files describe remote branch tag'.split(' '));
const gitWrites = new Set('clone checkout switch pull fetch add commit stash merge rebase init'.split(' '));
const versionCommands = new Set('node npm pnpm yarn git python python3 tsc'.split(' '));
// 常见命令包装器与需要吞掉后继参数值的选项，用于辅助识别真实命令头；通用后缀扫描不依赖此列表穷举。
const launcherOptions = new Map([
  ['sudo', ['-C', '-D', '-g', '-h', '-p', '-R', '-r', '-t', '-T', '-u', '--chdir', '--close-from', '--command-timeout',
    '--group', '--host', '--prompt', '--chroot', '--role', '--type', '--user']],
  ['doas', ['-C', '-u']],
  ['env', ['-C', '-S', '-u', '--chdir', '--split-string', '--unset']],
  ['exec', ['-a']], ['command', []], ['nohup', []], ['builtin', []], ['busybox', []],
  ['nice', ['-n', '--adjustment']],
  ['timeout', ['-k', '-s', '--kill-after', '--signal']],
  ['time', ['-f', '-o', '--format', '--output']],
  ['xargs', ['-a', '-d', '-E', '-I', '-L', '-n', '-P', '-s', '--arg-file', '--delimiter', '--eof', '--replace',
    '--max-lines', '--max-args', '--max-procs', '--max-chars', '--process-slot-var']],
]);
const assignment = /^[A-Za-z_][\w]*=/u;
// PowerShell 多字母 Provider 驱动器前缀（env: / hklm: / cert: 等）：Node 路径解析会误判为工作区内相对路径，必须显式拦截。
const providerDrivePrefix = /^(?:env|hklm|hkcu|hkcr|hku|hkcc|cert|variable|function|alias|wsman|registry|filesystem):/iu;
// 新增 PowerShell 只读路径/信息命令：参数含脚本块、变量展开、Provider 前缀或危险开关时不得评为 L1。
const strictReadCmdlets = /^(?:test-path|resolve-path|split-path|join-path|get-item|get-location|get-filehash)$/u;
const systemCommands = /^(?:format|diskpart|mkfs(?:\..+)?|wipefs|fdisk|parted|shutdown|reboot|halt|poweroff|stop-computer|restart-computer)$/u;
const removalCommands = /^(?:rm|del|erase|rd|rmdir|remove-item|ri)$/u;
const elevationCommands = /^(?:sudo|su|doas|runas|pkexec|runuser|set-executionpolicy)$/u;
const interpreterCommands = /^(?:sh|bash|zsh|dash|ksh|fish|pwsh|powershell|cmd|iex|invoke-expression|source|\.)$/u;
const plainTextQueryCommands = new Set(['echo', 'printf', 'write-output', 'write-host', 'which', 'where', 'rg', 'grep', 'select-string', 'findstr']);
// 常规研发工具与非子命令式只读工具：其后参数为脚本名、目标名或路径（如 npm run format / dotnet format），不作为独立 OS 系统命令头扫描。
const nonWrapperCommands = new Set([
  ...developmentCommands,
  'git', 'node', 'python', 'python3',
  ...[...readCommands].filter(command => command !== 'find' && command !== 'fd'),
]);
const runtimeReason = '运行时数据目录受保护，禁止通过终端访问或修改';
const credentialReason = '本机敏感凭据路径受保护，禁止通过终端访问或修改';
const destructReason = '禁止执行可能破坏系统或磁盘的命令';
const fastshAutoReadCommands = new Set([
  'rg', 'grep', 'fd', 'find', 'ls', 'cat', 'head', 'tail', 'wc', 'sort', 'cut', 'tr',
  'jq', 'diff', 'stat', 'du', 'pwd',
]);
const fastshAutoGitReads = new Set(['status', 'log', 'diff', 'show', 'rev-parse', 'ls-files', 'describe']);

type Assessment = {
  riskLevel: Risk;
  guardrail: 'none' | 'hard_deny' | 'force_confirm';
  guardrailReason?: string;
  outsideWorkspace: boolean;
  /** 工作树内仅因“复合命令”被标记须确认，各段自身均无强制确认项。 */
  compoundOnly?: boolean;
  /** 隔离工作树中可自动放行的静态命令链；read_only 仅含只读阶段，workspace 还含常规研发阶段。 */
  workerSafeCompound?: 'read_only' | 'workspace';
  /** 命令会执行项目代码（构建、测试或脚本）；普通 Worktree 写权限不能替代本次验证授权。 */
  executesProjectCode?: boolean;
};

export type ShellAssessment = Assessment;

export const shellInput = z.object({
  command: z.string().trim().min(1).max(4096).refine(command => !command.includes('\0'), '终端命令不能包含空字符'),
  timeoutMs: z.number().int().min(100).max(120_000).optional(),
});

function commandName(path: string) {
  return path.split(/[\\/]/u).at(-1)!.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/u, '');
}

function systemInterpreterPath(executable: string) {
  const normalize = (value: string) => value.replace(/\\+/gu, '/').replace(/\/+/gu, '/');
  const normalized = normalize(executable);
  const path = normalized.toLowerCase();
  const programFiles = normalize(process.env.ProgramFiles ?? 'C:\\Program Files').toLowerCase();
  const systemRoot = normalize(process.env.SystemRoot ?? 'C:\\Windows').toLowerCase();
  const installed = (path.startsWith(programFiles + '/') && /^powershell\/\d+\/pwsh\.exe$/u.test(path.slice(programFiles.length + 1))) ||
    path === systemRoot + '/system32/windowspowershell/v1.0/powershell.exe' || path === systemRoot + '/system32/cmd.exe';
  if (!installed || process.platform !== 'win32') return installed;
  try {
    return normalize(realHostPath(resolve(normalized))).toLowerCase() === path;
  } catch {
    return false;
  }
}

// 静态解释器包装允许的无害启动开关；-EncodedCommand / -File 等执行性开关一律不解包。
const interpreterStartupFlags: Record<string, RegExp> = {
  cmd: /^\/[dsq]$/iu,
  pwsh: /^-(?:noprofile|noninteractive|nologo|sta|mta)$/iu,
  powershell: /^-(?:noprofile|noninteractive|nologo|sta|mta)$/iu,
};

function staticInterpreterScript(command: string, words: string[]) {
  if (words.length < 3) return;
  const [executable] = words;
  const executableName = executable.split(/[\\/]/u).at(-1)!;
  const name = commandName(executable);
  if (!/^(?:(?:pwsh|powershell|cmd|bash|sh|zsh|dash|ksh|fish)(?:\.exe)?)$/iu.test(executableName) ||
      (executableName !== executable && !systemInterpreterPath(executable))) return;
  // 解包 <解释器> [无害启动开关]* <脚本开关> <单条静态脚本>，多出的参数或开关拒绝解包。
  const startup = interpreterStartupFlags[name];
  let index = 1;
  while (words.length - index > 2 && startup?.test(words[index])) index++;
  const flag = words[index];
  const script = words[index + 1];
  if (index + 2 !== words.length) return;
  if (name === 'cmd' ? !/^\/c$/iu.test(flag)
    : name === 'pwsh' || name === 'powershell' ? !/^(?:-command|-c)$/iu.test(flag)
      : flag !== '-c') return;
  // 结构复核：外层必须是 exe [启动开关]* 脚本开关 静态脚本 的单条包装命令，防止引号或替换混入。
  const startupPattern = name === 'cmd' ? '[ \\t]+/[dsq]'
    : name === 'pwsh' || name === 'powershell' ? '[ \\t]+-(?:noprofile|noninteractive|nologo|sta|mta)' : '';
  const flagPattern = name === 'cmd' ? '[ \\t]+/c'
    : name === 'pwsh' || name === 'powershell' ? '[ \\t]+(?:-command|-c)' : '[ \\t]+-c';
  const wordPattern = '(?:"[^"\\r\\n]+"|\'[^\'\\r\\n]+\'|[^\\s\'"]+)';
  const structure = new RegExp('^' + wordPattern + `(?:${startupPattern}){${index - 1}}` + flagPattern +
    '[ \\t]+' + wordPattern + '$', 'iu');
  if (!structure.test(command.trim()) || /[$\x60%^!‘’“”]/u.test(script)) return;
  return script;
}

function splitSubstitutions(command: string) {
  type Frame = { start: number; quote?: string; closer?: ')' | '`'; parentheses: number; kind?: 'cmd' | 'proc' };
  const frames: Frame[] = [{ start: 0, parentheses: 0 }];
  const scripts: string[] = [];
  let source = '';
  let cursor = 0;
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    const frame = frames.at(-1)!;
    if (frame.quote === "'") {
      if (char === "'") frame.quote = undefined;
      continue;
    }
    if (char === '\\') {
      index++;
      continue;
    }
    if (char === frame.closer && (char === '`' || (!frame.quote && frame.parentheses === 0))) {
      frames.pop();
      if (frames.length === 1) {
        const body = command.slice(frame.start + (char === ')' ? 2 : 1), index);
        scripts.push(char === '`' ? body.replace(/\\([\\$`])/gu, '$1') : body);
        source += command.slice(cursor, frame.start) + (frame.kind === 'proc' ? '\u0008' : '\u0007');
        cursor = index + 1;
      }
    } else if (char === '`' || (char === '$' && command[index + 1] === '(') ||
        (!frame.quote && char === '<' && command[index + 1] === '(')) {
      const kind = char === '<' ? 'proc' : 'cmd';
      frames.push({ start: index, closer: char === '`' ? '`' : ')', parentheses: 0, kind });
      if (char === '$' || char === '<') index++;
    } else if (frame.quote) {
      if (char === frame.quote) frame.quote = undefined;
    } else if (char === '"' || char === "'") {
      frame.quote = char;
    } else if (frame.closer === ')') {
      if (char === '(') frame.parentheses++;
      if (char === ')') frame.parentheses--;
    }
  }
  // 保留替换在外层词中的位置，替换正文单独按命令分析。
  return { source: source + command.slice(cursor), scripts };
}

/** 非 Windows 下还原词元内的 POSIX 引号与反斜杠转义，避免 `~/.crea\one` 等写法绕过路径红线。 */
function unquoteWord(token: string) {
  if (process.platform === 'win32') {
    return token.replace(/'([^']*)'|"((?:\\["\\]|[^"])*)"/gu, (_, single, double) => single ?? double)
      .replace(/`(.)/gu, '$1');
  }
  let result = '';
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < token.length; i++) {
    const char = token[i];
    if (quote === "'") {
      if (char === "'") quote = undefined;
      else result += char;
    } else if (quote === '"') {
      if (char === '"') quote = undefined;
      else if (char === '\\' && i + 1 < token.length && ['"', '\\', '$', '`'].includes(token[i + 1])) result += token[++i];
      else result += char;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === '\\' && i + 1 < token.length) {
      result += token[++i];
    } else if (char === '`' && i + 1 < token.length) {
      result += token[++i];
    } else {
      result += char;
    }
  }
  return result;
}

/** 单段 POSIX glob 转正则，用于检测含通配符的路径是否可能命中受保护目录或敏感系统文件。 */
function globSegmentMatches(patternSeg: string, targetSeg: string): boolean {
  let regex = '^';
  for (let i = 0; i < patternSeg.length; i++) {
    const char = patternSeg[i];
    if (char === '*') regex += '[^/]*';
    else if (char === '?') regex += '[^/]';
    else if (char === '[') {
      const end = patternSeg.indexOf(']', i + 1);
      if (end > i + 1) {
        let body = patternSeg.slice(i + 1, end);
        if (body.startsWith('!') || body.startsWith('^')) body = '^' + body.slice(1);
        regex += `[${body}]`;
        i = end;
      } else {
        regex += '\\[';
      }
    } else {
      regex += char.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    }
  }
  regex += '$';
  try {
    return new RegExp(regex, process.platform === 'win32' ? 'iu' : 'u').test(targetSeg);
  } catch {
    return true;
  }
}

function globPathCouldHit(patternPath: string, targetPath: string): boolean {
  const norm = (value: string) => resolve(value).replaceAll('\\', '/').replace(/\/+$/u, '').split('/').filter(Boolean);
  const patSegs = norm(patternPath);
  const tgtSegs = norm(targetPath);
  if (patSegs.includes('**')) return true;
  const limit = Math.min(patSegs.length, tgtSegs.length);
  if (limit === 0) return false;
  for (let i = 0; i < limit; i++) {
    if (!globSegmentMatches(patSegs[i], tgtSegs[i])) return false;
  }
  return patSegs.length >= tgtSegs.length || patSegs.at(-1)?.includes('*') === true;
}
function inspectSyntax(command: string) {
  const { source, scripts } = splitSubstitutions(command);
  const stages: string[][] = [[]];
  const piped = [false];
  const stageProcSub = [false];
  const stageHereInput = [false];
  const stageCmdSubWords: Set<number>[] = [new Set()];
  let compound = command.includes('<(') ||
    /[$`]/u.test(command.replace(/\$\{?(?:env:)?(?:HOME|USERPROFILE)\}?|\$env:(?:HOME|USERPROFILE)/giu, ''));
  const tokens = source.match(/(?:'[^']*'|"(?:\\["\\]|[^"])*"|\$\{[A-Za-z_][\w:]*\}|[^\s'"&|;><(){}])+|[|&;><(){}\r\n]+|['"]/gu) ?? [];
  for (const token of tokens) {
    if (token === '|' || /^[|&;><(){}\r\n]+$/u.test(token)) {
      compound ||= token !== '|';
      if (/^<<<?$/u.test(token)) {
        stageHereInput[stages.length - 1] = true;
      }
      stages.push([]);
      piped.push(token === '|');
      stageProcSub.push(false);
      stageHereInput.push(false);
      stageCmdSubWords.push(new Set());
    } else {
      if (token === "'" || token === '"') compound = true;
      let word = unquoteWord(token);
      const stageIndex = stages.length - 1;
      if (word.includes('\u0008')) stageProcSub[stageIndex] = true;
      if (word.includes('\u0007')) stageCmdSubWords[stageIndex].add(stages[stageIndex].length);
      word = word.replaceAll('\u0008', '$').replaceAll('\u0007', '$');
      stages[stageIndex].push(word);
    }
  }
  return { stages, piped, stageProcSub, stageHereInput, stageCmdSubWords, compound, scripts };
}

/**
 * 去掉不接触文件系统的安全重定向（丢弃输出与文件描述符复制），供 Worker 命令链分级使用。
 * 出现真正写入文件、读取路径、动态展开或无法确认的重定向时返回 undefined，继续走原有审批。
 */
function stripSafeShellRedirects(command: string) {
  let result = '';
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < command.length;) {
    const char = command[index];
    if (quote === "'") {
      result += char;
      if (char === "'") quote = undefined;
      index++;
      continue;
    }
    if (quote === '"') {
      result += char;
      if (char === '\\' && command[index + 1] === '"') {
        result += command[index + 1];
        index += 2;
        continue;
      }
      if (char === '"') quote = undefined;
      index++;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      result += char;
      index++;
      continue;
    }
    if (char === '<') return undefined;
    const safeTarget = process.platform === 'win32'
      ? '(?:&\\d+|\\/dev\\/null|NUL|\\$null)' : '(?:&\\d+|\\/dev\\/null)';
    if (char === '>') {
      const match = command.slice(index).match(new RegExp(`^>>?\\s*${safeTarget}(?=$|[\\s;&|)])`, 'iu'));
      if (!match) return undefined;
      result += ' ';
      index += match[0].length;
      continue;
    }
    if (/\d/u.test(char) && (index === 0 || /[\s;&|(]/u.test(command[index - 1]))) {
      const match = command.slice(index).match(new RegExp(`^\\d+>>?\\s*${safeTarget}(?=$|[\\s;&|)])`, 'iu'));
      if (match) {
        result += ' ';
        index += match[0].length;
        continue;
      }
    }
    result += char;
    index++;
  }
  return result;
}

/** 只读命令链不接受变量展开、命令替换、子表达式、脚本块和后台执行。 */
function hasDynamicShellSyntax(command: string) {
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (quote === "'") {
      if (char === "'") quote = undefined;
      continue;
    }
    if (quote === '"') {
      // 反斜杠转义引号在 POSIX Shell 与 PowerShell 中语义不同，无法据此可靠切分命令链，不自动放行。
      if (char === '\\' && command[index + 1] === '"') return true;
      if (char === '"') {
        quote = undefined;
        continue;
      }
      if (char === '$' || char === '`' || char === '^') return true;
      if (char === '%' && /^%[A-Za-z_][\w]*%/u.test(command.slice(index))) return true;
      continue;
    }
    if (char === '\\' && (command[index + 1] === "'" || command[index + 1] === '"')) return true;
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (/[$`(){}<>@^]/u.test(char)) return true;
    if (char === '&') {
      let end = index + 1;
      while (command[end] === '&') end++;
      if (end - index !== 2) return true;
      index = end - 1;
    }
    if (char === '%' && /^%[A-Za-z_][\w]*%/u.test(command.slice(index))) return true;
  }
  return false;
}

function invocation(words: string[]) {
  let index = 0;
  let elevated = false;
  while (assignment.test(words[index] ?? '')) index++;
  while (index < words.length) {
    const commandIndex = index;
    // Unix 允许用反斜杠引用命令名中的单个字符。
    const executable = words[index++];
    const name = commandName(process.platform !== 'win32' && !executable.includes('/') && !executable.includes(':')
      ? executable.replace(/\\(?=[\w-])/gu, '') : executable);
    const options = launcherOptions.get(name);
    if (!options) return { name, args: words.slice(index), elevated, commandIndex, queryOnly: false };
    elevated ||= elevationCommands.test(name);
    let stoppedOptions = false;
    while (words[index]?.startsWith('-')) {
      const option = words[index++];
      if (option === '--') {
        stoppedOptions = true;
        break;
      }
      if (name === 'command' && /^-[pvV]*[vV][pvV]*$/u.test(option)) {
        return { name, args: [], elevated, commandIndex, queryOnly: true };
      }
      if (options.includes(option)) index++;
    }
    if (name === 'timeout') {
      if (index < words.length) index++;
      // 处理 `timeout 5 -- <cmd>`：时长后跟随 `--` 选项终止符时应跳过 `--`。
      if (!stoppedOptions && words[index] === '--') index++;
    }
    if (name === 'env' || name === 'sudo') {
      while (assignment.test(words[index] ?? '')) index++;
    }
  }
  return { name: '', args: [], elevated, commandIndex: words.length, queryOnly: false };
}

/** 识别阶段内仅作说明文本或搜索关键词的参数索引，避免提交日志或检索模式触发路径/命令误判。 */
function collectTextArgumentIndices(words: string[], executable: ReturnType<typeof invocation>): Set<number> {
  const skipped = new Set<number>();
  const { name, commandIndex, queryOnly } = executable;
  if (name === 'dir' || name === 'tree' || name === 'copy' || name === 'move') {
    const switchPattern = name === 'dir'
      ? /^\/(?:[4blnpqrswx]|-c|-n|-p|-w|a(?::?(?:-?[dhsral])+)?|o(?::?(?:-?[negds])+)?|t(?::?[caw])?)$/iu
      : name === 'tree'
        ? /^\/[fa]$/iu
        : name === 'copy'
          ? /^\/(?:[ablnvy]|-y)$/iu
          : /^\/(?:-?y)$/iu;
    for (let i = commandIndex + 1; i < words.length; i++) {
      if (switchPattern.test(words[i])) skipped.add(i);
    }
    return skipped;
  }
  if (queryOnly || plainTextQueryCommands.has(name)) {
    if (name === 'findstr') {
      let consumedPattern = false;
      for (let i = commandIndex + 1; i < words.length; i++) {
        const arg = words[i];
        if (/^\/(?:[bilmnoprsvx]+|offline)$/iu.test(arg)) {
          skipped.add(i);
          continue;
        }
        if (/^\/c(?::|$)/iu.test(arg)) {
          skipped.add(i);
          if (arg.length === 2) { skipped.add(i + 1); i++; }
          consumedPattern = true;
          continue;
        }
        if (/^\/[fgd](?::|$)/iu.test(arg) || arg.startsWith('-')) continue;
        if (!consumedPattern) {
          skipped.add(i);
          consumedPattern = true;
        }
      }
      return skipped;
    }
    if (name === 'rg' || name === 'grep' || name === 'select-string') {
      let consumedPattern = false;
      for (let i = commandIndex + 1; i < words.length; i++) {
        const arg = words[i];
        if (arg === '--') continue;
        if (/^(?:-e|--regexp|-Pattern)$/iu.test(arg)) {
          skipped.add(i + 1);
          consumedPattern = true;
          i++;
          continue;
        }
        if (/^(?:--regexp=|-Pattern[:=]|-[a-zA-Z]*e.+)/iu.test(arg)) {
          skipped.add(i);
          consumedPattern = true;
          continue;
        }
        if (arg.startsWith('-')) {
          if (/^(?:-f|--file|-g|--glob|--iglob|-t|--type|-T|--type-not|-m|--max-count|-A|-B|-C|--context)$/u.test(arg)) {
            i++;
          }
          continue;
        }
        if (!consumedPattern) {
          skipped.add(i);
          consumedPattern = true;
        }
      }
      return skipped;
    }
    for (let i = commandIndex + 1; i < words.length; i++) skipped.add(i);
    return skipped;
  }
  if (name === 'git') {
    let i = commandIndex + 1;
    while (i < words.length && words[i].startsWith('-')) {
      if (['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'].includes(words[i])) i++;
      i++;
    }
    const verb = words[i]?.toLowerCase();
    if (verb === 'commit' || verb === 'tag' || verb === 'notes') {
      for (let j = i + 1; j < words.length; j++) {
        if (words[j] === '--') break;
        if (words[j] === '--message' || /^-[a-zA-Z]*m$/u.test(words[j])) {
          skipped.add(j + 1);
          j++;
        } else if (words[j].startsWith('--message=') || /^-[a-zA-Z]*m.+/u.test(words[j])) {
          skipped.add(j);
        }
      }
    } else if (verb === 'log' || verb === 'rev-list' || verb === 'shortlog') {
      for (let j = i + 1; j < words.length; j++) {
        if (words[j] === '--') break;
        if (/^(?:--grep|--author|--committer|-[SG])$/u.test(words[j])) {
          skipped.add(j + 1);
          j++;
        } else if (/^--(?:grep|author|committer)=/u.test(words[j]) || /^-[SG].+/u.test(words[j])) {
          skipped.add(j);
        }
      }
    }
  }
  return skipped;
}

/** 从带引号拼接或 `--flag=value` 参数中提取逗号分隔词元与含空格内嵌脚本文本。 */
function expandNestedWordParts(words: string[], textIndices: Set<number>) {
  const expanded: string[] = [];
  const nestedScripts: string[] = [];
  for (const [index, raw] of words.entries()) {
    if (textIndices.has(index)) {
      expanded.push(raw);
      continue;
    }
    const candidates = [raw];
    if (/^--?[\w-]+=([\s\S]+)$/u.test(raw)) {
      candidates.push(raw.slice(raw.indexOf('=') + 1));
    }
    for (const candidate of candidates) {
      if (/\s/u.test(candidate.trim())) nestedScripts.push(candidate);
      if (candidate.includes(',')) {
        for (const part of candidate.split(',')) {
          const trimmed = part.trim();
          if (!trimmed) continue;
          expanded.push(trimmed);
          if (/\s/u.test(trimmed)) nestedScripts.push(trimmed);
        }
      } else if (candidate !== raw) {
        expanded.push(candidate);
      }
    }
    expanded.push(raw);
  }
  return { expanded, nestedScripts };
}

function gitCommand(args: string[]) {
  let index = 0;
  while (args[index]?.startsWith('-')) {
    if (['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'].includes(args[index])) index++;
    index++;
  }
  return { name: args[index]?.toLowerCase(), args: args.slice(index + 1) };
}

/** 校验纯 POSIX 短选项组合及允许的长选项白名单（未知选项一律返回 false）。 */
function allowOptions(
  args: string[],
  shortFlags: string,
  shortValueFlags: string,
  longFlags: Set<string>,
  longValueFlags: Set<string>,
  options?: { maxPositionals?: number; allowNumericDash?: boolean },
): boolean {
  let positionalCount = 0;
  let endOfOptions = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!endOfOptions && arg === '--') {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const flag = eq >= 0 ? arg.slice(0, eq) : arg;
      if (longFlags.has(flag) && eq < 0) continue;
      if (longValueFlags.has(flag)) {
        if (eq < 0 && i + 1 >= args.length) return false;
        if (eq < 0) i++;
        continue;
      }
      return false;
    }
    if (!endOfOptions && arg.startsWith('-') && arg.length > 1) {
      if (options?.allowNumericDash && /^-\d+$/u.test(arg)) continue;
      const body = arg.slice(1);
      for (let j = 0; j < body.length; j++) {
        const ch = body[j];
        if (shortValueFlags.includes(ch)) {
          // 带值短选项：若后面还有字符则整段视为粘连值，否则消费下一个参数。
          if (j + 1 < body.length) break;
          if (i + 1 >= args.length) return false;
          i++;
          break;
        }
        if (!shortFlags.includes(ch)) return false;
      }
      continue;
    }
    positionalCount++;
    if (options?.maxPositionals !== undefined && positionalCount > options.maxPositionals) {
      return false;
    }
  }
  return true;
}

function readOnlyCommand(words: string[]) {
  const [executable = '', ...args] = words;
  const name = commandName(executable);
  if (/[\\/]/u.test(executable)) return false;
  if (versionCommands.has(name) && args.length === 1 && ['-v', '--version'].includes(args[0])) {
    return !['git', 'python', 'python3'].includes(name) || args[0] === '--version';
  }
  if (name === 'git') {
    const verb = args[0]?.toLowerCase();
    const flags = args.slice(1);
    if (!gitReads.has(verb) || flags.some(flag => /^--(?:output|ext-diff|textconv|open-files-in-pager)(?:=|$)/u.test(flag))) return false;
    if (verb === 'remote') return flags.every(flag => ['-v', '--verbose'].includes(flag));
    if (verb === 'branch' || verb === 'tag') {
      const shortWrite = verb === 'branch' ? /^-[^-]*[dDmMcCfu]/u : /^-[^-]*[dafsumF]/u;
      if (flags.some(flag => /^--(?:delete|move|copy|force|edit-description|set-upstream-to|unset-upstream|annotate|sign|local-user|message|file|create-reflog)(?:=|$)/u.test(flag) ||
        shortWrite.test(flag))) return false;
      return flags.includes('-l') || flags.includes('--list') || flags.every(flag => flag.startsWith('-')) ||
        flags.some(flag => /^--(?:contains|no-contains|merged|no-merged|points-at)(?:=|$)/u.test(flag));
    }
    return true;
  }
  if (!readCommands.has(name)) return false;
  // B-1：将 28 个只读命令从黑名单重构为逐命令正向白名单，未知选项一律退出只读沿用默认 L3。
  switch (name) {
    case 'ls':
      return allowOptions(args, 'aAlh1rtSRdFGiknpqsuxC', 'wT',
        new Set(['--all', '--almost-all', '--long', '--human-readable', '--si', '--reverse', '--recursive', '--directory', '--classify', '--group-directories-first', '--no-group']),
        new Set(['--color', '--time-style', '--indicator-style', '--format', '--sort', '--width']));
    case 'dir':
      return args.every(arg => !arg.startsWith('/') || /^\/(?:[abcdlnpqrstwx]|[aot]:?[-\w]+)$/iu.test(arg))
        && allowOptions(args.filter(arg => !arg.startsWith('/')), 'aAlh1rtSRdFGiknpqsuxC', 'wT',
          new Set(['--all', '--almost-all', '--long', '--human-readable', '--si', '--reverse', '--recursive', '--directory', '--classify']),
          new Set(['--color', '--time-style', '--format', '--sort', '--width']));
    case 'pwd':
      return allowOptions(args, 'LP', '', new Set(['--logical', '--physical']), new Set());
    case 'cat':
      return allowOptions(args, 'nbseEtTvAu', '',
        new Set(['--number', '--number-nonblank', '--squeeze-blank', '--show-all', '--show-ends', '--show-tabs', '--show-nonprinting']),
        new Set());
    case 'type':
      return args.every(arg => !arg.startsWith('-'));
    case 'head':
      return allowOptions(args, 'qvz', 'nc',
        new Set(['--quiet', '--silent', '--verbose', '--zero-terminated']),
        new Set(['--lines', '--bytes']), { allowNumericDash: true });
    case 'tail':
      return allowOptions(args, 'qvz', 'nc',
        new Set(['--quiet', '--silent', '--verbose', '--zero-terminated']),
        new Set(['--lines', '--bytes']), { allowNumericDash: true });
    case 'wc':
      return allowOptions(args, 'cmlwL', '',
        new Set(['--bytes', '--chars', '--lines', '--words', '--max-line-length']),
        new Set());
    case 'stat':
      return allowOptions(args, 'tL', 'fc',
        new Set(['--terse', '--dereference']),
        new Set(['--format', '--printf']));
    case 'file':
      // 严禁 -C / -m / -f 等写缓存或读魔术/清单文件选项。
      return allowOptions(args, 'biIkLNzZ', '',
        new Set(['--brief', '--mime', '--mime-type', '--mime-encoding', '--keep-going', '--no-pad']),
        new Set());
    case 'tree': {
      // 严禁 -o / --output 及符号链接跟随 -l。
      const winFiltered = args.filter(arg => !/^\/[fa]$/iu.test(arg));
      return allowOptions(winFiltered, 'adfiupgsDrtvFqNQC', 'LP',
        new Set(['--noreport', '--dirsfirst', '--filesfirst', '--full-path']),
        new Set(['--sort', '--charset']));
    }
    case 'rg':
      // 严禁 --pre / --pre-glob / --hostname-bin / -z / --search-zip / -L / --follow。
      return allowOptions(args, 'nNisSwxFUPvcloqHIu', 'efgtTmABCd',
        new Set(['--hidden', '--no-ignore', '--files', '--files-with-matches', '--files-without-match', '--count', '--count-matches',
          '--line-number', '--no-line-number', '--ignore-case', '--case-sensitive', '--smart-case', '--word-regexp', '--line-regexp',
          '--fixed-strings', '--multiline', '--pcre2', '--invert-match', '--only-matching', '--quiet', '--with-filename', '--no-filename',
          '--no-heading', '--heading', '--json', '--vimgrep', '--trim', '--unrestricted']),
        new Set(['--regexp', '--file', '--glob', '--iglob', '--type', '--type-not', '--max-count', '--max-depth', '--max-filesize',
          '--after-context', '--before-context', '--context', '--color', '--sort', '--sortr', '--engine', '--encoding']));
    case 'grep':
      // 严禁 -R / --dereference-recursive。
      return allowOptions(args, 'EFGPiwzvcLoqshHnbraIZl', 'efmABC',
        new Set(['--extended-regexp', '--fixed-strings', '--basic-regexp', '--perl-regexp', '--ignore-case', '--word-regexp',
          '--line-regexp', '--invert-match', '--count', '--files-with-matches', '--files-without-match', '--only-matching',
          '--quiet', '--silent', '--no-messages', '--no-filename', '--with-filename', '--line-number', '--byte-offset',
          '--recursive', '--text', '--null']),
        new Set(['--regexp', '--file', '--max-count', '--after-context', '--before-context', '--context', '--binary-files',
          '--color', '--include', '--exclude', '--exclude-dir']));
    case 'find': {
      const findValuePredicates = new Set(['-name', '-iname', '-path', '-ipath', '-regex', '-iregex', '-type', '-maxdepth', '-mindepth',
        '-size', '-mtime', '-atime', '-ctime', '-mmin', '-amin', '-cmin', '-perm', '-newer', '-wholename', '-iwholename']);
      const findBoolPredicates = new Set(['-empty', '-not', '-and', '-or', '-a', '-o', '-print', '-print0', '-true', '-false', '-prune', '-depth']);
      let sawPredicate = false;
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (!arg.startsWith('-') && !sawPredicate) continue;
        if (findBoolPredicates.has(arg)) { sawPredicate = true; continue; }
        if (findValuePredicates.has(arg)) {
          sawPredicate = true;
          if (i + 1 >= args.length) return false;
          i++;
          continue;
        }
        return false;
      }
      return true;
    }
    case 'fd':
      // 严禁 -x / -X / --exec / --exec-batch / -L / --follow。
      return allowOptions(args, 'HIusiFgp0al', 'teEdS',
        new Set(['--hidden', '--no-ignore', '--unrestricted', '--case-sensitive', '--ignore-case', '--fixed-strings',
          '--glob', '--full-path', '--absolute-path', '--list-details', '--print0']),
        new Set(['--type', '--extension', '--exclude', '--max-depth', '--min-depth', '--color', '--size', '--max-results']));
    case 'findstr':
      return args.every(arg => !arg.startsWith('/') || /^\/(?:[belsrixvnmopa]+|offline|[cfgd]:.*)$/iu.test(arg))
        && args.every(arg => !arg.startsWith('-'));
    case 'sort':
      // 严禁 -o / --output / --compress-program。
      return allowOptions(args, 'bdfghiMnRrsuVzcC', 'kt',
        new Set(['--ignore-leading-blanks', '--dictionary-order', '--ignore-case', '--general-numeric-sort',
          '--human-numeric-sort', '--ignore-nonprinting', '--month-sort', '--numeric-sort', '--random-sort',
          '--reverse', '--stable', '--unique', '--version-sort', '--zero-terminated', '--check']),
        new Set(['--key', '--field-separator']));
    case 'uniq':
      // 严禁第 2 个位置参数（uniq 的第 2 个位置参数是输出文件！）。
      return allowOptions(args, 'cdDiuz', 'fsw',
        new Set(['--count', '--repeated', '--all-repeated', '--ignore-case', '--unique', '--zero-terminated']),
        new Set(['--skip-fields', '--skip-chars', '--check-chars']), { maxPositionals: 1 });
    case 'cut':
      return allowOptions(args, 'szn', 'bcfd',
        new Set(['--only-delimited', '--zero-terminated', '--complement']),
        new Set(['--bytes', '--characters', '--fields', '--delimiter', '--output-delimiter']));
    case 'which':
      return allowOptions(args, 'as', '', new Set(), new Set());
    case 'select-object':
    case 'sort-object':
    case 'measure-object':
    case 'get-childitem':
    case 'get-content':
    case 'select-string':
      return args.every(arg => !/[{}$`]|@\{/u.test(arg) && !providerDrivePrefix.test(arg) && !arg.includes('::') &&
        !/^-(?:cred|outvariable|ov\b|tee)/iu.test(arg));
    default:
      if (strictReadCmdlets.test(name)) {
        return args.every(arg => !/[{}$`]|@\{/u.test(arg) && !providerDrivePrefix.test(arg) && !arg.includes('::') &&
          !/^-(?:cred|outvariable|ov\b|tee)/iu.test(arg));
      }
      return false;
  }
}

function extractPackageExecScripts(name: string, args: string[]) {
  const isDirectExec = name === 'npx' || name === 'bunx' || name === 'uvx';
  const isPkgManager = /^(?:npm|pnpm|yarn|bun)$/u.test(name);
  const isEnvRunner = /^(?:uv|poetry|pipenv|conda)$/u.test(name);
  if (!isDirectExec && !isPkgManager && !isEnvRunner) {
    return { isExecForm: false, hasInlineCall: false, execScripts: [] as string[] };
  }
  const argOptions = new Set(['--prefix', '-C', '--cwd', '--workspace', '-w', '--filter', '-p', '--package', '--directory', '--project', '-n', '--name']);
  let sub = '';
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (arg.startsWith('-')) {
      if (argOptions.has(arg)) i++;
      continue;
    }
    sub = arg.toLowerCase();
    break;
  }
  const hasCallFlag = args.some(arg => /^(?:-c|--call(?:=|$))$/u.test(arg));
  const isExecForm = isDirectExec ||
    (isPkgManager && (/^(?:exec|x|dlx)$/u.test(sub) || hasCallFlag)) ||
    (isEnvRunner && sub === 'run');
  if (!isExecForm) {
    return { isExecForm: false, hasInlineCall: false, execScripts: [] as string[] };
  }
  const execScripts: string[] = [];
  let hasInlineCall = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      const rest = args.slice(i + 1).join(' ');
      if (rest) execScripts.push(rest);
      break;
    }
    if (arg === '-c' || arg === '--call') {
      hasInlineCall = true;
      if (args[i + 1]) execScripts.push(args[i + 1]);
      i++;
    } else if (/^(?:-c=|--call=)/u.test(arg)) {
      hasInlineCall = true;
      const inline = arg.slice(arg.indexOf('=') + 1);
      if (inline) execScripts.push(inline);
    }
  }
  return { isExecForm: true, hasInlineCall, execScripts };
}

const nodeExecutionOption = /^(?:-[eprc].*|--(?:eval|print|require|import|loader|experimental-loader|inspect(?:-[\w-]+)?|check)(?:=|$))/u;
const nodeTestOptions = new Map<string, RegExp>([
  ['--test-concurrency', /^\d+$/u],
  ['--test-timeout', /^\d+$/u],
  ['--test-shard', /^\d+\/\d+$/u],
  ['--test-reporter', /^(?:dot|junit|lcov|spec|tap)$/u],
  ['--test-name-pattern', /^[^\r\n\0]+$/u],
  ['--test-skip-pattern', /^[^\r\n\0]+$/u],
]);

function nodeTestCommand(args: string[]) {
  if (args[0] !== '--test' || args.some(arg => nodeExecutionOption.test(arg))) return false;
  let filesOnly = false;
  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    if (!filesOnly && arg === '--') {
      filesOnly = true;
    } else if (!filesOnly && ['--test-only', '--test-force-exit', '--experimental-test-coverage'].includes(arg)) {
      continue;
    } else if (!filesOnly && arg.startsWith('-')) {
      const separator = arg.indexOf('=');
      const option = separator < 0 ? arg : arg.slice(0, separator);
      const value = separator < 0 ? args[++index] : arg.slice(separator + 1);
      if (!nodeTestOptions.get(option)?.test(value ?? '')) return false;
    } else if (arg.startsWith('-') || !/^[^\r\n\0:]+?\.(?:[cm]?[jt]s|[jt]sx)$/iu.test(arg.replace(/^[a-z]:[\\/]/iu, '/'))) {
      return false;
    }
  }
  return true;
}

function developmentCommand(words: string[]) {
  const [executable = '', ...rest] = words;
  if (/[\\/]/u.test(executable)) return false;
  const name = commandName(executable);
  if (name === 'node') return nodeTestCommand(rest);
  if (name === 'python' || name === 'python3') {
    return rest[0] === '-m' && ['pytest', 'unittest'].includes(rest[1]) && !rest.slice(2).some(arg => /^-c/u.test(arg));
  }
  if ((name === 'tsx' || name === 'ts-node') && rest.some(arg => nodeExecutionOption.test(arg))) return false;
  const pkgExec = extractPackageExecScripts(name, rest);
  if (pkgExec.hasInlineCall) return false;
  return developmentCommands.has(name) || (name === 'git' && gitWrites.has(rest[0]?.toLowerCase()));
}

function workerCompoundLevel(command: string): Assessment['workerSafeCompound'] {
  const normalized = stripSafeShellRedirects(command);
  if (normalized === undefined || hasDynamicShellSyntax(normalized)) return undefined;
  const syntax = inspectSyntax(normalized);
  if (syntax.scripts.length || syntax.stageProcSub.some(Boolean) || syntax.stageHereInput.some(Boolean) ||
      syntax.stageCmdSubWords.some(words => words.size > 0) || syntax.stages.some(words => words.length === 0)) {
    return undefined;
  }
  const readOnlyStage = (words: string[]) => readOnlyCommand(words) ||
    (!/[\\/]/u.test(words[0] ?? '') && plainTextQueryCommands.has(commandName(words[0] ?? '')));
  if (syntax.stages.every(readOnlyStage)) return 'read_only';
  if (syntax.stages.every(words => readOnlyStage(words) || developmentCommand(words))) return 'workspace';
  return undefined;
}

function executesProjectCode(words: string[]) {
  const executable = invocation(words);
  if (!projectCodeCommands.has(executable.name)) return false;
  return !executable.args.every(arg => /^(?:-v|--version|-version|-V)$/u.test(arg)) || executable.args.length === 0;
}

/** 通用短选项与组合开关附着值提取器（如 -f/etc/passwd、-t/outside、-o/out、-nf../secret）。 */
function extractAttachedOptionValue(word: string): string {
  const match = /^-[a-zA-Z]*([fFtoOICm])(.+)$/u.exec(word);
  if (!match) return '';
  const value = match[2];
  if (!value || /^[=:]$/u.test(value)) return '';
  if (/[\\/]/u.test(value) || value.startsWith('.') || /^[a-z]:/iu.test(value) || value.startsWith('~')) {
    return value;
  }
  return '';
}

function pathArgument(word: string) {
  if (/^(?:--?[\w.-]+[=:]|of=)/iu.test(word)) word = word.slice(word.search(/[=:]/u) + 1);
  else if (/^-[a-zA-Z]+/u.test(word)) {
    const attached = extractAttachedOptionValue(word);
    if (attached) word = attached;
  }
  if (!word || /^--?/u.test(word) || /^[a-z][\w+.-]*:\/\//iu.test(word)) return '';
  return word;
}

function rootOrHome(word: string) {
  if (/^(?:~-|~[A-Za-z0-9_.-]+|%HOMEDRIVE%(?:%HOMEPATH%)?|%HOMEPATH%)(?:[\\/]+|\/*\*+)?$/iu.test(word)) {
    return true;
  }
  const path = expandHostPath(word).replaceAll('\\', '/').replace(/(?:\/\*+|\/\.)+$/u, '');
  return /^(?:\/+|[a-z]:\/*)?$/iu.test(path) || path.replace(/\/+$/u, '').toLowerCase() ===
    homedir().replaceAll('\\', '/').replace(/\/+$/u, '').toLowerCase();
}

function commandGuardrail({ name, args, elevated }: { name: string; args: string[]; elevated: boolean }, cwd: string): { hard?: string; force?: string } {
  const flags = args.map(arg => arg.toLowerCase());
  const git = name === 'git' ? gitCommand(args) : undefined;
  const hasFlag = (pattern: RegExp) => flags.some(arg => pattern.test(arg));
  const targetsRoot = (arg: string) => rootOrHome(arg) || rootOrHome(resolve(cwd, expandHostPath(arg)));
  if (systemCommands.test(name) || (name === 'dd' && hasFlag(/^of=\/dev(?:\/|$)/u)) ||
    (removalCommands.test(name) && (flags.includes('--no-preserve-root') ||
      (hasFlag(/^(?:--recursive|-[^-]*r[frvdi]*|-rec(?:u(?:r(?:s(?:e)?)?)?)?|\/s|\/s\/q)$/iu) &&
        args.map(pathArgument).filter(Boolean).some(targetsRoot))))) {
    return { hard: destructReason };
  }
  if (elevated || elevationCommands.test(name) ||
    (name === 'reg' && (flags[0] === 'delete' || (flags[0] === 'add' && /^(?:hklm|hkey_local_machine)(?:\\|$)/u.test(flags[1] ?? '')))) ||
    (name === 'sc' && flags[0] === 'delete') ||
    (name === 'chmod' && flags.some(flag => /^(?:0?777|[augo]*[+=]rwx)$/u.test(flag)) && args.some(rootOrHome)) ||
    (name === 'chown' && hasFlag(/^(?:--recursive|-[^-]*r)$/iu) && args.some(rootOrHome))) {
    return { force: '提权或修改系统配置须逐次确认' };
  }
  if ((git?.name === 'push' && git.args.some(arg => /^(?:--force$|-[^-]*f|\+(?!$))/u.test(arg))) ||
    (git?.name === 'reset' && git.args.includes('--hard')) ||
    (git?.name === 'clean' && git.args.some(arg => /^(?:--force|-[^-]*f)/u.test(arg)))) {
    return { force: '可能造成不可逆的 Git 改动，须逐次确认' };
  }
  return {};
}

export function assessShellCommand(command: string, root: string, protectedHome: string, worktreeRoot?: string): Assessment {
  const { stages, piped, stageProcSub, stageHereInput, stageCmdSubWords, compound, scripts } = inspectSyntax(command);
  const staticScript = stages.length === 1 && !compound && !stageProcSub[0] && !stageHereInput[0] &&
    stageCmdSubWords[0].size === 0 ? staticInterpreterScript(command, stages[0]) : undefined;
  const nestedOnlyScripts: string[] = [];
  let outsideWorkspace = false;
  let uncertainPath = false;
  let hard: string | undefined;
  let force: string | undefined;
  if (/:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:/u.test(command)) hard = destructReason;
  const portableHome = protectedHome.replaceAll('\\', '/').replace(/\/$/u, '');
  const runtimeLiteral = portableHome
    ? new RegExp('(?:^|[\\s\'"=(:,])' + portableHome.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&') + '(?=$|[\\s/\'":;,|&<>)])',
      process.platform === 'win32' ? 'iu' : 'u')
    : undefined;

  const inspectRuntimeWord = (word: string) => {
    // 仅针对非说明文本的命令词元/脚本参数检测环境变量赋值引用或完整运行时目录路径，避免误杀 commit message 等文本。
    if (/(?:\$\{?(?:env:)?CREAONE_HOME\}?|\$env:CREAONE_HOME|%CREAONE_HOME%|^CREAONE_HOME=)/iu.test(word)) {
      hard = runtimeReason;
    }
    const path = pathArgument(word);
    const scoped = path && worktreeRoot && within(worktreeRoot, resolve(root, path)) &&
      !hostPathProtection(resolve(root, path), protectedHome, worktreeRoot);
    if (!scoped && runtimeLiteral?.test(word.replace(/\\+/gu, '/'))) {
      hard = runtimeReason;
    }
  };

  const inspectPath = (word: string, systemExecutable = false) => {
    let input = pathArgument(word);
    if (!input) return;
    const portableDevice = input.replaceAll('\\', '/').toLowerCase();
    if (portableDevice === '/dev/null' || portableDevice === '$null' ||
        (process.platform === 'win32' && portableDevice === 'nul')) return;
    // PowerShell 模块限定 Provider 路径（Microsoft.PowerShell.Core\FileSystem::C:\... / Microsoft.PowerShell.Core\Registry::... /
    // Registry::HKLM\... / Env::VAR / Variable::x 等）：真实目标位于 :: 之后，整串会被 Node 路径解析误判为工作区内相对路径。
    // 必须拒绝 L1（标记越界/不确定），并对 :: 之后的真实路径继续执行 within/realHostPath/hostPathProtection 校验以命中凭据与运行时护栏。
    const providerQualifier = input.lastIndexOf('::');
    if (providerQualifier >= 0) {
      const qualifier = input.slice(0, providerQualifier);
      const remainder = input.slice(providerQualifier + 2);
      // 仅当左侧像 PowerShell Provider/驱动器限定、或右侧像注册表配置单元/绝对路径时，才按 Provider 路径处理；
      // 否则（如 Rust/C++ 的 `module::tests`、`Type::method` 等代码符号）按普通词元处理，避免误判为越界路径而强制逐次审批。
      const providerLeft = /[\\/]/u.test(qualifier) ||
        /^(?:registry|env|variable|certificate|cert|alias|function|drive|microsoft\.powershell\.core|hklm|hkcu|hkey_local_machine|hkey_current_user)$/iu.test(qualifier);
      const providerRight = /^(?:hkey_(?:local_machine|current_user|classes_root|users|current_config)|hk(?:lm|cu|cr|u|cc))(?:$|[\\/:])/iu.test(remainder) ||
        /^[a-z]:[\\/]/iu.test(remainder) || /^\\\\/u.test(remainder);
      if (providerLeft || providerRight) {
        outsideWorkspace = true;
        uncertainPath = true;
        input = remainder;
        if (!input) return;
      }
    }
    // PowerShell Provider 驱动器前缀不是工作区文件路径，禁止被 Node 路径解析误判为工作区内相对路径。
    if (providerDrivePrefix.test(input)) {
      outsideWorkspace = true;
      uncertainPath = true;
      const remainder = input.slice(input.indexOf(':') + 1);
      if (/(?:^|[/\\])\.creaone(?:[/\\]|$)|^CREAONE_HOME(?:$|[/\\])/iu.test(remainder)) hard = runtimeReason;
      else if (/(?:^|[/\\])\.(?:ssh|aws|kube|gnupg)(?:[/\\]|$)/iu.test(remainder)) hard = credentialReason;
      return;
    }
    let effective = input;
    // POSIX `~+` 表示当前工作目录（工作区根），去掉前缀后按工作区相对路径检查。
    if (/^~\+(?=$|[\\/])/u.test(effective)) {
      effective = effective.length === 2 ? '.' : effective.slice(3) || '.';
    }
    const portable = effective.replaceAll('\\', '/');
    if (/(?:^|\/)\.creaone(?:\/|$)/iu.test(portable) && (!worktreeRoot || !within(worktreeRoot, resolve(root, effective)))) {
      hard = runtimeReason;
    }
    if (/^(?:\/etc\/(?:shadow|gshadow|sudoers(?:\.d)?)(?:\/|$))|(?:^|\/)system32\/config(?:\/|$)/iu.test(portable)) {
      hard = credentialReason;
    }
    const expanded = expandHostPath(effective);
    // 未能在本机展开的 ~user / ~- / %HOMEDRIVE% / %HOMEPATH% 由目标 Shell 展开为外部路径，严禁视作工作区内只读 L1。
    if (/^(?:~(?:[A-Za-z0-9_.-]+|-)|%(?:HOMEDRIVE|HOMEPATH)%)(?=$|[\\/])/iu.test(expanded)) {
      outsideWorkspace = true;
      uncertainPath = true;
      if (/(?:^|\/)\.(?:ssh|aws|kube|gnupg)(?:\/|$)/iu.test(portable)) {
        hard = credentialReason;
      }
      return;
    }
    const glob = /[*?[\]]/u.exec(expanded);
    const prefix = glob ? expanded.slice(0, glob.index).replace(/[^\\/]*$/u, '') : expanded;
    const path = resolve(root, prefix || '.');
    if (glob) {
      // 文件/目录通配符目标无法静态枚举真实落盘文件，禁止评为 L1 免审批；
      // 但 --include=*.ts / --exclude=... 等检索过滤模式选项本身不是路径目标，避免误伤 L1 只读检索。
      const isFilterPatternOption = /^--?(?:include|exclude|glob|iglob|exclude-dir)=/iu.test(word);
      if (!isFilterPatternOption) uncertainPath = true;
      const expandedAbsolute = resolve(root, expanded);
      const protectedCandidates: Array<{ target: string; reason: string }> = [
        ...(protectedHome ? [{ target: protectedHome, reason: runtimeReason }] : []),
        { target: resolve(homedir(), '.ssh'), reason: credentialReason },
        { target: resolve(homedir(), '.aws'), reason: credentialReason },
        { target: resolve(homedir(), '.kube'), reason: credentialReason },
        { target: resolve(homedir(), '.gnupg'), reason: credentialReason },
        { target: '/etc/shadow', reason: credentialReason },
        { target: '/etc/gshadow', reason: credentialReason },
        { target: '/etc/sudoers', reason: credentialReason },
        { target: '/etc/sudoers.d', reason: credentialReason },
      ];
      for (const candidate of protectedCandidates) {
        if (worktreeRoot && candidate.target === protectedHome && within(worktreeRoot, path)) continue;
        const candidateTarget = resolve(root, candidate.target);
        if (within(path, candidateTarget) && globPathCouldHit(expandedAbsolute, candidateTarget)) {
          hard = candidate.reason;
          break;
        }
      }
    }
    // 相对路径的链接与 Windows 短路径同样按真实目标评估。
    if (!systemExecutable && (portable.split('/').includes('..') || !within(root, path) ||
        (process.platform !== 'win32' && /^[A-Za-z]:[\\/]/u.test(effective)))) outsideWorkspace = true;
    try {
      if (!systemExecutable && !within(root, realHostPath(path))) outsideWorkspace = true;
    } catch {
      uncertainPath = true;
    }
    const protection = hostPathProtection(path, protectedHome, worktreeRoot);
    if (protection === 'runtime') hard = runtimeReason;
    else if (protection === 'credential') hard = credentialReason;
  };

  let downloading = false;
  for (const [index, words] of stages.entries()) {
    const executable = invocation(words);
    const { name, args, queryOnly } = executable;
    const textIndices = collectTextArgumentIndices(words, executable);
    const isPlainOrQuery = queryOnly || plainTextQueryCommands.has(name);

    const applyGuardrail = (candidateName: string, candidateArgs: string[], elevated = false, wordArgOffset?: number) => {
      const guardrail = commandGuardrail({ name: candidateName, args: candidateArgs, elevated }, root);
      hard ??= guardrail.hard;
      force ??= guardrail.force;
      if (/^(?:node|tsx|ts-node)$/u.test(candidateName) && candidateArgs.some(arg => nodeExecutionOption.test(arg))) {
        force ??= '通过 Node.js 执行内联代码或加载自定义模块须逐次确认';
      }
      if (/^(?:python|python3)$/u.test(candidateName) && /^-c/u.test(candidateArgs[0] ?? '')) {
        force ??= '通过 Python 执行内联代码须逐次确认';
      }
      if (/^(?:eval|iex|invoke-expression)$/u.test(candidateName)) {
        force ??= '动态求值执行命令须逐次确认';
      }
      if (/^(?:pwsh|powershell)$/u.test(candidateName) && candidateArgs.some(arg =>
        /^-(?:e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)$/iu.test(arg))) {
        force ??= '编码后的 PowerShell 命令须逐次确认';
      }
      if (interpreterCommands.test(candidateName)) {
        if (stageProcSub[index]) {
          force ??= '通过进程替换向终端解释器执行动态脚本须逐次确认';
        }
        if (stageHereInput[index]) {
          force ??= '通过重导向输入向终端解释器执行动态脚本须逐次确认';
        }
        const flag = candidateArgs.findIndex(arg => /^(?:-[a-z]*c|-command|\/[ck])$/iu.test(arg));
        if (flag >= 0 && candidateArgs[flag + 1]) {
          scripts.push(candidateArgs.slice(flag + 1).join(' '));
          for (let j = flag + 1; j < candidateArgs.length; j++) {
            const hasCmdSub = wordArgOffset !== undefined
              ? stageCmdSubWords[index].has(wordArgOffset + j)
              : stageCmdSubWords[index].size > 0 && candidateArgs[j].includes('$');
            if (hasCmdSub) {
              force ??= '通过命令替换向终端解释器执行动态脚本须逐次确认';
            }
          }
        }
      }
      const pkgExec = extractPackageExecScripts(candidateName, candidateArgs);
      if (pkgExec.isExecForm) {
        scripts.push(...pkgExec.execScripts);
      }
    };

    applyGuardrail(name, args, executable.elevated, executable.commandIndex + 1);
    if (worktreeRoot && /^(?:node|tsx|ts-node)$/u.test(name) &&
        words.slice(0, executable.commandIndex).some(word => /^NODE_OPTIONS=/iu.test(word))) {
      force ??= '通过 NODE_OPTIONS 修改 Node.js 启动选项须逐次确认';
    }
    const stageInterpreter = interpreterCommands.test(name);
    const topPkgExec = extractPackageExecScripts(name, args);
    if (downloading && stageInterpreter) {
      force ??= '下载的脚本管道执行须逐次确认';
    } else if (piped[index] && stageInterpreter) {
      // 防止 base64 解码或标准输入拼接向终端解释器注入隐蔽命令。
      force ??= '通过管道向终端解释器执行动态脚本须逐次确认';
    }
    downloading ||= /^(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)$/u.test(name);

    for (const [wordIndex, word] of words.entries()) {
      if (!textIndices.has(wordIndex)) {
        inspectRuntimeWord(word);
        // 静态包装命令的启动开关与执行开关（如 /c、-Command）在 Windows 上形似绝对路径，仅检查解释器与脚本正文。
        if (staticScript && wordIndex > 0 && wordIndex < words.length - 1) continue;
        inspectPath(word, Boolean(staticScript && wordIndex === 0 && systemInterpreterPath(word)));
      }
    }

    // 仅对非已知常规工具（或带子命令执行参数 -exec/-x 的 find/fd，以及包管理器 exec/x/dlx/-c/--call）启用后缀扫描，防止 npm run format 误杀。
    const findOrFdWithExec = (name === 'find' || name === 'fd') && args.some(arg =>
      /^(?:-(?:exec|execdir|ok|okdir)|-[^-]*[xX]|--(?:exec|exec-batch)(?:=|$))/u.test(arg));
    const skipTailScan = isPlainOrQuery || (!topPkgExec.isExecForm && (
      (nonWrapperCommands.has(name) && !findOrFdWithExec) ||
      ((name === 'find' || name === 'fd') && !findOrFdWithExec)
    ));
    if (!skipTailScan) {
      const { expanded, nestedScripts } = expandNestedWordParts(words, textIndices);
      for (const nested of nestedScripts) nestedOnlyScripts.push(nested);
      for (let pos = 0; pos < expanded.length; pos++) {
        const token = expanded[pos];
        if (!token || token === '--' || token.startsWith('-') || assignment.test(token)) continue;
        const candidateName = commandName(process.platform !== 'win32' && !token.includes('/') && !token.includes(':')
          ? token.replace(/\\(?=[\w-])/gu, '') : token);
        applyGuardrail(candidateName, expanded.slice(pos + 1), elevationCommands.test(candidateName));
      }
    }
  }
  const evaluatedScripts = new Map<string, Assessment>();
  for (const script of new Set(scripts)) {
    if (script.length >= command.length) continue;
    const assessment = assessShellCommand(script, root, protectedHome, worktreeRoot);
    evaluatedScripts.set(script, assessment);
    outsideWorkspace ||= assessment.outsideWorkspace;
    if (assessment.guardrail === 'hard_deny') hard ??= assessment.guardrailReason;
    if (assessment.guardrail === 'force_confirm') force ??= assessment.guardrailReason;
  }
  for (const script of new Set(nestedOnlyScripts)) {
    if (script.length >= command.length || evaluatedScripts.has(script)) continue;
    const assessment = assessShellCommand(script, root, protectedHome, worktreeRoot);
    if (assessment.guardrail === 'hard_deny') hard ??= assessment.guardrailReason;
    if (assessment.guardrail === 'force_confirm') force ??= assessment.guardrailReason;
  }

  const compoundOnly = worktreeRoot && compound && !hard && !force && !uncertainPath;
  const workerSafeCompound = worktreeRoot && (compound || stages.length > 1) && !hard && !force && !uncertainPath &&
    !outsideWorkspace ? workerCompoundLevel(command) : undefined;
  const executesProjectCodeCommand = stages.some(executesProjectCode) ||
    [...evaluatedScripts.values()].some(assessment => assessment.executesProjectCode === true);
  if (worktreeRoot) {
    if (compound) force ??= '工作树内的复合终端命令须逐次确认';
    if (uncertainPath) force ??= '工作树内无法验证的终端路径须逐次确认';
  }
  if (hard) return { riskLevel: 'L3', guardrail: 'hard_deny', guardrailReason: hard, outsideWorkspace };
  if (force) return { riskLevel: 'L3', guardrail: 'force_confirm', guardrailReason: force, outsideWorkspace,
    ...(compoundOnly ? { compoundOnly: true } : {}), ...(workerSafeCompound ? { workerSafeCompound } : {}),
    ...(executesProjectCodeCommand ? { executesProjectCode: true } : {}) };
  let riskLevel: Risk = 'L3';
  if (!compound && !outsideWorkspace && !uncertainPath) {
    if (stages.every(readOnlyCommand)) riskLevel = 'L1';
    else if (stages.length === 1 && developmentCommand(stages[0])) riskLevel = 'L2';
    else if (staticScript && evaluatedScripts.size === 1) {
      const inner = evaluatedScripts.get(staticScript);
      if (inner?.guardrail === 'none' && !inner.outsideWorkspace && inner.riskLevel !== 'L3') riskLevel = inner.riskLevel;
    }
  }
  return { riskLevel, guardrail: 'none', outsideWorkspace,
    ...(workerSafeCompound ? { workerSafeCompound } : {}),
    ...(executesProjectCodeCommand ? { executesProjectCode: true } : {}) };
}

export function shellRisk(command: string, root = process.cwd(), protectedHome = dataHome()): Risk {
  return assessShellCommand(command, root, protectedHome).riskLevel;
}

/**
 * 仅自动路由能由静态白名单确认只读、无动态展开、无可写重定向的 POSIX 查询。
 * 这是 fastsh 兼容性的保守选择器，不替代统一风险评估，也不会把未命中项判为更高或更低风险。
 */
export function fastshReadOnlyEligibility(command: string, root: string, protectedHome: string, worktreeRoot?: string) {
  if (/[\r\n\0]/u.test(command)) return { eligible: false as const, reason: '多行或控制字符命令继续使用原生终端' };
  if (/[<>]/u.test(command)) return { eligible: false as const, reason: '带重定向的命令继续使用原生终端' };
  if (hasDynamicShellSyntax(command) || stripSafeShellRedirects(command) === undefined) {
    return { eligible: false as const, reason: '动态或无法解析的命令继续使用原生终端' };
  }
  const syntax = inspectSyntax(command);
  if (syntax.compound || syntax.scripts.length || syntax.stageProcSub.some(Boolean) ||
      syntax.stageHereInput.some(Boolean) || syntax.stageCmdSubWords.some(words => words.size > 0) ||
      syntax.stages.some(words => words.length === 0)) {
    return { eligible: false as const, reason: '复合或动态命令继续使用原生终端' };
  }
  const stagesAllowed = syntax.stages.every(words => {
    const [executable = '', ...args] = words;
    const name = commandName(executable);
    if (/[\\/]/u.test(executable)) return false;
    if (name === 'git') {
      const verb = args.find(arg => !arg.startsWith('-'))?.toLowerCase() ?? '';
      return fastshAutoGitReads.has(verb) &&
        !args.some(arg => /^--(?:output|ext-diff|textconv|open-files-in-pager)(?:=|$)/u.test(arg)) &&
        !args.some(arg => /^(?:-C|-c|--git-dir|--work-tree|--namespace|--config-env)$/u.test(arg)) &&
        readOnlyCommand(words);
    }
    return fastshAutoReadCommands.has(name) && readOnlyCommand(words);
  });
  if (!stagesAllowed || syntax.stages.some(words => commandName(words[0] ?? '') === 'git') && syntax.stages.length > 1) {
    return { eligible: false as const, reason: '命令不在已确认兼容的只读白名单中' };
  }
  const assessment = assessShellCommand(command, root, protectedHome, worktreeRoot);
  if (assessment.guardrail !== 'none' || assessment.outsideWorkspace || assessment.riskLevel !== 'L1') {
    return { eligible: false as const, reason: '统一命令风险评估未确认其为安全只读查询' };
  }
  return { eligible: true as const };
}

export function usesReadOnlyGit(command: string): boolean {
  const { stages } = inspectSyntax(stripSafeShellRedirects(command) ?? command);
  if (stages.some(words => commandName(words[0] ?? '') === 'git' && words[1] !== '--version')) return true;
  const script = stages.length === 1 ? staticInterpreterScript(command, stages[0]) : undefined;
  return script !== undefined && usesReadOnlyGit(script);
}

/**
 * 只读 Git 查询执行前必须通过的仓库元数据检查：扫描 `.git` 目录与配置白名单，
 * Worktree 还要校验 gitdir/commondir 指回主仓库且不存在 config.worktree。
 * 原生终端与 fastsh 自动路由共用这一检查，任何一边都不能放宽。
 */
export function verifyGitRepositoryMetadata(root: string, protectedHome: string,
  worktree?: { worktreeRoot: string; repoRoot: string }): { ceilingDirectory: string } {
  if (worktree) {
    const { worktreeRoot, repoRoot } = worktree;
    checkGitRepository(repoRoot, protectedHome);
    const marker = readFileState(workspacePath(worktreeRoot, '.git'), 4096)?.bytes.toString('utf8').trim();
    const gitDir = marker?.startsWith('gitdir: ') && resolve(worktreeRoot, marker.slice(8));
    if (!gitDir || !within(join(repoRoot, '.git', 'worktrees'), gitDir) ||
        workspacePath(repoRoot, gitDir) !== gitDir) throw new ApiError(40301, '工作树 Git 元数据已变化');
    const common = readFileState(workspacePath(repoRoot, join(gitDir, 'commondir')), 4096)?.bytes.toString('utf8').trim();
    if (!common || resolve(gitDir, common) !== join(repoRoot, '.git') || fileInfo(join(gitDir, 'config.worktree'))) {
      throw new ApiError(40301, '工作树 Git 元数据已变化');
    }
    return { ceilingDirectory: dirname(worktreeRoot) };
  }
  checkGitRepository(root, protectedHome);
  return { ceilingDirectory: dirname(root) };
}

export async function runShell(
  { command, timeoutMs = 15_000 }: z.infer<typeof shellInput>,
  root: string, protectedHome: string, _files: FileTools | undefined, signal: AbortSignal, worktreeRoot?: string, repoRoot?: string,
  tempDir?: string,
) {
  signal.throwIfAborted();
  resolveHostPath(root, '.', { protectedHome, worktreeRoot });
  const assessment = assessShellCommand(command, root, protectedHome, worktreeRoot);
  if (assessment.guardrail === 'hard_deny') throw new ApiError(40301, assessment.guardrailReason ?? destructReason);
  const env = shellEnvironment(root, protectedHome, tempDir);
  if ((assessment.riskLevel === 'L1' || assessment.workerSafeCompound === 'read_only') && usesReadOnlyGit(command)) {
    env.GIT_CEILING_DIRECTORIES = verifyGitRepositoryMetadata(root, protectedHome,
      worktreeRoot && repoRoot ? { worktreeRoot, repoRoot } : undefined).ceilingDirectory;
    Object.assign(env, {
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat',
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'false',
      GIT_CONFIG_KEY_1: 'core.untrackedCache', GIT_CONFIG_VALUE_1: 'false',
      GIT_CONFIG_KEY_2: 'core.quotePath', GIT_CONFIG_VALUE_2: 'false',
    });
  }
  if (process.platform === 'win32') {
    const script = command + '\n' +
      'if (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }; exit 0';
    return runWindowsScript(script, root, signal, timeoutMs, env);
  }
  return runProcess(unixShell(root, env), ['-c', command], root, signal, timeoutMs, env);
}

function unixShell(root: string, env: NodeJS.ProcessEnv) {
  for (const name of ['/bin/zsh', 'zsh', 'bash', 'sh', '/bin/sh']) {
    try {
      const shell = isAbsolute(name) ? realpathSync.native(name) : findExecutable(name, root, env);
      accessSync(shell, constants.X_OK);
      return shell;
    } catch {
      // 当前系统没有此 Shell，继续查找。
    }
  }
  throw new ApiError(50001, '未找到可用的终端程序');
}

function shellEnvironment(root: string, protectedHome: string, tempDir?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(?:systemroot|systemdrive|windir|comspec|pathext|temp|tmp|tmpdir|home|userprofile|homedrive|homepath|appdata|localappdata|programdata|programfiles(?:\(x86\))?|lang|lc_[a-z_]+|java_home|maven_home|gradle_home|dotnet_root|goroot|gopath|cargo_home|rustup_home|pnpm_home|npm_config_cache|https?_proxy|no_proxy)$/iu.test(key)) {
      env[key] = value;
    }
  }
  if (tempDir) {
    env.TMPDIR = tempDir;
    env.TEMP = tempDir;
    env.TMP = tempDir;
  }
  const path = Object.entries(process.env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  env.PATH = path.split(delimiter).flatMap(part => {
    if (!isAbsolute(part) || within(root, part)) return [];
    try {
      const canonical = realpathSync.native(part);
      return within(root, canonical) || hostPathProtection(canonical, protectedHome) ? [] : [canonical];
    } catch {
      return [];
    }
  }).join(delimiter);
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_CEILING_DIRECTORIES = dirname(root);
  env.NoDefaultCurrentDirectoryInExePath = '1';
  // 统一 Python 子进程 UTF-8 I/O，避免 Windows 默认 GBK 导致中文路径与输出乱码。
  env.PYTHONUTF8 = '1';
  env.PYTHONIOENCODING = 'utf-8';
  env.NPM_CONFIG_USERCONFIG = process.platform === 'win32' ? 'NUL' : '/dev/null';
  env.NPM_CONFIG_GLOBALCONFIG = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'NUL') : '/dev/null.global';
  return env;
}

function checkGitRepository(root: string, protectedHome: string) {
  const denied = () => new ApiError(40301, '仅支持元数据完整位于工作空间内的普通 Git 仓库');
  if (within(root, protectedHome)) throw new ApiError(40301, '当前工作空间包含运行时数据，不能调用 Git');
  if (!fileInfo(join(root, '.git'))) return;
  const git = workspacePath(root, '.git', false, protectedHome);
  if (!fileInfo(git)?.isDirectory()) throw denied();
  const pending = [git];
  let scanned = 0;
  while (pending.length) {
    for (const entry of readdirSync(pending.pop()!, { withFileTypes: true })) {
      const file = join(entry.parentPath, entry.name);
      if (++scanned > 30_000 || ['alternates', 'http-alternates', 'commondir', 'config.worktree'].includes(entry.name)) throw denied();
      workspacePath(root, file, false, protectedHome);
      if (entry.isDirectory()) pending.push(file);
    }
  }
  const config = readFileState(workspacePath(root, '.git/config', false, protectedHome))?.bytes.toString('utf8') ?? '';
  const allowed = /^(?:\[(?:core|user|remote|branch)(?: "[^"\\]+")?\]|\[(?:init)\]|\s*[A-Za-z][A-Za-z0-9-]*\s*=[^\r\n]*|[ \t]*(?:[#;].*)?)$/iu;
  if (config.split(/\r?\n/u).some(line => !allowed.test(line) || /\\\s*$/u.test(line) ||
      /^\s*(?:worktree|attributesfile|hookspath|excludesfile|sshcommand|fsmonitor|promisor|partialclonefilter)\s*=/iu.test(line))) {
    throw denied();
  }
}
