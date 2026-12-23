import { useEffect, useRef, useState } from "react";
import {
  createLatestValueThrottle, STREAM_PREVIEW_INTERVAL_MS,
  type LatestValueThrottle,
} from "../utils/latestValueThrottle";

export function useThrottledValue<T>(value: T, intervalMs = STREAM_PREVIEW_INTERVAL_MS) {
  const [visible, setVisible] = useState(value);
  const throttle = useRef<LatestValueThrottle<T> | null>(null);
  const latest = useRef(value);
  latest.current = value;

  useEffect(() => {
    const instance = createLatestValueThrottle<T>({
      intervalMs,
      now: () => performance.now(),
      schedule: (callback, delayMs) => window.setTimeout(callback, delayMs),
      cancel: handle => window.clearTimeout(handle as number),
      commit: setVisible,
    });
    throttle.current = instance;
    instance.push(latest.current);
    return () => {
      instance.dispose();
      if (throttle.current === instance) throttle.current = null;
    };
  }, [intervalMs]);

  useEffect(() => {
    throttle.current?.push(value);
  }, [value]);

  return visible;
}
