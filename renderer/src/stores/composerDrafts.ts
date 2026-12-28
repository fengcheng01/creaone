/**
 * 输入框文本草稿外部 Store（按会话键隔离 + localStorage 持久化 + 单键细粒度订阅）
 * 独立于 WorkbenchProvider 之外，避免每次按键触发侧边栏/右侧栏全量重渲染，且跨 ChatStage 卸载保留
 */

import { useCallback, useSyncExternalStore } from "react";
import {
  COMPOSER_TEXT_STORAGE_KEY,
  NEW_SESSION_DRAFT_KEY,
  createComposerTextStore,
  draftKeyForSession,
  type ComposerReplyQuote,
  type ComposerTextDraft,
  type ComposerTextStoreInstance
} from "../utils/composerDraft.ts";

export {
  COMPOSER_TEXT_STORAGE_KEY,
  NEW_SESSION_DRAFT_KEY,
  createComposerTextStore,
  draftKeyForSession,
  type ComposerReplyQuote,
  type ComposerTextDraft,
  type ComposerTextStoreInstance
};

/** 全局单例文本草稿外部 Store */
export const composerTextStore = createComposerTextStore();

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", () => {
    composerTextStore.flush();
  });
}
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      composerTextStore.flush();
    }
  });
}

/** 按会话键订阅输入文本草稿，确保仅消费组件重渲染 */
export function useComposerText(sessionId: string | null): [string, (next: string) => void] {
  const key = draftKeyForSession(sessionId);

  const subscribe = useCallback(
    (listener: () => void) => composerTextStore.subscribe(key, listener),
    [key]
  );

  const getSnapshot = useCallback(() => composerTextStore.getText(key), [key]);

  const text = useSyncExternalStore(subscribe, getSnapshot, () => "");

  const setText = useCallback(
    (next: string) => {
      composerTextStore.setText(key, next);
    },
    [key]
  );

  return [text, setText];
}

const EMPTY_COMPOSER_REPLY_QUOTES: readonly ComposerReplyQuote[] = Object.freeze([]);

/** 按会话键订阅独立的 Agent 回复引用，确保切换会话和发送失败恢复时与正文一致。 */
export function useComposerQuotes(sessionId: string | null): readonly ComposerReplyQuote[] {
  const key = draftKeyForSession(sessionId);

  const subscribe = useCallback(
    (listener: () => void) => composerTextStore.subscribe(key, listener),
    [key]
  );

  const getSnapshot = useCallback(() => composerTextStore.getQuotes(key), [key]);

  return useSyncExternalStore(
    subscribe,
    getSnapshot,
    () => EMPTY_COMPOSER_REPLY_QUOTES
  );
}

/** 按会话键订阅重启/配额降级导致的截断前字符长度，非空时锁定发送等待用户核对。 */
export function useComposerTruncatedFromLength(sessionId: string | null): number | null {
  const key = draftKeyForSession(sessionId);

  const subscribe = useCallback(
    (listener: () => void) => composerTextStore.subscribe(key, listener),
    [key]
  );

  const getSnapshot = useCallback(() => composerTextStore.getTruncatedFromLength(key), [key]);

  return useSyncExternalStore(subscribe, getSnapshot, () => null);
}
