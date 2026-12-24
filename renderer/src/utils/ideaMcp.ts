import type { IdeaInstallationView, IdeaIntegrationView } from "../types/contract";

const STATUS_LABELS: Record<string, string> = {
  disabled: "已关闭",
  scanning: "正在扫描 IDEA",
  needs_setup: "需要人工配置",
  waiting_for_ide: "等待 IDEA",
  limited: "部分可用",
  ready: "已连接",
  error: "连接异常",
};

export type IdeaStatusTone = "ok" | "warn" | "error" | "muted";

export function installationNeedsPlugin(item: IdeaInstallationView) {
  if (item.mcpPlugin?.compatible === false) return false;
  return item.mcpPlugin?.installed === false;
}

export function hasMissingRequiredPlugin(view: IdeaIntegrationView) {
  const compatible = view.installations.filter(item => item.mcpPlugin?.compatible !== false);
  return compatible.length > 0 && compatible.every(installationNeedsPlugin);
}

export function pluginKind(item: IdeaInstallationView) {
  if (item.mcpPlugin?.kind === "original") return "旧版官方插件";
  if (item.mcpPlugin?.kind === "legacy-patch") return "用户自行安装的兼容插件";
  if (item.mcpPlugin?.kind === "builtin-only") return "IDE 内置 MCP（未检测到选区插件）";
  if (item.mcpPlugin?.kind === "none") return "未安装";
  return item.mcpPlugin?.installed ? "已有 MCP 插件" : "未安装";
}

/**
 * 后端会按实际检测结果给出 guidance。此兜底仅面向缺少 guidance 的旧接口，
 * 始终描述用户自行准备的步骤，不包含任何由 CreaOne 执行的安装动作。
 */
export function fallbackGuidance(item: IdeaInstallationView) {
  const majorMinor = /^(\d{4})\.(\d+)/u.exec(item.version);
  const year = majorMinor ? Number(majorMinor[1]) : 0;
  const minor = majorMinor ? Number(majorMinor[2]) : 0;
  if (item.mcpPlugin?.installed) {
    if (year > 2026 || (year === 2026 && minor >= 1)) {
      return "请在 IDEA 打开 Settings → AI → MCP Server，确认已安装的插件服务已启用并点击 Apply，然后返回 CreaOne 重新扫描。此版本若只提供新版内置服务，仍需你自行准备支持原生选区的兼容插件。";
    }
    if (year === 2025 && minor >= 2) {
      return "请在 IDEA 打开 Settings → Tools → MCP Server，确认已安装的插件服务已启用并点击 Apply，然后返回 CreaOne 重新扫描。若当前只有新版内置服务，请自行准备支持原生选区的兼容插件。";
    }
    return "请在 IDEA 的 Settings → Plugins 确认已安装的 MCP Server 插件已经启用，再到 Settings → Tools → MCP Plugin 检查服务状态，然后返回 CreaOne 重新扫描。";
  }
  if (year > 2026 || (year === 2026 && minor >= 1)) {
    return "请先自行在 IDEA 中安装并启用提供原生选区能力的兼容 MCP Server 插件，再打开 Settings → AI → MCP Server 检查服务状态。CreaOne 只扫描和连接已安装的插件，不携带、不下载、不代为安装插件。";
  }
  if (year === 2025 && minor >= 2) {
    return "请先自行在 IDEA 中安装并启用提供原生选区能力的兼容 MCP Server 插件，再打开 Settings → Tools → MCP Server 检查服务状态。CreaOne 只扫描和连接已安装的插件，不携带、不下载、不代为安装插件。";
  }
  return "请先在 IDEA 的 Settings → Plugins 中自行安装并启用兼容的 MCP Server 插件，再到 Settings → Tools → MCP Plugin 检查服务状态。CreaOne 只扫描和连接已安装的插件，不携带、不下载、不代为安装插件。";
}

export function ideaAppearance(view: IdeaIntegrationView): { label: string; tone: IdeaStatusTone; detail: string } {
  const { status } = view;
  if (!view.enabled && status !== "error") {
    return { label: STATUS_LABELS.disabled, tone: "muted", detail: "默认关闭。不会扫描 IDEA、连接插件或启动桥接。" };
  }
  if (status === "error") {
    return { label: STATUS_LABELS.error, tone: "error", detail: view.message || view.lastError || "连接 IDEA 时发生错误。" };
  }
  if (status === "scanning") {
    return { label: STATUS_LABELS.scanning, tone: "muted", detail: view.message || "正在扫描本机 IDEA 与已安装插件状态。" };
  }
  if (status === "limited" || (status === "ready" && view.nativeSelection !== true)) {
    return {
      label: "部分可用",
      tone: "warn",
      detail: view.message || "IDEA 已连接，但当前端点没有原生选区工具。请检查自行安装的插件是否支持选区读取。",
    };
  }
  if (status === "ready") {
    return { label: "已连接", tone: "ok", detail: view.message || "可以读取 IDEA 当前选区和编辑器文件。" };
  }
  if (status === "waiting_for_ide") {
    return { label: STATUS_LABELS.waiting_for_ide, tone: "warn", detail: view.message || "请启动 IDEA、打开项目并确认已安装的 MCP 插件已启用。" };
  }
  if (hasMissingRequiredPlugin(view)) {
    return {
      label: "插件尚未就绪",
      tone: "warn",
      detail: view.message || "你需要自行安装兼容的 IDEA MCP 插件；CreaOne 不携带、不下载、不代为安装插件。",
    };
  }
  if (status === "needs_setup") {
    return {
      label: STATUS_LABELS.needs_setup,
      tone: "warn",
      detail: view.message || "未找到可连接的 IDEA 环境。请先自行安装受支持的 IDEA 与兼容 MCP 插件，再重新扫描。",
    };
  }
  const label = STATUS_LABELS[status] ?? "等待 IDEA";
  return { label, tone: "warn", detail: view.message || `当前状态：${label}` };
}
