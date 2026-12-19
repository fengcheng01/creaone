import { extname, isAbsolute } from 'node:path';
import { TASK_HISTORY_EXPORT_MAX_BYTES, taskHistoryCsvHeader } from '../common/task-history.ts';
import { dataHome, resolveHostPath } from '../src/platform/paths.ts';
import { ApiError } from '../src/shared/errors.ts';
import { replaceFile } from '../src/storage/file-state.ts';

export async function saveTaskHistoryCsv(name: unknown, csv: unknown,
  choose: (filename: string) => Promise<{ canceled: boolean; filePath?: string }>) {
  if (typeof name !== 'string' || !/^creaone-task-history-(24h|7d|30d)-\d{12}\.csv$/u.test(name) ||
      typeof csv !== 'string' || !csv.startsWith(taskHistoryCsvHeader()) ||
      Buffer.byteLength(csv) > TASK_HISTORY_EXPORT_MAX_BYTES) {
    return { saved: false, message: '历史任务 CSV 格式无效或超出大小限制' };
  }
  try {
    const { canceled, filePath } = await choose(name);
    if (canceled || !filePath) return { saved: false };
    if (!isAbsolute(filePath) || extname(filePath).toLowerCase() !== '.csv' ||
        filePath.split(/[\\/]/u).some(part => /^\.git$/iu.test(part))) {
      return { saved: false, message: '请选择普通 CSV 文件路径' };
    }
    const checked = () => resolveHostPath(null, filePath, {
      protectedHome: dataHome(), allowMissing: true, allowOutside: true, rejectLinks: true,
    }).target;
    const target = checked();
    replaceFile(target, { bytes: Buffer.from(csv), mode: 0o600 }, () => {
      if (checked() !== target) throw new ApiError(40901, '目标目录已变化');
    });
    return { saved: true, filePath };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    const message = code === 'ENOSPC' ? '磁盘空间不足' : '无法保存 CSV，请检查目标目录和写入权限';
    return { saved: false, message: error instanceof ApiError ? error.message : message };
  }
}
