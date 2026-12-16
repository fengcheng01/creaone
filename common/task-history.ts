import type {
  SessionActivity,
  TaskHistoryIssue,
  TaskHistoryRange,
  TaskHistoryRecord,
  TaskHistoryStatus,
  TaskHistorySummary,
  TaskHistoryTrendPoint
} from '../src/shared/contract.ts';
export type { TaskHistoryTrendPoint };

export const taskHistoryRanges: ReadonlyArray<{ id: TaskHistoryRange; label: string }> = [
  { id: '24h', label: '近 24 小时' },
  { id: '7d', label: '近 7 天' },
  { id: '30d', label: '近 30 天' }
];

export const TASK_HISTORY_PAGE_SIZE = 200;
export const TASK_HISTORY_QUERY_MAX = 80;
export const TASK_HISTORY_EXPORT_MAX_RECORDS = 20_000;
export const TASK_HISTORY_EXPORT_MAX_BYTES = 32 * 1024 * 1024;

export const taskHistoryStatusLabels: Record<TaskHistoryStatus, string> = {
  completed: "已完成",
  failed: "失败",
  interrupted: "已中断",
  cancelled: "已取消"
};

export const taskIssueLabels: Record<NonNullable<SessionActivity["issue"]>, string> = {
  interrupted: "运行中断", writes: "写入待核对", steps: "达到步数上限", access: "权限或认证",
  timeout: "请求超时", network: "网络连接", quota: "额度或限流", context: "上下文限制",
  workflow: "编排异常", execution: "执行异常"
};
export const taskHistoryIssues = Object.keys(taskIssueLabels) as TaskHistoryIssue[];

const hour = 60 * 60 * 1000;
export const taskHistoryRangeMs: Record<TaskHistoryRange, number> = {
  '24h': 24 * hour,
  '7d': 7 * 24 * hour,
  '30d': 30 * 24 * hour
};

export function isTaskHistoryRange(value: unknown): value is TaskHistoryRange {
  return value === '24h' || value === '7d' || value === '30d';
}

export function isTaskHistoryStatus(value: unknown): value is TaskHistoryStatus {
  return value === 'completed' || value === 'failed' || value === 'interrupted' || value === 'cancelled';
}

export function isTaskHistoryIssue(value: unknown): value is TaskHistoryIssue {
  return typeof value === 'string' && Object.hasOwn(taskIssueLabels, value);
}

/** 搜索词在前后端共用同一套全角归一化、空白折叠和长度边界。 */
export function normalizeTaskHistoryQuery(value: string | null | undefined): string {
  return (value ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ').slice(0, TASK_HISTORY_QUERY_MAX);
}

export function taskHistorySearchTerms(query: string): string[] {
  const normalized = normalizeTaskHistoryQuery(query).toLowerCase();
  return normalized ? normalized.split(' ') : [];
}

function csvCell(value: string | number | undefined) {
  let text = value === undefined ? '' : String(value);
  if (text.length > 4_096) text = text.slice(0, 4_095) + '…';
  if (/^(?:\s*[=+\-@]|[\t\r])/u.test(text)) text = "'" + text;
  return `"${text.replace(/"/gu, '""')}"`;
}

const taskHistoryCsvColumns = [
  '结束时间', '状态', '异常分类', '工作区', '会话', '任务来源', '编排轮次',
  '需求摘要', '耗时（毫秒）', '模型调用', '输入 Token', '输出 Token', 'Token 合计', '用量完整'
];

/** 生成带 UTF-8 BOM 和公式注入保护的 CSV 表头。 */
export function taskHistoryCsvHeader(): string {
  return '\uFEFF' + taskHistoryCsvColumns.map(csvCell).join(',') + '\r\n';
}

/** 将一条历史任务编码为 CSV 行，不包含表头。 */
export function taskHistoryCsvRow(record: TaskHistoryRecord): string {
  const usage = record.usage;
  return [
    record.updatedAt,
    taskHistoryStatusLabels[record.status],
    record.issue ? taskIssueLabels[record.issue] : '',
    record.workspaceName,
    record.sessionTitle,
    record.workflowId ? '编排' : '对话',
    record.round,
    record.promptExcerpt,
    usage?.elapsedMs,
    usage?.calls,
    usage?.inputTokens,
    usage?.outputTokens,
    usage ? usage.inputTokens + usage.outputTokens : undefined,
    usage ? usage.partialCalls ? '部分' : '完整' : ''
  ].map(csvCell).join(',') + '\r\n';
}

/** 将历史任务生成完整 CSV，供浏览器下载和本地导出共用。 */
export function taskHistoryCsv(records: readonly TaskHistoryRecord[]): string {
  return taskHistoryCsvHeader() + records.map(taskHistoryCsvRow).join('');
}

export interface TaskHistoryCursor {
  range: TaskHistoryRange;
  at: number;
  updatedAt: string;
  id: string;
  query: string;
  status: TaskHistoryStatus | 'all';
  issue: TaskHistoryIssue | 'all';
}

export function encodeTaskHistoryCursor(cursor: TaskHistoryCursor): string {
  return JSON.stringify(cursor);
}

/** 解析历史分页游标，拒绝字段错误或无效时间。调用方再核对范围。 */
export function parseTaskHistoryCursor(raw: string): TaskHistoryCursor | null {
  if (!raw || raw.length > 1024) return null;
  try {
    const value = JSON.parse(raw) as Partial<TaskHistoryCursor>;
    if (!value || !isTaskHistoryRange(value.range)
      || typeof value.at !== 'number' || !Number.isSafeInteger(value.at)
      || !Number.isFinite(new Date(value.at).getTime())
      || typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt))
      || typeof value.id !== 'string' || !value.id || value.id.length > 512
      || (value.query !== undefined && (typeof value.query !== 'string' || value.query.length > TASK_HISTORY_QUERY_MAX))
      || (value.status !== undefined && value.status !== 'all' && !isTaskHistoryStatus(value.status))
      || (value.issue !== undefined && value.issue !== 'all' && !isTaskHistoryIssue(value.issue))) return null;
    return {
      range: value.range,
      at: value.at,
      updatedAt: new Date(Date.parse(value.updatedAt)).toISOString(),
      id: value.id,
      query: normalizeTaskHistoryQuery(value.query),
      status: value.status ?? 'all',
      issue: value.issue ?? 'all'
    };
  } catch {
    return null;
  }
}

function median(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function successRate(completed: number, failed: number, interrupted: number) {
  const terminal = completed + failed + interrupted;
  return terminal ? completed / terminal * 100 : null;
}

function failedStatus(status: TaskHistoryStatus) {
  return status === 'failed' || status === 'interrupted';
}

export type TaskHistoryMetrics = TaskHistorySummary;

/** 汇总已结束任务。成功率排除用户取消，耗时中位数只采用已完成且有耗时记录的任务。 */
export function summarizeTaskHistory(rows: readonly TaskHistoryRecord[]): TaskHistoryMetrics {
  let completed = 0, failed = 0, interrupted = 0, cancelled = 0;
  let measured = 0, calls = 0, tokens = 0;
  let partial = false;
  const durations: number[] = [];
  for (const row of rows) {
    if (row.status === 'completed') completed++;
    else if (row.status === 'failed') failed++;
    else if (row.status === 'interrupted') interrupted++;
    else cancelled++;
    if (!row.usage) continue;
    measured++;
    calls += row.usage.calls;
    tokens += row.usage.inputTokens + row.usage.outputTokens;
    if (row.usage.partialCalls) partial = true;
    if (row.status === 'completed' && Number.isFinite(row.usage.elapsedMs)) {
      durations.push(row.usage.elapsedMs);
    }
  }
  return {
    total: rows.length, completed, failed, interrupted, cancelled,
    successRate: successRate(completed, failed, interrupted),
    measured, calls, tokens, partial, medianMs: median(durations)
  };
}

function bucketLayout(range: TaskHistoryRange) {
  if (range === '24h') return { count: 6, spanMs: 4 * hour, clock: true };
  if (range === '7d') return { count: 7, spanMs: 24 * hour, clock: false };
  return { count: 10, spanMs: 72 * hour, clock: false };
}

function bucketLabel(at: number, clock: boolean) {
  return new Intl.DateTimeFormat('zh-CN', clock
    ? { hour: '2-digit', minute: '2-digit', hour12: false }
    : { month: 'numeric', day: 'numeric' }).format(new Date(at));
}

export interface TaskHistoryTrendBucketLayout {
  key: string;
  label: string;
  startAt: string;
  endAt: string;
  startMs: number;
  endMs: number;
}

/** 返回前后端共用的趋势分桶边界和标签。 */
export function taskHistoryTrendLayout(range: TaskHistoryRange, nowMs: number) {
  const layout = bucketLayout(range);
  const start = nowMs - taskHistoryRangeMs[range];
  return {
    count: layout.count,
    spanMs: layout.spanMs,
    startMs: start,
    buckets: Array.from({ length: layout.count }, (_, index): TaskHistoryTrendBucketLayout => {
      const bucketStart = start + index * layout.spanMs;
      const bucketEnd = Math.min(nowMs, bucketStart + layout.spanMs);
      return {
        key: String(index),
        label: bucketLabel(bucketStart, layout.clock),
        startAt: new Date(bucketStart).toISOString(),
        endAt: new Date(bucketEnd).toISOString(),
        startMs: bucketStart,
        endMs: bucketEnd
      };
    })
  };
}

/** 按所选范围均匀分桶，展示任务量、成功率与完成耗时中位数的变化。 */
export function taskHistoryTrend(
  rows: readonly TaskHistoryRecord[],
  range: TaskHistoryRange,
  nowMs = Date.now()
): TaskHistoryTrendPoint[] {
  const layout = taskHistoryTrendLayout(range, nowMs);
  const start = layout.startMs;
  const buckets = layout.buckets.map((bucket, index) => ({
    ...bucket,
    index,
    end: bucket.endMs,
    taskCount: 0, completed: 0, failed: 0, cancelled: 0,
    durations: [] as number[], tokens: 0
  }));
  for (const row of rows) {
    const timestamp = Date.parse(row.updatedAt);
    if (!Number.isFinite(timestamp) || timestamp < start || timestamp > nowMs) continue;
    const index = Math.min(layout.count - 1,
      Math.max(0, Math.floor((timestamp - start) / layout.spanMs)));
    const bucket = buckets[index];
    bucket.taskCount++;
    if (row.status === 'completed') {
      bucket.completed++;
      if (row.usage && Number.isFinite(row.usage.elapsedMs)) bucket.durations.push(row.usage.elapsedMs);
    } else if (failedStatus(row.status)) {
      bucket.failed++;
    } else {
      bucket.cancelled++;
    }
    if (row.usage) bucket.tokens += row.usage.inputTokens + row.usage.outputTokens;
  }
  return buckets.map(bucket => ({
    key: String(bucket.index),
    label: bucket.label,
    startAt: bucket.startAt,
    endAt: bucket.endAt,
    taskCount: bucket.taskCount,
    completed: bucket.completed,
    failed: bucket.failed,
    cancelled: bucket.cancelled,
    successRate: successRate(bucket.completed, bucket.failed, 0),
    medianMs: median(bucket.durations),
    tokens: bucket.tokens
  }));
}
