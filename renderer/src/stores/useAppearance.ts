import { useCallback, useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import {
  APPEARANCE_KEY, THEME_KEY, applyAppearance, darkMedia, motionMedia, readAppearance, resolveAppearance
} from "../utils/appearance";

function useMedia(media: MediaQueryList) {
  const subscribe = useCallback((notify: () => void) => {
    media.addEventListener("change", notify);
    return () => media.removeEventListener("change", notify);
  }, [media]);
  return useSyncExternalStore(subscribe, () => media.matches);
}

export function useAppearance() {
  const [appearance, setAppearance] = useState(readAppearance);
  const [appearanceSaved, setSaved] = useState(true);
  const { theme, reducedMotion } = resolveAppearance(appearance, useMedia(darkMedia), useMedia(motionMedia));
  const preference = appearance.themePreference;
  useLayoutEffect(() => {
    applyAppearance(appearance, theme, reducedMotion);
  }, [appearance, theme, reducedMotion]);

  useEffect(() => {
    try {
      localStorage.setItem(APPEARANCE_KEY, JSON.stringify(appearance));
      localStorage.setItem(THEME_KEY, theme);
      setSaved(true);
    } catch {
      setSaved(false);
    }
  }, [appearance, theme]);

  useEffect(() => {
    void window.creaoneHost?.setWindowTheme?.({ preference, resolved: theme }).catch(() => undefined);
  }, [preference, theme]);

  const toggleTheme = useCallback(() => {
    setAppearance(prev => ({ ...prev, themePreference: theme === "light" ? "dark" : "light" }));
  }, [theme]);

  return { appearance, setAppearance, appearanceSaved, theme, toggleTheme, reducedMotion };
}
