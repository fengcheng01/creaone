// Lucian UX/UI Prompt #433 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#433
import React, { useState } from "react";

type SwitchProps = Omit<
  React.ButtonHTMLAttributes<HTMLButtonElement>,
  "type" | "role" | "aria-checked" | "aria-label"
> & {
  checked: boolean;
  label: string;
};

/** 统一开关：保留原生按钮键盘行为，并暴露 switch 语义给辅助技术。 */
export const Switch: React.FC<SwitchProps> = ({
  checked,
  label,
  disabled,
  className,
  onPointerDown,
  onPointerUp,
  onPointerLeave,
  onPointerCancel,
  onKeyDown,
  onKeyUp,
  onBlur,
  ...props
}) => {
  const [pressing, setPressing] = useState(false);

  return (
    <button
      {...props}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={[
        "u433-sw",
        checked ? "is-on" : "",
        pressing ? "is-press" : "",
        className ?? ""
      ].filter(Boolean).join(" ")}
      onPointerDown={(event) => {
        if (event.button === 0 && !disabled) setPressing(true);
        onPointerDown?.(event);
      }}
      onPointerUp={(event) => {
        setPressing(false);
        onPointerUp?.(event);
      }}
      onPointerLeave={(event) => {
        setPressing(false);
        onPointerLeave?.(event);
      }}
      onPointerCancel={(event) => {
        setPressing(false);
        onPointerCancel?.(event);
      }}
      onKeyDown={(event) => {
        if (event.key === " " && !disabled) setPressing(true);
        onKeyDown?.(event);
      }}
      onKeyUp={(event) => {
        setPressing(false);
        onKeyUp?.(event);
      }}
      onBlur={(event) => {
        setPressing(false);
        onBlur?.(event);
      }}
    />
  );
};
