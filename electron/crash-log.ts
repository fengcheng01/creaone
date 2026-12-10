import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';

const maxCrashLogBytes = 5 * 1024 * 1024;

/**
 * 追加一行主进程诊断日志（JSON Lines）。当前日志超过大小阈值时先轮转为 main-crash.prev.log，
 * 仅保留上一份，避免持续异常时日志无限增长。
 */
export function appendCrashLog(directory: string, entry: object, maxBytes = maxCrashLogBytes) {
  try {
    mkdirSync(directory, { recursive: true });
    const file = join(directory, 'main-crash.log');
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      // 尚无日志文件。
    }
    if (size >= maxBytes) {
      try {
        renameSync(file, join(directory, 'main-crash.prev.log'));
      } catch {
        // 轮转失败（如文件被其它程序占用）时继续追加，保证事件不丢。
      }
    }
    appendFileSync(file, JSON.stringify(entry) + '\n');
  } catch {
    // 日志路径不可写时，仍让主进程继续处理事件。
  }
}
