import { createContext, useContext, useLayoutEffect, useState } from "react";

// 随历史页释放，只保存控件状态，不持有 Markdown、工具结果或 DOM。
export const HistoryState = createContext<Map<string, unknown> | null>(null);

export function useHistoryState<T>(key: string, initial: T) {
  const page = useContext(HistoryState);
  const [value, setValue] = useState<T>(() => page?.has(key) ? page.get(key) as T : initial);
  useLayoutEffect(() => {
    if (!page) return;
    if (Object.is(value, initial)) page.delete(key);
    else page.set(key, value);
  }, [page, key, initial, value]);
  return [value, setValue] as const;
}
