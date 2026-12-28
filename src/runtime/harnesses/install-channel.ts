/**
 * 外部 Agent 引擎安装渠道识别、二进制完整性校验与官方 Claude Code 最小范围 postinstall：
 * - 精准识别实际运行入口、真实路径、对应 npm prefix、Homebrew、WinGet、原生安装及多份安装冲突；
 * - 拒绝 1078 字节占位文本与错误架构/格式的伪二进制（防止 Windows/macOS ENOEXEC）；
 * - 仅对经过来源校验的官方 @anthropic-ai/claude-code 包执行最小范围 install.cjs，不全局移除 --ignore-scripts。
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { cliCandidateEntries, runProcess } from '../../platform/process.ts';
import type { HarnessInfo } from '../../shared/contract.ts';
import { within } from '../../platform/paths.ts';

export type HarnessInstallChannel = 'npm' | 'brew' | 'winget' | 'native' | 'unknown';

export interface HarnessInstallationInfo {
  channel: HarnessInstallChannel;
  command: string | null;
  url?: string;
  formula?: string;
  formulaType?: 'formula' | 'cask';
  executablePath: string;
  realPath: string;
  /** 仅 npm 渠道有效：精确对应当前运行入口的全局 prefix。 */
  npmPrefix?: string;
  /** 仅 npm 渠道有效：精确对应当前运行入口的包目录。 */
  npmPackageDir?: string;
  /** 检测到的其他不同实体安装入口。 */
  conflictPaths: string[];
  guidance?: string;
}

export interface BinaryVerificationResult {
  valid: boolean;
  format: 'mach-o' | 'pe' | 'elf' | 'script' | 'cmd-shim' | 'placeholder' | 'text' | 'unknown';
  targetPath: string;
  arch?: string;
  isPlaceholder?: boolean;
  reason?: string;
}

const PLACEHOLDER_MARKER = 'claude native binary not installed';
const HEADER_READ_BYTES = 4096;

function normalizeSlash(value: string): string {
  return value.replaceAll('\\', '/');
}

function safeRealPath(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    return target;
  }
}

/** 从包路径反推 npm 全局 prefix（POSIX `<prefix>/lib/node_modules/<pkg>`，Windows `<prefix>/node_modules/<pkg>`）。 */
export function inferNpmPrefixFromPackagePath(
  candidatePath: string,
  packageName: string,
  platform: NodeJS.Platform = process.platform,
): { prefix: string; packageDir: string } | null {
  const normalized = normalizeSlash(candidatePath);
  const marker = '/node_modules/' + packageName + '/';
  const at = normalized.indexOf(marker);
  if (at >= 0) {
    const beforeNodeModules = normalized.slice(0, at);
    const packageDir = candidatePath.slice(0, at + '/node_modules/'.length + packageName.length);
    if (platform !== 'win32' && beforeNodeModules.endsWith('/lib')) {
      return {
        prefix: candidatePath.slice(0, at - '/lib'.length),
        packageDir,
      };
    }
    if (beforeNodeModules) {
      return {
        prefix: candidatePath.slice(0, at),
        packageDir,
      };
    }
  }
  // Windows npm 全局 shim 直接位于 <prefix>/<bin>.cmd，同级存在 node_modules/<pkg>/package.json
  if (platform === 'win32' && /\.cmd$/iu.test(candidatePath)) {
    const prefix = dirname(candidatePath);
    const packageDir = join(prefix, 'node_modules', ...packageName.split('/'));
    if (existsSync(join(packageDir, 'package.json'))) {
      return { prefix, packageDir };
    }
  }
  return null;
}

/** 扫描当前环境 PATH 中指向不同实体文件的冲突入口。 */
export function findConflictingExecutables(
  binName: string,
  currentPath: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (!binName) return [];
  const currentReal = safeRealPath(currentPath).toLowerCase();
  const conflicts: string[] = [];
  const seenReal = new Set<string>([currentReal]);
  for (const candidate of cliCandidateEntries(binName, env)) {
    if (!existsSync(candidate)) continue;
    const real = safeRealPath(candidate).toLowerCase();
    if (seenReal.has(real)) continue;
    seenReal.add(real);
    conflicts.push(candidate);
  }
  return conflicts;
}

/** 精准识别引擎安装渠道、实际 prefix、公式信息与多安装冲突。 */
export function inspectHarnessInstallation(
  h: Pick<HarnessInfo, 'id' | 'executablePath' | 'command'>,
  packageName: string | null,
  options: {
    platform?: NodeJS.Platform;
    home?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): HarnessInstallationInfo | null {
  const path = h.executablePath;
  if (!path || h.id.startsWith('acp-')) return null;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  void options.home;
  const realPath = safeRealPath(path);
  const normalized = normalizeSlash(realPath);
  const rawNormalized = normalizeSlash(path);
  const binName = h.command || (h.id === 'claude-code' ? 'claude' : h.id);
  const conflictPaths = findConflictingExecutables(binName, path, env);

  // 1. npm 全局安装（优先核对真实路径，再核对 Windows .cmd shim）
  if (packageName) {
    const inferred = inferNpmPrefixFromPackagePath(realPath, packageName, platform)
      ?? inferNpmPrefixFromPackagePath(path, packageName, platform);
    if (inferred) {
      return {
        channel: 'npm',
        command: `npm install -g ${packageName}@latest`,
        executablePath: path,
        realPath,
        npmPrefix: inferred.prefix,
        npmPackageDir: inferred.packageDir,
        conflictPaths,
      };
    }
    if (platform === 'win32' && /\.cmd$/iu.test(path)) {
      return {
        channel: 'npm',
        command: `npm install -g ${packageName}@latest`,
        executablePath: path,
        realPath,
        npmPrefix: dirname(path),
        npmPackageDir: join(dirname(path), 'node_modules', ...packageName.split('/')),
        conflictPaths,
      };
    }
    if (normalized.includes('/node_modules/' + packageName + '/')) {
      return {
        channel: 'npm',
        command: `npm install -g ${packageName}@latest`,
        executablePath: path,
        realPath,
        conflictPaths,
      };
    }
  }

  // 2. Homebrew（Cellar / Caskroom）
  if (/\/(?:Cellar|Caskroom)\//u.test(normalized)) {
    const formula = new Map([['claude-code', 'claude-code'], ['opencode', 'opencode'], ['codex', 'codex']]).get(h.id);
    if (!formula || !normalized.includes('/' + formula + '/')) {
      return {
        channel: 'unknown',
        command: null,
        executablePath: path,
        realPath,
        conflictPaths,
        guidance: '检测到非标准 Homebrew 路径，请通过原 Homebrew 命令手动更新',
      };
    }
    const formulaType = normalized.includes('/Caskroom/') ? 'cask' : 'formula';
    return {
      channel: 'brew',
      command: `brew upgrade --${formulaType} ${formula}`,
      url: `https://formulae.brew.sh/api/${formulaType}/${formula}.json`,
      formula,
      formulaType,
      executablePath: path,
      realPath,
      conflictPaths,
    };
  }

  // 3. WinGet（Windows）
  if (platform === 'win32' && (/\/Microsoft\/WinGet\/(?:Packages|Links)\//iu.test(normalized) ||
      /\/Microsoft\/WinGet\/(?:Packages|Links)\//iu.test(rawNormalized))) {
    if (h.id === 'claude-code') {
      return {
        channel: 'winget',
        command: 'winget upgrade --id Anthropic.ClaudeCode --exact',
        executablePath: path,
        realPath,
        conflictPaths,
      };
    }
    return {
      channel: 'winget',
      command: null,
      executablePath: path,
      realPath,
      conflictPaths,
      guidance: '请通过 WinGet 原包名手动升级',
    };
  }

  // 4. 官方原生安装器（~/.local/bin、~/.claude/ 或内置原生更新子命令）
  if (h.id === 'claude-code') {
    if (/\/(?:nix\/store|snap|scoop)\//iu.test(normalized) || /\/(?:nix\/store|snap|scoop)\//iu.test(rawNormalized)) {
      return {
        channel: 'unknown',
        command: null,
        executablePath: path,
        realPath,
        conflictPaths,
        guidance: '检测到第三方包管理器安装路径，请使用原安装渠道更新（官方文档：https://code.claude.com/docs/en/setup）',
      };
    }
    return {
      channel: 'native',
      command: 'claude update',
      executablePath: path,
      realPath,
      conflictPaths,
    };
  }
  if (h.id === 'antigravity') return { channel: 'native', command: 'agy update', executablePath: path, realPath, conflictPaths };
  if (h.id === 'qoder') return { channel: 'native', command: 'qoder update', executablePath: path, realPath, conflictPaths };
  if (h.id === 'qoder-cn') return { channel: 'native', command: 'qodercn update', executablePath: path, realPath, conflictPaths };
  if (h.id === 'opencode') return { channel: 'native', command: 'opencode upgrade', executablePath: path, realPath, conflictPaths };
  return null;
}

/** 检测 Buffer 是否是 Claude Code 占位文本（约 1078 字节的 ASCII 说明脚本）。 */
export function isClaudePlaceholderContent(buffer: Buffer): boolean {
  const sample = buffer.toString('utf8').toLowerCase();
  return sample.includes(PLACEHOLDER_MARKER) || sample.includes("claude code's install script didn't run");
}

function readHeaderBytes(filePath: string, length = HEADER_READ_BYTES): Buffer {
  const fd = openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, 0);
    return buffer.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

function verifyMachOHeader(header: Buffer, arch: NodeJS.Architecture): BinaryVerificationResult | null {
  if (header.length < 8) return null;
  const magicLE = header.readUInt32LE(0);
  const magicBE = header.readUInt32BE(0);
  // MH_MAGIC_64 (0xfeedfacf) / MH_CIGAM_64 (0xcffaedfe)
  if (magicLE === 0xfeedfacf) {
    const cpuType = header.readUInt32LE(4);
    const detected = cpuType === 0x0100000c ? 'arm64' : cpuType === 0x01000007 ? 'x64' : `cpu-${cpuType}`;
    if ((arch === 'arm64' && detected !== 'arm64') || (arch === 'x64' && detected !== 'x64')) {
      return {
        valid: false, format: 'mach-o', targetPath: '', arch: detected,
        reason: `二进制架构不匹配：检测到 macOS ${detected}，当前运行环境为 ${arch}`,
      };
    }
    return { valid: true, format: 'mach-o', targetPath: '', arch: detected };
  }
  // Universal / Fat binary (0xcafebabe)
  if (magicBE === 0xcafebabe && header.length >= 16) {
    const nfat = header.readUInt32BE(4);
    if (nfat > 0 && nfat <= 8 && header.length >= 8 + nfat * 20) {
      const archs: string[] = [];
      for (let i = 0; i < nfat; i++) {
        const cpuType = header.readUInt32BE(8 + i * 20);
        if (cpuType === 0x0100000c) archs.push('arm64');
        else if (cpuType === 0x01000007) archs.push('x64');
      }
      if (archs.length > 0 && !archs.includes(arch)) {
        return {
          valid: false, format: 'mach-o', targetPath: '', arch: archs.join(','),
          reason: `通用二进制不包含当前架构切片（含 ${archs.join(', ')}，需要 ${arch}）`,
        };
      }
      return { valid: true, format: 'mach-o', targetPath: '', arch: archs.join(',') || 'universal' };
    }
  }
  return null;
}

function verifyPeHeader(filePath: string, header: Buffer, arch: NodeJS.Architecture): BinaryVerificationResult | null {
  if (header.length < 64 || header[0] !== 0x4d || header[1] !== 0x5a) return null; // "MZ"
  const peOffset = header.readUInt32LE(0x3c);
  if (peOffset < 64 || peOffset > 1024 * 1024) {
    return { valid: false, format: 'pe', targetPath: filePath, reason: 'Windows PE 头偏移无效，文件可能已损坏' };
  }
  let peHeader: Buffer;
  if (peOffset + 6 <= header.length) {
    peHeader = header.subarray(peOffset, peOffset + 6);
  } else {
    const fd = openSync(filePath, 'r');
    try {
      peHeader = Buffer.alloc(6);
      const read = readSync(fd, peHeader, 0, 6, peOffset);
      if (read < 6) return { valid: false, format: 'pe', targetPath: filePath, reason: 'Windows PE 头不完整' };
    } finally {
      closeSync(fd);
    }
  }
  if (peHeader.toString('ascii', 0, 4) !== 'PE\0\0') {
    return { valid: false, format: 'pe', targetPath: filePath, reason: 'Windows 可执行文件 PE 签名无效' };
  }
  const machine = peHeader.readUInt16LE(4);
  const detected = machine === 0x8664 ? 'x64' : machine === 0xaa64 ? 'arm64' : machine === 0x014c ? 'ia32' : `machine-0x${machine.toString(16)}`;
  if ((arch === 'x64' && detected !== 'x64') || (arch === 'arm64' && detected !== 'arm64')) {
    return {
      valid: false, format: 'pe', targetPath: filePath, arch: detected,
      reason: `二进制架构不匹配：检测到 Windows ${detected}，当前运行环境为 ${arch}`,
    };
  }
  return { valid: true, format: 'pe', targetPath: filePath, arch: detected };
}

/**
 * 校验可执行文件格式、是否为占位文件及是否匹配目标平台架构。
 * 若为 Windows .cmd shim，自动解析并校验其指向的实际目标（如 bin/claude.exe）。
 */
export function verifyExecutableBinary(
  executablePath: string,
  options: { platform?: NodeJS.Platform; arch?: NodeJS.Architecture; packageName?: string | null } = {},
): BinaryVerificationResult {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const resolved = safeRealPath(executablePath);
  if (!existsSync(resolved)) {
    return { valid: false, format: 'unknown', targetPath: resolved, reason: '目标可执行文件不存在' };
  }
  let size = 0;
  try {
    const info = statSync(resolved);
    if (!info.isFile()) {
      return { valid: false, format: 'unknown', targetPath: resolved, reason: '目标路径不是有效文件' };
    }
    size = info.size;
  } catch {
    return { valid: false, format: 'unknown', targetPath: resolved, reason: '无法读取目标文件属性' };
  }
  if (size === 0) {
    return { valid: false, format: 'unknown', targetPath: resolved, reason: '目标可执行文件为空（0 字节）' };
  }

  // Windows .cmd shim：检查对应的包内二进制/脚本入口
  if (platform === 'win32' && /\.cmd$/iu.test(resolved)) {
    const cmdText = readFileSync(resolved, 'utf8');
    if (isClaudePlaceholderContent(Buffer.from(cmdText, 'utf8'))) {
      return {
        valid: false, format: 'placeholder', targetPath: resolved, isPlaceholder: true,
        reason: '检测到 Claude Code 占位文件（原生二进制未就绪，postinstall 未完成）',
      };
    }
    const pkgName = options.packageName;
    if (pkgName === '@anthropic-ai/claude-code') {
      const binExe = join(dirname(resolved), 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
      if (existsSync(binExe)) {
        return verifyExecutableBinary(binExe, { platform, arch, packageName: pkgName });
      }
    }
    const targetMatch = /"%~dp0\\([^"]+\.(?:exe|js|cjs|mjs))"/iu.exec(cmdText) ?? /"%dp0%\\([^"]+\.(?:exe|js|cjs|mjs))"/iu.exec(cmdText);
    if (targetMatch) {
      const inner = resolve(dirname(resolved), targetMatch[1]);
      if (existsSync(inner) && /\.exe$/iu.test(inner)) {
        return verifyExecutableBinary(inner, { platform, arch, packageName: pkgName });
      }
      if (existsSync(inner)) {
        return { valid: true, format: 'cmd-shim', targetPath: inner };
      }
    }
    return { valid: true, format: 'cmd-shim', targetPath: resolved };
  }

  const header = readHeaderBytes(resolved);
  if (isClaudePlaceholderContent(header)) {
    return {
      valid: false, format: 'placeholder', targetPath: resolved, isPlaceholder: true,
      reason: '检测到 Claude Code 占位文本文件（原生二进制未就绪，postinstall 未完成）',
    };
  }

  // 有效脚本包装器（必须有 #! shebang，否则在 macOS/Linux 上会报 ENOEXEC）
  const hasShebang = header.length >= 2 && header[0] === 0x23 && header[1] === 0x21;
  if (hasShebang) {
    if (platform === 'win32' && /\.exe$/iu.test(resolved)) {
      return { valid: false, format: 'text', targetPath: resolved, reason: 'Windows .exe 文件实为脚本文本而非原生可执行程序' };
    }
    return { valid: true, format: 'script', targetPath: resolved };
  }

  if (platform === 'darwin') {
    const machO = verifyMachOHeader(header, arch);
    if (machO) return { ...machO, targetPath: resolved };
    if (header.length >= 4 && header.toString('ascii', 0, 4) === '\x7fELF') {
      return { valid: false, format: 'elf', targetPath: resolved, reason: '平台不匹配：检测到 Linux ELF 二进制，当前环境为 macOS' };
    }
    if (header.length >= 2 && header[0] === 0x4d && header[1] === 0x5a) {
      return { valid: false, format: 'pe', targetPath: resolved, reason: '平台不匹配：检测到 Windows PE 二进制，当前环境为 macOS' };
    }
    return { valid: false, format: 'text', targetPath: resolved, reason: '文件既不是有效的 macOS Mach-O 二进制，也缺少 #! shebang（会导致 ENOEXEC）' };
  }

  if (platform === 'win32') {
    const pe = verifyPeHeader(resolved, header, arch);
    if (pe) return pe;
    if (header.length >= 4 && (header.readUInt32LE(0) === 0xfeedfacf || header.readUInt32BE(0) === 0xcafebabe)) {
      return { valid: false, format: 'mach-o', targetPath: resolved, reason: '平台不匹配：检测到 macOS 二进制，当前环境为 Windows' };
    }
    if (header.length >= 4 && header.toString('ascii', 0, 4) === '\x7fELF') {
      return { valid: false, format: 'elf', targetPath: resolved, reason: '平台不匹配：检测到 Linux ELF 二进制，当前环境为 Windows' };
    }
    if (extname(resolved).toLowerCase() === '.exe') {
      return { valid: false, format: 'text', targetPath: resolved, reason: 'Windows .exe 文件不是有效的 PE 二进制（可能是占位文本）' };
    }
    return { valid: false, format: 'unknown', targetPath: resolved, reason: '无法识别的可执行文件格式' };
  }

  if (header.length >= 4 && header.toString('ascii', 0, 4) === '\x7fELF') {
    return { valid: true, format: 'elf', targetPath: resolved };
  }
  return { valid: false, format: 'unknown', targetPath: resolved, reason: '文件不是有效的可执行二进制或 #! 脚本' };
}

/**
 * 供应链安全最小范围执行官方 @anthropic-ai/claude-code 的 install.cjs：
 * 1. 校验 package.json 的 name 严格等于 '@anthropic-ai/claude-code'；
 * 2. 校验 install.cjs 真实路径严格位于 packageDir 内部；
 * 3. 确认当前平台可选依赖包存在；
 * 4. 仅用当前 Node 执行 install.cjs，不执行任何其他包的脚本。
 */
export async function runOfficialClaudePostinstall(
  packageDir: string,
  signal: AbortSignal,
  options: { platform?: NodeJS.Platform; arch?: NodeJS.Architecture; timeoutMs?: number } = {},
): Promise<{ ran: boolean; output: string; reason?: string }> {
  const pkgJsonPath = join(packageDir, 'package.json');
  if (!existsSync(pkgJsonPath)) {
    return { ran: false, output: '', reason: '未找到 @anthropic-ai/claude-code 的 package.json' };
  }
  let pkgName = '';
  try {
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { name?: unknown };
    pkgName = typeof pkg.name === 'string' ? pkg.name : '';
  } catch {
    return { ran: false, output: '', reason: '无法解析 @anthropic-ai/claude-code 的 package.json' };
  }
  if (pkgName !== '@anthropic-ai/claude-code') {
    return { ran: false, output: '', reason: `包名来源不匹配（预期 @anthropic-ai/claude-code，实际 ${pkgName || '空'}）` };
  }
  const installScript = join(packageDir, 'install.cjs');
  if (!existsSync(installScript)) {
    return { ran: false, output: '', reason: '官方包缺少 install.cjs 安装脚本' };
  }
  const realPkgDir = safeRealPath(packageDir);
  const realScript = safeRealPath(installScript);
  if (!within(realPkgDir, realScript)) {
    return { ran: false, output: '', reason: '安全校验失败：install.cjs 指向包目录之外' };
  }
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const platformPkgSuffix = `${platform}-${arch}`;
  const nestedOptDir = join(packageDir, 'node_modules', '@anthropic-ai', `claude-code-${platformPkgSuffix}`);
  const siblingOptDir = join(dirname(packageDir), `claude-code-${platformPkgSuffix}`);
  if (!existsSync(nestedOptDir) && !existsSync(siblingOptDir)) {
    return {
      ran: false,
      output: '',
      reason: `未下载当前平台可选依赖包 @anthropic-ai/claude-code-${platformPkgSuffix}，请检查网络或 npm optionalDependencies 设置`,
    };
  }
  const result = await runProcess(
    process.execPath,
    [realScript],
    realPkgDir,
    signal,
    options.timeoutMs ?? 60_000,
    process.env,
    { outputPolicy: 'head_tail' },
  );
  const output = (result.combinedOutput || [result.stdout, result.stderr].filter(Boolean).join('\n')).trim().slice(-800);
  if (result.timedOut) {
    return { ran: true, output, reason: '执行官方 Claude Code install.cjs 超时' };
  }
  if (result.exitCode !== 0) {
    return { ran: true, output, reason: `官方 Claude Code install.cjs 退出码 ${result.exitCode}` };
  }
  return { ran: true, output };
}
