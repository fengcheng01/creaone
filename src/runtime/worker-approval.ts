import type { AgentTaskMode, PermissionMode, ProjectActionId, Risk, WorkflowApprovalOutcome } from '../shared/contract.ts';
import type { ShellAssessment } from '../tools/shell-tool.ts';

export interface WorkerValidationGrant {
  actionId: ProjectActionId;
  label: string;
  command: string;
  /** 计划批准时冻结的项目配置；配置变更后旧授权不再自动放行。 */
  configuration?: {
    trusted: true;
    jdkHome: string;
    mavenHome: string;
    modulePath: string;
    testClass: string;
    timeoutSec: number;
  };
  configurationDigest?: string;
  /** npm 预设冻结 package.json、Node/npm 入口和脚本名；这些内容变化后授权失效。 */
  npmConfiguration?: {
    packageDigest: string;
    lockfileDigest?: string;
    nodePath: string;
    npmCliPath: string;
    script: 'build' | 'test' | null;
    timeoutSec: number;
  };
  /** 配置的 JDK/Maven 不可用时记录原因；该授权不得匹配裸 mvn 或回退系统 PATH。 */
  unavailableReason?: string;
}

/** 同轮次被拒操作登记处：主 Agent、内置 Worker、外部 Worker 与宿主工具的审批入口共用同一份拒绝事实。 */
export type OperationDenials = {
  wasDeniedInTurn(sessionId: string, turnId: string, fingerprint: string | undefined): boolean;
  noteDeniedOperation(sessionId: string, turnId: string, fingerprint: string | undefined): void;
};

export interface WorkerApprovalInput {
  mode: AgentTaskMode;
  permissionMode: PermissionMode;
  /** 仅隔离 Worktree 中存在；没有隔离时为空。 */
  worktreeRoot?: string;
  cwd: string;
  toolName: string;
  riskLevel: Risk;
  outsideWorkspace: boolean;
  command?: string;
  shell?: ShellAssessment;
  writePaths?: readonly string[];
  /** 适配器或引擎要求逐次确认；静态只读规则和标准/工作区模式不得覆盖。 */
  engineGuardrail?: 'force_confirm';
  engineGuardrailReason?: string;
  allowSession?: boolean;
  grantDirectory?: string;
  sessionGrantLabel?: string;
  /** 仅当调用方已确认动作、参数和工作目录都属于本次运行获批的验证预设时传入。 */
  authorizedValidation?: WorkerValidationGrant;
}

export type WorkerApprovalDecision =
  | { action: 'allow'; reason: string }
  | { action: 'deny'; reason: string }
  | {
    action: 'gate';
    reason: string;
    riskLevel: Risk;
    outsideWorkspace: boolean;
    guardrail?: 'force_confirm';
    guardrailReason?: string;
    allowSession?: boolean;
    grantDirectory?: string;
    sessionGrantLabel?: string;
  };

export interface DynamicProbeGuidance {
  code: 'use_structured_read_tools';
  reason: string;
  retry: 'the_same_command_will_require_approval';
  suggestions: string[];
}

export interface WorkerApprovalAuditEvent {
  toolName: string;
  outcome: WorkflowApprovalOutcome;
  reason: string;
  riskLevel?: Risk;
  /** 操作指纹（不含命令正文）：用户明确拒绝后，同轮次内等价的重试直接拒绝。 */
  fingerprint?: string;
}

const dynamicProbeSyntax = /(?:^|[;&|]\s*)(?:export\s+)?[A-Za-z_][\w]*=|\$(?:\{|[A-Za-z_])|`[^`]+`|\$\(|%[A-Za-z_][\w]*%/u;
const probeCommand = /\b(?:cat|head|tail|rg|grep|findstr|select-string|get-content|get-childitem|ls|dir|find|tree|wc|stat)\b/iu;
const mutatingCommand = /\b(?:rm|mv|cp|copy|move|touch|mkdir|new-item|set-content|add-content|out-file|remove-item|chmod|chown|git\s+(?:push|reset|checkout|clean)|npm\s+(?:install|publish)|mvn\s+(?:deploy|release:perform))\b/iu;

/** 只为明显只读、但含无法静态验证的动态 Shell 语法的探查命令提供一次工具改写建议。 */
export function dynamicProbeGuidance(command: string): DynamicProbeGuidance | undefined {
  if (!dynamicProbeSyntax.test(command) || !probeCommand.test(command) || mutatingCommand.test(command)) return undefined;
  const withoutDiscard = command.replace(/(?:^|[\s])(?:\d+)?>>?\s*(?:\/dev\/null|NUL|\$null)(?=$|[\s;&|)])/giu, ' ');
  if (/[<>]/u.test(withoutDiscard)) return undefined;
  const suggestions: string[] = [];
  if (/\b(?:ls|dir|find|tree|get-childitem)\b/iu.test(command)) suggestions.push('list_dir');
  if (/\b(?:cat|head|tail|get-content|wc|stat)\b/iu.test(command)) suggestions.push('read_file');
  if (/\b(?:rg|grep|findstr|select-string)\b/iu.test(command)) {
    suggestions.push(/node_modules|(?:@[\w.-]+\/[\w.-]+)|\b(?:react|vue|spring|jdk|maven)\b/iu.test(command)
      ? 'search_dependency' : 'search_text');
  }
  if (!suggestions.length) suggestions.push('list_dir', 'read_file', 'search_text');
  return {
    code: 'use_structured_read_tools',
    reason: '这条命令只做只读探查，但使用了变量或动态展开，无法在不清空执行环境的前提下可靠验证其路径。第一次未执行，请改用结构化只读工具。',
    retry: 'the_same_command_will_require_approval',
    suggestions: [...new Set(suggestions)],
  };
}

const writeToolNames = new Set([
  'write', 'write_file', 'edit', 'edit_file', 'multi_edit', 'multiedit', 'notebook_edit',
  'patch_file', 'apply_patch', 'delete_file', 'move_file', 'office_export_spreadsheet', 'office_export_word',
  'office_format_docx', 'office_edit_pptx', 'office_export_pptx', 'office_update_spreadsheet',
]);
const fileWriteCmdlet = /^(?:Set-Content|Add-Content|Out-File|New-Item|Copy-Item|Tee-Object)(?:\s|$)/iu;

function writesFiles(toolName: string, writePaths?: readonly string[]) {
  return Boolean(writePaths?.length) || writeToolNames.has(toolName.toLowerCase());
}

function safeWorktreeFileWriteSequence(command: string | undefined) {
  if (!command) return false;
  const statements = command.split(/\r?\n|;/u).map(part => part.trim()).filter(Boolean);
  return statements.length > 1 && statements.every(part => fileWriteCmdlet.test(part)) &&
    !/[(){}&<>`$|*?\[\]]/u.test(command) &&
    !/\b(?:SymbolicLink|Junction|HardLink)\b/iu.test(command);
}

/**
 * 内置 Worker 与外部 Worker 共用的审批决策。
 * 先处理硬拒绝、越界和角色限制，再允许静态安全命令链与隔离 Worktree 内的常规操作；
 * 其余情况交给 PermissionGate。完整访问直接放行非红线操作；标准与工作区模式保留引擎要求的审批。
 */
export function decideWorkerApproval(input: WorkerApprovalInput): WorkerApprovalDecision {
  const shell = input.shell;
  const hardReason = shell?.guardrail === 'hard_deny' ? shell.guardrailReason : undefined;
  if (hardReason) return { action: 'deny', reason: hardReason };

  const outside = Boolean(input.outsideWorkspace || shell?.outsideWorkspace);
  const riskLevel = shell?.riskLevel ?? input.riskLevel;
  const writes = writesFiles(input.toolName, input.writePaths);
  const engineForce = input.engineGuardrail === 'force_confirm';
  const safeCompound = shell?.workerSafeCompound;
  const executesProjectCode = Boolean(shell?.executesProjectCode);

  if (input.mode === 'read_only') {
    if (writes) return { action: 'deny', reason: '只读 Worker 不能写入或修改文件' };
    if (shell && outside) return { action: 'deny', reason: '只读 Worker 不能执行工作空间外的终端命令' };
    if (engineForce) return { action: 'deny', reason: input.engineGuardrailReason ?? '引擎要求逐次确认，只读 Worker 直接拒绝' };
    if (shell && safeCompound === 'read_only' && !outside) {
      return { action: 'allow', reason: '只读 Worker 的静态只读命令链已通过安全校验' };
    }
    if (shell && (riskLevel !== 'L1' || shell.guardrail === 'force_confirm')) {
      return { action: 'deny', reason: shell.guardrailReason ?? '只读 Worker 只能执行工作空间内的只读命令' };
    }
    if (riskLevel !== 'L1') return { action: 'deny', reason: '只读 Worker 只能执行只读操作' };
    if (outside) {
      return {
        action: 'gate',
        reason: '读取工作空间外路径需要确认',
        riskLevel,
        outsideWorkspace: true,
        ...(input.allowSession !== undefined ? { allowSession: input.allowSession } : {}),
        ...(input.grantDirectory ? { grantDirectory: input.grantDirectory } : {}),
        ...(input.sessionGrantLabel ? { sessionGrantLabel: input.sessionGrantLabel } : {}),
      };
    }
    return { action: 'allow', reason: '只读 Worker 的工作空间内只读操作' };
  }

  // 完整访问是用户对当前会话的明确授权。硬拒绝与只读角色边界仍在上面处理，
  // 其余操作不再经过审批闸门，避免静态复合命令、依赖缓存或临时目录反复打断。
  if (input.permissionMode === 'full') {
    return { action: 'allow', reason: '完整访问模式自动放行非红线操作' };
  }

  const confirm = engineForce || shell?.guardrail === 'force_confirm';
  if (!outside && !confirm && input.authorizedValidation) {
    return { action: 'allow', reason: `本次运行已批准验证动作：${input.authorizedValidation.label}` };
  }

  // 构建和测试会执行项目代码，不因“静态可拆分”而进入通用白名单。
  if (!outside && !engineForce && safeCompound === 'read_only') {
    return { action: 'allow', reason: '静态只读命令链已通过安全校验' };
  }

  if (input.worktreeRoot && !outside && shell?.compoundOnly && !engineForce) {
    if (safeWorktreeFileWriteSequence(input.command)) {
      return { action: 'allow', reason: '隔离 Worktree 内的静态文件写入序列' };
    }
  }

  if (input.worktreeRoot && !outside && !confirm && !executesProjectCode &&
      riskLevel !== 'L3') {
    return { action: 'allow', reason: '隔离 Worktree 内的常规操作' };
  }

  const forceForGate = confirm || Boolean(input.worktreeRoot && outside);
  return {
    action: 'gate',
    reason: forceForGate ? (shell?.guardrailReason ?? input.engineGuardrailReason ?? '该操作须逐次确认') : '该操作需要用户授权',
    riskLevel,
    outsideWorkspace: outside,
    ...(forceForGate ? {
      guardrail: 'force_confirm' as const,
      guardrailReason: shell?.guardrailReason ?? input.engineGuardrailReason,
      allowSession: false,
    } : {
      ...(input.allowSession !== undefined ? { allowSession: input.allowSession } : {}),
      ...(input.grantDirectory ? { grantDirectory: input.grantDirectory } : {}),
      ...(input.sessionGrantLabel ? { sessionGrantLabel: input.sessionGrantLabel } : {}),
    }),
  };
}
