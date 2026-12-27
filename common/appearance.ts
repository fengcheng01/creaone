export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";
export type ReducedMotionPreference = "system" | "on" | "off";
// 保留 v1 已存储的四种命名样式，额外的本机字重按 CSS 数值保存。
export type FontWeightStyle = keyof typeof FONT_WEIGHTS | number;

/** 字体可用性真实三态（绝不使用 document.fonts.check()） */
export type FontAvailability = "installed" | "missing" | "unknown";

/** 本机字体最小元数据（主进程 IPC 返回，不含文件路径或内容） */
export interface SystemFontMeta {
  family: string;
  /** 是否为等宽或适合代码的字体 */
  monospace: boolean;
  /** 该家族实际提供的字重数值（如 [400, 600, 700]） */
  weights: number[];
  hasItalic?: boolean;
}

export const SYSTEM_UI_FONT = "__system__";
export const INHERIT_UI_FONT = "__inherit_ui__";
export const SYSTEM_MONO_FONT = "__system_mono__";

export const FONT_FAMILY_OPTIONS: Record<FontChannel, readonly string[]> = {
  ui: [SYSTEM_UI_FONT],
  content: [INHERIT_UI_FONT, SYSTEM_UI_FONT],
  code: [SYSTEM_MONO_FONT],
};

export interface TypographyProfile {
  uiFontFamily: string;
  uiFontSize: number;          // 12–18，步进 0.5，默认 13.5
  uiFontWeight: FontWeightStyle;

  contentFontFamily: string;
  contentFontSize: number;     // 12–22，步进 0.5，默认 15
  contentFontWeight: FontWeightStyle;

  codeFontFamily: string;
  codeFontSize: number;        // 10–20，步进 0.5，默认 12
  codeFontWeight: FontWeightStyle;
}

export interface AppearanceSettingsV1 {
  version: 1;
  themePreference: ThemePreference;
  reducedMotion: ReducedMotionPreference;
  /** 当前是否开启浅/深独立配置（默认 false） */
  separateLightDark: boolean;
  /** 是否曾经初始化过 byTheme（确保关闭再开启真正无损恢复） */
  separateInitialized: boolean;
  shared: TypographyProfile;
  byTheme: {
    light: TypographyProfile;
    dark: TypographyProfile;
  };
  /** 「高级」折叠区展开状态（默认 false） */
  advancedExpanded: boolean;
}

export const FONT_SIZE_LIMITS = {
  ui: { min: 12, max: 18, step: 0.5, default: 13.5 },
  content: { min: 12, max: 22, step: 0.5, default: 15 },
  code: { min: 10, max: 20, step: 0.5, default: 12 },
} as const;

export const DEFAULT_TYPOGRAPHY_PROFILE: TypographyProfile = {
  uiFontFamily: SYSTEM_UI_FONT,
  uiFontSize: 13.5,
  uiFontWeight: "regular",
  contentFontFamily: INHERIT_UI_FONT,
  contentFontSize: 15,
  contentFontWeight: "regular",
  codeFontFamily: SYSTEM_MONO_FONT,
  codeFontSize: 12,
  codeFontWeight: "regular",
};

export const DEFAULT_APPEARANCE_SETTINGS: AppearanceSettingsV1 = {
  version: 1,
  themePreference: "system",
  reducedMotion: "system",
  separateLightDark: false,
  separateInitialized: false,
  shared: { ...DEFAULT_TYPOGRAPHY_PROFILE },
  byTheme: {
    light: { ...DEFAULT_TYPOGRAPHY_PROFILE },
    dark: { ...DEFAULT_TYPOGRAPHY_PROFILE },
  },
  advancedExpanded: false,
};

export function clampFontSize(
  channel: keyof typeof FONT_SIZE_LIMITS,
  raw: unknown
): { value: number; clamped: boolean } {
  const rule = FONT_SIZE_LIMITS[channel];
  const num = typeof raw === "number" || (typeof raw === "string" && raw.trim()) ? Number(raw) : NaN;
  if (!Number.isFinite(num)) return { value: rule.default, clamped: true };
  // 按 0.5px 步进四舍五入，避免浮点精度尾巴
  const stepped = Math.round(num * 2) / 2;
  if (stepped < rule.min) return { value: rule.min, clamped: true };
  if (stepped > rule.max) return { value: rule.max, clamped: true };
  return { value: stepped, clamped: stepped !== num };
}

export function toggleSeparateLightDark(
  current: AppearanceSettingsV1,
  resolvedTheme: ResolvedTheme,
  enable: boolean
): AppearanceSettingsV1 {
  if (enable === current.separateLightDark) return current;
  if (enable) {
    // 仅在首次开启时从 shared 复制初始基线；之后重开直接恢复原有 byTheme
    if (!current.separateInitialized) {
      return {
        ...current,
        separateLightDark: true,
        separateInitialized: true,
        byTheme: {
          light: { ...current.shared },
          dark: { ...current.shared },
        },
      };
    }
    return { ...current, separateLightDark: true };
  }
  // 关闭分设：当前模式写入 shared 避免画面跳变，绝不清除或覆盖 byTheme
  return {
    ...current,
    separateLightDark: false,
    shared: { ...current.byTheme[resolvedTheme] },
  };
}

export function resolveFontAvailability(
  family: string,
  installedSet: ReadonlySet<string> | null
): FontAvailability {
  if (
    !family ||
    family === SYSTEM_UI_FONT ||
    family === INHERIT_UI_FONT ||
    family === SYSTEM_MONO_FONT
  ) {
    return "installed";
  }
  // 尚未完成本机原生枚举：返回 unknown，绝不误报橙色告警
  if (!installedSet) return "unknown";
  return installedSet.has(sanitizeFontFamilyName(family).toLowerCase())
    ? "installed"
    : "missing";
}

export type FontChannel = keyof typeof FONT_SIZE_LIMITS;
export const FONT_WEIGHTS = { light: 300, regular: 400, medium: 500, semibold: 600 } as const;

export function fontWeightValue(style: FontWeightStyle): number {
  return typeof style === "number" ? style : FONT_WEIGHTS[style];
}

export function normalizeFontWeight(value: unknown): FontWeightStyle {
  if (typeof value === "string" && Object.hasOwn(FONT_WEIGHTS, value)) return value as keyof typeof FONT_WEIGHTS;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 1000) return "regular";
  for (const key of Object.keys(FONT_WEIGHTS) as (keyof typeof FONT_WEIGHTS)[]) {
    if (FONT_WEIGHTS[key] === value) return key;
  }
  return value;
}

export function sanitizeFontFamilyName(value: unknown): string {
  if (typeof value !== "string") return "";
  const name = value.trim();
  // 单个 CSS 字符串，拒绝控制符、路径和声明分隔符。
  return name.length <= 160 && !/[\p{Cc}"\\/;{}]/u.test(name) ? name : "";
}

export function buildFontFamilyCss(family: string, channel: FontChannel): string {
  if (channel === "content" && family === INHERIT_UI_FONT) return "var(--ui-font-family)";
  const stack = channel === "code" ? "var(--system-mono)" : "var(--system-sans)";
  const name = sanitizeFontFamilyName(family);
  return !name || [SYSTEM_UI_FONT, SYSTEM_MONO_FONT, INHERIT_UI_FONT].includes(name)
    ? stack : JSON.stringify(name) + ", " + stack;
}

function normalizeProfile(raw: unknown): TypographyProfile {
  const result = { ...DEFAULT_TYPOGRAPHY_PROFILE };
  if (!raw || typeof raw !== "object") return result;
  const data = raw as Partial<TypographyProfile>;
  for (const channel of ["ui", "content", "code"] as const) {
    const family = sanitizeFontFamilyName(data[`${channel}FontFamily`]);
    if (family && (!family.startsWith("__") || FONT_FAMILY_OPTIONS[channel].includes(family))) {
      result[`${channel}FontFamily`] = family;
    }
    result[`${channel}FontWeight`] = normalizeFontWeight(data[`${channel}FontWeight`]);
    result[`${channel}FontSize`] = clampFontSize(channel, data[`${channel}FontSize`]).value;
  }
  return result;
}

export function normalizeAppearance(raw: unknown, legacyTheme?: string | null): AppearanceSettingsV1 {
  const data = raw as Partial<AppearanceSettingsV1> | null;
  if (data?.version !== 1) {
    return { ...DEFAULT_APPEARANCE_SETTINGS,
      themePreference: legacyTheme === "dark" || legacyTheme === "light" ? legacyTheme : "system" };
  }
  const pref = data.themePreference;
  const motion = data.reducedMotion;
  const shared = normalizeProfile(data.shared);
  return {
    version: 1,
    themePreference: pref === "dark" || pref === "light" ? pref : "system",
    reducedMotion: motion === "on" || motion === "off" ? motion : "system",
    advancedExpanded: data.advancedExpanded === true,
    separateLightDark: data.separateLightDark === true,
    separateInitialized: data.separateInitialized === true || data.separateLightDark === true,
    shared,
    byTheme: {
      light: normalizeProfile(data.byTheme?.light ?? shared),
      dark: normalizeProfile(data.byTheme?.dark ?? shared),
    },
  };
}

export function activeProfile(settings: AppearanceSettingsV1, theme: ResolvedTheme) {
  return settings.separateLightDark ? settings.byTheme[theme] : settings.shared;
}

export function updateProfile(settings: AppearanceSettingsV1, theme: ResolvedTheme, patch: Partial<TypographyProfile>) {
  const profile = { ...activeProfile(settings, theme), ...patch };
  return settings.separateLightDark
    ? { ...settings, byTheme: { ...settings.byTheme, [theme]: profile } }
    : { ...settings, shared: profile };
}
