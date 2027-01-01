import { useCallback, useState, type SetStateAction } from "react";
import {
  readSessionPanelState,
  writeSessionPanelState,
} from "../utils/sessionWorkspaceState";

type ScopedState<T> = { sessionId: string; slot: string; value: T };

export function useSessionScopedState<T>(
  sessionId: string,
  slot: string,
  fallback: T,
  validate?: (value: unknown) => value is T,
): [T, React.Dispatch<SetStateAction<T>>] {
  const [current, setCurrent] = useState<ScopedState<T>>(() => ({
    sessionId,
    slot,
    value: readSessionPanelState(localStorage, sessionId, slot, fallback, validate),
  }));
  const value = current.sessionId === sessionId && current.slot === slot
    ? current.value
    : readSessionPanelState(localStorage, sessionId, slot, fallback, validate);

  const update = useCallback<React.Dispatch<SetStateAction<T>>>((action) => {
    setCurrent(existing => {
      const base = existing.sessionId === sessionId && existing.slot === slot
        ? existing.value
        : readSessionPanelState(localStorage, sessionId, slot, fallback, validate);
      const next = typeof action === "function"
        ? (action as (previous: T) => T)(base)
        : action;
      writeSessionPanelState(localStorage, sessionId, slot, next);
      return { sessionId, slot, value: next };
    });
  }, [sessionId, slot, fallback, validate]);

  return [value, update];
}

export const isString = (value: unknown): value is string => typeof value === "string";
export const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
export const isFiniteInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;
export const isSortState = (
  value: unknown,
): value is { column: string; dir: "asc" | "desc" } | null =>
  value === null || (
    typeof value === "object" && value !== null &&
    typeof (value as { column?: unknown }).column === "string" &&
    ((value as { dir?: unknown }).dir === "asc" || (value as { dir?: unknown }).dir === "desc")
  );
