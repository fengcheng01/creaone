/**
 * 统一模型选择器组件（用于固定编排设置、Studio 节点检查器、阶段重跑、自由 DAG 节点/角色配置与重试）。
 * - 与普通项目对话一致：选择引擎后将模型分为「Agent 默认／原生配置」和「CreaOne 模型」（附厂商名）。
 * - 不提供额外必须手动设置的「模型来源」开关；选中模型时自动携带完整来源和连接身份。
 * - 不支持共享模型的 Agent 仅显示原生配置分组。
 */

import { EngineBrandIcon, ModelBrandIcon } from "./icons/ModelBrandIcon";
import { resolveModelBrand, resolveProviderBrand } from "./icons/brandResolve";
import React, { useMemo, useState } from "react";
import { Select } from "./ui/Select";
import type {
  HarnessId,
  HarnessInfo,
  ModelProvider,
  PublicAgentModelConnection,
  ReasoningLevel,
} from "../types/contract";
import {
  NATIVE_HARNESS_ID,
  buildUnifiedModelOptionGroups,
  decodeUnifiedModelOptionValue,
  inspectUnifiedModelSelection,
  resolveCurrentUnifiedOptionValue,
  resolveUnifiedReasoningLevels,
  sanitizeUnifiedSelection,
  type UnifiedModelSelection,
} from "../utils/unifiedModelSelection";

export interface UnifiedModelPickerProps {
  value: UnifiedModelSelection;
  onChange: (next: UnifiedModelSelection) => void;
  harnesses: readonly HarnessInfo[];
  models: readonly ModelProvider[];
  connections: readonly PublicAgentModelConnection[];
  /** 是否显示思考等级选择（仅在当前组合确实支持时渲染可用档位）。 */
  showReasoning?: boolean;
  /** 是否显示原生模式下允许手填模型 ID 的折叠辅助入口。 */
  allowCustomNativeModel?: boolean;
  /** 紧凑布局（用于抽屉/侧栏）。 */
  compact?: boolean;
  disabled?: boolean;
  idPrefix?: string;
  engineLabel?: string;
  modelLabel?: string;
  reasoningLabel?: string;
  hideEngineSelect?: boolean;
}

const REASONING_LABELS: Record<ReasoningLevel, string> = {
  auto: "思考：自动",
  low: "思考：低",
  medium: "思考：中",
  high: "思考：高",
};

export const UnifiedModelPicker: React.FC<UnifiedModelPickerProps> = ({
  value,
  onChange,
  harnesses,
  models,
  connections,
  showReasoning = false,
  allowCustomNativeModel = true,
  compact = false,
  disabled = false,
  idPrefix = "unified-model",
  engineLabel = "执行引擎",
  modelLabel = "模型",
  reasoningLabel = "思考等级",
  hideEngineSelect = false,
}) => {
  const [customOpen, setCustomOpen] = useState(false);

  const groups = useMemo(
    () =>
      buildUnifiedModelOptionGroups({
        harnessId: value.harnessId,
        harnesses,
        models,
        connections,
      }),
    [value.harnessId, harnesses, models, connections],
  );

  const currentOptionValue = useMemo(
    () => resolveCurrentUnifiedOptionValue(value, groups, harnesses, connections),
    [value, groups, harnesses, connections],
  );

  const status = useMemo(
    () => inspectUnifiedModelSelection(value, harnesses, connections),
    [value, harnesses, connections],
  );

  const supportedReasoning = useMemo(
    () => resolveUnifiedReasoningLevels(value, harnesses, models, connections),
    [value, harnesses, models, connections],
  );

  const isNativeEditable =
    allowCustomNativeModel &&
    value.harnessId !== NATIVE_HARNESS_ID &&
    value.modelSource !== "creaone";

  const handleEngineChange = (nextHarnessId: HarnessId) => {
    const nextHarness = harnesses.find((item) => item.id === nextHarnessId);
    const next: UnifiedModelSelection = {
      harnessId: nextHarnessId,
      modelSource: "native",
      modelId: nextHarnessId === NATIVE_HARNESS_ID ? "" : "",
      reasoning: "auto",
    };
    if (nextHarness && !nextHarness.available) {
      // 保留目标引擎以便用户检查并看到未就绪提示，但不串带旧连接。
      onChange(sanitizeUnifiedSelection(next, harnesses, models, connections));
      return;
    }
    onChange(sanitizeUnifiedSelection(next, harnesses, models, connections));
  };

  const handleModelChange = (encodedValue: string) => {
    const decoded = decodeUnifiedModelOptionValue(encodedValue);
    if (!decoded) return;
    onChange(
      sanitizeUnifiedSelection(
        {
          harnessId: value.harnessId,
          modelSource: decoded.modelSource,
          ...(decoded.modelSource === "creaone" && decoded.sharedConnectionId
            ? { sharedConnectionId: decoded.sharedConnectionId }
            : {}),
          modelId: decoded.modelId,
          reasoning: value.reasoning,
        },
        harnesses,
        models,
        connections,
      ),
    );
  };

  const handleCustomNativeInput = (modelId: string) => {
    onChange(
      sanitizeUnifiedSelection(
        {
          harnessId: value.harnessId,
          modelSource: "native",
          modelId,
          reasoning: value.reasoning,
        },
        harnesses,
        models,
        connections,
      ),
    );
  };

  const handleReasoningChange = (reasoning: ReasoningLevel) => {
    onChange({
      ...value,
      reasoning,
    });
  };

  const selectClass = compact ? "studio-form-select" : "form-select";
  const labelClass = compact ? "studio-form-label" : "form-label";
  const inputClass = compact ? "studio-form-input" : "form-input";

  return (
    <div
      className={`unified-model-picker ${compact ? "is-compact" : ""}`}
      style={{ display: "grid", gap: compact ? 6 : 8 }}
      data-testid={`${idPrefix}-picker`}
    >
      {!hideEngineSelect && (
        <div className={compact ? "" : "form-field"}>
          <label className={labelClass} htmlFor={`${idPrefix}-engine`} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <EngineBrandIcon harnessId={value.harnessId} size={14} />
            <span>{engineLabel}</span>
          </label>
          <Select
            id={`${idPrefix}-engine`}
            className={selectClass}
            disabled={disabled}
            value={value.harnessId}
            onChange={(e) => handleEngineChange(e.target.value as HarnessId)}
          >
            {harnesses.map((h) => {
              const readyText = h.available && h.authenticated
                ? "已就绪"
                : h.available
                  ? "未认证"
                  : "未检测";
              return (
                <Select.Option key={h.id} value={h.id}>
                  {h.name}（{readyText}）
                </Select.Option>
              );
            })}
            {value.harnessId && !harnesses.some((h) => h.id === value.harnessId) && (
              <Select.Option value={value.harnessId}>
                {value.harnessId}（未注册）
              </Select.Option>
            )}
          </Select>
        </div>
      )}

      <div className={compact ? "" : "form-field"}>
        <label className={labelClass} htmlFor={`${idPrefix}-model`} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <ModelBrandIcon
            brand={resolveModelBrand(
              value.modelId,
              value.modelSource === "creaone" && value.sharedConnectionId
                ? resolveProviderBrand({ id: value.sharedConnectionId })
                : undefined
            )}
            size={14}
          />
          <span>{modelLabel}</span>
        </label>
        <Select
          id={`${idPrefix}-model`}
          className={selectClass}
          disabled={disabled}
          value={currentOptionValue}
          onChange={(e) => handleModelChange(e.target.value)}
        >
          {!currentOptionValue && (
            <Select.Option value="">
              {value.modelSource === "creaone"
                ? `请重选（原连接失效：${value.modelId || "未指定"}）`
                : value.modelId
                  ? `请确认来源：${value.modelId}`
                  : "请选择模型…"}
            </Select.Option>
          )}
          {groups.map((group) => (
            <Select.Group key={group.id} label={group.label}>
              {group.options.map((opt) => (
                <Select.Option key={opt.value} value={opt.value} disabled={opt.disabled}>
                  {opt.label}
                </Select.Option>
              ))}
            </Select.Group>
          ))}
        </Select>
      </div>

      {showReasoning && supportedReasoning.length > 0 && (
        <div className={compact ? "" : "form-field"}>
          <label className={labelClass} htmlFor={`${idPrefix}-reasoning`}>
            {reasoningLabel}
          </label>
          <Select
            id={`${idPrefix}-reasoning`}
            className={selectClass}
            disabled={disabled}
            value={
              value.reasoning && supportedReasoning.includes(value.reasoning as Exclude<ReasoningLevel, "auto">)
                ? value.reasoning
                : "auto"
            }
            onChange={(e) => handleReasoningChange(e.target.value as ReasoningLevel)}
          >
            <Select.Option value="auto">{REASONING_LABELS.auto}</Select.Option>
            {supportedReasoning.map((level) => (
              <Select.Option key={level} value={level}>
                {REASONING_LABELS[level]}
              </Select.Option>
            ))}
          </Select>
        </div>
      )}

      {isNativeEditable && (
        <div style={{ display: "grid", gap: 4 }}>
          <button
            type="button"
            className="btn btn-subtle"
            style={{
              justifySelf: "start",
              padding: "2px 8px",
              fontSize: "var(--ui-font-xs)",
            }}
            onClick={() => setCustomOpen((prev) => !prev)}
          >
            {customOpen ? "▾ 收起原生自定义模型 ID" : "▸ 手动输入原生模型 ID（可选）"}
          </button>
          {customOpen && (
            <input
              type="text"
              className={inputClass}
              disabled={disabled}
              value={value.modelId}
              onChange={(e) => handleCustomNativeInput(e.target.value)}
              placeholder="留空跟随 Agent 原生默认配置"
            />
          )}
        </div>
      )}

      {status.message && (
        <div
          role={status.tone === "error" ? "alert" : "status"}
          style={{
            fontSize: "var(--ui-font-xs)",
            lineHeight: 1.45,
            padding: "5px 8px",
            borderRadius: 6,
            border: `1px solid ${status.tone === "error" ? "var(--red, #e5484d)" : "var(--amber, #f5a524)"}`,
            color: status.tone === "error" ? "var(--red, #e5484d)" : "var(--amber, #b76e00)",
            background: status.tone === "error"
              ? "color-mix(in srgb, var(--red, #e5484d) 8%, transparent)"
              : "color-mix(in srgb, var(--amber, #f5a524) 10%, transparent)",
          }}
        >
          {status.message}
        </div>
      )}
    </div>
  );
};
