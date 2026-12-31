import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, linkSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { needsAssistantV2Cutover, needsExecutionRunsSchemaRepair } from './schema.ts';

export interface DatabaseConnectionOptions {
  /** SQLite 内部忙等待毫秒数；专用写入 Worker 可设短超时并配合异步退避，避免长时阻塞。 */
  busyTimeoutMs?: number;
}

export interface BusyRetryOptions {
  /** 总等待上限（毫秒），默认 10 秒。 */
  maxWaitMs?: number;
  /** 首次退避毫秒数，默认 15ms。 */
  initialDelayMs?: number;
  /** 单次退避上限毫秒数，默认 200ms。 */
  maxDelayMs?: number;
  signal?: AbortSignal;
  /** 每次确认遇到写锁并准备异步退避时通知调用方，供可观测性与确定性测试等待。 */
  onBusy?: (event: { attempt: number; delayMs: number; error: unknown }) => void;
}

/** 识别 SQLite 写锁忙错误，便于在 Worker 线程内异步指数退避重试。 */
export function isSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: unknown; errcode?: unknown; message?: unknown };
  const code = typeof err.code === 'string' ? err.code : '';
  const errcode = typeof err.errcode === 'number' ? err.errcode : -1;
  const message = typeof err.message === 'string' ? err.message : '';
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' || errcode === 5 || errcode === 6 ||
    /database (?:table )?is locked|sqlite_busy|sqlite_locked/iu.test(message);
}

/** 异步指数退避重试 SQLite 忙错误（15 → 30 → 60 → 120 → 200ms），不占用主进程事件循环。 */
export async function runWithBusyRetry<T>(work: () => T | Promise<T>, options: BusyRetryOptions = {}): Promise<T> {
  const maxWaitMs = Math.max(0, options.maxWaitMs ?? 10_000);
  const initialDelayMs = Math.max(1, options.initialDelayMs ?? 15);
  const maxDelayMs = Math.max(initialDelayMs, options.maxDelayMs ?? 200);
  const deadline = Date.now() + maxWaitMs;
  let delayMs = initialDelayMs;
  let attempt = 0;
  for (;;) {
    options.signal?.throwIfAborted();
    try {
      return await work();
    } catch (error) {
      if (!isSqliteBusyError(error)) throw error;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw error;
      const waitMs = Math.min(delayMs, remaining);
      attempt++;
      options.onBusy?.({ attempt, delayMs: waitMs, error });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          options.signal?.removeEventListener('abort', onAbort);
          resolve();
        }, waitMs);
        timer.unref?.();
        const onAbort = () => {
          clearTimeout(timer);
          reject(options.signal?.reason);
        };
        options.signal?.addEventListener('abort', onAbort, { once: true });
      });
      delayMs = Math.min(maxDelayMs, delayMs * 2);
    }
  }
}

/** 切库前生成一致可读的完整私有本地备份（非脱敏，0600 权限）；验证失败立即中止切库，冲突绝不删除既有备份。 */
export function createPrivatePreCutoverBackup(
  db: DatabaseSync,
  home: string,
  options: { fileName?: string; now?: () => Date } = {},
): string {
  const backupDir = join(home, 'backups');
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const nowFn = options.now ?? (() => new Date());
  const pickBackupPath = () => {
    if (options.fileName) return join(backupDir, options.fileName);
    const stamp = nowFn().toISOString().replaceAll(/[:.]/g, '-');
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = join(backupDir, `pre-assistant-v2-${stamp}-${randomUUID().slice(0, 8)}.sqlite`);
      if (!existsSync(candidate)) return candidate;
    }
    return join(backupDir, `pre-assistant-v2-${stamp}-${randomUUID()}.sqlite`);
  };
  const backupPath = pickBackupPath();
  if (existsSync(backupPath)) {
    throw new Error(`无法创建并验证 V2.1 切库前完整私有备份（已中止切库）：目标备份文件已存在（${backupPath}），已保留原文件`);
  }
  const tmpPath = join(backupDir, `.pre-assistant-v2-${randomUUID()}.tmp.sqlite`);
  const escapedTmp = tmpPath.replaceAll("'", "''");
  let tmpCreated = false;
  try {
    db.exec(`VACUUM INTO '${escapedTmp}'`);
    tmpCreated = true;
    const verify = new DatabaseSync(tmpPath, { readOnly: true });
    try {
      const check = verify.prepare('PRAGMA quick_check').all() as Array<{ quick_check?: string }>;
      if (check.length !== 1 || check[0]?.quick_check !== 'ok') {
        throw new Error(`备份一致性校验未通过：${JSON.stringify(check)}`);
      }
    } finally {
      verify.close();
    }
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // Windows 等平台忽略 POSIX 权限位设置错误。
    }
    // 独占落位：若目标路径并发已存在则抛出 EEXIST，绝不覆盖或删除已有备份。
    linkSync(tmpPath, backupPath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`无法创建并验证 V2.1 切库前完整私有备份（已中止切库）：${detail}`, { cause: error });
  } finally {
    if (tmpCreated) {
      try { unlinkSync(tmpPath); } catch { /* 忽略临时文件清理错误 */ }
    }
  }
  return backupPath;
}

// 预览与后台索引仅需要 SQLite，完整工作台的数据模型由 Store 按需加载。
export class DatabaseConnection {
  readonly db: DatabaseSync;
  readonly incrementalReader: boolean;
  /** 本次启动若触发 V2.1 切库，记录完整私有本地备份文件路径。 */
  readonly preCutoverBackupPath?: string;

  constructor(home: string, migrate?: (db: DatabaseSync) => void, options: DatabaseConnectionOptions = {}) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    this.incrementalReader = !migrate && (process.platform === 'darwin' || process.platform === 'win32') && import.meta.url.endsWith('.js');
    this.db = new DatabaseSync(join(home, 'creaone.sqlite'), { allowExtension: this.incrementalReader });
    try {
      if (this.incrementalReader) {
        // 只在工作线程启动时加载随应用打包的只读函数，执行其他 SQL 之前立即禁用扩展加载。
        const extension = process.platform === 'win32' ? 'dll' : 'dylib';
        const reader = new URL('./artifact-reader.' + extension, import.meta.url);
        reader.pathname = reader.pathname.replace('/app.asar/', '/app.asar.unpacked/');
        this.db.loadExtension(fileURLToPath(reader));
        this.db.enableLoadExtension(false);
      }
      const busyTimeoutMs = Math.max(0, Math.trunc(options.busyTimeoutMs ?? 5000));
      if (!migrate) {
        this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=${busyTimeoutMs}; PRAGMA synchronous=NORMAL; PRAGMA journal_size_limit=8388608`);
      } else {
        if (needsAssistantV2Cutover(this.db) || needsExecutionRunsSchemaRepair(this.db)) {
          this.preCutoverBackupPath = createPrivatePreCutoverBackup(this.db, home);
        }
        try {
          migrate(this.db);
        } catch (error) {
          if (this.preCutoverBackupPath) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new Error(`数据库迁移失败，已保留完整私有备份于 ${this.preCutoverBackupPath}：${detail}`, { cause: error });
          }
          throw error;
        }
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  all<T>(sql: string, ...values: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...values) as T[];
  }

  get<T>(sql: string, ...values: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...values) as T | undefined;
  }

  run(sql: string, ...values: SQLInputValue[]) {
    return this.db.prepare(sql).run(...values);
  }

  transaction<T>(work: () => T): T {
    if (this.db.isTransaction) {
      const point = 'nested_' + randomUUID().replaceAll('-', '');
      this.db.exec('SAVEPOINT ' + point);
      try {
        const value = work();
        this.db.exec('RELEASE ' + point);
        return value;
      } catch (error) {
        this.db.exec('ROLLBACK TO ' + point);
        this.db.exec('RELEASE ' + point);
        throw error;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 只读查询使用延迟事务，固定首次读取时的快照；不获取写锁，也不影响 WAL 并发写入。 */
  readSnapshot<T>(work: () => T): T {
    if (this.db.isTransaction) return work();
    this.db.exec('BEGIN DEFERRED');
    try {
      const value = work();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* 已中止的事务不影响原始错误 */ }
      throw error;
    }
  }
}
