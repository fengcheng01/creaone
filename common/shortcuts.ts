/** 跨前后端共享的快捷键配置、校验、录制与平台展示纯函数。 */
export const APP_SHORTCUT_IDS = [
  'searchSessions',
  'findMessages',
  'newSession',
  'guideTurn',
] as const;

export type AppShortcutId = (typeof APP_SHORTCUT_IDS)[number];
export type AppShortcutConfig = Record<AppShortcutId, string>;
export type AppShortcutPatch = Partial<AppShortcutConfig>;
export type ShortcutPlatform = 'mac' | 'win';

export interface ShortcutEventLike {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  repeat?: boolean;
  altGraphKey?: boolean;
  getModifierState?: (modifier: string) => boolean;
}

export const DEFAULT_APP_SHORTCUTS: Readonly<AppShortcutConfig> = Object.freeze({
  searchSessions: 'CommandOrControl+K',
  findMessages: 'CommandOrControl+F',
  newSession: 'CommandOrControl+N',
  guideTurn: 'Alt+Enter',
});

const SHORTCUT_MAX_LENGTH = 64;
const MODIFIER_ORDER = ['CommandOrControl', 'Command', 'Control', 'Super', 'Meta', 'Alt', 'Shift'] as const;
const RESERVED_DIRECT_KEYS = new Set(['A', 'C', 'D', 'H', 'L', 'M', 'O', 'P', 'Q', 'R', 'S', 'V', 'W', 'X', 'Y', 'Z']);
const RESERVED_SHIFTED_KEYS = new Set(['Q', 'R', 'S', 'V', 'W', 'Z']);
const DEVTOOLS_KEYS = new Set(['C', 'I', 'J']);
const APP_KEYS = new Set([
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split(''),
  ...'0123456789'.split(''),
  ...Array.from({ length: 24 }, (_, index) => `F${index + 1}`),
  'Space',
  'Enter',
]);

type Modifier =
  | 'CommandOrControl'
  | 'Command'
  | 'Control'
  | 'Super'
  | 'Meta'
  | 'Alt'
  | 'Shift';

interface ParsedAccelerator {
  modifiers: Modifier[];
  key: string;
}

interface PhysicalBinding {
  meta: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
}

const MODIFIER_ALIASES: Readonly<Record<string, Modifier>> = {
  commandorcontrol: 'CommandOrControl',
  cmdorctrl: 'CommandOrControl',
  command: 'Command',
  cmd: 'Command',
  control: 'Control',
  ctrl: 'Control',
  super: 'Super',
  meta: 'Meta',
  alt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
};

const KEY_ALIASES: Readonly<Record<string, string>> = {
  spacebar: 'Space',
  space: 'Space',
  return: 'Enter',
  enter: 'Enter',
  escape: 'Escape',
  esc: 'Escape',
  tab: 'Tab',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  insert: 'Insert',
  ins: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  arrowup: 'Up',
  up: 'Up',
  arrowdown: 'Down',
  down: 'Down',
  arrowleft: 'Left',
  left: 'Left',
  arrowright: 'Right',
  right: 'Right',
  plus: 'Plus',
};

function normalizeKeyToken(token: string): string | null {
  const lower = token.toLowerCase();
  if (KEY_ALIASES[lower]) return KEY_ALIASES[lower];
  if (/^[a-z]$/iu.test(token)) return token.toUpperCase();
  if (/^[0-9]$/u.test(token)) return token;
  const functionKey = /^f([1-9]|1[0-9]|2[0-4])$/iu.exec(token);
  if (functionKey) return `F${Number(functionKey[1])}`;
  return null;
}

function parseAccelerator(input: string): ParsedAccelerator | null {
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > SHORTCUT_MAX_LENGTH) return null;
  const tokens = trimmed.split('+').map(token => token.trim());
  if (tokens.some(token => !/^[A-Za-z0-9]+$/u.test(token))) return null;
  const key = normalizeKeyToken(tokens[tokens.length - 1]);
  if (!key) return null;
  const modifiers: Modifier[] = [];
  for (const token of tokens.slice(0, -1)) {
    const modifier = MODIFIER_ALIASES[token.toLowerCase()];
    if (!modifier) return null;
    if (!modifiers.includes(modifier)) modifiers.push(modifier);
  }
  modifiers.sort((left, right) => MODIFIER_ORDER.indexOf(left) - MODIFIER_ORDER.indexOf(right));
  return { modifiers, key };
}

function modifierFlags(modifier: Modifier, platform: ShortcutPlatform) {
  if (modifier === 'CommandOrControl') {
    return platform === 'mac' ? { meta: true } : { ctrl: true };
  }
  if (modifier === 'Control') return { ctrl: true };
  if (modifier === 'Alt') return { alt: true };
  if (modifier === 'Shift') return { shift: true };
  return { meta: true };
}

function physicalBinding(parsed: ParsedAccelerator, platform: ShortcutPlatform): PhysicalBinding {
  const binding: PhysicalBinding = {
    meta: false,
    ctrl: false,
    alt: false,
    shift: false,
    key: parsed.key,
  };
  for (const modifier of parsed.modifiers) {
    Object.assign(binding, modifierFlags(modifier, platform));
  }
  return binding;
}

function eventMainKey(event: ShortcutEventLike): string | null {
  const code = event.code ?? '';
  const keyCode = /^Key([A-Z])$/u.exec(code);
  if (keyCode) return keyCode[1];
  const digitCode = /^(?:Digit|Numpad)([0-9])$/u.exec(code);
  if (digitCode) return digitCode[1];
  const functionCode = /^(F(?:[1-9]|1[0-9]|2[0-4]))$/u.exec(code);
  if (functionCode) return functionCode[1];
  if (code === 'Space') return 'Space';
  if (code === 'Enter' || code === 'NumpadEnter') return 'Enter';

  if (event.key === ' ') return 'Space';
  const key = event.key.trim();
  if (!key) return null;
  if (key.length === 1 && /^[a-z0-9]$/iu.test(key)) return key.toUpperCase();
  const functionKey = /^f([1-9]|1[0-9]|2[0-4])$/iu.exec(key);
  if (functionKey) return `F${Number(functionKey[1])}`;
  if (key.toLowerCase() === 'enter') return 'Enter';
  if (key.toLowerCase() === 'space' || key.toLowerCase() === 'spacebar') return 'Space';
  return null;
}

function eventBinding(event: ShortcutEventLike): PhysicalBinding | null {
  const key = eventMainKey(event);
  if (!key) return null;
  return {
    meta: event.metaKey === true,
    ctrl: event.ctrlKey === true,
    alt: event.altKey === true,
    shift: event.shiftKey === true,
    key,
  };
}

function shouldIgnoreShortcutEvent(event: ShortcutEventLike) {
  if (event.isComposing || event.repeat) return true;
  const key = event.key.trim().toLowerCase();
  if (key === 'dead' || key === 'altgraph') return true;
  return event.getModifierState?.('AltGraph') === true
    || event.altGraphKey === true;
}

function bindingsEqual(left: PhysicalBinding, right: PhysicalBinding) {
  return left.meta === right.meta
    && left.ctrl === right.ctrl
    && left.alt === right.alt
    && left.shift === right.shift
    && left.key === right.key;
}

export function normalizeShortcut(input: string): string | null {
  const parsed = parseAccelerator(input);
  if (!parsed) return null;
  return [...parsed.modifiers, parsed.key].join('+');
}

export function appShortcutValidationError(input: string, platform: ShortcutPlatform): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const parsed = parseAccelerator(trimmed);
  if (!parsed) return '快捷键格式无效';
  if (!APP_KEYS.has(parsed.key)) {
    return '快捷键主键仅支持字母、数字、F1–F24、Space 或 Enter';
  }
  const binding = physicalBinding(parsed, platform);
  const hasPrimary = binding.meta || binding.ctrl || binding.alt;
  const isFunctionKey = /^F(?:[1-9]|1[0-9]|2[0-4])$/u.test(binding.key);
  if (!hasPrimary && !isFunctionKey) {
    return '快捷键需包含 Ctrl、Command、Alt 或 Win 等主修饰键；功能键可单独使用';
  }
  const primaryModifier = binding.meta || binding.ctrl;
  const directReserved = primaryModifier
    && !binding.alt
    && !binding.shift
    && RESERVED_DIRECT_KEYS.has(binding.key);
  const shiftedReserved = primaryModifier
    && !binding.alt
    && binding.shift
    && RESERVED_SHIFTED_KEYS.has(binding.key);
  const devtoolsReserved = platform === 'mac'
    ? binding.meta
      && !binding.ctrl
      && (binding.alt !== binding.shift)
      && DEVTOOLS_KEYS.has(binding.key)
    : binding.ctrl
      && !binding.meta
      && !binding.alt
      && binding.shift
      && DEVTOOLS_KEYS.has(binding.key);
  if (directReserved || shiftedReserved || devtoolsReserved) {
    return '该组合被文本编辑、窗口或系统操作占用，请换一个组合';
  }
  if (primaryModifier && binding.key === 'Space') {
    return '该组合被系统操作占用，请换一个组合';
  }
  if (platform === 'win' && binding.meta) {
    return 'Windows 键组合由系统优先占用，请换一个组合';
  }
  if (platform === 'win' && binding.alt && !binding.ctrl && !binding.meta && !binding.shift
    && binding.key === 'Space') {
    return '该组合被 Windows 窗口菜单占用，请换一个组合';
  }
  if (platform === 'mac' && binding.meta && binding.ctrl && !binding.alt && !binding.shift
    && binding.key === 'F') {
    return '该组合被 macOS 全屏操作占用，请换一个组合';
  }
  if (platform === 'mac' && binding.meta && !binding.alt && binding.shift
    && ['3', '4', '5'].includes(binding.key)) {
    return '该组合被 macOS 截图操作占用，请换一个组合';
  }
  if (platform === 'mac' && binding.meta && binding.alt && !binding.ctrl && !binding.shift
    && binding.key === 'H') {
    return '该组合被 macOS 隐藏其他应用操作占用，请换一个组合';
  }
  if (platform === 'mac' && binding.meta && binding.alt && binding.shift && !binding.ctrl
    && binding.key === 'V') {
    return '该组合被 macOS 粘贴并匹配样式操作占用，请换一个组合';
  }
  if (binding.alt && !binding.meta && !binding.ctrl && !binding.shift && binding.key === 'F4') {
    return '该组合被窗口关闭操作占用，请换一个组合';
  }
  return null;
}

export function resolveAppShortcuts(
  input?: Partial<AppShortcutConfig>,
  platform: ShortcutPlatform = 'win',
): AppShortcutConfig {
  const resolved = {} as AppShortcutConfig;
  for (const id of APP_SHORTCUT_IDS) {
    const raw = input?.[id];
    if (typeof raw !== 'string') {
      resolved[id] = DEFAULT_APP_SHORTCUTS[id];
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      resolved[id] = '';
      continue;
    }
    const normalized = normalizeShortcut(trimmed);
    resolved[id] = normalized
      && !appShortcutValidationError(normalized, platform)
      ? normalized
      : DEFAULT_APP_SHORTCUTS[id];
  }
  return resolved;
}

export function shortcutFromEvent(event: ShortcutEventLike, platform: ShortcutPlatform): string | null {
  if (shouldIgnoreShortcutEvent(event)) return null;
  const key = eventMainKey(event);
  if (!key) return null;
  const modifiers: string[] = [];
  if (platform === 'mac') {
    if (event.metaKey) modifiers.push('CommandOrControl');
    if (event.ctrlKey) modifiers.push('Control');
  } else {
    if (event.ctrlKey) modifiers.push('CommandOrControl');
    if (event.metaKey) modifiers.push('Super');
  }
  if (event.altKey) modifiers.push('Alt');
  if (event.shiftKey) modifiers.push('Shift');
  return [...modifiers, key].join('+');
}

export function shortcutMatchesEvent(
  shortcut: string,
  event: ShortcutEventLike,
  platform: ShortcutPlatform,
): boolean {
  if (shouldIgnoreShortcutEvent(event)) return false;
  const parsed = parseAccelerator(shortcut);
  const current = eventBinding(event);
  if (!parsed || !current) return false;
  return bindingsEqual(physicalBinding(parsed, platform), current);
}

export function shortcutsConflict(
  left: string,
  right: string,
  platform: ShortcutPlatform,
): boolean {
  if (!left.trim() || !right.trim()) return false;
  const leftParsed = parseAccelerator(left);
  const rightParsed = parseAccelerator(right);
  if (!leftParsed || !rightParsed) return false;
  return bindingsEqual(
    physicalBinding(leftParsed, platform),
    physicalBinding(rightParsed, platform),
  );
}

export interface ValidateAppShortcutOptions {
  platform: ShortcutPlatform;
  globalShortcut?: string;
  existing?: Partial<AppShortcutConfig>;
}

export type ValidateAppShortcutResult =
  | { ok: true; value: AppShortcutConfig }
  | { ok: false; error: string; id?: AppShortcutId };

export function validateAppShortcutConfig(
  partial: Partial<AppShortcutConfig>,
  options: ValidateAppShortcutOptions,
): ValidateAppShortcutResult {
  const value = resolveAppShortcuts(options.existing, options.platform);
  for (const id of APP_SHORTCUT_IDS) {
    const raw = partial[id];
    if (raw === undefined) continue;
    if (typeof raw !== 'string') return { ok: false, error: '快捷键格式无效', id };
    const trimmed = raw.trim();
    if (!trimmed) {
      value[id] = '';
      continue;
    }
    const normalized = normalizeShortcut(trimmed);
    if (!normalized) return { ok: false, error: '快捷键格式无效', id };
    const error = appShortcutValidationError(normalized, options.platform);
    if (error) return { ok: false, error, id };
    value[id] = normalized;
  }

  const assigned: Array<{ id: AppShortcutId; shortcut: string }> = [];
  for (const id of APP_SHORTCUT_IDS) {
    const shortcut = value[id];
    if (!shortcut) continue;
    const duplicate = assigned.find(item => shortcutsConflict(item.shortcut, shortcut, options.platform));
    if (duplicate) {
      return {
        ok: false,
        id,
        error: `快捷键「${formatShortcut(shortcut, options.platform)}」不能同时用于多个功能`,
      };
    }
    if (options.globalShortcut && shortcutsConflict(options.globalShortcut, shortcut, options.platform)) {
      return {
        ok: false,
        id,
        error: `应用内快捷键不能与全局唤起快捷键「${options.globalShortcut.trim()}」重复`,
      };
    }
    assigned.push({ id, shortcut });
  }
  return { ok: true, value };
}

function displayKey(key: string, platform: ShortcutPlatform): string {
  if (platform === 'mac') {
    if (key === 'Enter') return '↵';
    if (key === 'Up') return '↑';
    if (key === 'Down') return '↓';
    if (key === 'Left') return '←';
    if (key === 'Right') return '→';
  }
  return key;
}

export function shortcutDisplayParts(shortcut: string, platform: ShortcutPlatform): string[] {
  const trimmed = shortcut.trim();
  if (!trimmed) return [];
  const parsed = parseAccelerator(trimmed);
  if (!parsed) return [trimmed];
  const parts: string[] = [];
  for (const modifier of parsed.modifiers) {
    const display = platform === 'mac'
      ? modifier === 'CommandOrControl' || modifier === 'Command' || modifier === 'Super' || modifier === 'Meta'
        ? '⌘'
        : modifier === 'Control'
          ? '⌃'
          : modifier === 'Alt'
            ? '⌥'
            : '⇧'
      : modifier === 'CommandOrControl' || modifier === 'Control'
        ? 'Ctrl'
        : modifier === 'Command' || modifier === 'Super' || modifier === 'Meta'
          ? 'Win'
          : modifier === 'Alt'
            ? 'Alt'
            : 'Shift';
    if (!parts.includes(display)) parts.push(display);
  }
  parts.push(displayKey(parsed.key, platform));
  return parts;
}

export function formatShortcut(shortcut: string, platform: ShortcutPlatform): string {
  const parts = shortcutDisplayParts(shortcut, platform);
  return parts.join(platform === 'mac' ? '' : '+');
}
