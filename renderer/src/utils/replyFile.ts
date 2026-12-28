import { deliverablePath } from "../../../common/deliverable.ts";
import type { ChatEntry } from "../types/contract.ts";
import { fileCategory } from "./fileCatalog.ts";

// 只处理本轮明确标出的相对文件引用。候选不等于产物，仍需宿主核实文件信息。
export function replyFileCandidate(answer: string, entry: Pick<ChatEntry,
  "turnId" | "isStreaming" | "imported" | "finishReason" | "errorMessage" | "createdAt" | "endedAt"
>) {
  if (!entry.turnId || entry.isStreaming || entry.imported || entry.errorMessage || entry.finishReason !== "stop") return;
  const start = Date.parse(entry.createdAt ?? "");
  const end = Date.parse(entry.endedAt ?? "");
  if (!(start <= end)) return;
  for (const match of answer.matchAll(/`([^`\r\n]{1,512})`|\]\(([^()\r\n]{1,512})\)/gu)) {
    const path = deliverablePath(match[1] ?? match[2], Boolean(match[2]));
    if (!path || /^(?:[\\/]|[a-z]:)|(?:^|[\\/])\.\.(?:[\\/]|$)/iu.test(path)) continue;
    const category = fileCategory(path);
    if (category === "安装包与压缩包" || category === "表格" || /\.(?:pdf|docx?|pptx?)$/iu.test(path)) {
      return { path, start, end };
    }
  }
}
