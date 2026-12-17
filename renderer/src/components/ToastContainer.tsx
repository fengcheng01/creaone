// Lucian UX/UI Prompt #435 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#435
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useWorkbench } from "../stores/workbench";
import type { ToastMessage } from "../types/contract";

const TOAST_LIFETIME_MS = 4500;
const SWIPE_THRESHOLD_PX = 80;
const SWIPE_VELOCITY = 0.6;
const TOAST_HEIGHT = 56;
const TOAST_GAP = 8;
const MAX_TOASTS = 3;

type LeaveDirection = "down" | "left" | "right";

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" &&
    Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

const ToastCard: React.FC<{
  toast: ToastMessage;
  slot: number;
  stackOpen: boolean;
  paused: boolean;
  onDismiss: (id: string) => void;
}> = ({ toast, slot, stackOpen, paused, onDismiss }) => {
  const [leaving, setLeaving] = useState<LeaveDirection | null>(null);
  const [dragX, setDragX] = useState(0);
  const remainingRef = useRef(TOAST_LIFETIME_MS);
  const startedAtRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const finishTimerRef = useRef<number | null>(null);
  const leavingRef = useRef(false);
  const dragXRef = useRef(0);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    samples: Array<[number, number]>;
  } | null>(null);

  const beginDismiss = useCallback((direction: LeaveDirection) => {
    if (leavingRef.current) return;
    leavingRef.current = true;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setDragX(dragXRef.current);
    setLeaving(direction);
    finishTimerRef.current = window.setTimeout(
      () => onDismiss(toast.id),
      prefersReducedMotion() ? 0 : 260
    );
  }, [onDismiss, toast.id]);

  useEffect(() => {
    if (paused || leaving) {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
        remainingRef.current = Math.max(
          0,
          remainingRef.current - (Date.now() - startedAtRef.current)
        );
      }
      return;
    }

    startedAtRef.current = Date.now();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      remainingRef.current = 0;
      beginDismiss("down");
    }, Math.max(0, remainingRef.current));

    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
        remainingRef.current = Math.max(
          0,
          remainingRef.current - (Date.now() - startedAtRef.current)
        );
      }
    };
  }, [beginDismiss, leaving, paused]);

  useEffect(() => () => {
    if (finishTimerRef.current !== null) window.clearTimeout(finishTimerRef.current);
  }, []);

  const updateDrag = (value: number) => {
    dragXRef.current = value;
    setDragX(value);
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || leaving ||
        (event.target as HTMLElement).closest("button")) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      samples: [[event.clientX, event.timeStamp]]
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 某些合成事件环境不支持指针捕获，不影响按钮关闭和计时器。
    }
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    updateDrag(event.clientX - drag.startX);
    drag.samples.push([event.clientX, event.timeStamp]);
    if (drag.samples.length > 5) drag.samples.shift();
  };

  const finishDrag = (event: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // 同 pointerdown：忽略不支持指针捕获的环境。
    }

    if (cancelled) {
      updateDrag(0);
      return;
    }
    const first = drag.samples[0];
    const last = drag.samples[drag.samples.length - 1];
    const velocity = first && last && last[1] > first[1]
      ? (last[0] - first[0]) / (last[1] - first[1])
      : 0;
    const distance = dragXRef.current;
    if (Math.abs(distance) > SWIPE_THRESHOLD_PX || Math.abs(velocity) > SWIPE_VELOCITY) {
      beginDismiss((Math.abs(velocity) > SWIPE_VELOCITY ? velocity : distance) > 0 ? "right" : "left");
      return;
    }
    updateDrag(0);
  };

  const offset = stackOpen ? slot * (TOAST_HEIGHT + TOAST_GAP) : slot * 11;
  const scale = stackOpen ? 1 : 1 - slot * 0.055;
  const leavingX = leaving === "left" ? dragX - 380
    : leaving === "right" ? dragX + 380 : dragX;
  const leavingY = -offset + (leaving === "down" ? 14 : 0);
  const leavingScale = leaving === "down" ? scale * 0.94 : scale;
  const leavingRotate = leaving === "left" ? -6 : leaving === "right" ? 6 : 0;
  const opacity = leaving
    ? 0
    : Math.abs(dragX) > 0 ? Math.max(0.35, 1 - Math.abs(dragX) / 320) : 1;
  const style = {
    "--x": `${leavingX}px`,
    "--y": `${leavingY}px`,
    "--s": String(leavingScale),
    "--r": `${leavingRotate}deg`,
    "--o": String(opacity),
    zIndex: 20 - slot
  } as React.CSSProperties;
  const leavingXAxis = leaving === "left" || leaving === "right";

  return (
    <div
      className={[
        "u435-t",
        "is-in",
        !stackOpen && slot > 0 ? "is-back" : "",
        dragRef.current ? "is-drag" : "",
        toast.kind === "error" ? "is-error" : "",
        leaving ? "is-leaving" : "",
        leavingXAxis ? "is-leaving-x" : ""
      ].filter(Boolean).join(" ")}
      style={style}
      role={toast.kind === "error" ? "alert" : "status"}
      aria-atomic="true"
      data-toast-id={toast.id}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(event) => finishDrag(event, false)}
      onPointerCancel={(event) => finishDrag(event, true)}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        beginDismiss("down");
      }}
    >
      <span className="u435-ic" aria-hidden="true">
        <span className={toast.kind === "error" ? "err" : "ok"}>
          {toast.kind === "error" ? (
            <svg viewBox="0 0 24 24"><path d="M7.5 7.5l9 9M16.5 7.5l-9 9" /></svg>
          ) : (
            <svg viewBox="0 0 24 24"><path d="m6 12.5 4 4 8-9" /></svg>
          )}
        </span>
      </span>
      <span className="u435-tx" title={toast.text}>{toast.text}</span>
      <button
        type="button"
        className="u435-x"
        aria-label="关闭通知"
        onClick={() => beginDismiss("down")}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M6 6l12 12M18 6 6 18" />
        </svg>
      </button>
      <span className="u435-pb" aria-hidden="true">
        <i style={{ animationDuration: `${TOAST_LIFETIME_MS}ms` }} />
      </span>
    </div>
  );
};

export const ToastContainer: React.FC = () => {
  const { toasts, dismissToast } = useWorkbench();
  const [stackOpen, setStackOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const leaveTimerRef = useRef<number | null>(null);

  const openStack = useCallback(() => {
    if (leaveTimerRef.current !== null) {
      window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    setStackOpen(true);
  }, []);

  const scheduleClose = useCallback(() => {
    if (leaveTimerRef.current !== null) window.clearTimeout(leaveTimerRef.current);
    leaveTimerRef.current = window.setTimeout(() => {
      leaveTimerRef.current = null;
      if (!rootRef.current?.contains(document.activeElement)) setStackOpen(false);
    }, 120);
  }, []);

  useEffect(() => () => {
    if (leaveTimerRef.current !== null) window.clearTimeout(leaveTimerRef.current);
  }, []);

  useEffect(() => {
    const root = rootRef.current;
    if (!root || toasts.length === 0) return;
    const showInTopLayer = () => {
      if (!root.isConnected || root.matches(":popover-open")) return;
      try {
        root.showPopover();
      } catch {
        // 旧版 Chromium 不支持 Popover 时继续使用普通 fixed 定位。
      }
    };
    showInTopLayer();
    const frame = window.requestAnimationFrame(showInTopLayer);
    return () => {
      window.cancelAnimationFrame(frame);
      try {
        if (root.matches(":popover-open")) root.hidePopover();
      } catch {
        // 元素已卸载或宿主不支持 Popover 时无需清理。
      }
    };
  }, [toasts.length]);

  if (toasts.length === 0) return null;
  const visible = toasts.slice(-MAX_TOASTS);
  const openHeight = Math.max(
    76,
    visible.length * TOAST_HEIGHT + (visible.length - 1) * TOAST_GAP + 20
  );

  return (
    <div
      ref={rootRef}
      className={`ux u435 ${stackOpen ? "is-open is-paused" : ""}`}
      popover="manual"
      style={{ height: `${stackOpen ? openHeight : 76}px` }}
      onPointerEnter={openStack}
      onPointerLeave={scheduleClose}
      onFocusCapture={openStack}
      onBlurCapture={(event) => {
        if (!rootRef.current?.contains(event.relatedTarget as Node | null)) scheduleClose();
      }}
    >
      <section className="u435-rg" aria-label="通知">
        {visible.map((toast, index) => (
          <ToastCard
            key={toast.id}
            toast={toast}
            slot={visible.length - 1 - index}
            stackOpen={stackOpen}
            paused={stackOpen}
            onDismiss={dismissToast}
          />
        ))}
      </section>
    </div>
  );
};
