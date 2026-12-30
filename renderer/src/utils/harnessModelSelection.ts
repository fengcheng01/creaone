/**
 * 双栏引擎 / 模型选择器与跨引擎切换的纯逻辑辅助函数。
 * 保证引擎与模型切换为原子操作：失败不落盘模型选择，异步期间跨会话不污染目标会话状态。
 */

/** 输入舱宽度有限：将模型放在前面，优先省略连接/供应商名称。 */
export function formatComposerModelLabel(model: string, provider?: string): string {
  const cleanModel = model.trim();
  const cleanProvider = provider?.trim();
  if (!cleanProvider || cleanProvider === cleanModel || cleanModel.endsWith(`· ${cleanProvider}`)) {
    return cleanModel;
  }
  return `${cleanModel} · ${cleanProvider}`;
}

export interface ComposerModelDisplayParts {
  modelText: string;
  providerText?: string;
  fullLabel: string;
  tooltipLines: string[];
}

/**
 * 拆分输入框触发器的模型与厂商/连接展示段：
 * - 模型名称始终在前，厂商/连接名称在后；
 * - 窄窗口 CSS 优先隐藏 providerText，保证用户仍能识别当前模型；
 * - tooltipLines 完整保留引擎、模型、ID、厂商、连接与来源类型。
 */
export function formatComposerModelParts(input: {
  engineLabel?: string;
  model: string;
  modelId?: string;
  provider?: string;
  connection?: string;
  isRoutingGroup?: boolean;
  isMagpie?: boolean;
}): ComposerModelDisplayParts {
  const modelText = input.model.trim() || "默认模型";
  const cleanProvider = input.provider?.trim();
  const cleanConnection = input.connection?.trim();
  const providerCandidate = cleanConnection || cleanProvider;
  const providerText = providerCandidate && providerCandidate !== modelText && !modelText.endsWith(`· ${providerCandidate}`)
    ? providerCandidate
    : undefined;
  const fullLabel = formatComposerModelLabel(modelText, providerText);
  const tooltipLines = [
    input.engineLabel ? `当前引擎：${input.engineLabel}` : "",
    input.modelId && input.modelId !== modelText
      ? `模型：${modelText} (${input.modelId})`
      : `模型：${modelText}`,
    input.isRoutingGroup ? "来源：Magpie 路由组" : input.isMagpie ? "来源：Magpie 网关" : "",
    cleanProvider ? `厂商：${cleanProvider}` : "",
    cleanConnection && cleanConnection !== cleanProvider ? `连接：${cleanConnection}` : "",
  ].filter(Boolean);
  return { modelText, ...(providerText ? { providerText } : {}), fullLabel, tooltipLines };
}

export type ModelSelectionSource = "default" | "native" | "creaone";

export interface SwitchSessionHarnessOptions {
  /** 外部引擎共享连接 ID（当 modelSource === "creaone" 时使用） */
  providerId?: string;
  /** 显式指定的模型来源 */
  modelSource?: ModelSelectionSource;
  /** 内置引擎的模型复合键（providerId::modelId） */
  nativeModelKey?: string;
}

export interface AtomicHarnessSwitchPayload {
  harnessId: string;
  modelId?: string;
  providerId?: string;
  modelSource?: ModelSelectionSource;
}

/** 构造原子切换引擎时发往后端的载荷（支持显式选项覆盖推导值） */
export function resolveAtomicHarnessSwitchPayload(input: {
  harnessId: string;
  modelId?: string;
  options?: SwitchSessionHarnessOptions;
  parsedNative?: { providerId: string; modelId: string } | null;
  explicitRoute?: { providerId?: string; modelSource?: ModelSelectionSource };
  explicitModel?: string;
  targetInfo?: {
    sharedConnectionId?: string;
    sharedModelId?: string;
    defaultModel?: string;
  };
  /** 当外部引擎未显式指定模型时，是否默认跟随原生配置 */
  defaultFollowNative: boolean;
  /** 解析外部引擎默认原生模型 */
  resolveNativeDefaultModel?: () => string | undefined;
}): AtomicHarnessSwitchPayload {
  const { harnessId, modelId, options, parsedNative, explicitRoute, explicitModel, targetInfo } = input;

  if (harnessId === "creaone-native") {
    return {
      harnessId,
      ...(modelId ?? parsedNative?.modelId ? { modelId: modelId ?? parsedNative?.modelId } : {}),
      ...(options?.providerId ?? parsedNative?.providerId
        ? { providerId: options?.providerId ?? parsedNative?.providerId }
        : {})
    };
  }

  const modelSource: ModelSelectionSource =
    options?.modelSource ??
    explicitRoute?.modelSource ??
    (options?.providerId || explicitRoute?.providerId
      ? "creaone"
      : explicitModel || modelId
        ? "native"
        : targetInfo?.sharedConnectionId
          ? "creaone"
          : input.defaultFollowNative || !targetInfo?.defaultModel
            ? "default"
            : "native");

  const providerId =
    modelSource === "creaone"
      ? options?.providerId ?? explicitRoute?.providerId ?? targetInfo?.sharedConnectionId
      : undefined;

  const resolvedModelId =
    modelSource === "default"
      ? undefined
      : modelId ??
        explicitModel ??
        (modelSource === "creaone" && targetInfo?.sharedConnectionId === providerId
          ? targetInfo?.sharedModelId
          : modelSource === "native"
            ? input.resolveNativeDefaultModel?.()
            : undefined);

  return {
    harnessId,
    ...(resolvedModelId ? { modelId: resolvedModelId } : {}),
    ...(providerId ? { providerId } : {}),
    modelSource
  };
}

/**
 * 协调引擎与模型的选择提交：
 * - 同引擎直接应用本地模型；
 * - 跨引擎以单次原子调用提交，失败或异步期间切换了会话时绝不覆盖当前会话的本地状态。
 */
export async function commitEngineModelSelection(input: {
  targetHarnessId: string;
  currentHarnessId: string;
  originSessionId: string | null;
  getActiveSessionId: () => string | null;
  switchSessionHarness: () => Promise<boolean>;
  applyLocalModel: () => void;
  onCommitted?: () => void;
  /** 已有会话内同引擎切换模型/连接/默认来源时，经后端原子接口持久化。 */
  persistSameEngine?: boolean;
}): Promise<boolean> {
  if (input.targetHarnessId === input.currentHarnessId && !(input.persistSameEngine && input.originSessionId)) {
    input.applyLocalModel();
    input.onCommitted?.();
    return true;
  }

  const switched = await input.switchSessionHarness();
  if (!switched) return false;
  if (input.getActiveSessionId() !== input.originSessionId) return false;
  input.onCommitted?.();
  return true;
}

export type SlashMenuSource = "manual" | "input" | "none";

/**
 * 根据触发来源计算斜杠菜单可见状态、来源与过滤词。
 * 从「+」菜单手动打开（manual）时保留输入框内已有草稿（包括以 "/" 开头的多行文本），不强行写入或清空。
 */
export function resolveSlashMenuState(input: {
  inputText: string;
  slashDismissed: boolean;
  slashManualOpen: boolean;
  slashSubView: "skill" | null;
}): {
  source: SlashMenuSource;
  triggeredByInput: boolean;
  visible: boolean;
  inSkillSubView: boolean;
  commandQuery: string;
  skillQuery: string;
} {
  const triggeredByInput = input.inputText.startsWith("/") && !input.inputText.includes("\n");
  const visible = !input.slashDismissed && (input.slashManualOpen || triggeredByInput);
  const source: SlashMenuSource = !visible ? "none" : input.slashManualOpen ? "manual" : "input";
  const fromInput = source === "input";
  const skillMatch = fromInput ? input.inputText.match(/^\/skill(?:\s+(.*))?$/i) : null;
  const inSkillSubView = visible && (input.slashSubView === "skill" || Boolean(fromInput && /^\/skill\s+/i.test(input.inputText)));
  return {
    source,
    triggeredByInput,
    visible,
    inSkillSubView,
    commandQuery: fromInput ? input.inputText.slice(1).trim().toLowerCase() : "",
    skillQuery: skillMatch?.[1] ?? ""
  };
}

/** 选中斜杠命令或技能后，仅当菜单由用户输入单行斜杠命令触发（source === "input"）时才清空，否则保留原有草稿。 */
export function nextInputAfterSlashPick(currentInput: string, source: SlashMenuSource): string {
  return source === "input" ? "" : currentInput;
}

/** 从 Skill 子菜单点击「返回命令」后，仅当由用户输入单行斜杠命令触发时重置为 "/"，手动打开时保留原有草稿。 */
export function nextInputAfterSlashBack(currentInput: string, source: SlashMenuSource): string {
  return source === "input" ? "/" : currentInput;
}
