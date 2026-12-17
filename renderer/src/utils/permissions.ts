/**
 * 前端权限模式元数据、默认安全策略归一化与审批护栏纯逻辑工具
 */

import type { DefaultPermissionMode, PermissionMode, RiskLevel } from "../types/contract";

/** 单档权限模式展示与安全边界元数据 */
export interface PermissionModeMeta {
  id: PermissionMode;
  label: string;
  shortLabel: string;
  icon: string;
  badge: string;
  description: string;
  guardrailSummary: string;
}

/** 会话级可选的全部三档权限模式 */
export const PERMISSION_MODE_OPTIONS: readonly PermissionModeMeta[] = [
  {
    id: "standard",
    label: "标准审批（推荐）",
    shortLabel: "标准审批",
    icon: "🛡️",
    badge: "默认",
    description: "只读自动放行；写文件与常规研发命令按级审批（支持本会话放行）；高危逐次确认。",
    guardrailSummary: "最稳妥的日常协作模式，L2 支持会话内记住放行"
  },
  {
    id: "workspace",
    label: "工作区自动",
    shortLabel: "工作区自动",
    icon: "📁",
    badge: "自动",
    description: "工作空间内写文件（保留可回滚快照）与常规构建/测试/Git 命令自动放行；跨工作区与高危仍需确认。",
    guardrailSummary: "写前强制快照，越界与高危操作仍会弹窗确认"
  },
  {
    id: "full",
    label: "完整访问",
    shortLabel: "完整访问",
    icon: "⚡",
    badge: "仅当前会话",
    description: "自动执行会话内所有未触及绝对红线的工具和命令，包括跨目录读写、复合命令、构建测试、网络、Git 与已启用 MCP；绝对红线直接硬拒绝，不再逐次弹审批。",
    guardrailSummary: "仅当前会话生效，破坏性系统操作与受保护凭据仍直接拒绝"
  }
];

/** 设置中心允许作为新会话默认值的两档权限模式（严禁包含 full） */
export const DEFAULT_PERMISSION_MODE_OPTIONS = PERMISSION_MODE_OPTIONS.filter(
  (item): item is PermissionModeMeta & { id: DefaultPermissionMode } => item.id !== "full"
);

/** 绝对红线示例（Hard Deny，全模式直接拒绝） */
export const HARD_DENY_GUARDRAILS: readonly string[] = [
  "毁灭性系统/磁盘命令：rm -rf /、rm -rf ~、del /s /q C:\\、format、diskpart、mkfs、dd of=/dev/、shutdown/reboot 等",
  "访问或篡改 CreaOne 自身运行时目录与密钥库（~/.creaone / CREAONE_HOME）"
];

/** 次高危操作示例（标准与工作区模式强制二次确认且禁止本会话放行；完整访问仍放行） */
export const FORCE_CONFIRM_GUARDRAILS: readonly string[] = [
  "远程与混淆脚本管道/动态求值：curl | sh、iwr | iex、base64 -d | sh、eval、-EncodedCommand 等",
  "提权与系统级修改：sudo、su、reg delete、chmod 777 /、Set-ExecutionPolicy 等",
  "不可逆 Git 破坏：git push --force / -f、git reset --hard、git clean -fdx",
  "新增或修改 MCP 服务配置（防止隐式引入外部进程或网络调用）"
];

/** 将任意输入规范化为合法会话权限模式，未知值回退 standard */
export function normalizePermissionMode(raw: unknown): PermissionMode {
  if (raw === "workspace" || raw === "full") {
    return raw;
  }
  return "standard";
}

/**
 * 将任意输入规范化为合法的新会话默认权限模式
 * 安全不变量：即使收到 "full" 或非法值，也绝不允许默认开启完整访问，一律回退 standard
 */
export function normalizeDefaultPermissionMode(raw: unknown): DefaultPermissionMode {
  return raw === "workspace" ? "workspace" : "standard";
}

/** 解析权限模式显示元数据 */
export function resolvePermissionModeMeta(raw: unknown): PermissionModeMeta {
  const mode = normalizePermissionMode(raw);
  return PERMISSION_MODE_OPTIONS.find((item) => item.id === mode) ?? PERMISSION_MODE_OPTIONS[0];
}

/** 判断某条审批卡片是否允许显示并提交「本会话项目放行」 */
export function canAllowSessionForApproval(approval: {
  riskLevel: RiskLevel;
  allowSession?: boolean;
  sessionGrantLabel?: string;
}): boolean {
  return approval.riskLevel === "L2" && approval.allowSession !== false;
}

/** 解析本会话放行按钮的展示文案 */
export function resolveSessionGrantLabel(approval: { sessionGrantLabel?: string }): string {
  const custom = approval.sessionGrantLabel?.trim();
  return custom || "本会话项目放行";
}

/** 旧版完整访问会话必须由用户再次确认，才可启用当前更宽的免审批范围。 */
export function needsFullAccessPolicyUpgrade(
  session: { permissionMode?: PermissionMode; fullAccessPolicyVersion?: number } | null | undefined
): boolean {
  return session?.permissionMode === "full" && session.fullAccessPolicyVersion !== 2;
}

/**
 * 解析通过侧边栏 / /new / 首条消息新建会话时应携带的权限模式：
 * - 显式指定了模式时以显式值为准；
 * - 仅在当前尚无活跃会话（空白草稿态）时保留用户刚选定的草稿权限模式；
 * - 已有活跃会话再开新会话时返回 undefined，交由后端读取 defaultPermissionMode，防止 full 模式跨会话传染。
 */
export function resolveNewSessionPermissionMode(params: {
  activeSessionId: string | null;
  activePermissionMode: PermissionMode;
  explicitPermissionMode?: PermissionMode;
}): PermissionMode | undefined {
  if (params.explicitPermissionMode) {
    return params.explicitPermissionMode;
  }
  if (!params.activeSessionId) {
    return params.activePermissionMode;
  }
  return undefined;
}
