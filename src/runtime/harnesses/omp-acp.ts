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
  const value = (flag: string) => {
    const index = args.indexOf(flag);
    const inline = args.find(arg => arg.startsWith(`${flag}=`));
    return inline ? inline.slice(flag.length + 1) : index >= 0 ? args[index + 1] : undefined;
  };
  if (value('--mode') !== 'acp' && !args.includes('acp')) return undefined;
  if (args.includes('--auto-approve') || value('--approval-mode') !== 'always-ask' ||
      value('--config') !== undefined || value('--profile') !== undefined) return 'bypasses_approval';
  const tools = value('--tools')?.split(',').map(name => name.trim()).filter(Boolean) ?? [];
  return tools.length > 0 && tools.every(name => gatedTools.has(name)) ? 'gated' : 'bypasses_approval';
}

/** 已登录时建会话会返回 model 配置项；没有该项说明尚未登录或没有可选模型。 */
export function ompAuthenticationProblem(session: Record<string, unknown>): string | null {
  const options = Array.isArray(session.configOptions) ? session.configOptions : [];
  if (options.some(option => option && typeof option === 'object' && (option as { category?: unknown }).category === 'model')) {
    return null;
  }
  return '已连接，但 OMP 尚未登录或没有可选模型。请在终端运行 omp login 完成登录后重新检测';
}
