/**
 * Oh My Pi（omp）经 `omp acp` 接入时与通用 ACP 约定不同的地方。实测 omp 19.3.0（macOS，2026-12-18）：
 * - ACP 权限闸门只覆盖 bash、delete、move 和带删除/移动的 edit；write 与普通内容 edit 直接落盘，
 *   不向客户端发 session/request_permission。
 * - `--approval-mode=always-ask` 下这些工具不会转成权限请求，而是直接被判为「用户已拒绝」。
 *   所以只有「只读工具 + bash」的白名单能让全部写入经过 CreaOne 审批：bash 在 ACP 下逐次请求客户端确认。
 * - 未登录时握手与建会话都成功，只是不返回 model 配置项，要到发提示才报 No model selected。
 * - session/load 应答后约 50ms 才完成会话登记，紧随其后的提示会被拒为「会话不存在」。
 * 受限参数只约束 OMP 自带的写入工具，不是沙箱：read 等工具读取工作区外的文件不会请求确认。
 * 预设关闭扩展发现，避免扩展与钩子绕过宿主通知归属；显式追加的扩展参数或配置覆盖仍不在约束之内。
 * 所以 OMP 暂不承担写入型 Worker，与启动参数无关；主对话与只读角色不受影响。
 */
import { basename } from 'node:path';

/** 预设的受限启动参数：没有直接落盘的工具，全部写入只能经 bash。 */
export const OMP_ACP_ARGS: readonly string[] = [
  'acp', '--approval-mode=always-ask', '--tools=read,grep,glob,todo,bash', '--no-extensions',
];
/** 白名单内的工具都不直接写盘；todo 只维护会话内的任务清单。 */
const gatedTools = new Set(['read', 'grep', 'glob', 'todo', 'bash']);

export type OmpLaunchPolicy = 'gated' | 'bypasses_approval';

export const ompMessages = {
  notInstalled: '未找到 omp。请先安装 Oh My Pi，或在设置中填写 omp 可执行文件的绝对路径（终端执行 command -v omp 查看）',
  pathInvalid: (configuredPath: string) =>
    `配置的 OMP 路径不存在或不可执行：${configuredPath}。请修正路径或留空以自动检测`,
  wrongEntry: '该入口的 --version 不是 omp/<版本>，不能确认是 Oh My Pi。请填写 omp 可执行文件的绝对路径后重新检测',
  piEntryIsOmp: '当前路径是 Oh My Pi，请切换至 Oh My Pi (ACP)，或选择官方 Pi 路径',
  startupFailed: '已找到 omp，但无法启动，请检查安装是否完整',
  handshakeFailed: '已找到 omp，但 ACP 握手失败。请确认版本支持 omp acp 后重试',
  bypassesApproval: '已连接，但当前启动参数下 OMP 的 write、edit 等工具不经过 CreaOne 审批，未通过写入约束验收，'
    + '不会标为就绪。可改用预设「Oh My Pi (ACP)」的受限参数，让写入逐次经命令审批',
};

export function isOmpCommand(command: string) {
  const name = basename(command.replace(/\\/gu, '/')).replace(/\.(?:exe|cmd|bat)$/iu, '');
  return name.toLowerCase() === 'omp';
}

/**
 * 按启动参数判断 OMP 的写入是否全部经过客户端审批。只认得出受限白名单；参数里带有看不到内容的
 * 配置覆盖、配置档，或审批模式不是逐次确认时，一律按「绕过审批」处理，不替用户猜。
 */
export function ompLaunchPolicy(command: string, args: readonly string[]): OmpLaunchPolicy | undefined {
  if (!isOmpCommand(command)) return undefined;
  // 顺序收集全部出现位置，防止重复参数按 last-wins 覆盖前置受限参数绕过审批验收。
  const values = new Map<string, string[]>();
  const flags = new Set(['--mode', '--approval-mode', '--tools', '--config', '--profile']);
  let hasAcpSubcommand = false;
  let hasBypassFlag = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (arg === 'acp') {
      hasAcpSubcommand = true;
      continue;
    }
    if (arg === '--auto-approve' || arg.startsWith('--auto-approve=')) {
      hasBypassFlag = true;
      continue;
    }
    const eq = arg.indexOf('=');
    const key = eq >= 0 ? arg.slice(0, eq) : arg;
    if (flags.has(key)) {
      const val = eq >= 0 ? arg.slice(eq + 1) : args[++i] ?? '';
      const list = values.get(key) ?? [];
      list.push(val);
      values.set(key, list);
      continue;
    }
    // 短参数别名或未知配置覆盖（如 -c / -p）保守按绕过审批处理。
    if (key === '-c' || key === '-p') hasBypassFlag = true;
  }
  const modes = values.get('--mode') ?? [];
  if (!hasAcpSubcommand && modes.at(-1) !== 'acp') return undefined;
  const approvalModes = values.get('--approval-mode') ?? [];
  const toolSpecs = values.get('--tools') ?? [];
  if (hasBypassFlag || values.has('--config') || values.has('--profile') ||
      approvalModes.length !== 1 || approvalModes[0] !== 'always-ask' ||
      toolSpecs.length !== 1) {
    return 'bypasses_approval';
  }
  const tools = toolSpecs[0].split(',').map(name => name.trim()).filter(Boolean);
  return tools.length > 0 && tools.every(name => gatedTools.has(name)) ? 'gated' : 'bypasses_approval';
}

/**
 * 受限 ACP 参数实际验收过的版本：omp/19.3.0（macOS，2026-12-18）。
 * 更低版本（如 18.x）未验收：握手失败时按下面的文案提示升级，不去掉限制参数换取握手成功。
 */
export const ompValidatedAcpVersion = '19.3.0';

/** 从 --version 的原始输出里识别 omp/<版本>；官方 Pi 等其它 CLI 的输出不匹配。 */
export function ompVersionFromOutput(raw: string): string | null {
  return /(?:^|\s)omp\/(\d+(?:\.\d+){0,3}(?:[-+][\w.]+)?)/u.exec(raw)?.[1] ?? null;
}

function ompVersionParts(version: string) {
  return version.split(/[-+]/u)[0].split('.').map(part => Number(part) || 0);
}

/** 版本低于验收基线时返回 true；按数值逐段比较，忽略预发布后缀。 */
export function ompVersionOlderThan(version: string, floor = ompValidatedAcpVersion) {
  const left = ompVersionParts(version);
  const right = ompVersionParts(floor);
  for (let index = 0; index < 3; index++) {
    if ((left[index] ?? 0) !== (right[index] ?? 0)) return (left[index] ?? 0) < (right[index] ?? 0);
  }
  return false;
}

/** 低版本握手失败时的升级提示：带实测版本、验收基线与脱敏失败详情，明说不会去掉受限参数。 */
export function ompUpgradeMessage(version: string, detail?: string) {
  const suffix = detail ? `（握手详情：${detail}）` : '';
  return `已找到 omp/${version}，但受限 ACP 握手失败${suffix}。受限参数在 omp/${ompValidatedAcpVersion} 验收，更低版本未验收；` +
    '请升级 OMP 后重新检测，不会去掉受限参数换取握手成功';
}

/** Pi 入口实际是 Oh My Pi 且没有配置手动路径时的提示：继续找官方 Pi，找不到如实报告。 */
export function ompForeignPiEntryMessage(version: string) {
  return `未找到官方 Pi：pi 入口是 Oh My Pi（omp/${version}），已跳过且未启动 Pi。` +
    '请安装官方 Pi，或改用「Oh My Pi (ACP)」引擎';
}

/** 已登录时建会话会返回 model 配置项；没有该项说明尚未登录或没有可选模型。 */
export function ompAuthenticationProblem(session: Record<string, unknown>): string | null {
  const options = Array.isArray(session.configOptions) ? session.configOptions : [];
  if (options.some(option => option && typeof option === 'object' && (option as { category?: unknown }).category === 'model')) {
    return null;
  }
  return '已连接，但 OMP 尚未登录或没有可选模型。请在终端运行 omp login 完成登录后重新检测';
}
