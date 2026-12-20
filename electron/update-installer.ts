/**
 * 应用内更新的下载与安装。
 *
 * 下载沿用「更新清单取数」的思路走 Chromium 网络栈（自动遵循系统代理与证书），
 * 落到用户数据目录的 updates 子目录，并按清单里的 SHA-256 校验；校验通过只是「就绪」，
 * 真正替换由用户点击「重启并安装」触发，不做后台静默替换。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { access, chmod, lstat, mkdir, mkdtemp, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import type { ClientRequest } from 'electron';
import type {
  UpdateDownloadAsset, UpdateDownloadPhase, UpdateDownloadProgress, UpdateDownloadResult,
  UpdateInstallPhase, UpdateInstallProgress, UpdateInstallResult,
} from '../src/shared/contract.ts';
import { MAX_UPDATE_REDIRECTS, secureUpdateUrl } from '../src/shared/update-url.ts';
import { safeRedirectTarget } from './update-url.ts';

/** 安装包体积上限，避免异常响应写满磁盘。 */
const maxPackageBytes = 1024 * 1024 * 1024;

/** 进度回调的最小间隔，避免大文件下载时刷爆 IPC。 */
const progressIntervalMs = 200;

/** macOS 替换应用包并重新启动的脚本：新版本已由应用内解压到暂存目录，等旧进程退出后再换，失败时自动回滚保留原安装。 */
const macInstallScript = `#!/bin/sh
# 由 CreaOne 应用内更新写入：等待旧进程退出，用已暂存的新应用包替换安装目录后重新启动。
pid="$1"; staged="$2"; target="$3"; backup="$3.old"
waited=0
while kill -0 "$pid" 2>/dev/null; do
  waited=$((waited + 1))
  [ "$waited" -le 120 ] || exit 1
  sleep 0.5
done
[ -x "$staged/Contents/MacOS/CreaOne" ] || { rm -rf "$staged"; exit 1; }
rm -rf "$backup"
if [ -e "$target" ]; then
  mv "$target" "$backup" || { rm -rf "$staged"; exit 1; }
fi
if ! mv "$staged" "$target"; then
  rm -rf "$staged"
  [ -e "$backup" ] && mv "$backup" "$target" || true
  exit 1
fi
rm -rf "$backup"
open "$target"
`;

/** 执行一次系统命令并收集结果；不抛异常，调用方按退出码判断成败。 */
export type RunUpdateCommand = (file: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

function runUpdateCommand(file: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result: { code: number; stdout: string; stderr: string }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      finish({ code: -1, stdout, stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    child.stdout?.on('data', chunk => { stdout += String(chunk); });
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    child.once('error', error => {
      finish({ code: -1, stdout, stderr: stderr || (error instanceof Error ? error.message : String(error)) });
    });
    child.once('close', code => finish({ code: code ?? -1, stdout, stderr }));
  });
}

/** 递归统计目录内普通文件的字节数，用于估算 macOS 解压进度。 */
async function measureDirectoryBytes(root: string): Promise<number> {
  let total = 0;
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop()!;
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) pending.push(full);
      else if (entry.isFile()) total += await lstat(full).then(info => info.size, () => 0);
    }
  }
  return total;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** 只保留文件名本身：清单里的名字可能带路径分隔符或非法字符，绝不允许跳出下载目录。 */
export function safeUpdateFileName(raw: unknown): string {
  const base = String(raw ?? '').split(/[\\/]/u).pop() ?? '';
  const cleaned = base.replace(/[^\w.@+-]/gu, '_').replace(/^[.]+/u, '').slice(0, 128);
  return cleaned || 'CreaOne-update';
}

/** 计算文件 SHA-256（小写十六进制），用于核对清单里的校验值。 */
export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** 以脱离父进程的方式启动安装包，应用退出后安装器继续运行。 */
function spawnDetached(file: string, args: string[]) {
  const child = spawn(file, args, { detached: true, stdio: 'ignore' });
  // 启动失败（如被杀软拦截）时不要让它变成未捕获异常；此时应用退出，用户可手动打开安装包。
  child.on('error', () => {});
  child.unref();
}

export interface UpdateInstallerDeps {
  /** 创建一次 GET 请求；桌面宿主传入 net.request，保证走系统代理。 */
  request(url: string): ClientRequest;
  /** 安装包落盘目录（用户数据目录下的 updates）。 */
  directory: string;
  /** 触发应用退出，桌面宿主传入 app.quit。 */
  quit(): void;
  /** 测试可覆盖当前平台与安装器启动，避免在 CI 宿主上执行真实安装包。 */
  platform?: NodeJS.Platform;
  spawnInstaller?: (file: string, args: string[]) => void;
  /** 测试可覆盖 macOS 安装目录与系统命令，避免在 CI 宿主上替换真实应用包。 */
  macBundlePath?: string;
  runCommand?: RunUpdateCommand;
}

export interface UpdateInstaller {
  download(asset: UpdateDownloadAsset, onProgress: (progress: UpdateDownloadProgress) => void): Promise<UpdateDownloadResult>;
  cancel(): void;
  install(filePath: string, onProgress?: (progress: UpdateInstallProgress) => void): Promise<UpdateInstallResult>;
}

export function createUpdateInstaller(deps: UpdateInstallerDeps): UpdateInstaller {
  let active: { abort(): void } | null = null;
  const verifiedPackages = new Map<string, string>();
  const platform = deps.platform ?? process.platform;
  const launchInstaller = deps.spawnInstaller ?? ((file: string, args: string[]) => spawnDetached(file, args));
  const runCommand = deps.runCommand ?? runUpdateCommand;

  async function discard(path: string) {
    await rm(path, { force: true }).catch(() => {});
  }

  function download(asset: UpdateDownloadAsset, onProgress: (progress: UpdateDownloadProgress) => void) {
    if (active) return Promise.resolve<UpdateDownloadResult>({ ok: false, error: '已有更新正在下载' });
    if (!secureUpdateUrl(asset?.url)) {
      return Promise.resolve<UpdateDownloadResult>({ ok: false, error: '更新包下载地址必须使用 HTTPS' });
    }
    const expectedSha256 = typeof asset.sha256 === 'string' && /^[a-f0-9]{64}$/iu.test(asset.sha256)
      ? asset.sha256.toLowerCase() : '';
    if (!expectedSha256) {
      return Promise.resolve<UpdateDownloadResult>({ ok: false, error: '更新清单缺少合法的 SHA-256，无法下载安装包' });
    }
    const filePath = join(deps.directory, safeUpdateFileName(asset.fileName));
    const partPath = filePath + '.part';

    return new Promise<UpdateDownloadResult>(resolveResult => {
      let settled = false;
      let request: ClientRequest | null = null;
      let stream: ReturnType<typeof createWriteStream> | null = null;
      let hops = 0;
      let currentUrl = asset.url;
      let received = 0;
      let total: number | null = null;
      let lastEmit = 0;
      let cancelled = false;

      const finish = (result: UpdateDownloadResult) => {
        if (settled) return;
        settled = true;
        active = null;
        resolveResult(result);
      };
      const fail = (error: string) => {
        // 先落定再中止请求：中止会同步触发 error 事件，不能让它盖住真正的失败原因。
        if (settled) return;
        settled = true;
        active = null;
        try { request?.abort(); } catch { /* 请求已结束时忽略。 */ }
        stream?.destroy();
        void discard(partPath);
        resolveResult({ ok: false, error });
      };
      const emit = (phase: UpdateDownloadPhase, force = false) => {
        const now = Date.now();
        if (!force && now - lastEmit < progressIntervalMs) return;
        lastEmit = now;
        onProgress({ phase, received, total });
      };

      const complete = async () => {
        if (cancelled || settled) return fail('已取消下载');
        emit('verifying', true);
        try {
          await new Promise<void>((done, reject) => {
            stream!.once('error', reject);
            stream!.end(() => done());
          });
        } catch {
          return fail('无法写入更新包文件');
        }
        if (cancelled || settled) return fail('已取消下载');
        const digest = await sha256File(partPath).catch(() => null);
        if (cancelled || settled) return fail('已取消下载');
        if (!digest) return fail('无法校验更新包完整性');
        if (digest.toLowerCase() !== expectedSha256) {
          await discard(partPath);
          verifiedPackages.delete(resolve(filePath));
          return finish({ ok: false, error: '更新包校验失败，请重新下载' });
        }
        await rm(filePath, { force: true }).catch(() => {});
        if (await rename(partPath, filePath).then(() => true, () => false) === false) return fail('无法保存更新包文件');
        verifiedPackages.set(resolve(filePath), expectedSha256);
        emit('ready', true);
        finish({ ok: true, filePath });
      };

      // 进入异步 mkdir 前立即占位，避免并发下载同写一个 .part 文件或丢失取消操作。
      active = {
        abort: () => {
          cancelled = true;
          try { request?.abort(); } catch { /* 请求已结束。 */ }
          if (request === null) fail('已取消下载');
        },
      };

      const start = (url: string) => {
        if (cancelled || settled) return fail('已取消下载');
        let req: ClientRequest;
        try { req = deps.request(url); } catch { return fail('更新包下载请求失败'); }
        request = req;
        active = { abort: () => { cancelled = true; try { req.abort(); } catch { /* 请求已结束。 */ } } };
        req.on('redirect', (_status, _method, redirectUrl) => {
          hops += 1;
          const target = safeRedirectTarget(redirectUrl, currentUrl);
          if (!target) return fail('更新包下载重定向地址必须使用 HTTPS');
          if (hops > MAX_UPDATE_REDIRECTS) return fail('更新包下载重定向次数过多');
          currentUrl = target.href;
          req.followRedirect();
        });
        req.on('response', response => {
          if (response.statusCode < 200 || response.statusCode >= 300) {
            return fail(`更新包下载失败（HTTP ${response.statusCode}）`);
          }
          const rawLength = response.headers['content-length'];
          const length = Number(Array.isArray(rawLength) ? rawLength[0] : rawLength ?? 0);
          total = Number.isFinite(length) && length > 0 ? length : null;
          stream = createWriteStream(partPath);
          stream.once('error', () => fail('无法写入更新包文件'));
          emit('downloading', true);
          response.on('data', (chunk: Buffer) => {
            if (settled) return;
            received += chunk.length;
            if (received > maxPackageBytes) return fail('更新包体积超过上限');
            stream!.write(chunk);
            emit('downloading');
          });
          response.on('end', () => void complete());
          response.on('error', () => fail('更新包下载中断'));
        });
        req.on('error', () => fail(cancelled ? '已取消下载' : '更新包下载失败，请检查网络或系统代理'));
        req.setHeader('Accept', 'application/octet-stream');
        req.end();
      };

      void mkdir(deps.directory, { recursive: true })
        .then(() => start(asset.url), () => fail('无法创建更新下载目录'));
    });
  }

  /**
   * macOS 安装准备：在不退出应用的前提下挂载 DMG，把新版本解压到应用旁的暂存目录，
   * 持续回报解压进度。真正的替换留给退出后的替换脚本，切换几乎是瞬时的。
   */
  async function stageMacApp(
    dmg: string,
    staged: string,
    report: (received: number, total: number | null) => void,
  ): Promise<string | null> {
    const mount = await mkdtemp(join(tmpdir(), 'creaone-update-'));
    let attached = false;
    try {
      const attach = await runCommand('/usr/bin/hdiutil', [
        'attach', '-nobrowse', '-readonly', '-quiet', '-mountpoint', mount, dmg,
      ]);
      if (attach.code !== 0) return '无法挂载更新盘映像，请手动打开已下载的 DMG';
      attached = true;
      const sourceApp = join(mount, 'CreaOne.app');
      if (!(await access(sourceApp, constants.R_OK).then(() => true, () => false))) {
        return '更新包中未找到 CreaOne.app，请重新下载';
      }
      const total = await measureDirectoryBytes(sourceApp);
      await rm(staged, { recursive: true, force: true }).catch(() => {});
      let copying = true;
      const copy = runCommand('/usr/bin/ditto', [sourceApp, staged]);
      void copy.then(() => { copying = false; }, () => { copying = false; });
      while (copying) {
        await delay(300);
        if (!copying) break;
        const received = await measureDirectoryBytes(staged);
        report(total > 0 ? Math.min(received, total) : received, total > 0 ? total : null);
      }
      const copied = await copy;
      if (copied.code !== 0) return '无法解压更新包中的应用，请手动打开已下载的 DMG';
      const executable = join(staged, 'Contents', 'MacOS', 'CreaOne');
      if (!(await access(executable, constants.X_OK).then(() => true, () => false))) {
        return '更新包中的应用不完整，请重新下载';
      }
      report(total, total > 0 ? total : null);
      return null;
    } finally {
      if (attached) await runCommand('/usr/bin/hdiutil', ['detach', '-quiet', mount]);
      await rmdir(mount).catch(() => {});
    }
  }

  async function install(
    filePath: string,
    onProgress?: (progress: UpdateInstallProgress) => void,
  ): Promise<UpdateInstallResult> {
    const report = (phase: UpdateInstallPhase, received = 0, total: number | null = null) => {
      try { onProgress?.({ phase, received, total }); } catch { /* 进度订阅失败不影响安装。 */ }
    };
    const resolved = resolve(String(filePath ?? ''));
    if (!resolved.startsWith(resolve(deps.directory) + sep)) return { ok: false, error: '安装包路径无效' };
    const expectedSha256 = verifiedPackages.get(resolved);
    if (!expectedSha256) return { ok: false, error: '安装包未完成本次完整性校验，请重新下载' };
    const goal = await access(resolved, constants.R_OK).then(() => true, () => false);
    const info = await lstat(resolved).catch(() => null);
    if (!goal || !info?.isFile()) {
      verifiedPackages.delete(resolved);
      return { ok: false, error: '安装包不存在，请重新下载' };
    }
    report('preparing');
    const currentSha256 = await sha256File(resolved).catch(() => null);
    if (!currentSha256 || currentSha256.toLowerCase() !== expectedSha256) {
      verifiedPackages.delete(resolved);
      return { ok: false, error: '安装包在下载后发生变化，已阻止安装，请重新下载' };
    }

    const cleanupOldPackages = async (keepPath: string) => {
      try {
        const entries = await readdir(deps.directory);
        await Promise.all(entries.map(async name => {
          const full = resolve(deps.directory, name);
          if (full === keepPath || name === 'install-update.sh') return;
          if (/\.(?:part|dmg|exe)$/iu.test(name)) await rm(full, { force: true }).catch(() => {});
        }));
      } catch {
        // 清理旧包失败不影响本次更新安装。
      }
    };

    if (platform === 'win32') {
      // NSIS：不传 /S，安装器跳过选项页直接显示安装进度页；--updated 让安装器按「更新」处理。
      // 安装完成后的自动启动与退出由 build/installer.nsh 的 customInstall 处理。
      if (!/\.exe$/iu.test(resolved)) return { ok: false, error: '安装包格式与当前平台不符' };
      await cleanupOldPackages(resolved);
      launchInstaller(resolved, ['--updated']);
      report('restarting');
      deps.quit();
      return { ok: true };
    }

    if (platform === 'darwin') {
      const bundle = deps.macBundlePath ? resolve(deps.macBundlePath) : resolve(process.execPath, '../../..');
      if (!/\.dmg$/iu.test(resolved)) return { ok: false, error: '安装包格式与当前平台不符' };
      if (!bundle.endsWith('.app')) {
        return { ok: false, requiresManualInstall: true, error: '当前运行方式不支持自动安装，请手动打开已下载的 DMG' };
      }
      // 没有写入权限时提前失败，避免应用退出后安装包却装不上。
      if (!(await access(dirname(bundle), constants.W_OK).then(() => true, () => false))) {
        return { ok: false, requiresManualInstall: true, error: '没有安装目录的写入权限，请手动打开已下载的 DMG' };
      }
      const staged = bundle + '.new';
      let stagingError: string | null = null;
      try {
        stagingError = await stageMacApp(resolved, staged, (received, total) => report('staging', received, total));
      } catch (error) {
        stagingError = error instanceof Error ? error.message : '解压更新包失败，请重试';
      }
      if (stagingError) {
        await rm(staged, { recursive: true, force: true }).catch(() => {});
        return { ok: false, error: stagingError };
      }
      const script = join(deps.directory, 'install-update.sh');
      try {
        await writeFile(script, macInstallScript, 'utf8');
        await chmod(script, 0o755);
      } catch {
        await rm(staged, { recursive: true, force: true }).catch(() => {});
        return { ok: false, requiresManualInstall: true, error: '无法准备安装脚本，请手动打开已下载的 DMG' };
      }
      await cleanupOldPackages(resolved);
      launchInstaller('/bin/sh', [script, String(process.pid), staged, bundle]);
      report('restarting');
      deps.quit();
      return { ok: true };
    }

    return { ok: false, requiresManualInstall: true, error: '当前平台暂不支持应用内安装，请手动打开已下载的安装包' };
  }

  return { download, cancel: () => active?.abort(), install };
}
