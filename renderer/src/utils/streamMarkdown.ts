import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { gfmOptions } from "../../../common/markdown-gfm.ts";

const parser = unified().use(remarkParse).use(remarkGfm, gfmOptions);
type Block = { offset: number; text: string };
export interface MarkdownFrame {
  source: string;
  blocks: Block[];
  tail: Block;
}

// 只修饰预览。链接未闭合时不让 GFM 把半个 URL 变成可点击的自动链接。
function preview(text: string, code: boolean) {
  const line = text.slice(text.lastIndexOf("\n") + 1);
  if (code) {
    const fence = /^ {0,3}(`{3,}|~{3,})/u.exec(text);
    if (fence && text.includes("\n") && line.trim() && fence[1].startsWith(line.trim()) &&
        line.trim().length < fence[1].length) return text.slice(0, -line.length);
    return text;
  }
  if (/^ {0,3}(?:`{1,2}|~{1,2})$/u.test(line)) return text.slice(0, -line.length);
  if (/^\s*\|?\s*:?-[-: |]*$/u.test(line) && text.slice(0, -line.length).trimEnd().split("\n").at(-1)?.includes("|")) {
    return text.slice(0, -line.length);
  }
  const open = line.lastIndexOf("](");
  if (open >= 0 && !line.includes(")", open) && !line.includes("`")) {
    const start = line.lastIndexOf("[", open);
    if (start >= 0) return text.slice(0, text.length - line.length + start) + line.slice(start + 1, open);
  }
  return text;
}

/** 用同一 GFM 语法定位顶层边界，避免按空行误切列表、引用和围栏。只保留已提交帧的前缀。 */
export function streamMarkdown(source: string, previous?: MarkdownFrame, final = false): MarkdownFrame {
  // 完成时重新解析整篇并以权威边界重新分块。React 只复用偏移和原文均相同的块。
  // 引用定义和脚注需要共享整棵树，直接走单篇渲染，避免跨块链接失效或编号重复。
  if (final && source.includes("]:")) return { source, blocks: [], tail: { offset: 0, text: source } };
  const prior = !final && previous && source.startsWith(previous.source) ? previous : undefined;
  const offset = prior?.tail.offset ?? 0;
  const text = source.slice(offset);
  const blocks = prior?.blocks.slice() ?? [];
  // 单段文本与未闭合的顶层围栏无需先解析一遍来找分界，特别是很长的代码输出。
  const fence = /^ {0,3}(`{3,}|~{3,})[^\n]*\n/u.exec(text);
  if (!final && (!text.includes("\n") || (fence && !text.includes(fence[1], fence[0].length)))) {
    return { source, blocks, tail: { offset, text: preview(text, !!fence) } };
  }
  const nodes = parser.parse(text).children;
  let start = 0;
  let code = nodes.at(-1)?.type === "code";
  for (let i = 1; i < nodes.length; i++) {
    const position = nodes[i].position?.start;
    if (!position || position.offset === undefined) continue;
    const next = position.offset - position.column + 1;
    // 最后一行可能仍会变成上段的 setext 下划线、表格分隔行或列表续行。
    if (!final && i === nodes.length - 1 && !text.includes("\n", next) && !/\n[ \t]*\r?\n$/u.test(text.slice(0, next))) {
      code = false;
      break;
    }
    blocks.push({ offset: offset + start, text: text.slice(start, next) });
    start = next;
  }
  return { source, blocks, tail: { offset: offset + start, text: final ? text.slice(start) : preview(text.slice(start), code) } };
}
