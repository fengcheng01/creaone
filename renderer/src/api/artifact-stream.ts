import type { ApiResponse, ArtifactPreview } from "../../../src/shared/contract.ts";

// 一条首屏消息，随后是完整分页结果或错误。网络分块可能截断 UTF-8 和 JSON 行。
export async function readArtifactStream<T>(body: ReadableStream<Uint8Array>, preview: (value: ArtifactPreview) => void) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let shown = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error("预览连接提前结束，请重试");
      pending += decoder.decode(value, { stream: true });
      let end;
      while ((end = pending.indexOf("\n")) >= 0) {
        const frame = JSON.parse(pending.slice(0, end));
        pending = pending.slice(end + 1);
        if (!shown && frame.preview) {
          shown = true;
          preview(frame.preview);
        } else if (shown && typeof frame.code === "number") {
          return frame as ApiResponse<T>;
        } else {
          throw new Error("无效的预览响应");
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
