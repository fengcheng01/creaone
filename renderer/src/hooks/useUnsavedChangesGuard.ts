import { useEffect, useRef } from "react";
import {
  confirmDiscardOwnUnsavedChanges,
  registerUnsavedChangesGuard,
} from "../utils/unsavedChanges";

export function useUnsavedChangesGuard(dirty: boolean, label: string, group = "global"): () => Promise<boolean> {
  const dirtyRef = useRef(dirty);
  const labelRef = useRef(label);
  const groupRef = useRef(group);
  dirtyRef.current = dirty;
  labelRef.current = label;
  groupRef.current = group;
  useEffect(() => registerUnsavedChangesGuard(
    () => dirtyRef.current,
    labelRef.current,
    groupRef.current,
  ), []);
  return async () => dirtyRef.current ? confirmDiscardOwnUnsavedChanges(labelRef.current) : true;
}
