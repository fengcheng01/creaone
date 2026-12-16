export type SseFrame = {
  id?: string;
  event: string;
  data: string;
};

/** 增量解析 text/event-stream，支持跨网络块的多行 data、注释与空 id。 */
export class SseFrameParser {
  private buffer = "";

  push(chunk: string): SseFrame[] {
    this.buffer += chunk;
    const frames: SseFrame[] = [];
    while (true) {
      const match = /\r?\n\r?\n/u.exec(this.buffer);
      if (!match || match.index === undefined) break;
      const block = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      const frame = this.frame(block);
      if (frame) frames.push(frame);
    }
    return frames;
  }

  private frame(block: string): SseFrame | undefined {
    let id: string | undefined;
    let event = "message";
    const data: string[] = [];
    for (const line of block.split(/\r?\n/u)) {
      if (!line || line.startsWith(":")) continue;
      const separator = line.indexOf(":");
      const field = separator < 0 ? line : line.slice(0, separator);
      const value = separator < 0 ? "" : line.slice(separator + 1).replace(/^ /u, "");
      if (field === "id") id = value;
      else if (field === "event") event = value || "message";
      else if (field === "data") data.push(value);
    }
    return data.length ? { ...(id !== undefined ? { id } : {}), event, data: data.join("\n") } : undefined;
  }
}
