import type { DeliverableContext } from "../types/contract";
import type { CodeLocation } from "./codeQuote";

export interface DeliverableSelection {
  sessionId: string;
  path: string;
  location?: CodeLocation;
  context?: DeliverableContext;
  /** 每次点击引用都会递增；即使路径与行号相同也重新打开预览并定位。 */
  openId: number;
}

export function nextDeliverableSelection(
  sessionId: string,
  path: string,
  location: CodeLocation | undefined,
  openId: number,
  context?: DeliverableContext,
): DeliverableSelection {
  return {
    sessionId,
    path,
    ...(location ? { location } : {}),
    ...(context ? { context } : {}),
    openId,
  };
}

export function deliverableSelectionKey(selection: DeliverableSelection): string {
  return String(selection.openId);
}
