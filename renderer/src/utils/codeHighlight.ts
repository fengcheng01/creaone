import type { RootContent } from "hast";

export interface CodeSegment {
  text: string;
  className?: string;
}

function classNameFor(value: unknown): string {
  if (Array.isArray(value)) return value.map(String).join(" ");
  return typeof value === "string" ? value : "";
}

function collectSegments(node: RootContent, inheritedClass: string, output: CodeSegment[]): void {
  if (node.type === "text") {
    if (node.value) output.push(inheritedClass ? { text: node.value, className: inheritedClass } : { text: node.value });
    return;
  }
  if (node.type !== "element") return;
  const ownClass = classNameFor(node.properties?.className);
  const className = [inheritedClass, ownClass].filter(Boolean).join(" ");
  for (const child of node.children) collectSegments(child, className, output);
}

/** 将高亮 HAST 展平为带样式文本段，不改变任何原始字符。 */
export function flattenHighlightNodes(nodes: readonly RootContent[]): CodeSegment[] {
  const output: CodeSegment[] = [];
  for (const node of nodes) collectSegments(node, "", output);
  return output;
}

/** 按换行拆成行，同时保留空行、CRLF 中的回车字符和全部高亮样式。 */
export function splitCodeSegments(segments: readonly CodeSegment[]): CodeSegment[][] {
  const lines: CodeSegment[][] = [[]];
  for (const segment of segments) {
    if (!segment.text) continue;
    const parts = segment.text.split("\n");
    parts.forEach((part, index) => {
      if (index > 0) lines.push([]);
      if (part) {
        lines[lines.length - 1].push(segment.className
          ? { text: part, className: segment.className }
          : { text: part });
      }
    });
  }
  return lines;
}

/** 与渲染结果对应的纯文本，用于测试行拆分没有增删字符。 */
export function joinCodeSegments(lines: readonly (readonly CodeSegment[])[]): string {
  return lines.map(line => line.map(segment => segment.text).join("")).join("\n");
}
