import type { WorkflowValidationEvidence } from '../../common/workflow-delivery.ts';
import type { HarnessId, WorkflowReviewIssue, WorkflowStageRecord, WorkflowValidationResult } from '../shared/contract.ts';

/**
 * 可复用的结构化任务上下文：统一供普通对话、统一实现、自由编排、审测及返工消费，
 * 避免每个阶段重复注入全仓目录、完整源码或已解决历史轮次。
 */
export interface StructuredPlanSummary {
  targetFiles: string[];
  contractPoints: string[];
  acceptanceItems: string[];
}

const filePathPattern = /(?:^|[\s`"'([（【「、，。；：])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9]{1,12})(?=$|[\s`"')\]）】」、，。；：,;:])/gu;

/** 从规划规格书与任务拆解中提取相对文件路径、接口契约要点和验收清单。 */
export function extractStructuredPlanSummary(specMd: string, tasksMd: string): StructuredPlanSummary {
  const combined = [specMd, tasksMd].filter(Boolean).join('\n');
  const files = new Set<string>();
  for (const match of combined.matchAll(filePathPattern)) {
    const candidate = match[1]?.trim();
    if (!candidate || candidate.startsWith('http') || candidate.includes('..')) continue;
    files.add(candidate);
    if (files.size >= 40) break;
  }
  const lines = (specMd || '').split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  const contractPoints: string[] = [];
  const acceptanceItems: string[] = [];
  let section: 'none' | 'contract' | 'acceptance' = 'none';
  for (const line of lines) {
    if (/^#{1,4}\s+/u.test(line)) {
      if (/接口|契约|协议|数据结构|schema|api|contract/iu.test(line)) section = 'contract';
      else if (/验收|测试|完成标准|检查|acceptance|verify/iu.test(line)) section = 'acceptance';
      else section = 'none';
      continue;
    }
    if (!/^[-*•]|\d+[.)]/u.test(line)) continue;
    const item = line.replace(/^(?:[-*•]|\d+[.)])\s*(?:\[[ xX]\]\s*)?/u, '').trim().slice(0, 220);
    if (!item) continue;
    if (section === 'contract' && contractPoints.length < 16) contractPoints.push(item);
    else if (section === 'acceptance' && acceptanceItems.length < 16) acceptanceItems.push(item);
  }
  return {
    targetFiles: [...files],
    contractPoints,
    acceptanceItems,
  };
}

/** 为实现阶段构造紧凑的结构化上下文提示（复用规划文件路径、接口约定与验收清单）。 */
export function formatImplementationPlanDigest(summary: StructuredPlanSummary): string {
  const sections: string[] = [];
  if (summary.targetFiles.length) {
    sections.push('目标文件范围（优先直接定位，避免全仓扫描）：\n' + summary.targetFiles.map(file => `- \`${file}\``).join('\n'));
  }
  if (summary.contractPoints.length) {
    sections.push('关键接口与契约约束：\n' + summary.contractPoints.map(item => `- ${item}`).join('\n'));
  }
  if (summary.acceptanceItems.length) {
    sections.push('验收清单：\n' + summary.acceptanceItems.map(item => `- ${item}`).join('\n'));
  }
  return sections.join('\n\n');
}

/** 为审测阶段构造变更聚焦上下文（以真实改动文件、状态与已有验证记录为起点）。 */
export function formatReviewFocusContext(input: {
  changedFiles: readonly string[];
  stages: readonly Pick<WorkflowStageRecord, 'phase' | 'role' | 'status' | 'files' | 'validationResults'>[];
  maxFiles?: number;
}): string {
  const maxFiles = input.maxFiles ?? 40;
  const parts: string[] = [];
  if (input.changedFiles.length) {
    const shown = input.changedFiles.slice(0, maxFiles);
    const extra = input.changedFiles.length - shown.length;
    parts.push(
      `本轮待核验改动文件（共 ${input.changedFiles.length} 个，含已完成/失败/暂停阶段保留的真实改动）：\n` +
      shown.map(file => `- \`${file}\``).join('\n') +
      (extra > 0 ? `\n- 其余 ${extra} 个文件可结合 git diff --stat 按需核对。` : ''),
    );
  }
  const latestValidations = new Map<string, WorkflowValidationResult>();
  for (const stage of input.stages) {
    for (const vr of stage.validationResults ?? []) {
      if (vr.status === 'passed' || vr.status === 'failed') {
        latestValidations.set(vr.actionId, vr);
      }
    }
  }
  if (latestValidations.size) {
    parts.push(
      '可复用的已记录验证证据（未受后续改动影响时无需重复全量运行）：\n' +
      [...latestValidations.values()].map(vr =>
        `- ${vr.actionId}: ${vr.status}（${vr.summary.slice(0, 120)}）`).join('\n'),
    );
  }
  return parts.join('\n\n');
}

/** 验证记录按动作只保留最新一条（执行时间相同或无法解析时保持原顺序），用于整理探索性命令线索。 */
function latestValidationPerAction(results: readonly WorkflowValidationResult[], exclude: ReadonlySet<string>): WorkflowValidationResult[] {
  const latest = new Map<string, WorkflowValidationResult>();
  for (const vr of results) {
    if (exclude.has(vr.actionId)) continue;
    const prev = latest.get(vr.actionId);
    if (!prev) {
      latest.set(vr.actionId, vr);
      continue;
    }
    const prevAt = Date.parse(prev.executedAt);
    const at = Date.parse(vr.executedAt);
    if (!Number.isFinite(prevAt) || (Number.isFinite(at) && at >= prevAt)) latest.set(vr.actionId, vr);
  }
  return [...latest.values()];
}

/**
 * 为返工阶段构造最小问题上下文：仅携带未解决的 blocker/major 问题、本轮关联文件，
 * 以及每个验证动作的最新有效结论。必需验证只有 workflowValidationEvidence 判定为 passed 的才提示复用，
 * 与交付门禁同源；后续失败、全部跳过、旧版本、范围不足都列为不可复用。其他探索性命令只作线索，不代替正式验收。
 */
export function formatReworkMinimalContext(input: {
  issues: readonly WorkflowReviewIssue[];
  changedFiles: readonly string[];
  /** 必需验证按当前候选与审测时点归并后的最新结论（workflowValidationEvidence）。 */
  validationEvidence?: readonly WorkflowValidationEvidence[];
  /** 全部历史验证记录；不属于必需验证的动作只保留最新一条作为线索。 */
  validationResults?: readonly WorkflowValidationResult[];
}): string {
  const open = input.issues.filter(issue => issue.severity !== 'minor');
  const sections: string[] = [];
  if (open.length) {
    sections.push(
      `仅需修复以下未解决问题（共 ${open.length} 项，已忽略已解决或 minor 项）：\n` +
      open.map((issue, idx) => {
        const loc = issue.file ? ` [${issue.file}${issue.line ? `:${issue.line}` : ''}]` : '';
        return `${idx + 1}. (${issue.severity}/${issue.owner})${loc} ${issue.summary.slice(0, 260)}`;
      }).join('\n'),
    );
  }
  if (input.changedFiles.length) {
    sections.push('本轮关联改动文件：\n' + input.changedFiles.slice(0, 30).map(file => `- \`${file}\``).join('\n'));
  }
  const evidence = input.validationEvidence ?? [];
  const reusable = evidence.filter(item => item.state === 'passed');
  if (reusable.length) {
    sections.push(
      '已通过且未受本次问题影响的必需验证（若修改未触及对应模块可优先复用）：\n' +
      reusable.map(item => `- ${item.actionId}: ${item.summary.slice(0, 120)}`).join('\n'),
    );
  }
  const unusable = evidence.filter(item => item.state !== 'passed');
  if (unusable.length) {
    sections.push(
      '以下必需验证当前不可复用，修复后需重新运行并通过：\n' +
      unusable.map(item => `- ${item.actionId}: ${item.summary.slice(0, 120)}`).join('\n'),
    );
  }
  const clues = latestValidationPerAction(input.validationResults ?? [], new Set(evidence.map(item => item.actionId)));
  if (clues.length) {
    sections.push(
      '其他验证线索（非验收依据，以修复后重新运行为准）：\n' +
      clues.slice(0, 8).map(vr => `- ${vr.actionId}: ${vr.status}（${vr.summary.slice(0, 80)}）`).join('\n'),
    );
  }
  return sections.join('\n\n');
}

/**
 * 判断是否可以安全复用原生外部会话 ID：
 * 同角色、同引擎、同模型来源与模型 ID、同连接身份、同权限上限、同工作目录才允许复用；
 * 跨模型、跨权限或跨引擎严禁盲目复用原生会话，必须走结构化摘要交接。
 */
export function canReuseNativeSession(
  previous: {
    role?: string;
    harnessId: HarnessId;
    modelSource?: 'native' | 'creaone';
    modelId?: string;
    connectionIdentity?: string;
    permissionCap?: string;
    cwd: string;
  },
  next: {
    role?: string;
    harnessId: HarnessId;
    modelSource?: 'native' | 'creaone';
    modelId?: string;
    connectionIdentity?: string;
    permissionCap?: string;
    cwd: string;
  },
): boolean {
  if (previous.harnessId !== next.harnessId) return false;
  if ((previous.role ?? '') !== (next.role ?? '')) return false;
  if ((previous.modelSource ?? 'native') !== (next.modelSource ?? 'native')) return false;
  if ((previous.modelId ?? '') !== (next.modelId ?? '')) return false;
  if ((previous.connectionIdentity ?? '') !== (next.connectionIdentity ?? '')) return false;
  if ((previous.permissionCap ?? '') !== (next.permissionCap ?? '')) return false;
  return previous.cwd === next.cwd;
}

/**
 * 压缩超长工具输出：折叠连续重复行，保留头部、尾部及关键错误行上下文，
 * 避免无意义的大段构建日志重复进入模型上下文。
 */
export function compactToolOutput(raw: string, maxChars = 6_000): { text: string; compacted: boolean; collapsedLines: number } {
  if (!raw || raw.length <= maxChars) return { text: raw, compacted: false, collapsedLines: 0 };
  const lines = raw.split(/\r?\n/u);
  const deduped: string[] = [];
  let collapsedLines = 0;
  let lastLine = '';
  let repeatCount = 0;
  const flushRepeat = () => {
    if (repeatCount > 1) {
      deduped.push(`…[以上相同内容连续重复 ${repeatCount} 次已折叠]…`);
      collapsedLines += repeatCount;
    }
    repeatCount = 0;
  };
  for (const line of lines) {
    if (line === lastLine && line.trim().length > 0) {
      repeatCount++;
      continue;
    }
    flushRepeat();
    deduped.push(line);
    lastLine = line;
  }
  flushRepeat();

  const joined = deduped.join('\n');
  if (joined.length <= maxChars) {
    return { text: joined, compacted: collapsedLines > 0, collapsedLines };
  }

  // 提取包含错误/失败/异常的关键行作为证据保留
  const errorLines: string[] = [];
  for (let i = 0; i < deduped.length; i++) {
    if (/\b(?:ERROR|FAIL(?:ED)?|Exception|Traceback|ERR!|SyntaxError|TypeError|AssertionError)\b|编译失败|错误|失败/u.test(deduped[i])) {
      errorLines.push(`L${i + 1}: ${deduped[i].slice(0, 220)}`);
      if (errorLines.length >= 16) break;
    }
  }
  const headBudget = Math.floor(maxChars * 0.35);
  const tailBudget = Math.floor(maxChars * 0.35);
  const head = joined.slice(0, headBudget);
  const tail = joined.slice(-tailBudget);
  const errorSection = errorLines.length
    ? `\n\n[关键错误摘录]\n${errorLines.join('\n')}\n\n`
    : `\n\n…[中间省略 ${joined.length - headBudget - tailBudget} 字符，如需查看请按范围读取]…\n\n`;
  return {
    text: head + errorSection + tail,
    compacted: true,
    collapsedLines,
  };
}

const incrementalBlockLabels: Record<string, string> = {
  requirement: '原始需求',
  plan_context: '规划与角色要求（含角色补充要求）',
  attachments: '附件清单与摘录',
};

/**
 * 返工沿用原实现会话时，决定各部分是否重发。需求、规划与角色要求、附件分别按各自的投递确认判断，互不推断：
 * 需求未变不能说明规划或角色补充未变；只有本线程已确认收到完全相同文本的块才跳过，其余完整发送。
 */
export function resolveIncrementalDelivery(input: {
  canReuseDelivered: boolean;
  skippedKeys: readonly string[];
  roleInstructions: string;
}): { requirementSkipped: boolean; attachmentsSkipped: boolean; roleInstructions: string } {
  const skipped = new Set(input.canReuseDelivered ? input.skippedKeys : []);
  const skippedLabels = [...skipped].map(key => incrementalBlockLabels[key] ?? key);
  const note = skippedLabels.length
    ? `[增量返工] 沿用原实现会话（以下未变化内容已在本线程中，不再重复注入：${skippedLabels.join('、')}）`
    : '';
  return {
    requirementSkipped: skipped.has('requirement'),
    attachmentsSkipped: skipped.has('attachments'),
    roleInstructions: [note, skipped.has('plan_context') ? '' : input.roleInstructions].filter(Boolean).join('\n\n'),
  };
}

/**
 * 投递确认只反映实际可见片段：角色要求或附件摘录被派单上限裁剪时，对应块按裁剪后的可见文本记录哈希，
 * 下一轮不会把线程没有看全的内容当成已知而跳过。未被裁剪的块保持按完整内容计算的哈希。
 */
export function recordVisibleFragments<T extends { pendingHashes: Record<string, string> }>(plan: T, visible: {
  roleClipped: boolean; roleText: string; excerptsClipped: boolean; attachmentsText: string;
}, digest: (content: string) => string): T {
  if (!visible.roleClipped && !visible.excerptsClipped) return plan;
  const pendingHashes = { ...plan.pendingHashes };
  if (visible.roleClipped && Object.hasOwn(pendingHashes, 'plan_context')) pendingHashes.plan_context = digest(visible.roleText);
  if (visible.excerptsClipped && Object.hasOwn(pendingHashes, 'attachments')) pendingHashes.attachments = digest(visible.attachmentsText);
  return { ...plan, pendingHashes };
}
