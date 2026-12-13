import { tablePreviewSchema, tableRowLimit, tableRowSchema } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import { largeEvent } from './artifact-bytes.ts';
import type { ByteRange } from './artifact-bytes.ts';
import { JsonSegments } from './json-segments.ts';
import type { Store } from './db.ts';

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const unavailable = () => new ApiError(40401, '当前会话中没有这份详情');

export function fileSummaries<T extends { files: { diffText: string }[] }>(value: T) {
  return { ...value, files: value.files.map(file => ({ ...file, diffText: '' })) };
}

// 仅投影工作台响应。模型历史、回滚、审批与旧客户端仍使用原始记录。
export function compactPayload(type: string, data: Record<string, unknown>, eventId: string | undefined, length: number): Record<string, unknown> {
  if (type === 'snapshot_created' && record(data.snapshot)) {
    return { ...data, snapshot: { ...data.snapshot, diffText: '' } };
  }
  const key = type === 'checkpoint_created' ? 'checkpoint' : type.startsWith('task_') ? 'task' : undefined;
  if (key) {
    const source = data[key];
    if (record(source) && Array.isArray(source.files)) {
      return { ...data, [key]: { ...source, ...fileSummaries({ files: source.files }) } };
    }
  }
  if (!eventId) return data;
  if (type === 'artifact_preview' && data.kind === 'table') {
    const table = record(data.payload) ? data.payload : data;
    if (Array.isArray(table.rows)) {
      const summary = { ...table, eventId, rowCount: table.rows.length, rows: [] };
      return table === data ? summary : { ...data, payload: summary };
    }
  }
  if (length <= 4096) return data;
  if (type === 'tool_call' && record(data.args)) {
    const args = Object.fromEntries(Object.entries(data.args).slice(0, 8).filter(([key, value]) =>
      key.length <= 128 && ((typeof value === 'string' && value.length <= 160) || typeof value === 'boolean' || typeof value === 'number')));
    return { ...data, args, argsRef: eventId };
  }
  if (type === 'tool_result' && data.output != null) {
    const out = data.output;
    // 交付卡仍需要产物路径和验证状态。
    const output = record(out) && data.toolName === 'run_project_action'
      ? { ...out, logExcerpt: typeof out.logExcerpt === 'string' && out.logExcerpt.length > 1024
          ? '… 完整日志见工具输出\n' + out.logExcerpt.slice(-1024) : out.logExcerpt }
      : record(out) && typeof out.path === 'string' ? { path: out.path } : null;
    return { ...data, output, outputRef: eventId };
  }
  return data;
}

function eventData(store: Store, sessionId: string, eventId: string, type: string) {
  const row = store.get<{ json: string }>('SELECT payload_json AS json FROM events WHERE session_id=? AND id=? AND type=?',
    sessionId, eventId, type);
  if (!row) throw unavailable();
  return JSON.parse(row.json) as Record<string, unknown>;
}

export function toolDetail(store: Store, sessionId: string, eventId: string, field: 'args' | 'output') {
  const data = eventData(store, sessionId, eventId, field === 'args' ? 'tool_call' : 'tool_result');
  if (!(field in data)) throw unavailable();
  return data[field];
}

export function tableDetail(store: Store, sessionId: string, eventId: string) {
  const data = eventData(store, sessionId, eventId, 'artifact_preview');
  if (data.kind !== 'table') throw unavailable();
  const table = tablePreviewSchema.safeParse(data.payload ?? data);
  if (!table.success) throw new ApiError(40001, '表格内容无效');
  return { ...table.data, kind: 'table' as const, eventId };
}

// 首次预览仅保留表头和当前行。非分页接口沿用完整校验，导出复用已校验的行块。
export function tableStream(store: Store, sessionId: string, eventId: string, check?: () => void) {
  const reader = largeEvent(store, sessionId, eventId, 'artifact_preview', 512 * 1024, check);
  if (!reader) {
    const table = tableDetail(store, sessionId, eventId);
    return { table, rows: table.rows };
  }
  try {
    return streamedTable(reader.data, reader.close, check);
  } catch (error) {
    reader.close();
    throw error;
  }
}

function streamedTable(data: ByteRange, close: () => void, check?: () => void) {
  const invalid = () => new ApiError(40001, '表格内容无效');
  const scan = new JsonSegments(check);
  const fieldsOf = (body: ByteRange) => {
    const fields = new Map<string, ByteRange>();
    for (const { name, value } of scan.members(body)) {
      if (name && ['kind', 'payload', 'rows', 'title', 'columns', 'chart'].includes(name)) fields.set(name, value);
    }
    return fields;
  };
  const root = fieldsOf(data);
  if (JSON.parse(root.get('kind')?.toString() ?? 'null') !== 'table') throw unavailable();
  const payload = root.get('payload');
  const fields = payload && !(payload.length === 4 && payload.toString() === 'null') ? fieldsOf(payload) : root;
  const rows = fields.get('rows');
  if (!rows || rows.at(0) !== 0x5b) throw invalid();
  const header = tablePreviewSchema.safeParse({
    title: JSON.parse(fields.get('title')?.toString() ?? 'null'),
    columns: JSON.parse(fields.get('columns')?.toString() ?? 'null'),
    chart: fields.has('chart') ? JSON.parse(fields.get('chart')!.toString()) : undefined,
    rows: [],
  });
  if (!header.success) throw invalid();
  function* validatedRows(data: ByteRange) {
    try {
      let count = 0;
      for (const { value } of scan.members(data)) {
        check?.();
        if (++count > tableRowLimit) throw invalid();
        const row = tableRowSchema.safeParse(JSON.parse(value.toString()));
        if (!row.success) throw invalid();
        yield row.data;
      }
    } finally { close(); }
  }
  return { table: { ...header.data, kind: 'table' as const }, rows: validatedRows(rows) };
}

export function diffDetail(store: Store, sessionId: string, id: string, params: URLSearchParams) {
  const source = params.get('source');
  const filePath = params.get('path');
  if (source === 'file_snapshot') {
    const row = store.get<{ diffText: string }>('SELECT diff_text AS diffText FROM file_snapshots WHERE session_id=? AND id=? AND file_path=?',
      sessionId, id, filePath);
    if (!row) throw unavailable();
    return row.diffText;
  }
  const item = source === 'git_checkpoint' ? store.checkpoint(id) : source === 'worktree_task' ? store.agentTask(id) : undefined;
  if (!item || item.sessionId !== sessionId || ('afterTree' in item && !item.afterTree)) throw unavailable();
  const file = item.files.find(entry => entry.filePath === filePath);
  if (!file) throw unavailable();
  return file.diffText;
}
