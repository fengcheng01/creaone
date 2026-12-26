/**
 * 轻量确定性的任务执行策略分类器：
 * 不调用额外模型，根据场景、任务意图、附件与文本特征划分轻量/标准/复杂三档执行策略，
 * 并为办公场景细化 5 类意图（新建 / 完全保真排版 / 内容润色 / 数据分析 / 模板制作）。
 */

export type TaskExecutionTier = 'light' | 'standard' | 'complex';

export type OfficeTaskIntent = 'create' | 'format_only' | 'polish' | 'data_analysis' | 'template';

export interface TaskProfileInput {
  scene: string;
  userText: string;
  attachmentNames?: readonly string[];
  hasWorkspace?: boolean;
}

export interface TaskProfile {
  tier: TaskExecutionTier;
  officeIntent?: OfficeTaskIntent;
  guidance: string;
  preferDirectExecution: boolean;
  discourageMultiAgent: boolean;
}

const formatOnlyPattern = /(?:仅|只|单纯|仅仅)(?:优化|调整|修改|做|搞)?(?:一下)?排版|(?:原文|文字|数据|图片|内容)(?:完全)?(?:不变|不改|保持不变|不要动|禁止修改|不得修改)|不(?:修改|改动|改变|改)(?:任何)?(?:文字|原文|数据|图片|内容)|完全保真(?:排版)?|format\s+only|layout\s+only/iu;
const polishPattern = /(?:润色|改写|重写|去\s*ai\s*味|优化表述|通顺一下|精简文案|扩写|polish|rewrite|de-ai)/iu;
const dataAnalysisPattern = /(?:分析|统计|汇总|求和|占比|趋势|对比|图表|柱状图|折线图|饼图|透视|公式|数据清洗|\.xlsx|\.csv|excel|电子表格|工作簿)/iu;
const templatePattern = /(?:基于|按|套用|参考|沿用)(?:已有)?(?:模板|母版|范本|示例文档)|template/iu;
const createDocPattern = /(?:新建|创建|生成|撰写|起草|制作|写一份|写个|做一份|做个)(?:.*?(?:文档|报告|周报|月报|年报|方案|总结|ppt|pptx|幻灯片|演示文稿|excel|xlsx|表格|清单))/iu;

const complexPattern = /(?:重构|架构|迁移|全量|全项目|多模块|跨平台|并发|竞态|死锁|性能压测|系统设计|完整实现|端到端|ci|流水线|发布链|安全审计|root\s*cause|refactor|architecture|migration|end-to-end|benchmark)/iu;
const lightPattern = /(?:排版|样式|格式转换|转成|导出|提取|汇总|读取|查看|修改配置|改个|小改|拼写|错别字|重命名|单文件|一句话|简短|翻译|摘要|总结一下|format|extract|convert|rename|typo|single\s+file)/iu;
const multiStepConnective = /(?:并且|然后|接着|同时还要|第一步|第二步|1\.|2\.|3\.|阶段一|阶段二|以及.*(?:验证|测试|评审|对比))/u;

/** 识别办公任务子意图：完全保真排版优先级最高，确保不会被“润色/去 AI 味”误吞。 */
export function detectOfficeIntent(userText: string, attachmentNames: readonly string[] = []): OfficeTaskIntent | undefined {
  const text = userText.trim();
  const names = attachmentNames.join(' ').toLowerCase();
  if (!text && !names) return undefined;
  if (formatOnlyPattern.test(text)) return 'format_only';
  if (templatePattern.test(text)) return 'template';
  if (polishPattern.test(text) && !formatOnlyPattern.test(text)) return 'polish';
  if (dataAnalysisPattern.test(text) || /\.(?:xlsx|xls|csv)\b/u.test(names)) return 'data_analysis';
  if (createDocPattern.test(text)) return 'create';
  return undefined;
}

const officeIntentGuidance: Record<OfficeTaskIntent, string> = {
  format_only: '当前判定为【完全保真排版】任务：严禁修改任何文字、数据、图片内容、段落顺序、页眉页脚、编号、脚注、批注与超链接；禁止使用“去 AI 味”或文字润色；已有 .docx 请按 office_inspect_docx → 一次 office_format_docx（另存副本不覆盖原件）→ office_verify_docx 验收，禁止重建文档或遍历多组字号/行距反复比较。',
  polish: '当前判定为【内容润色】任务：仅调整表达清晰度与专业度，减少空泛套话与冗余标题；严禁改动事实、数字、引用、专业术语与用户原意；修改已有文档建议另存副本并保留原件。',
  data_analysis: '当前判定为【数据分析与图表】任务：数据精度与公式完整性优先，明确区分原始数据、公式计算结果与分析结论，严禁虚构缺失值；已有 .xlsx 优先用 office_inspect_spreadsheet → office_update_spreadsheet 保留公式与合并单元格。',
  template: '当前判定为【基于模板制作】任务：优先沿用原模板字体、配色、页眉页脚、母版网格与编号规则，不要强行覆盖为默认样式。',
  create: '当前判定为【新建文档/演示】任务：结构清晰、克制专业、避免花哨 AI 模板风；Word 使用 office_export_word，原生可编辑 PPT 使用 office_export_pptx，Excel 使用 office_export_spreadsheet。',
};

/**
 * 纯确定性任务分级：
 * - light：直接执行（1 次结构检查 → 1 次批量修改 → 必要针对性验证），避免反复规划与默认派发多 Agent；
 * - standard：简洁计划 → 实施 → 精准范围验证；
 * - complex：允许分阶段探索、实施、验证与阶段反馈，不因效率优化截断未完成工作。
 */
export function classifyTaskProfile(input: TaskProfileInput): TaskProfile {
  const text = input.userText.trim();
  const attachments = input.attachmentNames ?? [];
  const officeIntent = input.scene === 'office' || /\.(?:docx?|pptx?|xlsx?|csv|pdf)\b/iu.test(text + ' ' + attachments.join(' '))
    ? detectOfficeIntent(text, attachments)
    : undefined;

  const isExplicitlyComplex = complexPattern.test(text)
    || text.length >= 600
    || attachments.length >= 4
    || (text.split(/\n/u).filter(line => line.trim()).length >= 8 && multiStepConnective.test(text));

  const isFormatOnlyLight = officeIntent === 'format_only' && attachments.length <= 2 && text.length < 500;
  const isLight = !isExplicitlyComplex && (
    isFormatOnlyLight
    || (lightPattern.test(text) && !multiStepConnective.test(text) && text.length < 260 && attachments.length <= 2)
  );

  const tier: TaskExecutionTier = isExplicitlyComplex ? 'complex' : isLight ? 'light' : 'standard';

  const tierGuidance = tier === 'light'
    ? '执行策略【轻量】：优先直接执行（一次结构分析、一次批量修改、针对性验证），避免重复制定计划、无意义逐步播报或默认启动多 Agent。'
    : tier === 'complex'
      ? '执行策略【复杂】：可分阶段探索、制定计划、实施并执行必要验证；保留关键进度反馈，确保未完成项不提前收口。'
      : '执行策略【标准】：先给出简洁计划（如需），集中实施，并运行与变更范围匹配的针对性验证，不做无关全量扫描。';

  return {
    tier,
    ...(officeIntent ? { officeIntent } : {}),
    guidance: [tierGuidance, officeIntent ? officeIntentGuidance[officeIntent] : ''].filter(Boolean).join('\n'),
    preferDirectExecution: tier === 'light',
    discourageMultiAgent: tier === 'light',
  };
}
