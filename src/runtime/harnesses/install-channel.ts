/**
 * 外部 Agent 引擎安装渠道识别、二进制完整性校验与官方 Claude Code 最小范围 postinstall：
 * - 精准识别实际运行入口、真实路径、对应 npm prefix、Homebrew、WinGet、原生安装及多份安装冲突；
 * - 拒绝 1078 字节占位文本与错误架构/格式的伪二进制（防止 Windows/macOS ENOEXEC）；
 * - 仅对经过来源校验的官方 @anthropic-ai/claude-code 包执行最小范围 install.cjs，不全局移除 --ignore-scripts。
 */
import {
  chmodSync, closeSync, copyFileSync, existsSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync,
  statSync,
} from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { cliCandidateEntries } from '../../platform/process.ts';
import type { HarnessInfo } from '../../shared/contract.ts';
import { within } from '../../platform/paths.ts';

export type HarnessInstallChannel = 'npm' | 'bun' | 'brew' | 'winget' | 'native' | 'unknown';

export const OMP_PACKAGE_NAME = '@oh-my-pi/pi-coding-agent';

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

  // 0. Oh My Pi（omp）专用渠道识别：严格区分 bun / npm / brew / winget / standalone，不把 standalone 改成 npm。
  if (h.id === 'omp') {
    const lowerReal = normalized.toLowerCase();
    const lowerRaw = rawNormalized.toLowerCase();
    if (/\/\.bun\//iu.test(lowerReal) || /\/\.bun\//iu.test(lowerRaw)) {
      return {
        channel: 'bun',
        command: `bun update -g ${OMP_PACKAGE_NAME}`,
        executablePath: path,
        realPath,
        conflictPaths,
      };
    }
    const ompNpmInferred = inferNpmPrefixFromPackagePath(realPath, OMP_PACKAGE_NAME, platform)
      ?? inferNpmPrefixFromPackagePath(path, OMP_PACKAGE_NAME, platform);
    if (ompNpmInferred) {
      return {
        channel: 'npm',
        command: `npm install -g ${OMP_PACKAGE_NAME}@latest`,
        executablePath: path,
        realPath,
        npmPrefix: ompNpmInferred.prefix,
        npmPackageDir: ompNpmInferred.packageDir,
        conflictPaths,
      };
    }
    if (platform === 'win32' && /\.cmd$/iu.test(path)) {
      const possiblePkgDir = join(dirname(path), 'node_modules', ...OMP_PACKAGE_NAME.split('/'));
      if (existsSync(join(possiblePkgDir, 'package.json'))) {
        return {
          channel: 'npm',
          command: `npm install -g ${OMP_PACKAGE_NAME}@latest`,
          executablePath: path,
          realPath,
          npmPrefix: dirname(path),
          npmPackageDir: possiblePkgDir,
          conflictPaths,
        };
      }
    }
    if (/\/(?:Cellar|Caskroom)\/omp\//iu.test(normalized)) {
      const formulaType = normalized.includes('/Caskroom/') ? 'cask' : 'formula';
      return {
        channel: 'brew',
        command: `brew upgrade --${formulaType} omp`,
        url: `https://formulae.brew.sh/api/${formulaType}/omp.json`,
        formula: 'omp',
        formulaType,
        executablePath: path,
        realPath,
        conflictPaths,
      };
    }
    if (platform === 'win32' && (/\/Microsoft\/WinGet\/(?:Packages|Links)\//iu.test(normalized) ||
        /\/Microsoft\/WinGet\/(?:Packages|Links)\//iu.test(rawNormalized))) {
      return {
        channel: 'winget',
        command: 'winget upgrade --id can1357.oh-my-pi --exact',
        executablePath: path,
        realPath,
        conflictPaths,
      };
    }
    if (/\/(?:nix\/store|snap|scoop)\//iu.test(normalized) || /\/(?:nix\/store|snap|scoop)\//iu.test(rawNormalized)) {
      return {
        channel: 'unknown',
        command: null,
        executablePath: path,
        realPath,
        conflictPaths,
        guidance: '检测到第三方包管理器安装的 Oh My Pi，请通过原安装渠道更新',
      };
    }
    // 官方 standalone 二进制（如 Windows %LOCALAPPDATA%\omp\omp.exe、macOS/Linux ~/.local/bin/omp）。
    return {
      channel: 'native',
      command: 'omp update',
      executablePath: path,
      realPath,
      conflictPaths,
    };
  }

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
 * 零脚本、受控物化官方 @anthropic-ai/claude-code 平台原生二进制（绝不执行包内 install.cjs 或任意生命周期脚本）：
 * 1. 严格校验 wrapper package.json 的 name、合法 SemVer version 与 optionalDependencies[platformPkg] 版本一致；
 * 2. 可选校验 expectedVersion 与官方 registry 目标版本一致；
 * 3. 严格校验平台包 package.json 的 name、version、os、cpu 匹配当前环境；
 * 4. 校验源原生二进制 realpath 位于平台包目录内（防符号链接逃逸），且二进制魔数与架构严格匹配；
 * 5. 通过同目录临时文件 + chmod 0o755 + renameSync 原子替换 bin/claude.exe 并二次核验。
 */
export function materializeOfficialClaudeNativeBinary(
  packageDir: string,
  options: {
    platform?: NodeJS.Platform;
    arch?: NodeJS.Architecture;
    expectedVersion?: string | null;
  } = {},
): { materialized: boolean; sourcePath?: string; targetPath?: string; reason?: string } {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const expectedPlatformPkg = `@anthropic-ai/claude-code-${platform}-${arch}`;
  const binaryFileName = platform === 'win32' ? 'claude.exe' : 'claude';

  const pkgJsonPath = join(packageDir, 'package.json');
  if (!existsSync(pkgJsonPath)) {
    return { materialized: false, reason: '未找到 @anthropic-ai/claude-code 的 package.json' };
  }
  let wrapperPkg: { name?: unknown; version?: unknown; optionalDependencies?: Record<string, unknown> };
  try {
    wrapperPkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
  } catch {
    return { materialized: false, reason: '无法解析 @anthropic-ai/claude-code 的 package.json' };
  }
  if (wrapperPkg.name !== '@anthropic-ai/claude-code') {
    return {
      materialized: false,
      reason: `包名来源不匹配（预期 @anthropic-ai/claude-code，实际 ${String(wrapperPkg.name ?? '空')}）`,
    };
  }
  const wrapperVersion = typeof wrapperPkg.version === 'string' ? wrapperPkg.version.trim() : '';
  if (!wrapperVersion || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(wrapperVersion)) {
    return { materialized: false, reason: `Claude Code 包版本无效：${wrapperVersion || '空'}` };
  }
  if (options.expectedVersion && wrapperVersion !== options.expectedVersion.trim()) {
    return {
      materialized: false,
      reason: `包版本与目标来源不一致（预期 ${options.expectedVersion}，实际 ${wrapperVersion}）`,
    };
  }
  const expectedOptVersion = wrapperPkg.optionalDependencies?.[expectedPlatformPkg];
  if (expectedOptVersion !== wrapperVersion) {
    return {
      materialized: false,
      reason: `清单缺少匹配的平台可选依赖声明（${expectedPlatformPkg}@${wrapperVersion}）`,
    };
  }

  const nestedOptDir = join(packageDir, 'node_modules', '@anthropic-ai', `claude-code-${platform}-${arch}`);
  const siblingOptDir = join(dirname(packageDir), `claude-code-${platform}-${arch}`);
  const platformPkgDir = existsSync(nestedOptDir) ? nestedOptDir : existsSync(siblingOptDir) ? siblingOptDir : '';
  if (!platformPkgDir) {
    return {
      materialized: false,
      reason: `未下载当前平台可选依赖包 ${expectedPlatformPkg}，请检查网络或 npm optionalDependencies 设置（或改用官方原生安装器）`,
    };
  }

  const optPkgJsonPath = join(platformPkgDir, 'package.json');
  if (!existsSync(optPkgJsonPath)) {
    return { materialized: false, reason: `平台可选依赖包缺少 package.json：${expectedPlatformPkg}` };
  }
  let optPkg: { name?: unknown; version?: unknown; os?: unknown; cpu?: unknown };
  try {
    optPkg = JSON.parse(readFileSync(optPkgJsonPath, 'utf8'));
  } catch {
    return { materialized: false, reason: `无法解析平台可选依赖包 package.json：${expectedPlatformPkg}` };
  }
  if (optPkg.name !== expectedPlatformPkg || optPkg.version !== wrapperVersion) {
    return {
      materialized: false,
      reason: `平台可选依赖包清单不匹配（预期 ${expectedPlatformPkg}@${wrapperVersion}，实际 ${String(optPkg.name ?? '')}@${String(optPkg.version ?? '')}）`,
    };
  }
  if (Array.isArray(optPkg.os) && optPkg.os.length > 0 && !optPkg.os.includes(platform)) {
    return { materialized: false, reason: `平台可选依赖包 os 不匹配当前系统 ${platform}` };
  }
  if (Array.isArray(optPkg.cpu) && optPkg.cpu.length > 0 && !optPkg.cpu.includes(arch)) {
    return { materialized: false, reason: `平台可选依赖包 cpu 不匹配当前架构 ${arch}` };
  }

  const realOptDir = safeRealPath(platformPkgDir);
  const candidateBinary = join(platformPkgDir, binaryFileName);
  if (!existsSync(candidateBinary)) {
    return { materialized: false, reason: `平台可选依赖包缺少原生二进制 ${binaryFileName}` };
  }
  const realSourceBinary = safeRealPath(candidateBinary);
  if (!within(realOptDir, realSourceBinary)) {
    return { materialized: false, reason: '安全校验失败：平台原生二进制指向包目录之外' };
  }
  const sourceCheck = verifyExecutableBinary(realSourceBinary, { platform, arch });
  if (!sourceCheck.valid || sourceCheck.format === 'script' || sourceCheck.format === 'text' || sourceCheck.isPlaceholder) {
    return {
      materialized: false,
      reason: `平台原生二进制格式校验未通过：${sourceCheck.reason || sourceCheck.format}`,
    };
  }

  const realWrapperDir = safeRealPath(packageDir);
  const binDir = join(realWrapperDir, 'bin');
  const targetPath = join(binDir, 'claude.exe');
  if (!within(realWrapperDir, binDir) || !existsSync(binDir)) {
    return { materialized: false, reason: '目标 bin 目录异常，已拒绝写入' };
  }
  const tempPath = join(binDir, `.claude.exe.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    copyFileSync(realSourceBinary, tempPath);
    if (platform !== 'win32') chmodSync(tempPath, 0o755);
    renameSync(tempPath, targetPath);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // 忽略临时文件清理失败。
    }
    return {
      materialized: false,
      reason: `写入原生二进制失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const finalCheck = verifyExecutableBinary(targetPath, { platform, arch });
  if (!finalCheck.valid) {
    return { materialized: false, reason: `替换后原生二进制复核失败：${finalCheck.reason || finalCheck.format}` };
  }
  return { materialized: true, sourcePath: realSourceBinary, targetPath };
}
