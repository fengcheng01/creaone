import { applyAppearance, darkMedia, motionMedia, readAppearance, resolveAppearance } from "./utils/appearance";

const settings = readAppearance();
const { theme, reducedMotion } = resolveAppearance(settings, darkMedia.matches, motionMedia.matches);
applyAppearance(settings, theme, reducedMotion);
