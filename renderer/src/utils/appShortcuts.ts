import {
  APP_SHORTCUT_IDS,
  appShortcutValidationError,
  formatShortcut,
  shortcutDisplayParts as sharedShortcutDisplayParts,
  shortcutsConflict,
  type AppShortcutConfig,
  type AppShortcutId,
  type ShortcutPlatform
} from "../../../common/shortcuts.ts";

export interface AppShortcutAction {
  id: AppShortcutId;
  label: string;
  description: string;
  defaultShortcut: string;
}

export const APP_SHORTCUT_ACTIONS: readonly AppShortcutAction[] = [
  {
    id: "searchSessions",
    label: "搜索会话",
    description: "聚焦左侧会话搜索框，快速定位项目和对话。",
    defaultShortcut: "CommandOrControl+K"
  },
  {
    id: "findMessages",
    label: "查找对话消息",
    description: "在当前对话中查找已经加载的消息。",
    defaultShortcut: "CommandOrControl+F"
  },
  {
    id: "newSession",
    label: "新建对话",
    description: "在当前项目创建新对话并聚焦输入框。",
    defaultShortcut: "CommandOrControl+N"
  },
  {
    id: "guideTurn",
    label: "引导当前轮次",
    description: "在聊天输入框中向运行中的当前轮次发送引导；其他时候不会触发发送。",
    defaultShortcut: "Alt+Enter"
  }
] as const;

export type AppShortcutErrorMap = Partial<Record<AppShortcutId, string>>;

export function appShortcutAction(id: AppShortcutId): AppShortcutAction {
  return APP_SHORTCUT_ACTIONS.find((action) => action.id === id) ?? APP_SHORTCUT_ACTIONS[0];
}

export function shortcutDisplayParts(shortcut: string, platform: ShortcutPlatform): string[] {
  return shortcut ? sharedShortcutDisplayParts(shortcut, platform) : [];
}

export function shortcutDisplayText(shortcut: string, platform: ShortcutPlatform): string {
  return shortcut ? formatShortcut(shortcut, platform) : "";
}

export function appShortcutErrorMap(
  shortcuts: AppShortcutConfig,
  platform: ShortcutPlatform,
  globalShortcut = ""
): AppShortcutErrorMap {
  const errors: AppShortcutErrorMap = {};
  for (const id of APP_SHORTCUT_IDS) {
    const error = appShortcutValidationError(shortcuts[id], platform);
    if (error) errors[id] = error;
  }

  for (let index = 0; index < APP_SHORTCUT_IDS.length; index += 1) {
    const leftId = APP_SHORTCUT_IDS[index];
    const left = shortcuts[leftId];
    if (!left) continue;
    if (globalShortcut && shortcutsConflict(left, globalShortcut, platform) && !errors[leftId]) {
      errors[leftId] = "与全局唤起快捷键使用了相同组合";
    }
    for (let rightIndex = index + 1; rightIndex < APP_SHORTCUT_IDS.length; rightIndex += 1) {
      const rightId = APP_SHORTCUT_IDS[rightIndex];
      const right = shortcuts[rightId];
      if (!right || !shortcutsConflict(left, right, platform)) continue;
      const leftLabel = appShortcutAction(leftId).label;
      const rightLabel = appShortcutAction(rightId).label;
      if (!errors[leftId]) errors[leftId] = `与「${rightLabel}」使用了相同快捷键`;
      if (!errors[rightId]) errors[rightId] = `与「${leftLabel}」使用了相同快捷键`;
    }
  }
  return errors;
}

export function hasAppShortcutErrors(errors: AppShortcutErrorMap): boolean {
  return Object.values(errors).some(Boolean);
}
