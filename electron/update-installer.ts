/**
 * 应用内更新的下载与安装。
 *
 * 下载沿用「更新清单取数」的思路走 Chromium 网络栈（自动遵循系统代理与证书），
 * 落到用户数据目录的 updates 子目录，并按清单里的 SHA-256 校验；校验通过只是「就绪」，
 * 真正替换由用户点击「重启并安装」触发，不做后台静默替换。
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { access, chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import type { ClientRequest } from 'electron';
import type {
  MacUpdateRollbackReason, MacUpdateRollbackResult,
  UpdateDownloadAsset, UpdateDownloadPhase, UpdateDownloadProgress, UpdateDownloadResult,
  UpdateInstallPhase, UpdateInstallProgress, UpdateInstallResult,
} from '../src/shared/contract.ts';
import {
  compareMacOSVersions, evaluateMacOSCompatibility,
  MACOS_MINIMUM_SYSTEM_VERSION, parseMacOSVersion,
} from '../common/macos-compatibility.ts';
import { hostMacOSVersion } from '../src/runtime/macos-host-version.ts';
import { MAX_UPDATE_REDIRECTS, secureUpdateUrl } from '../src/shared/update-url.ts';
import { safeRedirectTarget } from './update-url.ts';

/** 安装包体积上限，避免异常响应写满磁盘。 */
const maxPackageBytes = 1024 * 1024 * 1024;

/** 进度回调的最小间隔，避免大文件下载时刷爆 IPC。 */
const progressIntervalMs = 200;
const downloadIdleTimeoutMs = 60_000;

/** Electron 的 IncomingMessage 运行时实现可暂停/恢复读取，但类型声明未暴露这些方法。 */
interface UpdateIncomingResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  pause(): void;
  resume(): void;
  on(event: 'data', listener: (chunk: Buffer) => void): void;
  on(event: 'end', listener: () => void): void;
  on(event: 'aborted' | 'error', listener: (error?: Error) => void): void;
  on(event: 'close', listener: () => void): void;
}

/** macOS 应用内更新的移交记录：新版本成功启动后据此通知替换脚本清理旧版备份。 */
const macUpdateHandoffFile = 'pending-mac-update.json';
/** macOS 更新自动回滚后留下的一次性结果：旧版启动后读取一次并删除。 */
const macUpdateResultFile = 'mac-update-result.json';
const macRollbackResultTemplates: Record<MacUpdateRollbackReason, string> = {
  install_failed: 'rollback-install-failed.json',
  launch_failed: 'rollback-launch-failed.json',
  ready_timeout: 'rollback-ready-timeout.json',
};

/**
 * macOS 替换应用包并重新启动的脚本：新版本已由应用内解压到暂存目录，等旧进程退出后再换。
 * 旧版本备份保留到新版本写出就绪标记后才清理；启动请求失败或超时未就绪时自动回滚旧版本。
 */
const macInstallScript = `#!/bin/sh
# 由 CreaOne 应用内更新写入：等待旧进程退出，用已暂存的新应用包替换安装目录后重新启动。
pid="$1"; staged="$2"; target="$3"; backup="$4"; session="$5"; record="$6"; checks="$7"; result="$8"; fallback_checks="$9"
case "$checks" in ''|*[!0-9]*) checks=120;; esac
case "$fallback_checks" in ''|*[!0-9]*) fallback_checks=20;; esac
trap 'rm -f "$0"' 0
waited=0
while kill -0 "$pid" 2>/dev/null; do
  waited=$((waited + 1))
  if [ "$waited" -gt 120 ]; then
    rm -f "$record"
    rm -rf "$session"
    exit 1
  fi
  sleep 0.5
done
[ -x "$staged/Contents/MacOS/CreaOne" ] || { rm -f "$record"; rm -rf "$session"; exit 1; }
restore_old() {
  # 新版本可能仍在运行（如停在启动失败弹窗）并持有单实例锁：先结束它，再换回旧版本。
  pkill -f "$target/Contents/MacOS/CreaOne" >/dev/null 2>&1 || true
  waited=0
  while pgrep -f "$target/Contents/MacOS/CreaOne" >/dev/null 2>&1; do
    waited=$((waited + 1))
    [ "$waited" -le 10 ] || break
    sleep 0.5
  done
  if [ -e "$target" ]; then
    mv "$target" "$session/failed.app" 2>/dev/null || rm -rf "$target"
  fi
  if [ -e "$backup" ] && ! mv "$backup" "$target"; then
    printf 'CreaOne 自动恢复失败。\\n原应用备份位于：%s\\n请把该备份移回：%s\\n' "$backup" "$target" > "$session/RECOVERY.txt"
    open "$session" >/dev/null 2>&1 || true
    return 1
  fi
  return 0
}
publish_result() {
  if [ -n "$result" ] && [ -f "$session/$1" ]; then
    cp "$session/$1" "$result" 2>/dev/null || rm -f "$result"
  fi
}
fallback_notice() {
  # 恢复后的旧版若不读取结果，脚本兜底提示一次并清理，避免每次启动重复提示。
  waited=0
  while [ -n "$result" ] && [ -f "$result" ] && [ "$waited" -lt "$fallback_checks" ]; do
    sleep 0.5
    waited=$((waited + 1))
  done
  if [ -n "$result" ] && [ -f "$result" ]; then
    # 与恢复后的旧版原子认领同一结果文件，只有抢到的一方负责提示。
    claimed="$result.fallback-claimed.$$"
    if mv "$result" "$claimed" 2>/dev/null; then
      if command -v osascript >/dev/null 2>&1; then
        osascript -e 'display notification "更新失败，已恢复旧版，请打开已下载的安装包重试。" with title "CreaOne 更新失败"' >/dev/null 2>&1 || true
      fi
      rm -f "$claimed"
    fi
  fi
}
if [ -e "$target" ]; then
  mv "$target" "$backup" || { rm -f "$record"; rm -rf "$session"; exit 1; }
fi
if ! mv "$staged" "$target"; then
  restore_old || exit 2
  publish_result rollback-install-failed.json
  rm -f "$record"
  rm -rf "$session"
  open "$target" >/dev/null 2>&1 || true
  fallback_notice
  exit 1
fi
if ! open "$target"; then
  restore_old || exit 2
  publish_result rollback-launch-failed.json
  rm -f "$record"
  rm -rf "$session"
  open "$target" >/dev/null 2>&1 || true
  fallback_notice
  exit 1
fi
waited=0
while [ ! -f "$session/ready" ]; do
  waited=$((waited + 1))
  if [ "$waited" -gt "$checks" ]; then
    restore_old || exit 2
    publish_result rollback-ready-timeout.json
    rm -f "$record"
    rm -rf "$session"
    open "$target" >/dev/null 2>&1 || true
    fallback_notice
    exit 1
  fi
  sleep 0.5
done
rm -f "$record"
rm -f "$result"
rm -rf "$session"
exit 0
`;

/**
 * 新版本成功加载工作台后写出就绪标记，替换脚本看到标记才清理旧版备份。
 * 记录与路径都需通过归属校验，避免异常记录让新版本触碰无关目录。
 */
export async function acknowledgeMacUpdateReady(updatesDirectory: string, bundlePath: string): Promise<boolean> {
  const recordPath = join(updatesDirectory, macUpdateHandoffFile);
  const raw = await readFile(recordPath, 'utf8').catch(() => null);
  if (!raw) return false;
  let record: unknown;
  try {
    record = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!record || typeof record !== 'object') return false;
  const { session, target } = record as { session?: unknown; target?: unknown };
  if (typeof session !== 'string' || typeof target !== 'string') return false;
  const resolvedTarget = resolve(target);
  if (resolvedTarget !== resolve(bundlePath)) return false;
  const sessionDirectory = resolve(session);
  if (dirname(sessionDirectory) !== dirname(resolvedTarget) ||
    !basename(sessionDirectory).startsWith('.creaone-update-')) return false;
  const exists = await lstat(sessionDirectory).then(info => info.isDirectory(), () => false);
  if (!exists) {
    await rm(recordPath, { force: true }).catch(() => {});
    return false;
  }
  return writeFile(join(sessionDirectory, 'ready'), new Date().toISOString(), 'utf8').then(() => true, () => false);
}

export interface MacUpdateRollbackRecord extends MacUpdateRollbackResult {
  /** 已下载安装包的 SHA-256，用于重启后手动安装入口重新核验。 */
  packageSha256?: string;
}

/**
 * 读取并消费 macOS 更新自动回滚结果。
 * 无论记录是否有效都会删除结果文件，确保失败提示只触发一次；只接受与本应用匹配且在更新目录内的安装包。
 */
export async function consumeMacUpdateRollbackResult(
  updatesDirectory: string,
  bundlePath: string,
): Promise<MacUpdateRollbackRecord | null> {
  const resultPath = join(updatesDirectory, macUpdateResultFile);
  const claimedPath = join(updatesDirectory, `.mac-update-result-${randomUUID()}.json`);
  try {
    await rename(resultPath, claimedPath);
  } catch {
    return null;
  }
  const raw = await readFile(claimedPath, 'utf8').catch(() => null);
  await rm(claimedPath, { force: true }).catch(() => {});
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  const reason = record.reason;
  if (record.status !== 'rolled_back'
    || (reason !== 'launch_failed' && reason !== 'ready_timeout' && reason !== 'install_failed')) return null;
  if (typeof record.target !== 'string' || resolve(record.target) !== resolve(bundlePath)) return null;
  const version = typeof record.version === 'string' ? record.version.trim().slice(0, 64) : '';
  const at = typeof record.at === 'string' && record.at.length <= 64 ? record.at : new Date().toISOString();
  const updatesRoot = resolve(updatesDirectory);
  const packagePath = typeof record.packagePath === 'string' && record.packagePath
    ? resolve(record.packagePath) : null;
  const allowedPackage = Boolean(packagePath && packagePath.startsWith(updatesRoot + sep));
  const packageSha256 = typeof record.packageSha256 === 'string' && /^[a-f0-9]{64}$/iu.test(record.packageSha256)
    ? record.packageSha256.toLowerCase() : undefined;
  const trustedPackagePath = allowedPackage && packageSha256 ? packagePath : null;
  return {
    status: 'rolled_back',
    reason: reason as MacUpdateRollbackReason,
    version,
    packagePath: trustedPackagePath,
    at,
    ...(trustedPackagePath ? { packageSha256 } : {}),
  };
}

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
export async function sha256File(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, signal ? { signal } : {})) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** 以脱离父进程的方式启动安装包，应用退出后安装器继续运行。 */
function spawnDetached(file: string, args: string[]): Promise<void> {
  return new Promise((resolveStart, rejectStart) => {
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true });
    } catch (error) {
      rejectStart(error);
      return;
    }
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolveStart();
    });
    child.once('error', error => {
      if (settled) return;
      settled = true;
      rejectStart(error);
    });
  });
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
  spawnInstaller?: (file: string, args: string[]) => void | Promise<void>;
  /** 测试可覆盖 macOS 安装目录与系统命令，避免在 CI 宿主上替换真实应用包。 */
  macBundlePath?: string;
  runCommand?: RunUpdateCommand;
  /** 连续无响应的下载超时；测试可缩短以覆盖自动失败路径。 */
  downloadIdleTimeoutMs?: number;
  /** macOS 新版本就绪等待次数（0.5 秒一次）；测试可缩短以覆盖回滚路径。 */
  macReadyChecks?: number;
  /** macOS 回滚后等待旧版读取结果文件的次数（0.5 秒一次），超时由脚本兜底提示。 */
  macRollbackFallbackChecks?: number;
  /** 可在测试中挂起文件替换，验证取消与提交的先后顺序。 */
  renamePackage?: typeof rename;
  /** 当前 macOS 系统版本；桌面宿主默认读取系统产品版本，测试可显式注入。 */
  systemVersion?: string;
}

export interface UpdateInstaller {
  download(asset: UpdateDownloadAsset, onProgress: (progress: UpdateDownloadProgress) => void): Promise<UpdateDownloadResult>;
  cancel(): Promise<void>;
  install(filePath: string, onProgress?: (progress: UpdateInstallProgress) => void, version?: string): Promise<UpdateInstallResult>;
  manualPackage(filePath: string, expectedSha256?: string): Promise<string | null>;
}

export function createUpdateInstaller(deps: UpdateInstallerDeps): UpdateInstaller {
  let activeDownload: { cancel(): Promise<void> } | null = null;
  let installActive = false;
  const verifiedPackages = new Map<string, string>();
  const platform = deps.platform ?? process.platform;
  const launchInstaller = deps.spawnInstaller ?? spawnDetached;
  const runCommand = deps.runCommand ?? runUpdateCommand;
  const movePackage = deps.renamePackage ?? rename;
  const idleTimeoutMs = deps.downloadIdleTimeoutMs ?? downloadIdleTimeoutMs;
  const macReadyChecks = Math.max(1, Math.floor(deps.macReadyChecks ?? 120));
  const macRollbackFallbackChecks = Math.max(1, Math.floor(deps.macRollbackFallbackChecks ?? 20));

  async function discard(path: string) {
    await rm(path, { force: true }).catch(() => {});
  }

  async function discardTree(path: string) {
    await rm(path, { recursive: true, force: true }).catch(() => {});
  }

  function download(asset: UpdateDownloadAsset, onProgress: (progress: UpdateDownloadProgress) => void) {
    if (activeDownload || installActive) {
      return Promise.resolve<UpdateDownloadResult>({ ok: false, error: '已有更新正在下载或安装' });
    }
    if (!secureUpdateUrl(asset?.url)) {
      return Promise.resolve<UpdateDownloadResult>({ ok: false, error: '更新包下载地址必须使用 HTTPS' });
    }
    const expectedSha256 = typeof asset.sha256 === 'string' && /^[a-f0-9]{64}$/iu.test(asset.sha256)
      ? asset.sha256.toLowerCase() : '';
    if (!expectedSha256) {
      return Promise.resolve<UpdateDownloadResult>({ ok: false, error: '更新清单缺少合法的 SHA-256，无法下载安装包' });
    }
    const filePath = join(deps.directory, safeUpdateFileName(asset.fileName));
    const partPath = join(deps.directory, `.creaone-download-${randomUUID()}.part`);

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
      let committing = false;
      let streamFinished = false;
      let responseEnded = false;
      let idleTimer: NodeJS.Timeout | undefined;
      let verificationAbort: AbortController | null = null;
      let finalizing: Promise<void> | null = null;
      let settling = false;
      let markDone!: () => void;
      const done = new Promise<void>(resolve => { markDone = resolve; });

      const clearIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = undefined;
      };
      const armIdleTimer = () => {
        if (idleTimeoutMs <= 0 || finalizing) return;
        clearIdleTimer();
        idleTimer = setTimeout(() => {
          void fail('更新包下载长时间没有响应，请检查网络后重试');
        }, idleTimeoutMs);
        idleTimer.unref();
      };
      const settle = (result: UpdateDownloadResult, cleanup?: () => Promise<void>) => {
        // abort 可能同步触发 error/abort 事件并再次进入这里，必须先占位再触发清理。
        if (settling) return finalizing ?? done;
        settling = true;
        settled = true;
        clearIdleTimer();
        verificationAbort?.abort();
        try { request?.abort(); } catch { /* 请求已结束时忽略。 */ }
        if (!streamFinished) stream?.destroy();
        finalizing = (async () => {
          try {
            await cleanup?.();
          } finally {
            if (activeDownload === task) activeDownload = null;
            resolveResult(result);
            markDone();
          }
        })();
        return finalizing;
      };
      // 文件替换阶段只有提交协程能结算，迟到的网络事件不能与它并行清理文件。
      const fail = (error: string) => committing ? done : settle({ ok: false, error }, () => discard(partPath));
      const emit = (phase: UpdateDownloadPhase, force = false) => {
        if (settled) return;
        const now = Date.now();
        if (!force && now - lastEmit < progressIntervalMs) return;
        lastEmit = now;
        try { onProgress({ phase, received, total }); } catch { /* 进度订阅失败不影响下载。 */ }
      };

      const complete = async () => {
        if (settled || cancelled) return void fail('已取消下载');
        emit('verifying', true);
        try {
          await new Promise<void>((done, reject) => {
            stream!.once('error', reject);
            stream!.end(() => done());
          });
          streamFinished = true;
        } catch {
          return void fail('无法写入更新包文件');
        }
        if (settled || cancelled) return void fail('已取消下载');
        verificationAbort = new AbortController();
        const digest = await sha256File(partPath, verificationAbort.signal).catch(() => null);
        if (settled || cancelled) return void fail('已取消下载');
        if (!digest) return void fail('无法校验更新包完整性');
        if (digest.toLowerCase() !== expectedSha256) {
          return void settle({ ok: false, error: '更新包校验失败，请重新下载' }, () => discard(partPath));
        }
        committing = true;
        clearIdleTimer();
        const backup = join(deps.directory, `.creaone-previous-${randomUUID()}.tmp`);
        let backedUp = false;
        let published = false;
        try {
          // 备份与最终路径在同一目录。只替换普通文件，不移动同名目录或链接。
          const previous = await lstat(filePath).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
            return null;
          });
          if (previous && !cancelled) {
            if (!previous.isFile()) throw new Error('更新包路径已被占用');
            await movePackage(filePath, backup);
            backedUp = true;
          }
          if (!cancelled) {
            await movePackage(partPath, filePath);
            published = true;
          }
        } catch {
          // 在下方与取消共用回滚路径。
        }
        if (cancelled || !published) {
          let error = cancelled ? '已取消下载' : '无法保存更新包文件';
          if (backedUp) {
            try {
              await movePackage(backup, filePath);
            } catch {
              // 无法还原时保留备份，不允许按旧校验结果使用最终路径。
              verifiedPackages.delete(resolve(filePath));
              error = '无法还原原安装包，已保留备份，请重新下载';
            }
          } else if (published) {
            await discard(filePath);
          }
          return void settle({ ok: false, error }, () => discard(partPath));
        }
        // 此处起新包已提交。先锁定成功结果，再异步清理上一份备份。
        verifiedPackages.set(resolve(filePath), expectedSha256);
        emit('ready', true);
        void settle({ ok: true, filePath }, backedUp ? () => discard(backup) : undefined);
      };

      const cancelTask = () => {
        if (settled) return done;
        cancelled = true;
        if (committing) return done;
        return fail('已取消下载');
      };
      const task = { cancel: cancelTask };
      // 进入异步 mkdir 前立即占位，避免并发下载或安装。
      activeDownload = task;

      const start = (url: string) => {
        if (cancelled || settled) return void fail('已取消下载');
        let req: ClientRequest;
        try { req = deps.request(url); } catch { return void fail('更新包下载请求失败'); }
        request = req;
        armIdleTimer();
        req.on('redirect', (_status, _method, redirectUrl) => {
          if (settled) return;
          armIdleTimer();
          hops += 1;
          const target = safeRedirectTarget(redirectUrl, currentUrl);
          if (!target) return fail('更新包下载重定向地址必须使用 HTTPS');
          if (hops > MAX_UPDATE_REDIRECTS) return fail('更新包下载重定向次数过多');
          currentUrl = target.href;
          req.followRedirect();
        });
        req.on('response', response => {
          const incoming = response as unknown as UpdateIncomingResponse;
          if (settled || cancelled) {
            // 任务已取消或结束后才到的响应：直接丢弃并释放连接，不能再打开写入流创建临时文件。
            incoming.on('error', () => {});
            incoming.resume();
            return;
          }
          armIdleTimer();
          if (incoming.statusCode < 200 || incoming.statusCode >= 300) {
            return fail(`更新包下载失败（HTTP ${incoming.statusCode}）`);
          }
          const rawLength = incoming.headers['content-length'];
          const length = Number(Array.isArray(rawLength) ? rawLength[0] : rawLength ?? 0);
          total = Number.isFinite(length) && length > 0 ? length : null;
          if (total !== null && total > maxPackageBytes) return fail('更新包体积超过上限');
          stream = createWriteStream(partPath);
          stream.once('error', () => fail('无法写入更新包文件'));
          stream.on('drain', () => {
            if (settled) return;
            armIdleTimer();
            incoming.resume();
          });
          emit('downloading', true);
          incoming.on('data', rawChunk => {
            if (settled) return;
            armIdleTimer();
            const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
            received += chunk.length;
            if (received > maxPackageBytes) return fail('更新包体积超过上限');
            if (!stream!.write(chunk)) incoming.pause();
            emit('downloading');
          });
          incoming.on('end', () => {
            responseEnded = true;
            if (total !== null && received < total) return fail('更新包下载不完整，请重试');
            void complete();
          });
          incoming.on('aborted', () => fail(cancelled ? '已取消下载' : '更新包下载中断'));
          incoming.on('error', () => fail(cancelled ? '已取消下载' : '更新包下载中断'));
          incoming.on('close', () => {
            if (!responseEnded && !settled) fail(cancelled ? '已取消下载' : '更新包下载中断');
          });
        });
        req.on('abort', () => {
          if (!settled) fail(cancelled ? '已取消下载' : '更新包下载已中止');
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
  ): Promise<UpdateInstallResult | null> {
    const mount = await mkdtemp(join(tmpdir(), 'creaone-update-'));
    let attached = false;
    try {
      const attach = await runCommand('/usr/bin/hdiutil', [
        'attach', '-nobrowse', '-readonly', '-quiet', '-mountpoint', mount, dmg,
      ]);
      if (attach.code !== 0) return { ok: false, requiresManualInstall: true, error: '无法挂载更新盘映像，请手动打开已下载的 DMG' };
      attached = true;
      const sourceApp = join(mount, 'CreaOne.app');
      if (!(await access(sourceApp, constants.R_OK).then(() => true, () => false))) {
        return { ok: false, downloadRequired: true, error: '更新包中未找到 CreaOne.app，请重新下载' };
      }
      const total = await measureDirectoryBytes(sourceApp);
      await rm(staged, { recursive: true, force: true }).catch(() => {});
      let copying = true;
      const copy = runCommand('/usr/bin/ditto', [sourceApp, staged]);
      void copy.then(() => { copying = false; }, () => { copying = false; });
      let scanDelay = 150;
      while (copying) {
        const finished = await Promise.race([
          copy.then(() => true, () => true),
          delay(scanDelay).then(() => false),
        ]);
        if (finished) break;
        const scanStarted = Date.now();
        const received = await measureDirectoryBytes(staged);
        scanDelay = Math.max(200, Math.min(2_000, (Date.now() - scanStarted) * 4));
        if (!copying) break;
        report(total > 0 ? Math.min(received, total) : received, total > 0 ? total : null);
      }
      const copied = await copy;
      if (copied.code !== 0) return { ok: false, requiresManualInstall: true, error: '无法解压更新包中的应用，请手动打开已下载的 DMG' };
      const executable = join(staged, 'Contents', 'MacOS', 'CreaOne');
      if (!(await access(executable, constants.X_OK).then(() => true, () => false))) {
        return { ok: false, downloadRequired: true, error: '更新包中的应用不完整，请重新下载' };
      }
      const minimum = await runCommand('/usr/bin/plutil', [
        '-extract', 'LSMinimumSystemVersion', 'raw', '-o', '-', join(staged, 'Contents', 'Info.plist'),
      ]);
      const packageMinimum = minimum.code === 0 ? parseMacOSVersion(minimum.stdout.trim()) : null;
      const supportedMinimum = parseMacOSVersion(MACOS_MINIMUM_SYSTEM_VERSION);
      if (!packageMinimum || !supportedMinimum ||
        compareMacOSVersions(packageMinimum, supportedMinimum) < 0) {
        return {
          ok: false,
          downloadRequired: true,
          error: `更新包的 macOS 最低版本信息无效或低于 CreaOne ${MACOS_MINIMUM_SYSTEM_VERSION} 支持基线，已保留当前版本和数据`,
        };
      }
      const packageMinimumText = minimum.stdout.trim();
      const compatibility = evaluateMacOSCompatibility(
        deps.systemVersion ?? hostMacOSVersion(),
        packageMinimumText,
      );
      if (!compatibility.supported) {
        return {
          ok: false,
          error: `${compatibility.reason} 已保留当前应用与数据，未退出或替换。`,
        };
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
    version?: string,
  ): Promise<UpdateInstallResult> {
    if (installActive || activeDownload) {
      return { ok: false, error: '已有更新正在下载或安装' };
    }
    installActive = true;
    try {
      return await installPackage(filePath, onProgress, version);
    } finally {
      installActive = false;
    }
  }

  async function installPackage(
    filePath: string,
    onProgress?: (progress: UpdateInstallProgress) => void,
    rawVersion?: string,
  ): Promise<UpdateInstallResult> {
    const report = (phase: UpdateInstallPhase, received = 0, total: number | null = null) => {
      try { onProgress?.({ phase, received, total }); } catch { /* 进度订阅失败不影响安装。 */ }
    };
    const safeVersion = typeof rawVersion === 'string' ? rawVersion.trim().slice(0, 64) : '';
    const resolved = resolve(String(filePath ?? ''));
    if (!resolved.startsWith(resolve(deps.directory) + sep)) return { ok: false, error: '安装包路径无效' };
    const expectedSha256 = verifiedPackages.get(resolved);
    if (!expectedSha256) {
      return { ok: false, downloadRequired: true, error: '安装包未完成本次完整性校验，请重新下载' };
    }
    const goal = await access(resolved, constants.R_OK).then(() => true, () => false);
    const info = await lstat(resolved).catch(() => null);
    if (!goal || !info?.isFile()) {
      verifiedPackages.delete(resolved);
      return { ok: false, downloadRequired: true, error: '安装包不存在，请重新下载' };
    }
    report('preparing');
    const currentSha256 = await sha256File(resolved).catch(() => null);
    if (!currentSha256 || currentSha256.toLowerCase() !== expectedSha256) {
      verifiedPackages.delete(resolved);
      return { ok: false, downloadRequired: true, error: '安装包在下载后发生变化，已阻止安装，请重新下载' };
    }

    const cleanupOldPackages = async (keepPath: string) => {
      try {
        const entries = await readdir(deps.directory);
        await Promise.all(entries.map(async name => {
          const full = resolve(deps.directory, name);
          if (full === keepPath) return;
          if (/\.(?:part|dmg|exe)$/iu.test(name) || /^\.creaone-install-.*\.sh$/u.test(name) ||
            /^\.creaone-previous-.*\.tmp$/u.test(name)) {
            await rm(full, { force: true }).catch(() => {});
          }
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
      try {
        await launchInstaller(resolved, ['--updated']);
      } catch {
        return { ok: false, requiresManualInstall: true, error: '无法启动更新安装器，请重试或手动运行安装包' };
      }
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
      let sessionDirectory: string;
      try {
        sessionDirectory = await mkdtemp(join(dirname(bundle), '.creaone-update-'));
      } catch {
        return { ok: false, requiresManualInstall: true, error: '无法创建更新暂存目录，请手动打开已下载的 DMG' };
      }
      const staged = join(sessionDirectory, basename(bundle));
      const backup = join(sessionDirectory, `${basename(bundle)}.backup`);
      let stagingError: UpdateInstallResult | null = null;
      try {
        stagingError = await stageMacApp(resolved, staged, (received, total) => report('staging', received, total));
      } catch (error) {
        stagingError = { ok: false, error: error instanceof Error ? error.message : '解压更新包失败，请重试' };
      }
      if (stagingError) {
        await discardTree(sessionDirectory);
        if (stagingError.downloadRequired) verifiedPackages.delete(resolved);
        return stagingError;
      }
      await cleanupOldPackages(resolved);
      const script = join(deps.directory, `.creaone-install-${randomUUID()}.sh`);
      const handoffRecord = join(deps.directory, macUpdateHandoffFile);
      const resultFile = join(deps.directory, macUpdateResultFile);
      const rollbackBase = {
        status: 'rolled_back',
        target: bundle,
        version: safeVersion,
        packagePath: resolved,
        packageSha256: expectedSha256,
        at: new Date().toISOString(),
      };
      try {
        await writeFile(script, macInstallScript, 'utf8');
        await chmod(script, 0o755);
        await writeFile(handoffRecord, JSON.stringify({ session: sessionDirectory, target: bundle }), 'utf8');
        await discard(resultFile);
        for (const reason of Object.keys(macRollbackResultTemplates) as MacUpdateRollbackReason[]) {
          await writeFile(
            join(sessionDirectory, macRollbackResultTemplates[reason]),
            JSON.stringify({ ...rollbackBase, reason }),
            'utf8',
          );
        }
      } catch {
        await discardTree(sessionDirectory);
        await discard(script);
        await discard(handoffRecord);
        return { ok: false, requiresManualInstall: true, error: '无法准备安装脚本，请手动打开已下载的 DMG' };
      }
      try {
        await launchInstaller('/bin/sh',
          [
            script, String(process.pid), staged, bundle, backup, sessionDirectory, handoffRecord,
            String(macReadyChecks), resultFile, String(macRollbackFallbackChecks),
          ]);
      } catch {
        await discardTree(sessionDirectory);
        await discard(script);
        await discard(handoffRecord);
        return { ok: false, requiresManualInstall: true, error: '无法启动更新安装器，请重试或手动打开已下载的 DMG' };
      }
      report('restarting');
      deps.quit();
      return { ok: true };
    }

    return { ok: false, requiresManualInstall: true, error: '当前平台暂不支持应用内安装，请手动打开已下载的安装包' };
  }

  async function manualPackage(filePath: string, rawExpectedSha256?: string): Promise<string | null> {
    const resolved = resolve(String(filePath ?? ''));
    const fallbackSha256 = typeof rawExpectedSha256 === 'string' && /^[a-f0-9]{64}$/iu.test(rawExpectedSha256)
      ? rawExpectedSha256.toLowerCase() : undefined;
    const expectedSha256 = verifiedPackages.get(resolved) ?? fallbackSha256;
    if (!resolved.startsWith(resolve(deps.directory) + sep) || !expectedSha256) return null;
    const info = await lstat(resolved).catch(() => null);
    if (!info?.isFile()) {
      verifiedPackages.delete(resolved);
      return null;
    }
    // 打开前重新核对摘要：下载后文件被替换或篡改时不能把失效安装包交给系统打开。
    const currentSha256 = await sha256File(resolved).catch(() => null);
    if (!currentSha256 || currentSha256.toLowerCase() !== expectedSha256) {
      verifiedPackages.delete(resolved);
      return null;
    }
    return resolved;
  }

  return {
    download,
    cancel: () => activeDownload?.cancel() ?? Promise.resolve(),
    install,
    manualPackage,
  };
}
