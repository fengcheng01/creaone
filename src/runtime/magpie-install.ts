import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface MagpieInstallProbeOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** 测试可覆盖系统应用目录，避免依赖运行测试机器是否安装 Magpie。 */
  systemApplicationDirs?: string[];
  systemBinaryDirs?: string[];
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isExecutableFile(path: string, windows: boolean): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    // POSIX 执行位只在实际使用 POSIX 文件系统的宿主上有意义。Windows 宿主会忽略 chmod，
    // 即使测试注入 darwin 平台，也不能要求扩展名为空的文件具备可执行位。
    if (!windows && process.platform !== 'win32') accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 不启动子进程，只检查官方常见安装位置和 PATH 中的 Magpie 应用或 CLI。
 * 这样未安装时不会留下进程启动开销，也不会误把 PATH 之外的应用当成不存在。
 */
export function detectMagpieInstallation(options: MagpieInstallProbeOptions = {}): boolean {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const windows = platform === 'win32';
  const pathEntries = (env.PATH ?? env.Path ?? "").split(windows ? ";" : ":").filter(Boolean);
  const fileNames = windows ? ["magpie.exe", "magpie.cmd", "magpie.bat"] : ["magpie"];
  for (const directory of pathEntries) {
    for (const name of fileNames) {
      if (isExecutableFile(join(directory, name), windows)) return true;
    }
  }

  if (platform === "darwin") {
    const applicationDirs = options.systemApplicationDirs ?? ["/Applications", join(home, "Applications")];
    const applications = applicationDirs.flatMap(directory => [
      join(directory, "magpie.app"),
      join(directory, "Magpie.app"),
    ]);
    if (applications.some(isDirectory)) return true;
    const binaryDirs = options.systemBinaryDirs ?? ["/opt/homebrew/bin", "/usr/local/bin", join(home, ".local", "bin")];
    if (binaryDirs.some(directory => isExecutableFile(join(directory, "magpie"), false))) return true;
  } else if (platform === "win32") {
    const candidates: string[] = [];
    if (env.LOCALAPPDATA) {
      for (const root of ["Programs/magpie", "Programs/Magpie", "magpie", "Magpie"]) {
        for (const name of ["magpie.exe", "Magpie.exe"]) {
          candidates.push(join(env.LOCALAPPDATA, root, name));
        }
      }
    }
    for (const base of [env.ProgramFiles, env.ProgramW6432, env["ProgramFiles(x86)"]]) {
      if (!base) continue;
      candidates.push(join(base, "Magpie", "magpie.exe"), join(base, "Magpie", "Magpie.exe"));
    }
    if (candidates.some(path => isExecutableFile(path, true))) return true;
  } else {
    const binaryDirs = options.systemBinaryDirs ?? [join(home, ".local", "bin"), "/usr/local/bin", "/usr/bin"];
    if (binaryDirs.some(directory => isExecutableFile(join(directory, "magpie"), false))) return true;
  }
  return false;
}
