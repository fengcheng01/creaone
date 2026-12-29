import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import type { TaskBrowserRoute } from './browser-route.ts';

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
  failureReason?: string;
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

/** 仅允许缓存可验证真实文件版本（mtimeMs / size / ctimeMs）的静态只读文件工具；严禁缓存实时桌面/浏览器观察或动态命令。 */
export const cacheableStaticFileReadTools = new Set([
  'read_file',
  'office_read_document',
  'office_read_spreadsheet',
  'office_inspect_docx',
  'office_inspect_pptx',
  'office_inspect_spreadsheet',
]);

const tempScriptPathPattern = /\.(?:py|ps1|js|mjs|cjs|sh|bash|vbs)$/iu;
const inlineScriptCommandPattern = /(?:^|\s)(?:python3?|py)\s+(?:-c\b|[^\s]*\.py\b)|(?:^|\s)node\s+(?:-e\b|--eval\b|[^\s]*\.(?:m|c)?js\b)|(?:^|\s)(?:pwsh|powershell)\s+(?:-c\b|-command\b|-file\b|[^\s]*\.ps1\b)|(?:^|\s)(?:bash|sh|zsh)\s+[^\s]*\.sh\b/iu;

/** 对普通对象按键排序序列化，避免 JSON 属性顺序差异影响参数/输出摘要比对。 */
function canonicalJson(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value !== 'object') return JSON.stringify(value);
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return '[' + value.map(item => canonicalJson(item, seen)).join(',') + ']';
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return '{' + keys.map(key => `${JSON.stringify(key)}:${canonicalJson(record[key], seen)}`).join(',') + '}';
  } finally {
    seen.delete(value);
  }
}

function stableDigest(value: unknown): string {
  try {
    const raw = typeof value === 'string' ? value : canonicalJson(value);
    return createHash('sha256').update(raw).digest('hex').slice(0, 16);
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

/** 递归剥离观察/读取结果中的易变元数据（ID、时间戳、版本、耗时），仅保留真实语义内容用于重复检查。 */
const volatileReadKeys = new Set([
  'observationId', 'baseObservationId', 'revision', 'baseRevision',
  'capturedAt', 'at', 'elapsedMs', 'snapshotId', 'dataVersion', 'expiresAt',
]);

function normalizeReadOutputForDigest(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => normalizeReadOutputForDigest(item, depth + 1));
  const record = value as Record<string, unknown>;
  const cleaned: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    if (volatileReadKeys.has(key)) continue;
    cleaned[key] = normalizeReadOutputForDigest(item, depth + 1);
  }
  return cleaned;
}

/** 提取工具操作的主要目标路径/命令，用于去重与不确定写保护。 */
export function extractToolTarget(toolName: string, input: unknown): string {
  if (!input || typeof input !== 'object') return toolName;
  const record = input as Record<string, unknown>;
  if (toolName === 'desktop_act' && typeof record.windowBindingId === 'string') {
    const binding = record.windowBindingId.trim();
    const action = record.action as { kind?: unknown; elementId?: unknown } | undefined;
    const steps = Array.isArray(record.steps) ? record.steps as Array<{ kind?: unknown; elementId?: unknown }> : undefined;
    if (action?.kind) {
      return `${binding}:${String(action.kind)}:${typeof action.elementId === 'string' ? action.elementId : ''}`;
    }
    if (steps?.length) {
      return `${binding}:batch:${steps.map(s => `${String(s.kind ?? '')}:${typeof s.elementId === 'string' ? s.elementId : ''}`).join(',')}`.slice(0, 200);
    }
    return binding;
  }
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
  const failureReason = record.failureReason;
  const errorSignature = failureReason
    ? `fr:${failureReason}`
    : normalizeErrorSignature(summary, code);
  if (failureReason === 'cancelled') {
    return { category: 'aborted', recoverable: false, errorSignature: 'cancelled' };
  }
  if (failureReason === 'approval_denied') {
    return { category: 'permission_denied', recoverable: false, errorSignature };
  }
  if (failureReason === 'unsupported_action' || failureReason === 'sensitive_target'
      || failureReason === 'precondition_failed' || failureReason === 'scope_mismatch'
      || failureReason === 'mode_not_granted') {
    return { category: failureReason === 'scope_mismatch' || failureReason === 'mode_not_granted' ? 'permission_denied' : 'param_error', recoverable: false, errorSignature };
  }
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
  private readonly executedReadOutputs = new Map<string, { outputDigest: string; repeatCount: number }>();
  private readonly writeResultHashes = new Map<string, string>();
  private consecutiveScriptFailures = 0;
  private consecutiveNoProgress = 0;
  private writeVersion = 0;
  private interventions = 0;
  private readonly repeatedTargets = new Set<string>();
  private lastCommandSignature: string | null = null;
  private lastCommandWriteVersion = -1;
  private lastInputTokens = 0;
  private consecutiveInputSpikeSteps = 0;
  private browserRoute?: TaskBrowserRoute;
  private failedChannels = new Set<'work_browser' | 'desktop_browser' | 'temp_script'>();
  private channelFailureCounts = new Map<'work_browser' | 'desktop_browser' | 'temp_script', number>();

  /** 设置本轮冻结的任务级浏览器路由，用于阻止失败后跨通道盲目切换。 */
  setBrowserRoute(route: TaskBrowserRoute | undefined) {
    this.browserRoute = route;
  }

  private channelOf(toolName: string, input: unknown): 'work_browser' | 'desktop_browser' | 'temp_script' | undefined {
    if (toolName.startsWith('browser_')) return 'work_browser';
    if (toolName.startsWith('desktop_')) return 'desktop_browser';
    if (isTempScriptInvocation(toolName, input)) return 'temp_script';
    return undefined;
  }

  /** 获取本轮触发的无进展/失败收敛干预次数（用于性能可观测性）。 */
  get interventionCount(): number {
    return this.interventions;
  }

  /** 用户中途引导继续或发生真实新写入时重置无进展计数。 */
  noteProgress() {
    this.consecutiveNoProgress = 0;
    this.consecutiveInputSpikeSteps = 0;
  }

  /** 检测上下文输入 Token 异常暴涨且无实质推进（连续 3 次大幅增长且未产生写入）。 */
  recordContextGrowth(inputTokens: number, hasProgress = false): ProgressAction {
    if (!Number.isFinite(inputTokens) || inputTokens <= 0) return { action: 'continue' };
    if (hasProgress) {
      this.consecutiveInputSpikeSteps = 0;
      this.lastInputTokens = inputTokens;
      return { action: 'continue' };
    }
    const prev = this.lastInputTokens;
    this.lastInputTokens = inputTokens;
    if (prev > 0 && inputTokens >= prev * 1.5 && inputTokens - prev >= 15_000) {
      this.consecutiveInputSpikeSteps += 1;
      if (this.consecutiveInputSpikeSteps >= 3) {
        this.interventions++;
        return {
          action: 'stop',
          kind: 'no_progress',
          reason: '检测到上下文输入 Token 连续异常增长且无实质进展，已主动收敛暂停；请核对当前进展后决定是否继续。',
        };
      }
      if (this.consecutiveInputSpikeSteps === 2) {
        this.interventions++;
        return {
          action: 'nudge',
          kind: 'no_progress',
          reason: '上下文输入体积持续显著膨胀且尚无新改动，请停止读取大块无关内容，直接基于已有信息收敛结果。',
        };
      }
    } else {
      this.consecutiveInputSpikeSteps = 0;
    }
    return { action: 'continue' };
  }

  /** 检查是否即将对“结果不确定”的目标执行盲目写重试，或在前一通道连续失败后盲目跨通道切换。 */
  checkBeforeExecute(toolName: string, input: unknown): string | undefined {
    const channel = this.channelOf(toolName, input);
    if (channel && this.failedChannels.size > 0 && !this.failedChannels.has(channel)) {
      if (this.failedChannels.has('work_browser') && (channel === 'desktop_browser' || channel === 'temp_script')) {
        this.interventions++;
        return '工作浏览器本轮已出现连续无进展或不可用，禁止盲目切换到本机桌面操作或临时脚本；请如实反馈原因，或引导用户通过人工接管/明确指定浏览器继续。';
      }
      if (this.failedChannels.has('desktop_browser') && (channel === 'work_browser' || channel === 'temp_script')) {
        this.interventions++;
        const label = this.browserRoute?.targetLabel ?? '目标桌面窗口';
        return `「${label}」本轮已出现连续无进展或失败，禁止盲目切换到工作浏览器或临时脚本；请说明具体阻塞原因并提供可执行恢复方案。`;
      }
    }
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
        const inputDigest = stableDigest(
          record.toolName.startsWith('desktop_') || record.toolName.startsWith('browser_')
            ? normalizeReadOutputForDigest(record.input)
            : record.input,
        );
        const outputDigest = stableDigest(
          record.toolName.startsWith('desktop_') || record.toolName.startsWith('browser_')
            ? normalizeReadOutputForDigest(record.output ?? record.summary)
            : (record.output ?? record.summary),
        );
        const readKey = `${record.toolName}:${target}:${inputDigest}:${this.writeVersion}`;
        const prev = this.executedReadOutputs.get(readKey);
        if (!prev) {
          // 新参数/新分页/新游标：视作有效推进，立即重置无进展计数。
          this.executedReadOutputs.set(readKey, { outputDigest, repeatCount: 1 });
          this.consecutiveNoProgress = 0;
        } else if (prev.outputDigest !== outputDigest) {
          // 相同参数但取得了真实新内容（如动态观察或状态变化）：视作有效推进并重置计数。
          this.executedReadOutputs.set(readKey, { outputDigest, repeatCount: 1 });
          this.consecutiveNoProgress = 0;
        } else {
          prev.repeatCount++;
          this.consecutiveNoProgress++;
          const isInteractiveChannel = record.toolName.startsWith('browser_') || record.toolName.startsWith('desktop_');
          if (isInteractiveChannel && prev.repeatCount >= 4) {
            const ch = this.channelOf(record.toolName, record.input);
            if (ch) this.failedChannels.add(ch);
            this.interventions++;
            return {
              action: 'stop',
              kind: 'no_progress',
              reason: `针对同一目标已连续 ${prev.repeatCount} 次读取到未变化内容，已停止重复尝试。请基于现有信息汇总或请求人工检查，不要盲目切换工具。`,
            };
          }
          if (isInteractiveChannel && prev.repeatCount === 3) {
            this.interventions++;
            return {
              action: 'nudge',
              kind: 'no_progress',
              reason: `连续 3 次读取「${target}」未出现变化，请检查是否需要等待加载、翻页条件是否生效或请求人工接管，不要原样重试。`,
            };
          }
          // 仅对静态文件读取工具（如 read_file）在相同参数、相同写版本且内容完全一致时提前提醒复用上下文，避免误伤目录列表等长链路检查。
          if (cacheableStaticFileReadTools.has(record.toolName) && prev.repeatCount === 3) {
            this.interventions++;
            return {
              action: 'nudge',
              kind: 'no_progress',
              reason: `已连续 3 次读取完全相同的「${target}」内容且无新改动，请直接复用上下文中已获取的内容，避免重复读取。`,
            };
          }
          // 仅当同一工具、同一完整参数、同一写版本且返回内容摘要也完全不变时才累计无进展；
          // 保留对低次数重复读取的宽容（兼容既有 8 步长链路回归测试）。
          if (this.consecutiveNoProgress >= 12) {
            this.interventions++;
            return {
              action: 'stop',
              kind: 'no_progress',
              reason: '已连续多次重复读取未变化的内容且无实质进展，请停止重复读取，直接基于已获取信息汇总结果或说明阻塞。',
            };
          }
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

    // 电脑操作遇到明确拒绝、用户停止或缺少系统权限时第 1 次立即收敛停止并等待用户决定，避免模型空转重试或绕道。
    if (record.toolName.startsWith('desktop_') && !record.ok) {
      if (record.failureReason === 'approval_denied') {
        this.interventions++;
        return {
          action: 'stop',
          kind: 'repeated_failure',
          reason: `用户已拒绝该电脑操作授权（${record.summary}），已停止继续尝试。请说明情况并等待用户决定，不要更换工具绕过。`,
        };
      }
      if (/缺少系统|辅助功能|屏幕录制|输入监控/u.test(record.summary)) {
        this.interventions++;
        return {
          action: 'stop',
          kind: 'repeated_failure',
          reason: `电脑操作缺少系统权限（${record.summary}），已停止重复尝试。请等待用户完成授权后再继续。`,
        };
      }
    }

    const channel = this.channelOf(record.toolName, record.input);
    if (channel) {
      const chCount = (this.channelFailureCounts.get(channel) ?? 0) + 1;
      this.channelFailureCounts.set(channel, chCount);
      if (chCount >= 2 && (!outcome.recoverable || chCount >= 3)) {
        this.failedChannels.add(channel);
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
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  outputChars: number;
  summary: string;
  digest: string;
}

/**
 * 同轮静态文件只读复用缓存：
 * 仅允许缓存白名单内的静态文件工具，且必须能够通过 statSync 验证真实文件版本未变化；
 * 严禁缓存 desktop_* / browser_* / mcp_* 等动态状态观察工具。
 */
export class TurnReadCache {
  private readonly entries = new Map<string, CachedReadEntry>();
  private readonly reuseThresholdChars: number;

  constructor(reuseThresholdChars = 2_000) {
    this.reuseThresholdChars = reuseThresholdChars;
  }

  private statStaticFile(resolvedPath: string | undefined): { mtimeMs: number; ctimeMs: number; size: number } | null {
    if (!resolvedPath || typeof resolvedPath !== 'string') return null;
    try {
      const info = statSync(resolvedPath);
      if (!info.isFile()) return null;
      return { mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, size: info.size };
    } catch {
      return null;
    }
  }

  private key(toolName: string, input: unknown, resolvedPath: string): string {
    return `${toolName}:${resolvedPath.replaceAll('\\', '/')}:${stableDigest(input)}`;
  }

  lookup(toolName: string, input: unknown, resolvedPath?: string): { hit: true; message: string } | { hit: false } {
    if (!cacheableStaticFileReadTools.has(toolName)) return { hit: false };
    const current = this.statStaticFile(resolvedPath);
    if (!current || !resolvedPath) return { hit: false };
    const k = this.key(toolName, input, resolvedPath);
    const entry = this.entries.get(k);
    if (!entry || entry.outputChars < this.reuseThresholdChars) return { hit: false };
    if (current.mtimeMs !== entry.mtimeMs || current.ctimeMs !== entry.ctimeMs || current.size !== entry.size) {
      this.entries.delete(k);
      return { hit: false };
    }
    return {
      hit: true,
      message: `[已复用本轮只读结果] 目标文件自上次读取后未变化（约 ${entry.outputChars} 字符，摘要：${entry.summary}，指纹：${entry.digest}）。请直接基于上下文中已获取的内容继续执行，无需重复读取。`,
    };
  }

  store(toolName: string, input: unknown, output: unknown, summary: string, resolvedPath?: string) {
    if (!cacheableStaticFileReadTools.has(toolName)) return;
    const version = this.statStaticFile(resolvedPath);
    if (!version || !resolvedPath) return;
    let serialized = '';
    try {
      serialized = typeof output === 'string' ? output : canonicalJson(output);
    } catch {
      return;
    }
    this.entries.set(this.key(toolName, input, resolvedPath), {
      ...version,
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
