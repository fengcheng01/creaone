import React, { useEffect, useMemo, useRef, useState } from "react";
import { useWorkbench } from "../stores/workbench";
import { onDemandToolGroupOptions, toolGroupLabels } from "../utils/toolGroups";

export const ToolGroupOptionsList: React.FC<{
  disabled: boolean;
  onChangeComplete?: () => void;
}> = ({ disabled }) => {
  const { plugins, pendingToolGroups, togglePendingToolGroup } = useWorkbench();
  const options = useMemo(() => onDemandToolGroupOptions(plugins), [plugins]);
  if (options.length === 0) {
    return (
      <p className="composer-toolgroups-empty">当前没有可按需加载的工具组。</p>
    );
  }
  return (
    <div className="composer-toolgroups-inline" role="menu" data-testid="tool-group-menu">
      <p>
        只对下一次发送生效。加载的工具仍按当前权限模式审批；引擎自带的工具不受此开关约束。
      </p>
      {options.map((option) => {
        const checked = option.enabled || pendingToolGroups.includes(option.id);
        return (
          <label key={option.id} className="composer-toolgroups-option">
            <input
              type="checkbox"
              role="menuitemcheckbox"
              aria-checked={checked}
              disabled={disabled || option.enabled}
              checked={checked}
              onChange={() => togglePendingToolGroup(option.id)}
            />
            <span>{option.label}</span>
            <span className="composer-toolgroups-state">
              {option.enabled ? "已全局启用" : "按需"}
            </span>
          </label>
        );
      })}
    </div>
  );
};

/**
 * 发送前选择本轮按需加载的工具组。只影响 CreaOne 提供给引擎的工具：
 * 不改变全局插件开关，加载进来的工具仍按当前权限模式审批，引擎自带的工具不受约束。
 */
export const ToolGroupPicker: React.FC<{ disabled: boolean }> = ({ disabled }) => {
  const { plugins, pendingToolGroups, togglePendingToolGroup } = useWorkbench();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const options = useMemo(() => onDemandToolGroupOptions(plugins), [plugins]);

  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node | null)) setOpen(false);
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [open]);

  return (
    <div className="composer-toolgroups" ref={rootRef}>
      {pendingToolGroups.map((id) => (
        <span key={id} className="tag-chip toolgroup" title="只在下一次发送时加载">
          🧰 {toolGroupLabels[id]}
          <button
            type="button"
            disabled={disabled}
            aria-label={`取消按需加载${toolGroupLabels[id]}`}
            onClick={() => togglePendingToolGroup(id)}
          >
            ✕
          </button>
        </span>
      ))}
      <button
        type="button"
        className="composer-toolgroups-trigger"
        disabled={disabled || options.length === 0}
        aria-expanded={open}
        aria-haspopup="menu"
        data-testid="tool-group-trigger"
        title="按需加载工具组：只对下一次发送生效，不改变全局插件开关，也不放宽审批"
        onClick={() => setOpen((value) => !value)}
      >
        🧰 按需工具
      </button>
      {open ? (
        <div className="composer-toolgroups-menu" role="menu" data-testid="tool-group-menu">
          <p>
            只对下一次发送生效。加载的工具仍按当前权限模式审批；引擎自带的工具不受此开关约束。
          </p>
          {options.map((option) => {
            const checked = option.enabled || pendingToolGroups.includes(option.id);
            return (
              <label key={option.id} className="composer-toolgroups-option">
                <input
                  type="checkbox"
                  role="menuitemcheckbox"
                  aria-checked={checked}
                  disabled={disabled || option.enabled}
                  checked={checked}
                  onChange={() => togglePendingToolGroup(option.id)}
                />
                <span>{option.label}</span>
                <span className="composer-toolgroups-state">
                  {option.enabled ? "已全局启用" : "按需"}
                </span>
              </label>
            );
          })}
        </div>
      ) : null}
    </div>
  );
};
