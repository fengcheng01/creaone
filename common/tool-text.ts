/** 命令日志保留实际换行，其他结构化内容按 JSON 展示。 */
export function formatToolText(data: unknown) {
  if (typeof data === "string") return data;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const entries = Object.entries(data);
    if (entries.some(([, value]) => typeof value === "string" && value.includes("\n"))) {
      return entries.map(([key, value]) => typeof value === "string"
        ? key + (value.includes("\n") ? ":\n" : ": ") + value
        : key + ": " + JSON.stringify(value, null, 2)).join("\n\n");
    }
  }
  return JSON.stringify(data, null, 2) ?? "";
}

/** 只保存页边界。优先按行换页，超长单行在完整字符处切分。 */
export function toolPageOffsets(text: string) {
  const offsets = [0];
  let start = 0;
  while (start + 8192 < text.length) {
    let end = start + 8192;
    const newline = start + text.slice(start, end).lastIndexOf("\n");
    if (newline >= start + 4096) end = newline + 1;
    else if (/[\uDC00-\uDFFF]/u.test(text.charAt(end))) end--;
    offsets.push(end);
    start = end;
  }
  return offsets;
}
