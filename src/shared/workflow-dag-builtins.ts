import {
  dagModuleSchema, dagRolePresetSchema, dagWorkflowSchema,
  type DagModule, type DagNode, type DagRolePreset, type DagWorkflow,
} from './workflow-dag.ts';

const roleDefaults = {
  harnessId: 'creaone-native', modelId: '', modelSource: 'inherit' as const,
  access: 'read_only' as const, outputMode: 'text' as const,
};

const builtinRoles = [
  {
    roleId: 'product-manager', revision: 1, origin: 'builtin', name: '产品经理',
    description: '把需求整理为可验证的范围与验收标准',
    defaultPrompt: '你负责把用户需求整理成可验证的产品需求。说明使用者、目标、核心路径、异常场景和本次不做的内容。按编号列出验收标准，标明待确认问题，不把假设当作已确认需求。',
    defaults: roleDefaults,
  },
  {
    roleId: 'architect', revision: 1, origin: 'builtin', name: '架构师',
    description: '设计实现边界、接口约定并分配给明确的下游节点',
    defaultPrompt: '阅读现有实现和需求，给出受影响模块、接口与数据约定、兼容风险和验证计划。开启分工时，仅给系统列出的目标节点分配任务，每项写明改动范围、交付物和验收标准。',
    defaults: { ...roleDefaults, outputMode: 'assignments' as const },
  },
  {
    roleId: 'frontend-engineer', revision: 1, origin: 'builtin', name: '前端工程师',
    description: '实现指定页面与交互',
    defaultPrompt: '按已确认的接口和设计实现分配给你的页面与交互，复用现有组件。覆盖加载、空态、异常和键盘操作。只改负责的前端范围，交付文件清单、验证结果和仍需对接的问题。',
    defaults: { ...roleDefaults, access: 'serial_write' as const },
  },
  {
    roleId: 'backend-engineer', revision: 1, origin: 'builtin', name: '后端工程师',
    description: '实现接口、业务规则与相关测试',
    defaultPrompt: '按已确认的契约实现接口及业务规则，检查输入、权限、错误处理和数据兼容性。只改分配的后端范围，补充相关测试，交付接口变化、文件清单和验证结果。',
    defaults: { ...roleDefaults, access: 'serial_write' as const },
  },
  {
    roleId: 'ui-designer', revision: 1, origin: 'builtin', name: 'UI/UX 设计师',
    description: '梳理界面流程、状态和可访问性要求',
    defaultPrompt: '依据使用场景梳理操作步骤、信息层级、组件状态和可访问性要求。输出可供前端实施的页面说明与逐项验收清单，标出需要产品确认的取舍。',
    defaults: roleDefaults,
  },
  {
    roleId: 'test-engineer', revision: 1, origin: 'builtin', name: '测试工程师',
    description: '设计、执行并解释验证证据',
    defaultPrompt: '将验收标准映射为正常、边界和失败用例。仅执行获准的验证，分开列出已测、未测、失败证据和复现步骤。若任务要求编写测试且节点获准写入，仅修改指定测试文件。',
    defaults: roleDefaults,
  },
  {
    roleId: 'code-reviewer', revision: 1, origin: 'builtin', name: '代码审查员',
    description: '依据需求和证据给出通过、返工或阻断结论',
    defaultPrompt: '对照需求、实际改动和验证证据检查缺陷与回归，给出文件位置、影响和复现条件。输出 JSON，decision 为 pass、rework 或 block；rework 必须包含允许的目标 targetId 和具体原因。只能选择系统允许的返工目标，缺少关键证据时阻断。',
    defaults: { ...roleDefaults, outputMode: 'review' as const },
  },
  {
    roleId: 'delivery-lead', revision: 1, origin: 'builtin', name: '交付负责人',
    description: '核对交付物、验证证据和未解决风险',
    defaultPrompt: '汇总各节点实际交付的修改、已通过的验证、未解决风险和后续操作。逐项对照验收标准，区分已完成、未验证和受阻事项，不把计划写成完成结果。',
    defaults: roleDefaults,
  },
  {
    roleId: 'unified-engineer', revision: 1, origin: 'builtin', name: '统一实现工程师',
    description: '在同一工作区完成跨端任务',
    defaultPrompt: '在同一工作区完成任务需要的前端、后端和测试改动。先核对现有实现，只修改涉及的部分。遵守已批准的范围，报告实际 Diff、验证结果和未完成项。',
    defaults: { ...roleDefaults, access: 'serial_write' as const },
  },
].map(role => dagRolePresetSchema.parse(role));

function node(
  id: string, title: string, roleId?: string, input: Partial<DagNode> = {},
): DagNode {
  const role = builtinRoles.find(item => item.roleId === roleId);
  return {
    id, kind: 'agent', title,
    ...(role ? {
      roleRef: { roleId: role.roleId, revision: role.revision },
      harnessId: role.defaults.harnessId, modelId: role.defaults.modelId, modelSource: role.defaults.modelSource,
      access: role.defaults.access, outputMode: role.defaults.outputMode, prompt: role.defaultPrompt,
    } : { prompt: '', harnessId: 'creaone-native', modelId: '', modelSource: 'inherit', access: 'read_only', outputMode: 'text' }),
    modulePrompt: '', outputFormat: '', assignmentTargets: [], approvalMessage: '', x: 0, y: 0,
    ...input,
  };
}

const approval = (id: string, title: string, x: number, y: number): DagNode => ({
  id, kind: 'approval', title, prompt: '', modulePrompt: '', harnessId: 'creaone-native', modelId: '',
  modelSource: 'inherit', access: 'control', outputMode: 'text', outputFormat: '', assignmentTargets: [],
  approvalMessage: '核对上游产物和执行范围后继续', x, y,
});

const merge = (id: string, title: string, x: number, y: number): DagNode => ({
  id, kind: 'merge', title, prompt: '', modulePrompt: '', harnessId: 'creaone-native', modelId: '',
  modelSource: 'inherit', access: 'control', outputMode: 'text', outputFormat: '', assignmentTargets: [],
  approvalMessage: '', x, y,
});

export const DAG_BUILTIN_ROLES: readonly DagRolePreset[] = builtinRoles;

export const DAG_BUILTIN_MODULES: readonly DagModule[] = [
  dagModuleSchema.parse({
    moduleId: 'requirement-review', revision: 1, origin: 'builtin', name: '需求评审',
    description: '产品经理、架构师和人工确认组成的短流程',
    modulePrompt: '先明确问题和验收标准，再确定实现边界。',
    nodes: [
      node('requirement-product', '产品经理', 'product-manager', { x: 0, y: 0 }),
      node('requirement-architect', '架构师', 'architect', { x: 240, y: 0 }),
      approval('requirement-approval', '确认方案', 480, 0),
    ],
    edges: [
      { id: 'requirement-product-architect', from: 'requirement-product', to: 'requirement-architect' },
      { id: 'requirement-architect-approval', from: 'requirement-architect', to: 'requirement-approval' },
    ],
    reworkRules: [],
  }),
  dagModuleSchema.parse({
    moduleId: 'frontend-backend', revision: 1, origin: 'builtin', name: '前后端协作',
    description: '两个隔离写入分支显式合并，避免互相覆盖',
    modulePrompt: '遵循同一份已确认的接口契约。',
    nodes: [
      node('frontend', '前端工程师', 'frontend-engineer', { access: 'worktree_write', x: 0, y: 0 }),
      node('backend', '后端工程师', 'backend-engineer', { access: 'worktree_write', x: 0, y: 160 }),
      merge('merge-frontend-backend', '合并前后端改动', 300, 80),
    ],
    edges: [
      { id: 'frontend-merge', from: 'frontend', to: 'merge-frontend-backend' },
      { id: 'backend-merge', from: 'backend', to: 'merge-frontend-backend' },
    ],
    reworkRules: [],
  }),
  dagModuleSchema.parse({
    moduleId: 'delivery-review', revision: 1, origin: 'builtin', name: '交付复核',
    description: '测试与代码审查并行，最后汇总交付证据',
    modulePrompt: '区分实际证据与计划，不把未验证内容标为完成。',
    nodes: [
      node('test', '测试工程师', 'test-engineer', { x: 0, y: 0 }),
      node('review', '代码审查员', 'code-reviewer', { x: 0, y: 160 }),
      node('delivery', '交付负责人', 'delivery-lead', { x: 300, y: 80 }),
    ],
    edges: [
      { id: 'test-delivery', from: 'test', to: 'delivery' },
      { id: 'review-delivery', from: 'review', to: 'delivery' },
    ],
    reworkRules: [],
  }),
];

const analysis = dagWorkflowSchema.parse({
  name: '双路分析', description: '从资料和技术风险两个独立视角分析，再按需汇总。',
  globalPrompt: '全程使用中文，列出证据，明确区分事实和推测。',
  trigger: {
    mode: 'recommend', useWhen: '用户要求从资料和技术风险两方面交叉验证方案。',
    examples: ['请从资料和技术风险两方面核对这个方案'], excludePhrases: ['不要编排'],
  },
  nodes: [
    node('facts', '资料核对', undefined, { prompt: '列出可核验的事实、来源和证据。', x: 0, y: 0 }),
    node('risk', '技术风险', undefined, { prompt: '识别技术风险、边界条件和未验证假设。', x: 0, y: 160 }),
    node('summary', '汇总建议', undefined, { prompt: '对照两份结果，给出建议、依据和仍需确认的事项。', x: 300, y: 80 }),
  ],
  edges: [
    { id: 'facts-summary', from: 'facts', to: 'summary' },
    { id: 'risk-summary', from: 'risk', to: 'summary' },
  ],
  reworkRules: [],
});

const review = dagWorkflowSchema.parse({
  name: '多模型交叉审查', description: '两个审查视角独立检查当前改动，再由交付负责人核对结论。',
  globalPrompt: '基于实际文件和验证证据审查，不推测不存在的实现。',
  trigger: {
    mode: 'recommend', useWhen: '对当前代码改动做交叉审查。',
    examples: ['请审查当前改动'], includeGroups: [['审查', '当前改动']], excludePhrases: ['不要执行'],
  },
  nodes: [
    node('correctness', '正确性审查', 'code-reviewer', { prompt: '重点检查功能错误、边界条件和回归风险。', x: 0, y: 0 }),
    node('security', '安全与兼容审查', 'code-reviewer', { prompt: '重点检查权限边界、数据安全、兼容性和可维护性。', x: 0, y: 160 }),
    node('converge', '汇总结论', 'delivery-lead', { x: 300, y: 80 }),
  ],
  edges: [
    { id: 'correctness-converge', from: 'correctness', to: 'converge' },
    { id: 'security-converge', from: 'security', to: 'converge' },
  ],
  reworkRules: [],
});

const team = dagWorkflowSchema.parse({
  name: '产品研发团队', description: '需求、架构分工、人工确认、并行实现、合并、审查和交付的完整流程。',
  globalPrompt: '全程使用中文。遵守当前项目规范，未经确认不引入新依赖。报告实际运行过的验证及结果。',
  trigger: {
    mode: 'recommend', useWhen: '需求需要独立的产品、架构、前后端实现与审查产物。',
    examples: ['请产品、架构、前后端和审查共同完成这个功能'],
  },
  nodes: [
    node('product', '产品经理', 'product-manager', { x: 0, y: 80 }),
    node('architect', '架构师分工', 'architect', { x: 220, y: 80, assignmentTargets: ['frontend', 'backend'] }),
    approval('plan-approval', '确认实施方案', 440, 80),
    node('frontend', '前端实现', 'frontend-engineer', { access: 'worktree_write', x: 660, y: 0 }),
    node('backend', '后端实现', 'backend-engineer', { access: 'worktree_write', x: 660, y: 160 }),
    merge('merge-code', '合并实现', 880, 80),
    node('test', '测试验证', 'test-engineer', { x: 1100, y: 160 }),
    node('review', '代码审查', 'code-reviewer', { x: 1100, y: 0 }),
    node('delivery', '交付说明', 'delivery-lead', { x: 1320, y: 80 }),
  ],
  edges: [
    { id: 'product-architect', from: 'product', to: 'architect' },
    { id: 'architect-approval', from: 'architect', to: 'plan-approval' },
    { id: 'approval-frontend', from: 'plan-approval', to: 'frontend' },
    { id: 'approval-backend', from: 'plan-approval', to: 'backend' },
    { id: 'frontend-merge', from: 'frontend', to: 'merge-code' },
    { id: 'backend-merge', from: 'backend', to: 'merge-code' },
    { id: 'merge-test', from: 'merge-code', to: 'test' },
    { id: 'merge-review', from: 'merge-code', to: 'review' },
    { id: 'test-delivery', from: 'test', to: 'delivery' },
    { id: 'review-delivery', from: 'review', to: 'delivery' },
  ],
  reworkRules: [
    { id: 'review-frontend', from: 'review', to: 'frontend', maxReturns: 2, label: '前端返工' },
    { id: 'review-backend', from: 'review', to: 'backend', maxReturns: 2, label: '后端返工' },
  ],
});

export const DAG_BUILTIN_TEMPLATES: readonly DagWorkflow[] = [analysis, review, team];
