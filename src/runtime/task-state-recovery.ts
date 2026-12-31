import { workflowReviewEvidence } from '../../common/workflow-delivery.ts';
import { activeWorkflowStatuses, type HistoryEvent, type WorkflowRun, type PendingApprovalRecord } from '../shared/contract.ts';
import { redactSensitiveLogText, redactSensitiveStructuredText } from '../shared/redaction.ts';
import type { ContextBlock } from './context-delivery.ts';

/**
 * 外部引擎原生压缩与交接恢复时的任务状态补缺（默认关闭）。
 *
 * 只从来源白名单确定性提取，不调用模型、不新增持久化：用户目标与最新纠正、最近的失败证据与快照引用。
 * 补入内容只追加到本次交接末尾，不改写系统块，不重发整段历史，也不把工具输出当成新指令。
 * 内置压缩游标之前的历史已被摘要覆盖，不再作为缺项来源。
 */

export const TASK_STATE_MAX_BYTES = 1_500;
/** 各类条目数量上限：只补最小缺项，避免把近期历史整段搬回上下文。 */
const GOAL_LIMIT = 3;
const EVIDENCE_LIMIT = 3;
const ITEM_CHARS = 240;

export const TASK_STATE_BLOCK_KEYS = ['task_goal', 'task_open', 'task_evidence'] as const;

export interface TaskStateInput {
  /** 会话事件的轻量投影，按 seq 升序。 */
  events: readonly HistoryEvent[];
  /** 内置摘要已覆盖到的序号；不晚于它的历史不再补入。 */
  compactedBeforeSeq?: number;
  /** 本次用户输入所属轮次：当前正文总会送达，不再作为缺项重复。 */
  currentTurnId?: string;
  /** 本次请求正文：用于判断它是否仍归属历史任务。只参与边界判断，不代替 visible 覆盖检查。 */
  currentContent?: string;
  /** 用户明确引用的历史消息；存在时允许沿用该消息所在的任务段。 */
  replyToEventId?: string;
  sessionId?: string;
  /** 预算账本给出的候选起点，不是业务任务边界；会再按事件隔离。 */
  startTurnId?: string;
  visible?: readonly string[];
  pending?: readonly Pick<PendingApprovalRecord, 'sessionId' | 'turnId' | 'approvalId'>[];
  workflow?: WorkflowRun;
  /** 目标引擎是否可按事件序号回查；ACP 等不支持注入查询工具时为 false。 */
  historyLookup?: boolean;
  maxBytes?: number;
}

export interface TaskStateItems {
  goal: string[];
  open: string[];
  evidence: string[];
}

interface TaskGoalCandidate {
  seq: number;
  /** 脱敏后的完整展示文本，保留换行与缩进。 */
  content: string;
  /** 只用于完整覆盖比对，不用于展示。 */
  normalized: string;
  primary: boolean;
}

interface TaskStateDetails extends TaskStateItems {
  goalCandidates: TaskGoalCandidate[];
  omittedGoals: TaskGoalCandidate[];
}

interface RecoverySegment {
  /** 已确认归属本业务段的完整事件集合；晚到的旧轮次事件可按 turnId 归回，未标识事件不猜测。 */
  eventSeqs: Set<number>;
  turnIds: Set<string>;
  taskIds: Set<string>;
  lastTurnId?: string;
  lastUserContent?: string;
  lastInstruction?: string;
  /** 本业务段中按时间积累的用户要求与轮中纠正，用于绑定无动词的同名续发。 */
  instructionHistory: string[];
  ended: boolean;
  endKind?: 'completed' | 'aborted' | 'error';
  withdrawn: boolean;
  retryable: boolean;
}

interface RecoveryBoundary {
  eventSeqs: ReadonlySet<number>;
  turnIds: ReadonlySet<string>;
  taskIds: ReadonlySet<string>;
  includesWorkflow: boolean;
  withdrawnEventSeqs: ReadonlySet<number>;
}

type TaskInstructionKind = 'withdraw' | 'replace' | 'revise' | 'other';
interface TaskInstructionIntent {
  kind: TaskInstructionKind;
  withdrawnPrefix: boolean;
  clausesScanned: number;
}

function clip(text: unknown, max = ITEM_CHARS): string {
  if (typeof text !== 'string') return '';
  const line = redactSensitiveLogText(text).trim().replace(/\s+/gu, ' ');
  return line.length > max ? line.slice(0, max) + '…' : line;
}

const replacementLead = '(?:(?:请|麻烦|现在|先|我|我们|那|那就|帮我|给我)\\s*){0,3}';
const replacementVerb = '(?:取消|撤回|撤销|放弃|停止|终止|结束)';
const oldDeliverable = '(?:任务|需求|目标|报告|方案|计划|安排|工作|项目|请求|文档|文章|日报|周报|邮件|草稿|稿件|设计|实现)';
const replacementDirective = '(?:(?:请|麻烦|现在|那|先|我|我们|帮我|给我)\\s*){0,3}' +
  '(?:改做|改为做|改为|改成|重做|另做|换做|换成|重新(?:做|写|生成|制作)|(?:写|做|生成|制作)(?:一份|一个)?)';
const explicitTaskReplacements = [
  new RegExp(
    `^${replacementLead}${replacementVerb}[^，,。；;\\n]*${oldDeliverable}[^，,。；;\\n]*` +
    `(?:[，,。；;]|然后|并且?)\\s*${replacementLead}${replacementDirective}`,
    'u',
  ),
  new RegExp(
    `^${replacementLead}(?:不(?:要|用|再)?|别)(?:继续)?(?:做|写|处理|执行|生成|制作|整理)?` +
    `[^，,。；;\\n]*${oldDeliverable}[^，,。；;\\n]*了?[，,。；;]\\s*${replacementLead}${replacementDirective}`,
    'u',
  ),
  new RegExp(
    `^${replacementLead}[^，,。；;\\n]*${oldDeliverable}[^，,。；;\\n]*` +
    `(?:取消|撤回|撤销|不做了|不写了|不要了|放弃了|停止了)[，,。；;]\\s*${replacementLead}${replacementDirective}`,
    'u',
  ),
  new RegExp(
    `^${replacementLead}(?:改做|另做|另起(?:一个)?任务|换个(?:任务|需求)|换一个(?:任务|需求)|` +
    '开始(?:一个)?新任务|新任务[：:]|做另一件事)',
    'u',
  ),
  new RegExp(
    `^${replacementLead}${replacementVerb}(?:掉)?(?:刚才|之前|原来|原定|上一个|上轮|前面|当前)?` +
    '(?:的)?(?:任务|需求|目标|工作|项目)(?:了|吧|。|！|!|$)',
    'u',
  ),
  new RegExp(
    `^${replacementLead}(?:(?:当前|这个|这项|原定|现有|原来的?)(?:的)?)?` +
    '(?:任务|需求|目标|工作|项目|方案|计划)(?:改为|改成|换成|更换为|重做为|替换为)',
    'u',
  ),
  /^(?:(?:请|麻烦)\s*)?(?:把|将)(?:刚才|之前|原来|原定|上一个|上轮|当前|这个|这项)(?:的)?(?:任务|需求|目标|工作|项目|方案|计划)(?:改为|改成|换成|更换为|重做为|替换为)/u,
  /^(?:(?:请|麻烦)\s*)?(?:(?:继续|接着)(?:处理|做|写|修复|修改)?|(?:也|同时|一并)(?:请|麻烦)?(?:一起)?(?:修复|修改|处理|做|写)?)?(?:另|另一(?:个|篇|份|项|件)|其他|别的)[^。！？\n]{0,24}(?:项目|任务|文章|报告|方案|文档|功能|模块|文件)/u,
  /^(?:(?:那|先|就)\s*)?(?:算了|不(?:要|用)(?:再)?继续(?:处理|执行)?了?|别(?:再)?继续(?:处理|执行)?了?|不做了|别做了|停止(?:吧)?|取消(?:吧)?|结束吧?)(?:[，,。；;!！\s]*(?:不做了|别做了|不(?:要|用)(?:再)?继续(?:处理|执行)?了?|别(?:再)?继续(?:处理|执行)?了?|停止|取消|算了|结束吧?))*[。！!]*$/u,
  /^(?:(?:please|kindly)\s+)?(?:(?:continue|resume)\b[^.!?\n]{0,48}[,;\n]\s*(?:(?:but|then)\b\s*)?)?(?:cancel|withdraw|drop|stop|abandon)\b[^.!?\n]*\b(?:task|request|goal|report|plan|draft|document|deliverable)\b[^.!?\n]*(?:,|;|\n|\band\b|\bthen\b|\bbut\b)\s*(?:instead\s+)?(?:switch to|change to|do|write|make|create|redo)\b/iu,
  /^(?:(?:please|kindly)\s+)*(?:switch to|do (?:a )?different task|start (?:a )?new task|new task:)/iu,
];
const explicitTaskContinuations = [
  /^(?:请)?(?:继续|接着)核验[。！!]?$/u,
  /^(?:(?:请|麻烦|那|先|现在)\s*)*(?:继续|接着)(?:吧)?\s*(?:刚才|上面|上述|之前|前面|当前|原来?|同一个?|原任务|现有任务)/u,
  /^(?:(?:请|麻烦|那|先|现在)\s*)*(?:继续|接着)(?:处理|执行|完成|检查|修复|修改|核对|验证|测试|重跑|重试|整理|汇总|补充|追加|完善)(?:一下)?\s*(?:刚才|上面|上述|之前|前面)/u,
  /^(?:(?:请|麻烦|那|先|现在)\s*)*(?:继续|接着)(?:吧)?\s*(?:(?:处理|执行|完成|检查|修复|修改|核对|验证|测试|重跑|重试|整理|汇总|补充|追加|完善|写完|写下去|做|改)(?:一下|吧)?)?\s*(?:[，,。；;!！?？]|并|且|但|然后|$)/u,
  /^(?:(?:请|麻烦|那|先|现在)\s*)*(?:继续|接着)(?:修复|修改|检查|核对|验证|测试|处理)\s*(?:其他|别的)(?:文件|测试|用例|代码|模块|功能|任务)?/u,
  /^(?:(?:请|麻烦|那|先|现在|压缩后|恢复后|重连后|再次|再)\s*)*续(?:发|做|写)(?:处理|执行|完成|吧)?[。！!]?$/u,
  /^(?:再|另外)\s*(?:补充|追加|补上|补一条|补|加上|新增|再加).{0,16}(?:测试|用例|要求|约束|限制|检查|验证|回归|实现|文档|代码)/u,
  /^(?:(?:请|麻烦)\s*)?(?:以|按|按照|根据|基于)\s*(?:上面|上述|刚才|之前|前面|最新|同一)(?:的)?(?:要求|约束|限制|方案|计划|版本|决定|结果|结论|报错|错误|失败|测试|实现|文档|代码)[^。！？\n]{0,32}(?:为准|继续|接着|处理|执行|完成|检查|修复|修改|核对|验证|测试|补|改|调整)/u,
  /^(?:(?:请|麻烦)\s*)?(?:修复|检查|核对|重试|重跑|重新运行|验证|测试|处理|完成|修改|调整)(?:一下|一遍|一次)?(?:刚才|上面|上述|之前|前面)(?:的)?/u,
  /^(?:(?:请|麻烦)\s*)*(?:重新|再次)(?:验证|测试|运行|检查|修复|尝试|核对|处理|执行)(?:吧)?\s*(?:[，,。；;!！?？]|并|且|然后|$)/u,
  /^(?:(?:请|麻烦)\s*)*(?:重新|再次)(?:做|写|生成|制作|验证|测试|运行|检查|处理|执行|整理|汇总|核对|修复|尝试)(?:一遍|一次|一下)(?:[，,。；;]|并|且|然后|$)/u,
  /^(?:(?:请|麻烦)\s*)*(?:保留|沿用|维持|不要改|不改|别改|不要动|不动)(?:上面|上述|刚才|之前|前面|当前|原来?)的?(?:要求|约束|限制|方案|计划|任务|目标|做法|规则|接口|范围|结论|决定)/u,
  /^(?:(?:请|麻烦)\s*)?(?:把|将|对)?(?:刚才|上面|上述|之前|前面|上一个|上轮)(?:的)?[^。！？\n]{0,40}(?:修|改|调整|补|完善|处理|检查|验证|测试|重跑|重试|核对)/u,
  /^(?:(?:请|麻烦)\s*)?(?:把|将)?(?:当前|这个|这项)(?:的)?(?:任务|需求|目标|方案|实现|代码|文档|报告|测试)[^。！？\n]{0,32}(?:改为|改成|换成|调整|补充|加上|去掉|修复|修改)/u,
  /^(?:也|同时|一并)(?:请|麻烦)?(?:一起)?(?:把|将)?(?:刚才|上面|上述|之前|当前|这个|这项|原任务|现有任务)(?:的)?(?:问题|错误|失败|任务|实现|修改|调整|补充|测试|验证|处理)/u,
  /^(?:also|and also)\s+(?:add|append|include)\b[^.!?\n]{0,48}\b(?:test|case|check|constraint|requirement|validation)\b/iu,
  /^(?:(?:please|kindly)\s+)?(?:don't|do not|never)\s+(?:cancel|stop|drop|abandon|withdraw)\b[^.!?]{0,96}\b(?:continue|resume|keep going|proceed)\b/iu,
  /^(?:(?:please|kindly)\s+)?(?:don't|do not|never)\s+(?:start|begin|switch to)\s+(?:a\s+)?(?:new|different|another)\s+task\b[^.!?]{0,48}\b(?:continue|resume|keep going|proceed)\b/iu,
  /^(?:(?:请|麻烦)\s*)?(?:不要|别|不必|不|勿)(?:取消|撤回|撤销|停止|放弃|终止)[^，,。；;\n]{0,48}[，,。；;\s]+(?:继续|接着|保留|按原|仍按|补充|追加|加上|完善)/u,
  /^(?:(?:please|now)\s+)*(?:continue|resume|carry on|keep going|proceed)(?:\s+(?:with|on))?(?:\s+(?:it|that|this|the\s+(?:above|previous|current|existing|same)\s+(?:task|work|job|one)))?\s*(?:[.!?]|$)/iu,
  /^(?:(?:please|now)\s+)*(?:继续|接着)(?:做|改)(?:吧)?\s*(?:[，,。；;!！?？]|$)/u,
  /^(?:continue|resume)\s+(?:fixing|checking|verifying|writing|finishing|testing|processing)\s+(?:it|that|this)(?:\s*[.!?]|$)/iu,
  /^(?:continue|resume)\s+(?:fixing|checking|verifying|writing|finishing|testing|processing)\s+the\s+(?:above|previous|current|existing|same)\b/iu,
  /\b(?:based on|according to)\s+(?:the\s+)?(?:above|previous)\s+(?:task|plan|requirements?|constraints?|results?|findings?|failures?|errors?)\b/iu,
  /^(?:(?:please|now)\s+)*(?:re-?run|retry|verify again|test again|check again)\s+(?:the\s+)?(?:previous|last|failed|same|above)\b/iu,
] as const;

function rawInstructionText(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\r\n?/gu, '\n').trim() : '';
}

function instructionText(value: unknown): string {
  const raw = rawInstructionText(value);
  return raw ? redactSensitiveStructuredText(raw) : '';
}

const LOCAL_TASK_OBJECTS = [
  '报告', '文档', '文章', '方案', '计划', '草稿', '稿件', '设计', '页面', '界面',
  '表格', '清单', '代码', '实现', '配置',
] as const;

/** 对当前交付物的局部修改仍属于同一任务，不能按整任务替换隔离掉原目标与失败证据。 */
function locallyRevisesTask(content: string): boolean {
  const localObject = new RegExp(
    '(?:任务|报告|文档|文章|方案|计划|草稿|稿件|设计|页面|界面|表格|清单|代码|实现|配置)' +
    '(?:草稿)?(?:里的|中的|内的|的)[^，,。；;\\n]{0,16}' +
    '(?:标题|摘要|数据|内容|结构|格式|样式|字段|按钮|文案|章节|段落|接口|目录|逻辑|流程|范围|配置)',
    'u',
  );
  if (localObject.test(content) &&
      /(?:取消|删除|去掉|移除|改为|改成|换成|替换|更新|调整)/u.test(content)) {
    return true;
  }
  return /^(?:(?:请|麻烦)\s*)?(?:保留|保持|沿用|维持)[^，,。；;\n]{0,24}(?:结构|格式|主体|框架|其余|原有|当前)[^，,。；;\n]*(?:(?:[，,。；;\s]+(?:并|且|然后|再)?)|(?:并且?|且|然后|再))\s*(?:取消|删除|移除|去掉|把|将|改为|改成|替换|更新|调整)/u.test(content);
}

const taskWithdrawalLead =
  '(?:(?:请帮我|麻烦帮我|请|麻烦|帮我|那|先|就|现在|暂时)\\s*)*';
const taskWithdrawalReference =
  '(?:(?:刚才|刚刚|上面|上述|之前|前面|原来|原定|上一个|上轮|当前|这个|这项|这份|本次|现有|本)(?:的)?){1,3}';
const taskWithdrawalTarget = '(?:任务|需求|目标|工作|项目|方案|计划)';
const taskWithdrawalDescriptor =
  '(?:(?:正在进行的|正在运行中的|所有未完成的|' +
  `(?!(?:任务|需求|目标|工作|项目|方案|计划|的|中的))[^，,。；;\\n])){0,96}`;
const taskWithdrawalTail =
  '(?:[，,。；;\\s]*(?:不再继续|不再做|不再推进|不要继续|不继续|不用继续|无需继续|别继续|不做了|别做了|停一下|停止|取消|算了|结束)(?:了|吧)?)*[。.!！!?？]*';

/** 只在明确指向当前/刚才任务，或直接撤回“任务”本身时覆盖产品名词排除规则。 */
function explicitlyWithdrawsTask(value: string): boolean {
  const chineseVerb = new RegExp(
    `^${taskWithdrawalLead}(?:取消|停止|停掉|撤回|撤销|放弃|终止|结束|不做|别做|` +
    '不再继续|不再推进|不要继续|不继续|别继续|不用继续|无需继续|不再做)' +
    `(?:掉)?\\s*${taskWithdrawalReference}${taskWithdrawalDescriptor}${taskWithdrawalTarget}` +
    '(?:了|吧)?' + taskWithdrawalTail + '$',
    'u',
  );
  if (chineseVerb.test(value)) return true;
  const referencedTaskWork = new RegExp(
    `^${taskWithdrawalLead}(?:取消|停止|停掉|撤回|撤销|放弃|终止|结束|不做|别做|` +
    '不再继续|不再推进|不要继续|不继续|别继续|不用继续|无需继续|不再做)' +
    `(?:掉)?\\s*${taskWithdrawalReference}${taskWithdrawalDescriptor}${taskWithdrawalTarget}` +
    '(?:中的|的)\\s*(?:[^，,。；;！？!?\\n]{0,16})?' +
    '(?:工作|开发|处理|执行|内容|事项|部分)(?:了|吧)?' +
    taskWithdrawalTail + '$',
    'u',
  );
  if (referencedTaskWork.test(value)) return true;
  const chineseObjectFirst = new RegExp(
    `^${taskWithdrawalLead}(?:把|将)?\\s*${taskWithdrawalReference}` +
    `${taskWithdrawalDescriptor}${taskWithdrawalTarget}(?:(?:先|暂时|现在|就)\\s*)?` +
    '(?:停掉|停止|取消|撤回|撤销|放弃|终止|结束|不做了|别做了|不做|不继续|不用继续|' +
    '不再继续|不再做|不推进|不再推进|暂停|停一下|停了)(?:一下|了|吧|啊)*' +
    '(?:[，,。；;\\s]*(?:不用继续|不再继续|不再做|别继续|算了|结束)(?:了|吧)?)?' +
    '[。.!！!?？]*$',
    'u',
  );
  if (chineseObjectFirst.test(value)) return true;
  const direct = new RegExp(
    `^${taskWithdrawalLead}(?:取消|停止|停掉|撤回|撤销|放弃|终止|结束|不做|别做)(?:掉)?\\s*` +
    `${taskWithdrawalTarget}(?:了|吧)?${taskWithdrawalTail}$`,
    'u',
  );
  if (direct.test(value)) return true;
  const englishDescriptor =
    '(?:(?!(?:task|request|goal|work|project|job|plan|of)\\b|\\w+[\'’]s\\b)[^.!?\\n]){0,96}';
  const englishVerb = new RegExp(
    '^(?:(?:please|kindly)\\s+)*(?:(?:cancel|stop|withdraw|drop|abandon|terminate|end)' +
    '(?:\\s+continuing)?|(?:do not|don\'t|never)\\s+continue)\\s+(?:the\\s+)?' +
    '(?:current|this|that|previous|last|above|existing|same)\\b' +
    `${englishDescriptor}\\b(?:task|request|goal|work|project|job|plan)\\b` +
    '(?:[，,；;\\s]*(?:do not continue|don\'t continue|no longer continue|stop|end|done))*' +
    '[.!?。！？]*$',
    'iu',
  );
  if (englishVerb.test(value)) return true;
  return /^(?:(?:please|kindly)\s+)*(?:cancel|stop|withdraw|drop|abandon|terminate|end)(?:\s+(?:it|this|that|the\s+(?:task|request|goal|work|project|job|plan)))?[.!?。！？]*$/iu.test(value);
}

const HARD_CLAUSE_DELIMITER = /[，,。；;\n]+|\.(?=\s|$)/gu;
const INNER_CLAUSE_CONNECTOR = /(?<![不别未勿])再|然后|并且?|且|接着|但(?:是)?|不过|\band then\b|\bthen\b/giu;
const PRIOR_WITHDRAWAL_CONFIRM_TAIL =
  /^(?:(?:请|麻烦|那|先|就|现在|暂时)\s*)*(?:不再做|不再推进|不用继续|无需继续|不推进|停一下|暂停|别继续|算了|结束|不再继续|no longer continue|don't continue|do not continue|done|stop|end)(?:了|吧|啊)?[。.!！?？]*$/iu;

/** 单原子子句撤回判定（严格无递归，O(len(atom))）。 */
function isAtomicWithdrawal(atom: string, hasPriorWithdrawal: boolean): boolean {
  const value = atom.trim();
  if (!value || locallyRevisesTask(value)) return false;
  if (/^(?:(?:请|麻烦|那|先|现在)\s*)*(?:不要|别|不必|勿|请勿|不得)[^，,。；;\n]*(?:取消|停止|撤回|撤销|放弃|终止)/u.test(value)) {
    return false;
  }
  if (/^(?:继续|接着)(?:\s|[，,。；;!！?？]|$)/u.test(value)) return false;
  if (hasPriorWithdrawal && PRIOR_WITHDRAWAL_CONFIRM_TAIL.test(value)) return true;
  if (explicitlyWithdrawsTask(value)) return true;
  // “停止自动发送”“取消按钮禁用状态”是在描述要处理的产品能力，不是撤回当前 Agent 任务。
  if (/(?:按钮|状态|字段|接口|构建|测试|导出|导入|功能|模块|自动|发送|通知|定时|开关|禁用|启用|超时|关闭|限制|校验|日志|缓存|服务|页面|界面|配置)/u.test(value) ||
      /\b(?:button|status|field|interface|build|test|export|import|function|feature|module|automatic|auto|send|notify|schedule|switch|disable|enable|timeout|close|limit|validation|log|cache|service|page|config)\b/iu.test(value)) {
    return false;
  }
  if (/(?:改做|改为|改成|重做|另做|换做|换成|替换为|更新为|调整为|重新(?:做|写|生成|制作))/u.test(value)) {
    return false;
  }
  if (/(?:任务|需求|目标|工作|项目|方案|计划)(?:了|吧)?[。！!]*$/u.test(value)) return false;
  const simpleChineseWithdraw =
    /^(?:(?:请|麻烦|那|先|就|现在|暂时)\s*)*(?:算了|不(?:要|用|再)?继续(?:处理|执行)?了?|别(?:再)?继续(?:处理|执行)?了?|不(?:做|执行|处理)了?|别(?:做|执行|处理)了?|取消|停止|停掉|撤回|撤销|放弃|终止|结束)(?:掉)?(?:了|吧|啊)?[。.!！?？]*$/u;
  if (simpleChineseWithdraw.test(value)) return true;
  return /^(?:(?:请|麻烦|那|先|就|现在|暂时)\s*)*(?:取消|停止|停掉|撤回|撤销|放弃|终止|结束)(?:掉)?\s*(?![^，,。；;！？!?\n]*(?:自动|发送|同步|迁移|创建|执行|清理|发布|部署|定时))[^，,。；;！？!?\n]{1,64}(?:报告|文档|文章|方案|计划|草稿|稿件|邮件|日报|周报|设计)(?:了|吧)?[。.!！!?？]*$/u.test(value);
}

/**
 * #1 & S3：两级流式线性扫描分类任务意图，彻底消除前后缀组合与递归导致的指数退化。
 * 外层按硬标点切分，内层按句内连接词切分，单遍游标扫描并在撤回后出现非撤回子句时短路为 replace。
 */
function classifyTaskInstruction(content: string): TaskInstructionIntent {
  const value = content.trim();
  if (!value) return { kind: 'other', withdrawnPrefix: false, clausesScanned: 0 };
  if (locallyRevisesTask(value)) return { kind: 'other', withdrawnPrefix: false, clausesScanned: 1 };

  const negatedReplacement =
    /(?:不要|别|不)(?:再)?(?:取消|停止|撤回|撤销|放弃|终止)[^，,。；;\n]*[，,。；;\n]\s*(?:改做|改为|改成|重做|另做|换做|换成)/u;
  const hasNegatedWithdraw =
    /^(?:(?:请|麻烦|那|先|现在)\s*)*(?:不要|别|不必|勿|请勿|不得)[^，,。；;\n]*(?:取消|停止|撤回|撤销|放弃|终止)/u.test(value);
  const startsWithContinue = /^(?:继续|接着)(?:\s|[，,。；;!！?？]|$)/u.test(value);

  let sawWithdrawal = false;
  let sawNonWithdrawal = false;
  let clausesScanned = 0;

  if (!hasNegatedWithdraw && !startsWithContinue) {
    HARD_CLAUSE_DELIMITER.lastIndex = 0;
    let outerStart = 0;
    const scanHardSegment = (segment: string): boolean => {
      const trimmedSeg = segment.trim();
      if (!trimmedSeg) return false;
      INNER_CLAUSE_CONNECTOR.lastIndex = 0;
      let innerStart = 0;
      const visitAtom = (rawAtom: string): boolean => {
        const atom = rawAtom.trim();
        if (!atom) return false;
        clausesScanned++;
        if (isAtomicWithdrawal(atom, sawWithdrawal)) {
          sawWithdrawal = true;
          return false;
        }
        // 单独“撤回后仍接非撤回业务词”立即短路判定为 replace，避免继续扫描后续长文。
        sawNonWithdrawal = true;
        return sawWithdrawal;
      };
      let innerMatch: RegExpExecArray | null;
      while ((innerMatch = INNER_CLAUSE_CONNECTOR.exec(trimmedSeg)) !== null) {
        if (visitAtom(trimmedSeg.slice(innerStart, innerMatch.index))) return true;
        innerStart = innerMatch.index + innerMatch[0].length;
      }
      return visitAtom(trimmedSeg.slice(innerStart));
    };

    let outerMatch: RegExpExecArray | null;
    let shortCircuited = false;
    while ((outerMatch = HARD_CLAUSE_DELIMITER.exec(value)) !== null) {
      if (scanHardSegment(value.slice(outerStart, outerMatch.index))) {
        shortCircuited = true;
        break;
      }
      outerStart = outerMatch.index + outerMatch[0].length;
    }
    if (!shortCircuited) {
      scanHardSegment(value.slice(outerStart));
    }
    if (sawWithdrawal && !sawNonWithdrawal) {
      return { kind: 'withdraw', withdrawnPrefix: true, clausesScanned };
    }
    if (sawWithdrawal && sawNonWithdrawal) {
      return { kind: 'replace', withdrawnPrefix: true, clausesScanned };
    }
  }

  // 非“撤回前置”路径再检查显式替换与修订规则（单遍正则无递归）。
  const uiCancellation =
    /^(?:(?:请|麻烦)\s*)?(?:取消|停止|撤回|撤销|放弃|终止)[^，,。；;\n]*(?:按钮|状态|字段|接口|构建|测试|导出|导入|提交|步骤|流程|文案|样式|配置)/u;
  const continuesOtherFiles =
    /^(?:(?:请|麻烦)\s*)?(?:继续|接着)(?:修复|修改|检查|核对|验证|测试|处理).{0,32}(?:其他|别的)(?:文件|测试|用例|代码)/u.test(value) &&
    !/(?:改做|改为做|改为|改成|重做|另做|换做|换成)/u.test(value);
  if (!negatedReplacement.test(value) && !continuesOtherFiles && !uiCancellation.test(value)) {
    const stripped = value.replace(
      /^(?:(?:请|麻烦)\s*)?(?:继续|接着)[^，,。；;\n]{0,24}[，,。；;\n]+\s*(?:但|但是|不过|然后)?\s*/u,
      '',
    );
    const candidates = stripped && stripped !== value ? [value, stripped] : [value];
    if (candidates.some(candidate => !negatedReplacement.test(candidate) && !uiCancellation.test(candidate) &&
      explicitTaskReplacements.some(pattern => pattern.test(candidate)))) {
      return { kind: 'replace', withdrawnPrefix: false, clausesScanned: Math.max(1, clausesScanned) };
    }
  }
  if (revisesTask(value)) {
    return { kind: 'revise', withdrawnPrefix: false, clausesScanned: Math.max(1, clausesScanned) };
  }
  return { kind: 'other', withdrawnPrefix: false, clausesScanned: Math.max(1, clausesScanned) };
}

function revisesTask(content: string): boolean {
  if (locallyRevisesTask(content)) return false;
  if (/(?:不要|别|不)(?:再)?(?:取消|停止|撤回|撤销|放弃|终止)[^，,。；;\n]*[，,。；;\n]\s*(?:改做|改为|改成|重做|另做|换做|换成)/u.test(content)) {
    return true;
  }
  const lead = '(?:(?:请|麻烦|那|先|现在|然后|但|不过|而是|instead|then|but)\\s*){0,3}';
  const taskRevision = new RegExp(
    `^${lead}(?:改做|改为做|改为|改成|重做|另做|换做|换成|` +
    '(?:把|将)(?:刚才|之前|原来|原定|上一个|上轮|当前|这个|这项)?(?:的)?' +
    '(?:任务|需求|目标|工作|项目|方案|计划)(?:改为|改成|换成|更换为|重做为|替换为)|' +
    '(?:switch|change)\\s+to\\b|rewrite\\b)',
    'iu',
  );
  return content.split(/[，,。；;\n]+/u).some(segment => taskRevision.test(segment.trim()));
}

function normalizedNamedTarget(value: string): string {
  return value.trim()
    .replace(/^(?:the|a|an)\s+/iu, '')
    .replace(/[。！？!?.,]+$/u, '')
    .trim();
}

function targetOccursAt(text: string, index: number, target: string): boolean {
  const asciiWord = /[A-Za-z0-9_]/u;
  const before = target[0] && asciiWord.test(target[0]) ? text[index - 1] : undefined;
  const after = target.at(-1) && asciiWord.test(target.at(-1)!) ? text[index + target.length] : undefined;
  return !(before && asciiWord.test(before)) && !(after && asciiWord.test(after));
}

function targetClauseAffinity(content: string, target: string): 'positive' | 'negative' | undefined {
  const needle = normalizedNamedTarget(target);
  if (needle.length < 2) return undefined;
  const lowerContent = content.toLowerCase();
  const lowerTarget = needle.toLowerCase();
  let searched = 0;
  let foundNegative = false;
  while (searched <= lowerContent.length - lowerTarget.length) {
    const index = lowerContent.indexOf(lowerTarget, searched);
    if (index < 0) return foundNegative ? 'negative' : undefined;
    searched = index + Math.max(1, lowerTarget.length);
    if (!targetOccursAt(lowerContent, index, lowerTarget)) continue;
    // 同一分句里目标前的否定指令不能证明这是要继续的交付物；“不要删除数据，只写迁移说明”
    // 不能因为共同出现“删除”就把“继续删除”接回旧任务。
    const clauseStart = [...lowerContent.slice(0, index)
      .matchAll(/[，,。；;！？!?\n]+|(?:但是?|不过|而是|而|并且?|同时|然后|只)|\b(?:but|then|and|instead)\b/giu)]
      .map(match => (match.index ?? 0) + match[0].length)
      .at(-1) ?? 0;
    const prefix = lowerContent.slice(clauseStart, index);
    if (/(?:不要|别|不必|请勿|勿|不得|禁止|不能|不可|无需|不用|不(?:再)?(?:删除|改|写|做|使用|动|碰|提交|发布|继续)|\b(?:do\s+not|don't|never|avoid|without|not)\b)/iu.test(prefix)) {
      foundNegative = true;
      continue;
    }
    return 'positive';
  }
  return foundNegative ? 'negative' : undefined;
}

function continuesTask(
  content: string,
  previousInstructions: readonly string[] = [],
  precomputedIntent?: TaskInstructionIntent,
): boolean {
  const intent = precomputedIntent ?? classifyTaskInstruction(content);
  if (intent.kind === 'replace') return false;
  if (locallyRevisesTask(content)) {
    if (/(?:当前|这个|这项|本)?(?:任务|需求|目标)/u.test(content)) return previousInstructions.length > 0;
    const anchors = LOCAL_TASK_OBJECTS.filter(object => content.includes(object));
    return anchors.length > 0 &&
      previousInstructions.some(instruction => anchors.some(anchor => instruction.includes(anchor)));
  }
  if (explicitTaskContinuations.some(pattern => pattern.test(content))) return true;
  // “继续中文日报”没有动词，但完整复说当前有效要求的主题仍可高置信归回。
  const chineseNamed = /^(?:(?:请|麻烦|那|先|现在)\s*)*(?:继续|接着)\s*(.+)$/u.exec(content);
  const englishNamed = /^(?:(?:please|now)\s+)*(?:continue|resume)\s+(?:(?:fixing|checking|verifying|writing|finishing|testing|processing)\s+)?(.+?)[.!?]*$/iu.exec(content);
  const namedTarget = (chineseNamed?.[1] ?? englishNamed?.[1])
    ?.split(/[，,。；;！？!?\n]+|并且?|同时|然后|但是?|\band\b|\bthen\b|\bbut\b/iu)[0]
    ?.trim();
  const chineseObject = chineseNamed
    ? namedTarget?.replace(/^(?:继续)?(?:处理|执行|完成|检查|修复|修改|核对|验证|测试|重跑|重试|整理|汇总|补充|追加|完善|写|做|生成|制作|分析|删除)/u, '').trim()
    : undefined;
  const target = chineseNamed ? chineseObject : namedTarget;
  if (!target || /(?:完全不同的|全新的|另一个|另一篇|\b(?:new|different|another|completely new)\b)/iu.test(target)) {
    return false;
  }
  // 从最新纠正往前核对；明确的修订会覆盖更早的目标，“继续中文日报”可以用同轮
  // “改为写中文日报”作为依据，但旧英文目标不能穿透这次修订。
  for (let index = previousInstructions.length - 1; index >= 0; index--) {
    const instruction = previousInstructions[index];
    const affinity = targetClauseAffinity(instruction, target);
    if (affinity === 'positive') return true;
    if (affinity === 'negative' || revisesTask(instruction)) return false;
  }
  return false;
}

function payloadTurnId(event: HistoryEvent): string | undefined {
  return typeof event.payload.turnId === 'string' && event.payload.turnId
    ? event.payload.turnId : undefined;
}

function taskParentTurnId(event: HistoryEvent): string | undefined {
  const task = event.payload.task;
  if (!task || typeof task !== 'object') return undefined;
  const parentTurnId = (task as { parentTurnId?: unknown }).parentTurnId;
  return typeof parentTurnId === 'string' && parentTurnId ? parentTurnId : undefined;
}

function eventTaskId(event: HistoryEvent): string | undefined {
  if (typeof event.payload.taskId === 'string' && event.payload.taskId) return event.payload.taskId;
  const task = event.payload.task;
  if (!task || typeof task !== 'object') return undefined;
  const id = (task as { id?: unknown }).id;
  return typeof id === 'string' && id ? id : undefined;
}

function eventCallId(event: HistoryEvent): string | undefined {
  const callId = event.payload.callId;
  return typeof callId === 'string' && callId ? callId : undefined;
}

/** 同一 taskId 的父轮次必须唯一；冲突时保留歧义标记，不能让晚到事件按顺序挑一个归属。 */
function taskParents(events: readonly HistoryEvent[]): Map<string, string | null> {
  const parents = new Map<string, string | null>();
  for (const event of events) {
    const taskId = eventTaskId(event);
    const parentTurnId = taskParentTurnId(event);
    if (!taskId || !parentTurnId) continue;
    const existing = parents.get(taskId);
    if (existing !== undefined && existing !== parentTurnId) parents.set(taskId, null);
    else parents.set(taskId, parentTurnId);
  }
  return parents;
}

function eventReplyTargetId(event: HistoryEvent): string | undefined {
  const projected = event.payload.replyToMessageId;
  if (typeof projected === 'string' && projected) return projected;
  const replyTo = event.payload.replyTo;
  if (!replyTo || typeof replyTo !== 'object') return undefined;
  const messageId = (replyTo as { messageId?: unknown }).messageId;
  return typeof messageId === 'string' && messageId ? messageId : undefined;
}

function sameInstruction(left: string | undefined, right: string): boolean {
  return Boolean(left && right && left === right);
}

function retryableTurnError(payload: HistoryEvent['payload']): boolean {
  // 明确未知结果、已有副作用或只能恢复后核对时，不得把原样重发当成安全重放。
  if (payload.outcomeStatus === 'outcome_unknown' || payload.sideEffectsObserved === true ||
      payload.recoveryMode === 'resume_or_inspect' || payload.recoveryMode === 'fix_config') {
    return false;
  }
  if (payload.recoveryMode === 'retry_original') return true;
  if (payload.outcomeStatus === 'failed') return payload.confirmedZeroExecution === true;
  return payload.interrupted === true || payload.recoverable === true;
}

function closesWorkflow(run: WorkflowRun): boolean {
  return run.status === 'completed' || run.status === 'cancelled' ||
    (run.status === 'halted' && (run.haltReason === 'user_rejected' || run.haltReason === 'plan_changed'));
}

/** 松手前是否发生了需要重新核对业务上下文的恢复边界；正文归属仍由 taskBoundary 决定。 */
export function isTaskStateRecoverySignal(event: HistoryEvent): boolean {
  if (event.type === 'turn_error') return true;
  if (event.type === 'turn_completed') {
    return event.payload.finishReason === 'aborted' || event.payload.awaitingWorkers === true;
  }
  if (event.type === 'task_completed') {
    const task = event.payload.task;
    const status = task && typeof task === 'object' ? (task as { status?: unknown }).status : undefined;
    return status === 'failed' || status === 'cancelled';
  }
  return false;
}

export function taskBoundary(input: TaskStateInput, scoped: readonly HistoryEvent[]): RecoveryBoundary | undefined {
  const currentText = rawInstructionText(input.currentContent);
  const currentContent = currentText;
  const currentIntent = input.currentContent !== undefined
    ? classifyTaskInstruction(currentText)
    : undefined;
  const withdrawalIntent = currentIntent?.kind === 'withdraw';
  const replacementIntent = currentIntent?.kind === 'replace';
  const withdrawnEventSeqs = new Set<number>();
  const workflow = input.workflow;
  const parentByTaskId = taskParents(scoped);
  const ownedTurnId = (event: HistoryEvent): string | undefined => {
    const explicitParent = taskParentTurnId(event);
    if (explicitParent) return explicitParent;
    const taskId = eventTaskId(event);
    if (taskId && parentByTaskId.has(taskId)) return parentByTaskId.get(taskId) ?? undefined;
    const rawTurnId = payloadTurnId(event);
    if (rawTurnId && parentByTaskId.has(rawTurnId)) return parentByTaskId.get(rawTurnId) ?? undefined;
    return rawTurnId;
  };
  const hasExplicitReplyTarget = Boolean(
    input.replyToEventId && scoped.some(event => event.id === input.replyToEventId),
  );
  const belongsCurrentTurn = (event: HistoryEvent) =>
    Boolean(input.currentTurnId && ownedTurnId(event) === input.currentTurnId);
  const exactAnchor = input.startTurnId
    ? scoped.find(event => !belongsCurrentTurn(event) && ownedTurnId(event) === input.startTurnId)
    : undefined;
  // 旧账本锚点可能早于投影窗口或属于没有用户消息的工作流；后续若已出现另一轮明确要求，
  // 仍要从那个业务段开始判断，不能因为找不到旧锚点就永久阻断新任务的恢复。
  const laterAnchor = input.startTurnId
    ? scoped.find(event => !belongsCurrentTurn(event) &&
        (event.type === 'user_message' || event.type === 'turn_instruction') &&
        ownedTurnId(event) !== input.startTurnId)
    : scoped.find(event => !belongsCurrentTurn(event));
  const anchor = exactAnchor ?? laterAnchor;
  if (!anchor && !hasExplicitReplyTarget) {
    if (!workflow || workflow.sessionId !== input.sessionId || workflow.turnId !== input.startTurnId ||
        closesWorkflow(workflow) || withdrawalIntent || replacementIntent) return undefined;
    if (input.currentContent !== undefined && !continuesTask(currentText, [], currentIntent)) return undefined;
    return {
      eventSeqs: new Set(), turnIds: new Set([workflow.turnId]), taskIds: new Set(),
      includesWorkflow: true, withdrawnEventSeqs,
    };
  }
  const replayStartSeq = hasExplicitReplyTarget ? Number.NEGATIVE_INFINITY : anchor!.seq;
  const byEventId = new Map<string, RecoverySegment>();
  const byTurnId = new Map<string, RecoverySegment>();
  const byTaskId = new Map<string, RecoverySegment>();
  const byCallId = new Map<string, RecoverySegment>();
  let active: RecoverySegment | undefined;
  const createSegment = (
    event: HistoryEvent,
    turnId: string | undefined,
    makeActive: boolean,
  ): RecoverySegment => {
    const segment: RecoverySegment = {
      eventSeqs: new Set([event.seq]),
      turnIds: new Set(turnId ? [turnId] : []),
      taskIds: new Set(),
      instructionHistory: [],
      ...(turnId ? { lastTurnId: turnId } : {}),
      ended: false,
      withdrawn: false,
      retryable: false,
    };
    if (turnId) byTurnId.set(turnId, segment);
    if (makeActive) active = segment;
    return segment;
  };
  const begin = (event: HistoryEvent, turnId = ownedTurnId(event)): RecoverySegment =>
    createSegment(event, turnId, true);
  const beginDetached = (event: HistoryEvent, turnId = ownedTurnId(event)): RecoverySegment =>
    createSegment(event, turnId, false);
  const attachTurn = (segment: RecoverySegment, turnId: string | undefined) => {
    if (!turnId) return;
    segment.turnIds.add(turnId);
    segment.lastTurnId = turnId;
    byTurnId.set(turnId, segment);
  };
  const attachTask = (segment: RecoverySegment, taskId: string | undefined) => {
    if (!taskId) return;
    segment.taskIds.add(taskId);
    if (!byTaskId.has(taskId)) byTaskId.set(taskId, segment);
  };
  const reopen = (segment: RecoverySegment) => {
    segment.ended = false;
    segment.endKind = undefined;
    segment.retryable = false;
    active = segment;
  };
  const withdraw = (segment: RecoverySegment) => {
    segment.ended = true;
    segment.endKind = undefined;
    segment.withdrawn = true;
    segment.retryable = false;
  };
  for (const event of scoped) {
    if (event.seq < replayStartSeq) continue;
    if (belongsCurrentTurn(event)) continue;
    const rawContent = rawInstructionText(event.payload.content);
    const content = rawContent;
    const turnId = ownedTurnId(event);
    const taskId = eventTaskId(event);
    const callId = eventCallId(event);
    const first = event === anchor;
    let instructionSegment: RecoverySegment | undefined;
    if (event.type === 'user_message' || event.type === 'turn_instruction') {
      const eventIntent = classifyTaskInstruction(rawContent);
      const isWithdrawEvent = eventIntent.kind === 'withdraw';
      const isReplaceEvent = eventIntent.kind === 'replace';
      if (isWithdrawEvent) withdrawnEventSeqs.add(event.seq);
      const replyTargetId = eventReplyTargetId(event);
      const historicalReply = replyTargetId ? byEventId.get(replyTargetId) : undefined;
      const mappedInstruction = event.type === 'turn_instruction' && turnId
        ? byTurnId.get(turnId) : undefined;
      if (mappedInstruction) {
        // steer 的 turn_instruction 可能晚于下一业务段到达；按 turnId 归回原段，不能污染当前 active。
        if (isWithdrawEvent) {
          withdraw(mappedInstruction);
          instructionSegment = mappedInstruction;
        } else if (isReplaceEvent) {
          // 同轮 steer 明确替换目标时切断旧目标与失败；历史轮次只建立独立段，不劫持当前 active。
          instructionSegment = mappedInstruction === active
            ? begin(event, turnId) : beginDetached(event, turnId);
        } else {
          instructionSegment = mappedInstruction;
        }
      } else if (event.type === 'turn_instruction') {
        const foreignTurnInstruction = Boolean(
          turnId && active?.lastTurnId && turnId !== active.lastTurnId,
        );
        if (foreignTurnInstruction) {
          // 投影窗口可能已越过旧轮次的起始事件；带其他 turnId 的迟到指令无法回挂时宁可不恢复。
          instructionSegment = undefined;
        } else if (isWithdrawEvent) {
          instructionSegment = historicalReply ?? active ?? begin(event, turnId);
          withdraw(instructionSegment);
          attachTurn(instructionSegment, turnId);
        } else if (isReplaceEvent) {
          instructionSegment = begin(event, turnId);
        } else if (active?.withdrawn) {
          instructionSegment = begin(event, turnId);
        } else {
          const sameTurn = Boolean(turnId && active?.lastTurnId === turnId);
          if (!first && active && !sameTurn && active.ended &&
              !continuesTask(rawContent, active.instructionHistory, eventIntent)) {
            begin(event, turnId);
          } else if (!active) {
            begin(event, turnId);
          }
          reopen(active!);
          attachTurn(active!, turnId);
          instructionSegment = active;
        }
      } else {
        const crossesClosedWorkflow = Boolean(
          active && turnId && active.lastTurnId !== turnId && workflow &&
          workflow.sessionId === input.sessionId && active.turnIds.has(workflow.turnId) &&
          closesWorkflow(workflow),
        );
        // 用户在当前消息中明确撤回或替换目标时，即使同时引用了旧消息，也不能接回旧任务。
        if (isWithdrawEvent) {
          instructionSegment = historicalReply ?? active ?? begin(event, turnId);
          withdraw(instructionSegment);
          attachTurn(instructionSegment, turnId);
        } else if (isReplaceEvent) {
          instructionSegment = begin(event, turnId);
        } else if (historicalReply && !historicalReply.withdrawn) {
          reopen(historicalReply);
          attachTurn(active!, turnId);
          instructionSegment = active;
        } else if (historicalReply?.withdrawn) {
          instructionSegment = begin(event, turnId);
        } else if (crossesClosedWorkflow) {
          instructionSegment = begin(event, turnId);
        } else {
          const sameTurn = Boolean(turnId && active?.lastTurnId === turnId);
          const retry = active && (active.endKind === 'aborted' ||
            (active.endKind === 'error' && active.retryable)) &&
            (sameInstruction(active.lastUserContent, content) ||
              sameInstruction(active.lastInstruction, content));
          const linked = Boolean(!active?.withdrawn && continuesTask(rawContent, active?.instructionHistory, eventIntent)) || Boolean(retry);
          if ((active && ((active.ended || !sameTurn) && !linked)) || active?.withdrawn) {
            begin(event, turnId);
          } else if (!active) {
            begin(event, turnId);
          } else {
            attachTurn(active, turnId);
          }
          reopen(active!);
          instructionSegment = active;
        }
      }
      if (instructionSegment) {
        if (event.type === 'user_message' && !isWithdrawEvent) {
          instructionSegment.lastUserContent = rawContent;
        } else if (event.type === 'turn_instruction' && !mappedInstruction && !isWithdrawEvent) {
          attachTurn(instructionSegment, turnId);
        }
        if (!isWithdrawEvent) {
          instructionSegment.lastInstruction = rawContent;
          if (rawContent) instructionSegment.instructionHistory.push(rawContent);
        }
      }
    }
    let joined = event.type === 'user_message' || event.type === 'turn_instruction'
      ? instructionSegment
      : callId && byCallId.has(callId) ? byCallId.get(callId)
      : taskId ? byTaskId.get(taskId) ?? (turnId ? byTurnId.get(turnId) : undefined)
        : turnId ? byTurnId.get(turnId) ?? byTaskId.get(turnId) : first ? active : undefined;
    if (!joined && first && turnId) joined = begin(event, turnId);
    if (joined) {
      joined.eventSeqs.add(event.seq);
      if (event.id) byEventId.set(event.id, joined);
      attachTask(joined, taskId);
      if (event.type === 'tool_call' && callId) byCallId.set(callId, joined);
      const rawTurnId = payloadTurnId(event);
      const terminalForSegment = !rawTurnId || rawTurnId === joined.lastTurnId;
      if (terminalForSegment && event.type === 'turn_error') {
        joined.ended = true;
        joined.endKind = 'error';
        joined.retryable = retryableTurnError(event.payload);
      } else if (terminalForSegment && event.type === 'turn_completed') {
        joined.ended = true;
        joined.endKind = event.payload.finishReason === 'aborted' ? 'aborted' : 'completed';
        joined.retryable = joined.endKind === 'aborted';
      }
    }
  }

  if (input.replyToEventId && !byEventId.has(input.replyToEventId)) return undefined;
  const referenced = input.replyToEventId ? byEventId.get(input.replyToEventId) : undefined;
  const resolved = referenced ?? active;
  if (!resolved) return undefined;
  if (resolved.withdrawn || withdrawalIntent) return undefined;
  const includesWorkflow = Boolean(workflow && workflow.sessionId === input.sessionId &&
    resolved.turnIds.has(workflow.turnId));
  if (includesWorkflow && closesWorkflow(workflow!)) {
    return undefined;
  }
  if (input.currentContent !== undefined && !referenced) {
    const retry = (resolved.endKind === 'aborted' ||
      (resolved.endKind === 'error' && resolved.retryable)) &&
      (sameInstruction(resolved.lastUserContent, currentContent) ||
        sameInstruction(resolved.lastInstruction, currentContent));
    if (replacementIntent && !retry) return undefined;
    if (!continuesTask(currentText, resolved.instructionHistory, currentIntent) && !retry) return undefined;
  }
  if (replacementIntent && referenced) {
    const retry = (resolved.endKind === 'aborted' ||
      (resolved.endKind === 'error' && resolved.retryable)) &&
      (sameInstruction(resolved.lastUserContent, currentContent) ||
        sameInstruction(resolved.lastInstruction, currentContent));
    if (!retry) return undefined;
  }
  return {
    eventSeqs: resolved.eventSeqs,
    turnIds: resolved.turnIds,
    taskIds: resolved.taskIds,
    includesWorkflow,
    withdrawnEventSeqs,
  };
}

function firstMeaningfulLine(text: unknown): string {
  return boundedLines(text).find(line => !isZeroFailureOnly(line)) ?? '';
}

const warningLine = /^\s*(?:warn(?:ing)?\b|\[warn(?:ing)?\]|⚠)/iu;
const detailedFailureLine = /\b[A-Z][A-Za-z0-9_]*(?:Error|Exception)\b|\bpanicked\b|\bpanic\s*:|\berror(?:\s*\[[A-Z]+\d+\])?\s*:|\berror\s+(?:TS|CS)\d+\b|\b(?:npm\s+ERR!|ERR_[A-Z0-9_]+)\b/u;
const strongFailureLine = /(?:^\s*---\s*FAIL\b|^\s*FAIL(?:ED)?\b|\bnot ok\s+\d+\b)/u;
const osErrorLine = /\b(?:ENOENT|EACCES|EPERM|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ECONNABORTED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EADDRINUSE|EADDRNOTAVAIL|ENOSPC|ENOMEM|EMFILE|ENFILE|EBUSY|EAGAIN|EINVAL|EISDIR|ENOTDIR|EEXIST|EROFS|EPIPE|EIO|EBADF|EFAULT|ENOTEMPTY|ENAMETOOLONG|ELOOP)\b(?=\s*:)/u;
const genericFailureLine = /(?:^|\b)(?:error|errors|failed|failing|failure|exception|panic|assert(?:ion)?(?:error)?|timeout|timed out|not ok)\b|[✖✗]|错误|失败|异常|超时/iu;
const zeroFailurePhrase = /\b(?:0|zero|no)\s+(?:errors?|failures?|failed(?:\s+(?:tests?|cases?))?|exceptions?)\b|(?<!\d)0\s*(?:个|项)?\s*(?:错误|失败|异常)|(?:零|无|没有)\s*(?:个|项)?\s*(?:错误|失败|异常)/giu;
const SCAN_PREFIX_CHARS = 49_152;
const SCAN_SUFFIX_CHARS = 16_384;
const MAX_SCANNED_LINE_CHARS = 1_024;

function boundedLines(text: unknown): string[] {
  if (typeof text !== 'string' || !text) return [];
  const parts = text.length > SCAN_PREFIX_CHARS + SCAN_SUFFIX_CHARS
    ? [text.slice(0, SCAN_PREFIX_CHARS), text.slice(-SCAN_SUFFIX_CHARS)]
    : [text];
  return parts.flatMap(part => part.split(/\r?\n/u))
    .map(line => line.trim().slice(0, MAX_SCANNED_LINE_CHARS))
    .filter(Boolean);
}

function withoutZeroFailurePhrases(line: string): string {
  return line.replace(zeroFailurePhrase, '');
}

function isZeroFailureOnly(line: string): boolean {
  const remaining = withoutZeroFailurePhrases(line);
  return remaining !== line && !detailedFailureLine.test(remaining) && !strongFailureLine.test(remaining) &&
    !osErrorLine.test(remaining) &&
    !genericFailureLine.test(remaining);
}

/**
 * 1 = warning，2 = 普通失败语义词，3 = 测试框架失败标题，4 = 编译器/运行时结构化诊断。
 * warning 即使含 error 字样也不能压过真实的编译或测试错误。
 */
function diagnosticScore(line: string): number {
  if (warningLine.test(line)) return 1;
  if (detailedFailureLine.test(line) || osErrorLine.test(line)) return 4;
  if (strongFailureLine.test(line)) return 3;
  if (genericFailureLine.test(withoutZeroFailurePhrases(line))) return 2;
  return 0;
}

/**
 * stdout/stderr 没有统一时间戳，不能默认 stderr 更权威。先按诊断强度比较两边，
 * 再退回首条非空原始输出，最后才使用工具生成的通用摘要。
 */
function failureDetailLine(output: Record<string, unknown> | undefined, payload: HistoryEvent['payload']): string {
  const rawOutputs = [output?.aggregatedOutput, output?.stdout, output?.stderr];
  const explicitErrors = [output?.errorMessage, payload.errorMessage];
  let best: { line: string; score: number } | undefined;
  let firstRaw = '';
  let firstExplicit = '';
  for (const source of [...rawOutputs, ...explicitErrors]) {
    for (const line of boundedLines(source)) {
      if (isZeroFailureOnly(line)) continue;
      if (rawOutputs.includes(source) && !firstRaw) firstRaw = line;
      if (explicitErrors.includes(source) && !firstExplicit) firstExplicit = line;
      const score = diagnosticScore(line);
      if (score > 0 && (!best || score > best.score)) best = { line, score };
    }
  }
  if (best && best.score >= 3) return best.line;
  if (firstExplicit) return firstExplicit;
  if (best) return best.line;
  if (firstRaw) return firstRaw;
  return firstMeaningfulLine(output?.summary) || firstMeaningfulLine(payload.summary);
}

type WorkflowStage = WorkflowRun['stages'][number];

interface WorkflowPlanScope {
  stages: readonly WorkflowStage[];
  startedAt?: string;
  boundaryRound?: number;
}

function currentAttemptStages(run: WorkflowRun): readonly WorkflowStage[] {
  let currentAttemptId: string | undefined;
  for (let index = run.stages.length - 1; index >= 0; index--) {
    if (run.stages[index].attemptId) {
      currentAttemptId = run.stages[index].attemptId;
      break;
    }
  }
  return currentAttemptId
    ? run.stages.filter(stage => stage.attemptId === currentAttemptId)
    : run.stages;
}

/**
 * 规划摘要按 run 内的计划版本唯一。先跨执行尝试找到当前计划最早一次规划，
 * 才能保留“同摘要手动规划重跑”中仍未解决的失败；摘要改变时，规划链立即截断。
 */
function workflowPlanScope(run: WorkflowRun): WorkflowPlanScope {
  const attemptStages = currentAttemptStages(run);
  let latestPlanning = -1;
  for (let index = run.stages.length - 1; index >= 0; index--) {
    const stage = run.stages[index];
    if (stage.phase === 'planning' && stage.status === 'completed' && !stage.invalidatedAt) {
      latestPlanning = index;
      break;
    }
  }
  let stages = attemptStages;
  let boundary: WorkflowStage | undefined;
  if (latestPlanning >= 0) {
    const digest = run.stages[latestPlanning].reuseEvidence?.contractDigest;
    if (digest) {
      let baseline = latestPlanning;
      for (let index = latestPlanning - 1; index >= 0; index--) {
        const stage = run.stages[index];
        if (stage.phase !== 'planning' || stage.status !== 'completed' || stage.invalidatedAt) continue;
        if (stage.reuseEvidence?.contractDigest !== digest) break;
        baseline = index;
      }
      boundary = run.stages[baseline];
      stages = run.stages.slice(baseline);
    } else {
      let latestAttemptPlanning = -1;
      for (let index = attemptStages.length - 1; index >= 0; index--) {
        const stage = attemptStages[index];
        if (stage.phase === 'planning' && stage.status === 'completed' && !stage.invalidatedAt) {
          latestAttemptPlanning = index;
          break;
        }
      }
      if (latestAttemptPlanning >= 0) {
        boundary = attemptStages[latestAttemptPlanning];
        stages = attemptStages.slice(latestAttemptPlanning);
      }
    }
  }
  // 同一运行可能跨执行尝试经历规划改版；旧计划留下的失败阶段没有单独版本字段，
  // 因此只采信当前计划批准之后产生且有明确时间的阶段，无法确定归属时不恢复。
  const approval = run.planApproval;
  const approvedAt = approval && approval.version === (run.planVersion ?? 0)
    ? Date.parse(approval.approvedAt) : Number.NaN;
  if (Number.isFinite(approvedAt)) {
    stages = stages.filter(stage => {
      const recordedAt = Date.parse(stage.finishedAt ?? stage.startedAt ?? stage.queuedAt ?? '');
      return Number.isFinite(recordedAt) && recordedAt >= approvedAt;
    });
    return { stages, startedAt: approval?.approvedAt };
  }
  return {
    stages,
    startedAt: boundary?.finishedAt ?? boundary?.startedAt ?? boundary?.queuedAt,
    boundaryRound: boundary?.round,
  };
}

function currentPlanStages(run: WorkflowRun): readonly WorkflowStage[] {
  return workflowPlanScope(run).stages;
}

function latestReviewBelongsToCurrentPlan(run: WorkflowRun): boolean {
  const review = run.reviews.at(-1);
  if (!review) return false;
  const scope = workflowPlanScope(run);
  if (scope.stages.some(stage => stage.phase === 'reviewing' && stage.status === 'completed' &&
      !stage.invalidatedAt && stage.round === review.round)) {
    return true;
  }
  const reviewAt = Date.parse(review.finishedAt);
  const scopeStart = Date.parse(scope.startedAt ?? '');
  if (Number.isFinite(reviewAt) && Number.isFinite(scopeStart)) return reviewAt >= scopeStart;
  if (scope.boundaryRound !== undefined) return review.round >= scope.boundaryRound;
  const firstAttemptRound = scope.stages.find(stage => Number.isFinite(stage.round))?.round;
  return firstAttemptRound === undefined || review.round >= firstAttemptRound;
}

/** 从来源白名单提取任务状态条目；返回值为空表示目标端没有需要补的缺项。 */
function collectTaskStateDetails(input: TaskStateInput): TaskStateDetails {
  const sessionEvents = input.sessionId
    ? input.events.filter(event => event.sessionId === input.sessionId)
    : input.events;
  const boundary = taskBoundary(input, sessionEvents);
  if (!boundary) return { goal: [], goalCandidates: [], omittedGoals: [], open: [], evidence: [] };
  const cursor = input.compactedBeforeSeq ?? 0;
  // 覆盖核对必须保留内部换行、缩进和连续空格；只规范外部空白不能证明完整原文已送达。
  const normalizeText = (value: string) =>
    redactSensitiveStructuredText(value).replace(/\r\n?/gu, '\n').trim();
  const normalizeLog = (value: string) =>
    redactSensitiveLogText(value).replace(/\r\n?/gu, '\n').trim();
  const visibleText = (input.visible ?? []).map(normalizeText);
  const visibleLogs = (input.visible ?? []).map(normalizeLog);
  const coveredNormalized = (normalized: string) =>
    Boolean(normalized) && visibleText.some(text => text.includes(normalized));
  const coveredText = (value: string) => {
    const normalized = normalizeText(value);
    return Boolean(normalized) && visibleText.some(text => text.includes(normalized));
  };
  const coveredLog = (value: string) => {
    const normalized = normalizeLog(value);
    return Boolean(normalized) && visibleLogs.some(text => text.includes(normalized));
  };
  const goal = new Map<string, TaskGoalCandidate>();
  const open: string[] = [];
  const turns = new Set<string>([...boundary.turnIds, ...boundary.taskIds]);
  const failed: string[] = [];
  let snapshotRef = '';
  for (const event of sessionEvents) {
    const payload = event.payload;
    if (!boundary.eventSeqs.has(event.seq) || event.seq <= cursor) continue;
    switch (event.type) {
      case 'user_message':
      case 'turn_instruction': {
        if (typeof payload.content !== 'string') break;
        if (boundary.withdrawnEventSeqs.has(event.seq)) break;
        const content = instructionText(payload.content);
        const normalized = normalizeText(content);
        if (content && normalized) {
          // 保留完整脱敏正文与换行；同一要求重复出现时只更新序号。
          const existing = goal.get(content);
          if (existing) {
            existing.seq = event.seq;
            existing.content = content;
          } else {
            goal.set(content, {
              seq: event.seq, content, normalized, primary: goal.size === 0,
            });
          }
        }
        break;
      }
      case 'tool_result': {
        const output = payload.output as Record<string, unknown> | undefined;
        const code = output?.exitCode ?? output?.exit_code;
        const exit = typeof code === 'number' && Number.isSafeInteger(code) ? code : undefined;
        if (payload.ok === false || output?.timedOut === true || (exit !== undefined && exit !== 0)) {
          const fullDetail = normalizeLog(failureDetailLine(output, payload));
          const status = [exit !== undefined ? '退出码 ' + exit : '', output?.timedOut === true ? '超时' : ''].filter(Boolean);
          // 只允许完整选中的诊断源行参与已覆盖判断，不用随后展示用的前缀截断证明覆盖。
          if (fullDetail && coveredLog(fullDetail) && status.every(coveredText)) break;
          const item = [clip(payload.toolName, 60), ...status, clip(fullDetail, 160)].filter(Boolean).join('：');
          if (item) failed.push(item);
        }
        break;
      }
      case 'checkpoint_created':
      case 'snapshot_created': {
        const snapshot = payload.snapshot as { id?: unknown } | undefined;
        const checkpoint = payload.checkpoint as { id?: unknown } | undefined;
        // 快照存在不证明验证通过，只带引用。
        const sourceId = event.type === 'checkpoint_created' ? checkpoint?.id : snapshot?.id;
        const ref = typeof sourceId === 'string' ? sourceId : '事件 #' + event.seq;
        snapshotRef = coveredText(ref) ? '' : (event.type === 'snapshot_created' ? '最近快照 ' : '最近检查点 ') + ref;
        break;
      }
      case 'task_completed': {
        const task = payload.task && typeof payload.task === 'object'
          ? payload.task as { role?: unknown; status?: unknown; errorMessage?: unknown; summary?: unknown }
          : undefined;
        if (task?.status !== 'failed') break;
        const detail = typeof task.errorMessage === 'string'
          ? task.errorMessage
          : typeof task.summary === 'string' ? task.summary : '';
        const fullDetail = normalizeLog(detail);
        if (!fullDetail || coveredLog(fullDetail)) break;
        const role = typeof task.role === 'string' && task.role.trim() ? clip(task.role, 60) : '通用';
        failed.push('后台任务 ' + role + '：' + clip(fullDetail, 160));
        break;
      }
      default:
    }
  }
  const run = input.workflow;
  if (run && run.sessionId === input.sessionId && boundary.includesWorkflow &&
      !['cancelled', 'completed'].includes(run.status)) {
    const stages = currentPlanStages(run);
    if (latestReviewBelongsToCurrentPlan(run) && workflowReviewEvidence(run).state === 'failed') {
      const review = run.reviews.at(-1);
      for (const issue of review?.issues ?? []) {
        if (issue.severity !== 'minor' && !coveredText(issue.summary)) {
          open.push('审测待核对 ' + clip(issue.id, 50) + ' ' + clip(issue.summary, 160));
        }
      }
    }
    if (activeWorkflowStatuses.some(status => status === run.status)) {
      const current = '工作流当前阶段 ' + clip(run.currentPhase, 80) + '（第 ' + run.round + ' 轮）';
      if (!coveredText(current)) open.push(current);
      const activeStages = [
        ...stages.filter(stage => !stage.invalidatedAt && stage.status === 'running').slice(-2),
        ...stages.filter(stage => !stage.invalidatedAt && stage.status === 'queued').slice(-1),
      ];
      for (const stage of activeStages) {
        const state = stage.status === 'running' ? '进行中' : '排队中';
        const summary = clip(stage.summary, 120) || '状态待核对';
        const item = '阶段' + state + ' ' + stage.phase + '/' + stage.role + ' 第 ' + stage.round +
          ' 轮（' + clip(stage.id, 60) + '）：' + summary;
        if (!coveredText(item)) open.push(item);
      }
    } else if (run.status === 'failed' || run.status === 'halted') {
      // 专项审测等 custom 节点共享 role，以节点身份区分；标准角色节点与缺 nodeId 的旧记录统一按角色归并。
      // cancelled/queued/running 不覆盖既有未决失败，只有同节点后续完成才算解决。
      const nodeRoles = new Map((run.graphSnapshot?.nodes ?? []).map(node => [node.id, node.role]));
      const latestTerminal = new Map<string, { stage: WorkflowRun['stages'][number]; index: number }>();
      stages.forEach((stage, index) => {
        if (stage.invalidatedAt || (stage.status !== 'completed' && stage.status !== 'failed')) return;
        const unit = stage.nodeId && nodeRoles.get(stage.nodeId) === 'custom'
          ? 'node:' + stage.nodeId : 'role:' + stage.role;
        latestTerminal.set(unit, { stage, index });
      });
      const failedStages = [...latestTerminal.values()]
        .filter(({ stage }) => stage.status === 'failed')
        .sort((left, right) => left.index - right.index)
        .map(({ stage }) => stage);
      for (const failedStage of failedStages) {
        const summary = clip(failedStage.summary, 160) || clip(run.errorMessage, 160) || '未记录失败摘要';
        const location = [
          clip(failedStage.id, 60),
          ...(failedStage.nodeId ? ['节点 ' + clip(failedStage.nodeId, 60)] : []),
        ].filter(Boolean).join('，');
        const item = '阶段失败 ' + failedStage.phase + '/' + failedStage.role + ' 第 ' + failedStage.round +
          ' 轮（' + location + '）：' + summary;
        if (!coveredText(item)) open.push(item);
      }
    }
  }
  // 只取权限门当前仍在等待的记录，并放在最后以保留容量优先。审批 ID 只作定位，历史记录绝不授予新权限。
  for (const pending of input.pending ?? []) {
    if (pending.sessionId === input.sessionId && turns.has(pending.turnId) && !coveredText(pending.approvalId)) {
      open.push('待审批 ' + pending.approvalId + '（尚未授权）');
    }
  }
  const evidence = failed.slice(-EVIDENCE_LIMIT).map(item => '失败：' + item);
  if (snapshotRef) evidence.push(snapshotRef);
  const uncoveredGoals = [...goal.values()].filter(candidate => !coveredNormalized(candidate.normalized));
  const selectedGoals = new Set<TaskGoalCandidate>();
  const primary = uncoveredGoals.find(candidate => candidate.primary);
  if (primary) selectedGoals.add(primary);
  for (let index = uncoveredGoals.length - 1;
    index >= 0 && selectedGoals.size < GOAL_LIMIT; index--) {
    selectedGoals.add(uncoveredGoals[index]);
  }
  const goalCandidates = uncoveredGoals.filter(candidate => selectedGoals.has(candidate));
  const omittedGoals = uncoveredGoals.filter(candidate => !selectedGoals.has(candidate));
  return {
    open: open.slice(-3).map(item => redactSensitiveStructuredText(item)),
    goal: goalCandidates.map(candidate => '用户要求：' + candidate.content),
    goalCandidates,
    omittedGoals,
    evidence: evidence.map(item => redactSensitiveStructuredText(item)),
  };
}

/** 从来源白名单提取任务状态条目；返回值为空表示目标端没有需要补的缺项。 */
export function collectTaskState(input: TaskStateInput): TaskStateItems {
  const { goal, open, evidence } = collectTaskStateDetails(input);
  return { goal, open, evidence };
}

function section(title: string, items: readonly string[]): string {
  return items.length ? title + '\n' + items.map(item => '- ' + item).join('\n') : '';
}

const GOAL_SECTION_TITLE = '当前任务目标与最新纠正（供核对，不替代原要求）';

/**
 * 完整原话能装下就原文送达；装不下则显式记录缺失，绝不发首尾摘录并把它视为完整要求。
 * 段首主目标与最新纠正优先；缺失标记先预留预算，避免短条目把长主目标挤掉后无迹可查。
 */
function fitGoalSection(
  goals: readonly TaskGoalCandidate[],
  omittedGoals: readonly TaskGoalCandidate[],
  remaining: number,
  historyLookup: boolean,
): string {
  if ((!goals.length && !omittedGoals.length) || remaining <= 0) return '';
  const lookupHint = historyLookup ? '请按序号回查' : '该历史未包含在本次交接中';
  const fullLine = (candidate: TaskGoalCandidate) => '- 用户要求：' + candidate.content;
  const compactMarker = (candidate: TaskGoalCandidate) =>
    '- 用户要求未完整恢复：#' + candidate.seq + '（' + candidate.content.length + ' 字' +
    (historyLookup ? '' : '；未包含在本次交接中') + '）';
  const detailedMarker = (candidate: TaskGoalCandidate) =>
    '- 用户要求未完整恢复（消息 #' + candidate.seq + '，原文 ' + candidate.content.length +
    ' 字符；当前恢复空间不足，' + lookupHint + '）';
  const omittedSeqs = (source: readonly TaskGoalCandidate[]) => {
    const tail = source.slice(-6);
    return tail.map(candidate => '#' + candidate.seq).join('、') +
      (source.length > tail.length ? ' 等' : '');
  };
  const omittedCompact = omittedGoals.length
    ? '- 另有 ' + omittedGoals.length + ' 条用户要求未完整恢复（消息 ' +
      omittedSeqs(omittedGoals) + '）' + (historyLookup ? '' : '；未包含在本次交接中')
    : '';
  const omittedDetailed = omittedGoals.length
    ? '- 另有 ' + omittedGoals.length + ' 条用户要求未完整恢复（消息 ' +
      omittedSeqs(omittedGoals) + '；未纳入本次恢复，' + lookupHint + '）'
    : '';

  const render = (withHeader: boolean, detailed: boolean): string | undefined => {
    const baseLines = goals.map(candidate => detailed ? detailedMarker(candidate) : compactMarker(candidate));
    if (omittedGoals.length) baseLines.push(detailed ? omittedDetailed : omittedCompact);
    const header = withHeader ? GOAL_SECTION_TITLE + '\n' : '';
    let used = Buffer.byteLength(header + baseLines.join('\n'), 'utf8');
    if (used > remaining) return undefined;

    // 先升级完整原话，再尝试把剩余缺项说明展开得更具体；升级顺序为主目标、最新纠正、其余。
    const priority: number[] = [];
    const primaryIndex = goals.findIndex(candidate => candidate.primary);
    if (primaryIndex >= 0) priority.push(primaryIndex);
    for (let index = goals.length - 1; index >= 0; index--) {
      if (index !== primaryIndex) priority.push(index);
    }
    for (const index of priority) {
      const marker = baseLines[index];
      const complete = fullLine(goals[index]);
      const delta = Buffer.byteLength(complete, 'utf8') - Buffer.byteLength(marker, 'utf8');
      if (used + delta <= remaining) {
        baseLines[index] = complete;
        used += delta;
      }
    }
    if (!detailed) {
      for (let index = 0; index < goals.length; index++) {
        if (baseLines[index] === fullLine(goals[index])) continue;
        const detailedLine = detailedMarker(goals[index]);
        const delta = Buffer.byteLength(detailedLine, 'utf8') -
          Buffer.byteLength(baseLines[index], 'utf8');
        if (used + delta <= remaining) {
          baseLines[index] = detailedLine;
          used += delta;
        }
      }
      if (omittedGoals.length && baseLines.at(-1) === omittedCompact) {
        const delta = Buffer.byteLength(omittedDetailed, 'utf8') -
          Buffer.byteLength(omittedCompact, 'utf8');
        if (used + delta <= remaining) {
          baseLines[baseLines.length - 1] = omittedDetailed;
          used += delta;
        }
      }
    }
    return header + baseLines.join('\n');
  };

  for (const withHeader of [true, false]) {
    for (const detailed of [false, true]) {
      const rendered = render(withHeader, detailed);
      if (rendered) return rendered;
    }
  }

  // 极小空间下把全部缺项压成一条单行说明；仍装不下则省略该块。
  const all = [...goals, ...omittedGoals].sort((left, right) => left.seq - right.seq);
  const aggregate = '- ' + all.length + ' 条用户要求未完整恢复（消息 ' + omittedSeqs(all) + '）' +
    (historyLookup ? '' : '；未包含在本次交接中');
  if (Buffer.byteLength(aggregate, 'utf8') <= remaining) return aggregate;

  // 剩余空间很小时仍需留下可定位的缺失事实；逐级缩短说明，绝不退回首尾摘录。
  const seqs = omittedSeqs(all);
  const latestSeq = '#' + all.at(-1)!.seq;
  const minimal = [
    '要求缺失 ' + seqs,
    '缺失 ' + seqs,
    '缺失' + seqs,
    '缺失' + all.length + '条 ' + latestSeq,
    '缺失' + latestSeq,
    'MISS' + latestSeq,
  ];
  for (const line of minimal) {
    for (const candidate of historyLookup ? [line] : [line + ' 未交接', line]) {
      if (Buffer.byteLength(candidate, 'utf8') <= remaining) return candidate;
    }
  }
  return '';
}

/**
 * 组装为交接末尾的任务状态块。总量超过 TASK_STATE_MAX_BYTES 时按 目标 → 待处理 → 证据 的顺序保留，
 * 同一类内优先保留最新的条目（取能装下的最长尾部）；一类条目全部装不下则省略该块。
 * 块只标记原生压缩后按需重投，不设 alwaysDeliver。
 */
export function buildTaskStateBlocks(input: TaskStateInput): ContextBlock[] {
  const items = collectTaskStateDetails(input);
  const blocks: ContextBlock[] = [];
  let remaining = Math.min(input.maxBytes ?? TASK_STATE_MAX_BYTES, TASK_STATE_MAX_BYTES);
  const append = (key: typeof TASK_STATE_BLOCK_KEYS[number], content: string) => {
    if (!content) return;
    blocks.push({ key, content, reinjectAfterNativeCompaction: true });
    remaining -= Buffer.byteLength(content, 'utf8');
  };
  if (items.goalCandidates.length || items.omittedGoals.length) {
    const content = fitGoalSection(
      items.goalCandidates,
      items.omittedGoals,
      remaining,
      input.historyLookup !== false,
    );
    if (content) append('task_goal', content);
  }
  const textSections: [typeof TASK_STATE_BLOCK_KEYS[number], string, readonly string[]][] = [
    ['task_open', '待处理事项（仅供核对）', items.open],
    ['task_evidence', '最近失败与可回查引用', items.evidence],
  ];
  for (const [key, title, list] of textSections) {
    if (!list.length) continue;
    const beforeSeparator = remaining;
    if (blocks.length) remaining -= 2;
    let content = '';
    for (let size = list.length; size >= 1; size--) {
      const candidate = section(title, list.slice(-size));
      if (Buffer.byteLength(candidate, 'utf8') <= remaining) {
        content = candidate;
        break;
      }
    }
    if (!content) {
      remaining = beforeSeparator;
      continue;
    }
    append(key, content);
  }
  return blocks;
}
