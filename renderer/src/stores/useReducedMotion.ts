import { useSyncExternalStore } from "react";

function subscribe(notify: () => void) {
  const observer = new MutationObserver(notify);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-reduced-motion"] });
  return () => observer.disconnect();
}

export function useReducedMotion() {
  return useSyncExternalStore(subscribe, () => document.documentElement.dataset.reducedMotion === "on");
}
