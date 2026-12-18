import { useState } from "react";
import { Check, CornerUpLeft, ListPlus, LoaderCircle, RotateCcw, TriangleAlert, X } from "lucide-react";
import type { TurnInputOperation, TurnInputSnapshot } from "../../../src/shared/contract.ts";
import type { TurnInputAction } from "../utils/turnInput";
import {
  turnInputActionLabel, turnInputActions, turnInputStatus, visibleTurnInputOperations,
} from "../utils/turnInput";
import "../styles/turn-input.css";

type Props = {
  snapshot: TurnInputSnapshot;
  resolve: (requestId: string, revision: number, action: TurnInputAction) => Promise<boolean>;
};

const actionIcons = {
  retry: RotateCcw,
  requeue: ListPlus,
  cancel: X,
  restore: CornerUpLeft,
  acknowledge: Check,
} as const;

/** 「停止当前轮并发送」与外部引擎引导的进度和待核对提示：未了结的、等待送达的，以及刚有结果的。 */
export function TurnInputBar({ snapshot, resolve }: Props) {
  const [busy, setBusy] = useState(false);
  const operations = visibleTurnInputOperations(snapshot);
  if (!operations.length) return null;
  const change = async (operation: TurnInputOperation, action: TurnInputAction) => {
    setBusy(true);
    try {
      await resolve(operation.requestId, operation.revision, action);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="turn-input" aria-label="停止当前轮并发送与引导进度">
      {operations.map((operation) => {
        const { state } = operation;
        const { title, detail } = turnInputStatus(operation, snapshot);
        const waiting = ["stopping", "settling", "starting", "pending", "accepted"].includes(state);
        return (
          <div key={operation.requestId} className={`turn-input-row ${state}`} data-state={state}>
            {waiting
              ? <LoaderCircle className="spin" size={14} />
              : state === "blocked" || state === "missed" || state === "uncertain"
                ? <TriangleAlert size={14} /> : <Check size={14} />}
            <div className="turn-input-text">
              <strong>{title}</strong>
              {operation.content && <span title={operation.content}>{operation.content}</span>}
              {detail && <small>{detail}</small>}
            </div>
            <div className="turn-input-actions">
              {turnInputActions(state, operation.kind).map((action) => {
                const Icon = actionIcons[action];
                return (
                  <button key={action} type="button" disabled={busy}
                    title={action === "requeue" ? "放到普通队列末尾，沿用队列现有的暂停状态，不会自动发送"
                      : action === "restore" ? "把这条原文放回输入框；输入框已有内容时不会覆盖" : undefined}
                    onClick={() => void change(operation, action)}>
                    <Icon size={13} />{turnInputActionLabel(action, state)}
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}
    </section>
  );
}
