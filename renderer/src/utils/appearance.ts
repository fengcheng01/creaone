import {
  activeProfile, buildFontFamilyCss, fontWeightValue, normalizeAppearance,
  type AppearanceSettingsV1, type ResolvedTheme
} from "../../../common/appearance.ts";

export const APPEARANCE_KEY = "creaone.appearance.v1";
export const THEME_KEY = "creaone.theme";
export const darkMedia = window.matchMedia("(prefers-color-scheme: dark)");
export const motionMedia = window.matchMedia("(prefers-reduced-motion: reduce)");

export function readAppearance() {
  let legacy: string | null = null;
  try {
    legacy = localStorage.getItem(THEME_KEY);
    return normalizeAppearance(JSON.parse(localStorage.getItem(APPEARANCE_KEY) ?? "null"), legacy);
  } catch {
    return normalizeAppearance(null, legacy);
  }
}

export function resolveAppearance(settings: AppearanceSettingsV1, dark: boolean, reduce: boolean) {
  const theme: ResolvedTheme = settings.themePreference === "system"
    ? dark ? "dark" : "light"
    : settings.themePreference;
  const reducedMotion = settings.reducedMotion === "system" ? reduce : settings.reducedMotion === "on";
  return { theme, reducedMotion };
}

export function applyAppearance(settings: AppearanceSettingsV1, theme: ResolvedTheme, reducedMotion: boolean) {
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.dataset.reducedMotion = reducedMotion ? "on" : "off";
  root.style.colorScheme = theme;
  root.style.backgroundColor = theme === "dark" ? "#15181b" : "#f6f7f7";
  const profile = activeProfile(settings, theme);
  for (const channel of ["ui", "content", "code"] as const) {
    const prefix = "--" + channel + "-font-";
    const weight = fontWeightValue(profile[`${channel}FontWeight`]);
    root.style.setProperty(prefix + "family", buildFontFamilyCss(profile[`${channel}FontFamily`], channel));
    root.style.setProperty(prefix + "size", profile[`${channel}FontSize`] + "px");
    root.style.setProperty(prefix + "weight", String(weight));
    root.style.setProperty(prefix + "weight-strong", String(Math.max(weight, Math.min(weight + 200, 700))));
  }
}
