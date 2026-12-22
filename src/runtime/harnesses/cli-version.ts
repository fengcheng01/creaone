import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { agentCliEnvironmentAsync, resolveCliExecutableAsync, runProcess, withFsTimeout } from '../../platform/process.ts';

export function cliVersion(output?: string | null) {
  return /(?:^|[\s(=:])v?(\d+\.\d+\.\d+(?:-[\da-z-]+(?:\.[\da-z-]+)*)?(?:\+[\da-z.-]+)?)(?=$|[\s),])/iu
    .exec(output ?? '')?.[1] ?? null;
}

// 和 ACP 桥接的查找顺序一致。桌面版携带的 CLI 有独立版本号。
export async function zcodeVersion(env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const bundled = process.platform === 'darwin'
    ? ['/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs', join(homedir(), 'Applications/ZCode.app/Contents/Resources/glm/zcode.cjs')]
    : process.platform === 'win32'
      ? [join(env.LOCALAPPDATA ?? join(homedir(), 'AppData/Local'), 'Programs/ZCode/resources/glm/zcode.cjs')]
      : ['/opt/ZCode/resources/glm/zcode.cjs', '/opt/zcode/resources/glm/zcode.cjs'];
  let path = env.ZCODE_BIN || await resolveCliExecutableAsync('zcode', '', env);
  if (!path) {
    for (const file of bundled) {
      try {
        await withFsTimeout(access(file, constants.F_OK), 1500);
        path = file;
        break;
      } catch {
        // 未找到当前候选路径，继续尝试下一个安装位置。
      }
    }
  }
  if (!path) return null;
  const script = /\.[cm]?js$/iu.test(path);
  const executable = await resolveCliExecutableAsync(script ? 'node' : path, '', env);
  if (!executable) return null;
  try {
    const cliEnv = await agentCliEnvironmentAsync(env);
    const result = await runProcess(executable, script ? [path, '--version'] : ['--version'], homedir(), signal, 5000, cliEnv);
    return result.exitCode === 0 ? cliVersion(result.stdout + '\n' + result.stderr) : null;
  } catch {
    signal.throwIfAborted();
    return null;
  }
}
