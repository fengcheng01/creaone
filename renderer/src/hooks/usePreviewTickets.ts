import { useEffect, useState } from "react";
import { apiClient } from "../api/client";

/** 为当前可见图片换取短时票据；URL 不在查询参数携带运行时通用令牌。 */
export function useAttachmentPreviewUrls(sessionId: string | undefined, attachmentIds: readonly string[]) {
  const key = attachmentIds.join("\u0000");
  const [urls, setUrls] = useState<Record<string, string>>({});
  useEffect(() => {
    setUrls({});
    if (!sessionId || !attachmentIds.length) return;
    let active = true;
    const chunks: string[][] = [];
    for (let index = 0; index < attachmentIds.length; index += 64) {
      chunks.push(attachmentIds.slice(index, index + 64));
    }
    void Promise.all(chunks.map(chunk => apiClient.previewTickets(
      sessionId,
      chunk.map(attachmentId => ({ kind: "attachment" as const, attachmentId }))
    )))
      .then(groups => {
        if (!active) return;
        const entries = groups.flatMap(tickets => tickets.map(ticket => ticket.url));
        setUrls(Object.fromEntries(attachmentIds.map((id, index) => [id, entries[index] ?? ""])));
      })
      .catch(() => {
        if (active) setUrls({});
      });
    return () => { active = false; };
    // key 是 attachmentIds 的稳定内容标识，避免数组引用变化重复换票。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, key]);
  return urls;
}

export function useDeliverablePreviewUrl(
  sessionId: string,
  path: string | undefined,
  revision: string | undefined,
  refreshKey: number,
  externalGrantId?: string
) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    setUrl("");
    if ((!path && !externalGrantId) || !revision) return;
    let active = true;
    const resource = externalGrantId
      ? { kind: "external_deliverable" as const, grantId: externalGrantId, revision }
      : { kind: "deliverable" as const, path: path!, revision };
    void apiClient.previewTickets(sessionId, [resource])
      .then(([ticket]) => {
        if (active) setUrl(ticket?.url ?? "");
      })
      .catch(() => {
        if (active) setUrl("");
      });
    return () => { active = false; };
  }, [sessionId, path, revision, refreshKey, externalGrantId]);
  return url;
}
