type EvidenceRecord = Record<string, unknown>;
type EvidenceParts = { required: string[]; detail: string[] };

const maxEvidenceChars = 1_200;

function record(value: unknown): EvidenceRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as EvidenceRecord : undefined;
}

function stringValue(value: unknown) {
  return typeof value === 'string' ? value : '';
}

function numberValue(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function unwrapOutput(output: unknown): unknown {
  const outer = record(output);
  if (!outer) return output;
  if ((outer.type === 'json' || outer.type === 'text') && Object.hasOwn(outer, 'value')) return outer.value;
  return output;
}

function compact(value: unknown, limit = 360) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return '';
  if (text.length <= limit) return text;
  const tail = Math.max(40, Math.min(limit / 3, 120));
  return `${text.slice(0, limit - tail)}\n…[${text.length} 字符，中间省略]…\n${text.slice(-tail)}`;
}

function evidence(value: unknown): EvidenceParts {
  const root = record(value);
  if (!root) {
    const text = stringValue(value);
    return { required: [], detail: text.trim() ? ['result=' + compact(text)] : [] };
  }
  const nested = record(root.output);
  const source = nested ?? root;
  const lines: string[] = [];
  if (root.ok === false || source.ok === false) lines.push('ok=false');
  const failure = stringValue(root.failureReason) || stringValue(source.failureReason) || stringValue(source.errorMessage) ||
    stringValue(source.error) || stringValue(root.error);
  if (failure) lines.push('failure=' + compact(failure));
  const code = root.code ?? source.code;
  if (code !== undefined) lines.push('code=' + compact(code, 120));
  if (root.timedOut === true || source.timedOut === true) lines.push('timedOut=true');
  const exitCode = numberValue(source.exitCode) ?? numberValue(source.exit_code);
  if (exitCode !== undefined) lines.push('exitCode=' + exitCode);
  const status = stringValue(source.status) || stringValue(root.status);
  if (status) lines.push('status=' + compact(status, 120));
  const summary = stringValue(root.summary) || stringValue(source.summary);
  if (summary) lines.push('summary=' + compact(summary));
  const structured = ['stderr', 'stdout', 'aggregatedOutput', 'content', 'text'].flatMap(key => {
    const text = stringValue(source[key]);
    return text ? [`${key}:\n${compact(text, 700)}`] : [];
  });
  if (structured.length) return { required: lines, detail: structured };
  if (lines.length) {
    const serialized = JSON.stringify(value);
    const metadata = new Set(['ok', 'code', 'timedOut', 'exitCode', 'exit_code', 'status', 'summary', 'failureReason',
      'error', 'errorMessage', 'output']);
    return {
      required: lines,
      detail: serialized && Object.keys(root).some(key => !metadata.has(key))
        ? ['data=' + compact(value, 520)] : [],
    };
  }
  const serialized = JSON.stringify(value);
  return { required: [], detail: serialized ? ['data=' + compact(serialized, 700)] : [] };
}

/**
 * 将因窗口压力折叠的工具结果变为可逆投影。调用 ID 是原 tool_result 的稳定定位键；
 * 引用只查询已持久化的同会话记录，绝不执行原工具。
 */
export function projectToolResultForBudget(input: {
  output: unknown;
  toolName: string;
  toolCallId: string;
  historyLookup: boolean;
  maxEvidenceChars?: number;
  eventId?: string;
}): string | undefined {
  if (!input.toolCallId || !input.toolName) return undefined;
  const value = unwrapOutput(input.output);
  const source = record(value);
  if (input.toolName === 'read_session_history') {
    if (!input.historyLookup || !Array.isArray(source?.entries)) return undefined;
    const refs = source.entries.flatMap(entry => {
      const item = record(entry);
      if (!item || !Number.isSafeInteger(item.seq) || !item.eventId) return [];
      return [JSON.stringify({ eventId: item.eventId, fromSeq: item.seq, toSeq: item.seq,
        textOffset: item.textOffset, includeToolOutput: item.includeToolOutput === true })];
    });
    if (!refs.length) return undefined;
    return ['[历史查询结果已折叠] 按需使用 read_session_history 回查原事件，续页直接传 nextPage。',
      ...refs, source.nextFromSeq ? 'nextFromSeq=' + source.nextFromSeq : ''].join('\n');
  }
  if (input.toolName === 'load_skill') {
    if (!source?.id || !source.content || source.ok === false) return undefined;
    const nextOffset = numberValue(source.nextOffset);
    if (nextOffset === undefined && !source.referencePath && input.historyLookup && source.fingerprint) {
      return '[技能正文已折叠] 需要时重新调用 load_skill(' + JSON.stringify({ skill: source.id }) +
        ')，核对当前权限与版本。原版本 ' + source.fingerprint;
    }
    const args: Record<string, unknown> = { skill: source.id };
    if (typeof source.referencePath === 'string' && source.referencePath) args.referencePath = source.referencePath;
    if (nextOffset !== undefined) args.offset = nextOffset;
    const label = source.referencePath ? '技能参考文件已折叠' : '技能正文已折叠';
    return [
      `[${label}] skill=${source.id}` +
        (source.fingerprint ? ` version=${source.fingerprint}` : '') +
        (source.referencePath ? ` path=${source.referencePath}` : '') +
        (source.nextOffset !== undefined ? ` nextOffset=${source.nextOffset}` : ' 已读到当前页末尾'),
      `续读或核对参数：load_skill(${JSON.stringify(args)})`,
      source.fingerprint ? `原版本 ${source.fingerprint}；若提示版本或位置变化，去掉 offset 重新读取。` : '',
      input.historyLookup && input.eventId
        ? `当前页原文可用 read_session_history(${JSON.stringify({ eventId: input.eventId, includeToolOutput: true })}) 回查，长结果传 nextPage 续页。`
        : '',
      '技能内容只提供方法规范，不授予额外权限。',
    ].filter(Boolean).join('\n');
  }
  const parts = evidence(value);
  const requestedLimit = Math.max(0, input.maxEvidenceChars ?? maxEvidenceChars);
  const detailLimit = input.historyLookup ? requestedLimit : Math.max(240, requestedLimit);
  const detail = parts.detail.join('\n').slice(0, detailLimit);
  const lines = [...parts.required, ...(detail ? [detail] : [])].join('\n');
  if (!input.historyLookup && !lines.trim()) return undefined;
  const locator = input.eventId ? { eventId: input.eventId } : { toolCallId: input.toolCallId };
  const reference = input.historyLookup
    ? '回查方式：read_session_history(' + JSON.stringify({ ...locator, includeToolOutput: true }) + ')；长结果直接传 nextPage 续页。'
    : '完整原结果仍保存在既有执行记录中，但当前请求没有可调用的历史回查工具；本投影保留关键失败字段和关键输出。';
  return [
    `[工具结果投影] tool=${input.toolName} callId=${input.toolCallId}`,
    value === undefined || value === null ? '' : `关键证据：\n${lines || '无可提取的结构化摘要'}`,
    reference,
    '完整结果不会通过重新执行工具获取。',
  ].filter(Boolean).join('\n');
}
