import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';

/**
 * 工具执行结果的细粒度分类与无进展循环/失败收敛守卫。
 * 不替代安全步数上限，而是在同一错误反复出现、临时脚本反复碰运气、
 * 不确定写操作盲目重试或长距离无进展重复时提前介入引导或优雅收敛。
 */

export type ToolOutcomeCategory =
  | 'success'
  | 'tool_error'
  | 'param_error'
  | 'permission_denied'
  | 'approval_timeout'
  | 'aborted'
  | 'model_timeout'
  | 'infra_error'
  | 'partial'
  | 'uncertain_write';

export interface ClassifiedToolOutcome {
  category: ToolOutcomeCategory;
  recoverable: boolean;
  errorSignature: string;
}

export type ProgressAction =
  | { action: 'continue' }
  | { action: 'nudge'; reason: string; kind: 'repeated_failure' | 'script_retry' | 'no_progress' | 'duplicate_write' }
  | { action: 'stop'; reason: string; kind: 'repeated_failure' | 'script_retry' | 'no_progress' };

export interface ToolRecordInput {
  toolName: string;
  input: unknown;
  ok: boolean;
  code?: number;
  summary: string;
  output?: unknown;
  aborted?: boolean;
  approvalTimedOut?: boolean;
  timedOut?: boolean;
  partial?: boolean;
  uncertainWrite?: boolean;
  scene?: string;
}

const readOnlyTools = new Set([
  'list_dir', 'search_files', 'search_text', 'search_dependency', 'read_file', 'read_session_history',
  'office_read_document', 'office_read_spreadsheet', 'office_inspect_docx', 'office_inspect_pptx',
  'office_inspect_spreadsheet', 'office_verify_docx', 'mcp_list', 'browser_observe', 'browser_read',
  'desktop_observe', 'desktop_read', 'desktop_find', 'desktop_list_targets', 'desktop_status',
]);

const writeTools = new Set([
  'write_file', 'patch_file', 'office_export_word', 'office_export_spreadsheet', 'office_export_pptx',
  'office_format_docx', 'office_edit_pptx', 'office_update_spreadsheet', 'browser_act', 'desktop_act',
]);

const tempScriptPathPattern = /\.(?:py|ps1|js|mjs|cjs|sh|bash|vbs)$/iu;
const inlineScriptCommandPattern = /(?:^|\s)(?:python3?|py)\s+(?:-c\b|[^\s]*\.py\b)|(?:^|\s)node\s+(?:-e\b|--eval\b|[^\s]*\.(?:m|c)?js\b)|(?:^|\s)(?:pwsh|powershell)\s+(?:-c\b|-command\b|-file\b|[^\s]*\.ps1\b)|(?:^|\s)(?:bash|sh|zsh)\s+[^\s]*\.sh\b/iu;

function stableDigest(value: unknown): string {
  try {
    return createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value) ?? '').digest('hex').slice(0, 16);
  } catch {
    return 'unserializable';
  }
}

function normalizeErrorSignature(summary: string, code?: number): string {
  const cleaned = summary
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27}\b/giu, '<id>')
    .replace(/\b\d{4,}\b/gu, '<n>')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 120)
    .toLowerCase();
  return `${code ?? 'err'}:${cleaned || 'unknown'}`;
}

/** 提取工具操作的主要目标路径/命令，用于去重与不确定写保护。 */
export function extractToolTarget(toolName: string, input: unknown): string {
  if (!input || typeof input !== 'object') return toolName;
  const record = input as Record<string, unknown>;
  for (const key of ['outputPath', 'path', 'sourcePath', 'target', 'command', 'url', 'windowBindingId']) {
    const val = record[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim().replaceAll('\\', '/').slice(0, 200);
    }
  }
  return stableDigest(record);
}

/** 判断工具调用是否属于临时脚本创建/执行。 */
export function isTempScriptInvocation(toolName: string, input: unknown): boolean {
  if (!input || typeof input !== 'object') return false;
  const record = input as Record<string, unknown>;
  if (toolName === 'run_shell' && typeof record.command === 'string') {
    return inlineScriptCommandPattern.test(record.command);
  }
  if (toolName === 'write_file' && typeof record.path === 'string') {
    return tempScriptPathPattern.test(record.path);
  }
  return false;
}

/** 细粒度分类单次工具结果，区分可恢复与不可恢复错误。 */
export function classifyToolOutcome(record: ToolRecordInput): ClassifiedToolOutcome {
  if (record.aborted) {
    return { category: 'aborted', recoverable: false, errorSignature: 'aborted' };
  }
  if (record.approvalTimedOut) {
    return { category: 'approval_timeout', recoverable: true, errorSignature: 'approval_timeout' };
  }
  if (record.uncertainWrite) {
    return { category: 'uncertain_write', recoverable: false, errorSignature: 'uncertain_write' };
  }
  if (record.ok) {
    return {
      category: record.partial ? 'partial' : 'success',
      recoverable: true,
      errorSignature: record.partial ? 'partial' : 'ok',
    };
  }
  const summary = record.summary || '';
  const code = record.code;
  const errorSignature = normalizeErrorSignature(summary, code);
  if (record.timedOut || /超时|timed?\s*out/iu.test(summary)) {
    return {
      category: record.toolName === 'run_shell' || writeTools.has(record.toolName) ? 'uncertain_write' : 'model_timeout',
      recoverable: true,
      errorSignature,
    };
  }
  if (code === 40301 || code === 40302 || /拒绝|无权|越界|禁止|受保护|permission|denied/iu.test(summary)) {
    return { category: 'permission_denied', recoverable: false, errorSignature };
  }
  if (code === 40001 || /参数|格式无效|不受支持|仅支持|invalid\s+input|missing|required/iu.test(summary)) {
    return { category: 'param_error', recoverable: false, errorSignature };
  }
  if (code === 40401 || /不存在|未找到|no such file|enoent/iu.test(summary)) {
    return { category: 'tool_error', recoverable: false, errorSignature };
  }
  if (code === 50001 || code === 50201 || /异常退出|网络|连接|econn|unavailable|busy|locked/iu.test(summary)) {
    return { category: 'infra_error', recoverable: /busy|locked|econn|暂时/iu.test(summary), errorSignature };
  }
  return { category: 'tool_error', recoverable: false, errorSignature };
}

export class TurnProgressGuard {
  private readonly failureCounts = new Map<string, number>();
  private readonly uncertainTargets = new Map<string, { toolName: string; target: string; reason: string }>();
  private readonly executedReadSignatures = new Map<string, number>();
  private readonly writeResultHashes = new Map<string, string>();
  private consecutiveScriptFailures = 0;
  private consecutiveNoProgress = 0;
  private writeVersion = 0;
  private interventions = 0;
  private readonly repeatedTargets = new Set<string>();
  private lastCommandSignature: string | null = null;
  private lastCommandWriteVersion = -1;

  /** 获取本轮触发的无进展/失败收敛干预次数（用于性能可观测性）。 */
  get interventionCount(): number {
    return this.interventions;
  }

  /** 用户中途引导继续或发生真实新写入时重置无进展计数。 */
  noteProgress() {
    this.consecutiveNoProgress = 0;
  }

  /** 检查是否即将对“结果不确定”的目标执行盲目写重试。 */
  checkBeforeExecute(toolName: string, input: unknown): string | undefined {
    if (!writeTools.has(toolName)) return undefined;
    const target = extractToolTarget(toolName, input);
    const uncertain = this.uncertainTargets.get(target);
    if (uncertain) {
      this.interventions++;
      return `上一个针对「${target}」的写操作（${uncertain.toolName}）结果不确定：${uncertain.reason}。请先使用只读工具检查真实状态，禁止盲目重复写入。`;
    }
    return undefined;
  }

  /** 若本次是针对某不确定目标的只读检查，则解除该目标的写拦截。 */
  private clearUncertainIfInspected(toolName: string, target: string) {
    if (!readOnlyTools.has(toolName)) return;
    if (this.uncertainTargets.has(target)) {
      this.uncertainTargets.delete(target);
      return;
    }
    for (const [key, entry] of this.uncertainTargets) {
      if (target && (key.includes(target) || target.includes(key))) {
        this.uncertainTargets.delete(key);
        void entry;
      }
    }
  }

  /** 记录单次工具执行结果并给出后续动作建议（continue / nudge / stop）。 */
  record(record: ToolRecordInput): ProgressAction {
    const outcome = classifyToolOutcome(record);
    if (outcome.category === 'aborted') return { action: 'continue' };

    const target = extractToolTarget(record.toolName, record.input);

    if (outcome.category === 'uncertain_write' && writeTools.has(record.toolName)) {
      this.uncertainTargets.set(target, { toolName: record.toolName, target, reason: record.summary });
      this.interventions++;
      return {
        action: 'nudge',
        kind: 'duplicate_write',
        reason: `针对「${target}」的写操作结果不确定，已登记保护。请先只读检查目标真实状态，不要直接重试写入。`,
      };
    }

    if (outcome.category === 'success' || outcome.category === 'partial') {
      this.clearUncertainIfInspected(record.toolName, target);
      if (isTempScriptInvocation(record.toolName, record.input)) {
        this.consecutiveScriptFailures = 0;
      }
      if (writeTools.has(record.toolName)) {
        const digest = stableDigest({ input: record.input, output: record.output });
        const prev = this.writeResultHashes.get(target);
        if (prev && prev === digest) {
          this.consecutiveNoProgress++;
          if (this.consecutiveNoProgress >= 3) {
            this.interventions++;
            return {
              action: 'nudge',
              kind: 'no_progress',
              reason: `已连续重复对「${target}」写入相同结果，请确认是否已完成并直接收口或更换方案。`,
            };
          }
          return { action: 'continue' };
        }
        this.writeResultHashes.set(target, digest);
        this.writeVersion++;
        this.consecutiveNoProgress = 0;
        this.lastCommandSignature = null;
        return { action: 'continue' };
      }

      if (record.toolName === 'run_shell') {
        const cmdSig = `${target}@v${this.writeVersion}`;
        if (this.lastCommandSignature === cmdSig && this.lastCommandWriteVersion === this.writeVersion) {
          this.consecutiveNoProgress++;
          if (this.consecutiveNoProgress >= 2) {
            this.interventions++;
            return {
              action: 'nudge',
              kind: 'no_progress',
              reason: '当前没有任何新改动，但正在重复执行同一条命令。请直接复用已有输出，或换用不同方法继续/结束。',
            };
          }
        } else {
          this.lastCommandSignature = cmdSig;
          this.lastCommandWriteVersion = this.writeVersion;
          this.consecutiveNoProgress = 0;
        }
        return { action: 'continue' };
      }

      if (readOnlyTools.has(record.toolName)) {
        const readKey = `${record.toolName}:${target}:${this.writeVersion}`;
        const count = (this.executedReadSignatures.get(readKey) ?? 0) + 1;
        this.executedReadSignatures.set(readKey, count);
        if (count > 1) {
          this.consecutiveNoProgress++;
          // 注意：保留对低次数重复读取的宽容（兼容既有 8 步长链路回归测试），仅在连续大量无变化重复读取时才提示收敛。
          if (this.consecutiveNoProgress >= 12) {
            this.interventions++;
            return {
              action: 'stop',
              kind: 'no_progress',
              reason: '已连续多次重复读取未变化的内容且无实质进展，请停止重复读取，直接基于已获取信息汇总结果或说明阻塞。',
            };
          }
        } else {
          this.consecutiveNoProgress = 0;
        }
      }
      return { action: 'continue' };
    }

    // 失败路径：区分临时脚本反复碰运气与同类错误反复出现。
    const failureKey = `${record.toolName}|${target}|${outcome.errorSignature}`;
    const count = (this.failureCounts.get(failureKey) ?? 0) + 1;
    this.failureCounts.set(failureKey, count);
    this.repeatedTargets.add(target);

    if (isTempScriptInvocation(record.toolName, record.input)) {
      this.consecutiveScriptFailures++;
      if (this.consecutiveScriptFailures >= 3) {
        this.interventions++;
        const officeHint = record.scene === 'office'
          ? '请改用 office_inspect_docx / office_format_docx / office_verify_docx / office_inspect_pptx / office_inspect_spreadsheet 等专用工具，停止反复生成或运行临时脚本。'
          : '请停止继续编写临时脚本碰运气，改为使用专用工具或直接汇报具体阻塞原因。';
        return {
          action: 'stop',
          kind: 'script_retry',
          reason: `临时脚本已连续失败 ${this.consecutiveScriptFailures} 次。${officeHint}`,
        };
      }
      if (this.consecutiveScriptFailures === 2) {
        this.interventions++;
        const officeHint = record.scene === 'office'
          ? '建议改用 CreaOne 内置的 office_* 专用工具处理文档结构与排版。'
          : '建议先确认失败根因或改用专用工具，避免继续编写新临时脚本。';
        return {
          action: 'nudge',
          kind: 'script_retry',
          reason: `临时脚本已连续失败 2 次（最近错误：${record.summary}）。${officeHint}`,
        };
      }
    }

    // 不可恢复错误（权限拒绝、参数不合法、路径越界、文件不存在等）第 2 次出现立即收敛停止。
    if (!outcome.recoverable && count >= 2) {
      this.interventions++;
      return {
        action: 'stop',
        kind: 'repeated_failure',
        reason: `工具 ${record.toolName} 针对「${target}」重复出现不可恢复错误（${record.summary}），请立即停止重试并向用户说明已完成部分及明确阻塞原因。`,
      };
    }
    if (count >= 3) {
      this.interventions++;
      return {
        action: 'stop',
        kind: 'repeated_failure',
        reason: `工具 ${record.toolName} 针对「${target}」已连续失败 ${count} 次（${record.summary}），请停止重复尝试并汇总当前进展与阻塞原因。`,
      };
    }
    if (count === 2) {
      this.interventions++;
      return {
        action: 'nudge',
        kind: 'repeated_failure',
        reason: `工具 ${record.toolName} 针对「${target}」已失败 2 次（${record.summary}）。请改变方法或核对前置条件，不要用相同方式重试。`,
      };
    }
    return { action: 'continue' };
  }
}

interface CachedReadEntry {
  mtimeMs: number | null;
  size: number | null;
  outputChars: number;
  summary: string;
  digest: string;
}

/**
 * 同轮只读复用缓存：文件未变化且重复读取大输出（>2000 字符）时，
 * 返回轻量复用提示，避免将相同大文件全文或大结构摘要反复注入模型上下文。
 */
export class TurnReadCache {
  private readonly entries = new Map<string, CachedReadEntry>();
  private readonly reuseThresholdChars: number;

  constructor(reuseThresholdChars = 2_000) {
    this.reuseThresholdChars = reuseThresholdChars;
  }

  private statFile(resolvedPath: string | undefined): { mtimeMs: number | null; size: number | null } {
    if (!resolvedPath) return { mtimeMs: null, size: null };
    try {
      const info = statSync(resolvedPath);
      return { mtimeMs: info.mtimeMs, size: info.size };
    } catch {
      return { mtimeMs: null, size: null };
    }
  }

  private key(toolName: string, input: unknown, resolvedPath?: string): string {
    return `${toolName}:${resolvedPath ?? ''}:${stableDigest(input)}`;
  }

  lookup(toolName: string, input: unknown, resolvedPath?: string): { hit: true; message: string } | { hit: false } {
    if (!readOnlyTools.has(toolName)) return { hit: false };
    const k = this.key(toolName, input, resolvedPath);
    const entry = this.entries.get(k);
    if (!entry || entry.outputChars < this.reuseThresholdChars) return { hit: false };
    const current = this.statFile(resolvedPath);
    if (resolvedPath && (current.mtimeMs !== entry.mtimeMs || current.size !== entry.size)) {
      this.entries.delete(k);
      return { hit: false };
    }
    return {
      hit: true,
      message: `[已复用本轮只读结果] 目标自上次读取后未变化（约 ${entry.outputChars} 字符，摘要：${entry.summary}，指纹：${entry.digest}）。请直接基于上下文中已获取的内容继续执行，无需重复读取。`,
    };
  }

  store(toolName: string, input: unknown, output: unknown, summary: string, resolvedPath?: string) {
    if (!readOnlyTools.has(toolName)) return;
    let serialized = '';
    try {
      serialized = typeof output === 'string' ? output : JSON.stringify(output) ?? '';
    } catch {
      return;
    }
    const { mtimeMs, size } = this.statFile(resolvedPath);
    this.entries.set(this.key(toolName, input, resolvedPath), {
      mtimeMs,
      size,
      outputChars: serialized.length,
      summary: summary.slice(0, 120),
      digest: stableDigest(serialized),
    });
  }

  /** 任意写操作发生后失效相关缓存，确保后续读取能看到最新状态。 */
  invalidate(resolvedPath?: string) {
    if (!resolvedPath) {
      this.entries.clear();
      return;
    }
    const normalized = resolvedPath.replaceAll('\\', '/');
    for (const key of this.entries.keys()) {
      if (key.includes(normalized)) this.entries.delete(key);
    }
  }
}
