import type { Nodes, Root } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { deliverableKind, deliverablePath, findDeliverableReferences, type DeliverableKind } from './deliverable.ts';
import { gfmOptions } from './markdown-gfm.ts';

// 与前端 MarkdownRenderer 共用同一套 remark（CommonMark + GFM）解析器，避免前后台语法不一致。
const markdownParser = unified().use(remarkParse).use(remarkGfm, gfmOptions);

/** 收集文档级引用式链接定义；按 CommonMark 规范仅保留首个同名定义。 */
function collectDefinitions(node: Nodes, definitions: Map<string, string>): void {
  if (node.type === 'definition') {
    if (!definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    }
    return;
  }
  if ('children' in node) {
    for (const child of node.children) {
      collectDefinitions(child, definitions);
    }
  }
}

/** 规范化 mdast 链接目标并交给统一产物路径校验，兼容未编码的孤立 `%`。 */
function extractLinkPath(url: string): string | undefined {
  const normalized = url.replace(/%(?![0-9A-Fa-f]{2})/gu, '%25');
  return deliverablePath(normalized, true);
}

export interface MarkdownFileReference {
  path: string;
  kind: DeliverableKind;
  start: number;
  end: number;
}

function nodeSpan(node: Nodes): { start: number; end: number } {
  const start = node.position?.start.offset ?? 0;
  return { start, end: node.position?.end.offset ?? start };
}

/** 按文档顺序遍历语法树并提取文件引用目标。 */
function* walkMarkdownNodes(node: Nodes, definitions: Map<string, string>): Generator<MarkdownFileReference> {
  // 跳过围栏/缩进代码块与仅用于引用的定义节点。
  if (node.type === 'code' || node.type === 'definition') return;

  if (node.type === 'link') {
    const path = extractLinkPath(node.url);
    if (path) yield { path, kind: deliverableKind(path), ...nodeSpan(node) };
    // 与前端 MarkdownRenderer 一致：已解析链接标签内的行内代码不作为独立文件引用提取。
    return;
  }

  if (node.type === 'linkReference') {
    const url = definitions.get(node.identifier);
    if (url !== undefined) {
      const path = extractLinkPath(url);
      if (path) yield { path, kind: deliverableKind(path), ...nodeSpan(node) };
      return;
    }
    // 未定义引用在渲染时退化为普通文本包裹的子节点，继续向内遍历。
    for (const child of node.children) {
      yield* walkMarkdownNodes(child, definitions);
    }
    return;
  }

  if (node.type === 'inlineCode') {
    const path = deliverablePath(node.value);
    if (path) yield { path, kind: deliverableKind(path), ...nodeSpan(node) };
    return;
  }

  if (node.type === 'tableCell' && node.children.length > 0 && node.children.every(child => child.type === 'text')) {
    const text = node.children.map(child => child.type === 'text' ? child.value : '').join('');
    const base = node.children[0].position?.start.offset ?? node.position?.start.offset ?? 0;
    for (const reference of findDeliverableReferences(text, { allowWhitespacePath: true })) {
      yield {
        path: reference.path,
        kind: reference.kind,
        start: base + reference.start,
        end: base + reference.end,
      };
    }
    return;
  }

  if (node.type === 'text') {
    // 普通段落、列表、引用块与表格单元格共用同一套纯文本扫描规则。
    const base = node.position?.start.offset ?? 0;
    for (const reference of findDeliverableReferences(node.value)) {
      yield {
        path: reference.path,
        kind: reference.kind,
        start: base + reference.start,
        end: base + reference.end,
      };
    }
    return;
  }

  if ('children' in node) {
    for (const child of node.children) {
      yield* walkMarkdownNodes(child, definitions);
    }
  }
}

/** 提取带源码位置的引用，供消息内相邻语境与具体引用绑定使用。 */
export function* extractMarkdownFileReferenceSpans(content: string): Generator<MarkdownFileReference> {
  // 目录引用可能不含点号，但只要包含路径分隔符仍需解析。
  if (!content || (!content.includes('.') && !content.includes('/') && !content.includes('\\'))) return;
  const tree = markdownParser.parse(content) as Root;
  const definitions = new Map<string, string>();
  collectDefinitions(tree, definitions);
  yield* walkMarkdownNodes(tree, definitions);
}

/**
 * 使用与前端 MarkdownRenderer 相同的 remark（CommonMark + GFM）语法树提取回复中的文件引用：
 * - 完整支持尖括号链接、换行链接目标、平衡圆括号、HTML 实体解码（如 `&amp;`）与文档级引用式定义；
 * - 跳过围栏/缩进代码块以及已解析链接标签内部嵌套的行内代码；
 * - 表格单元格、正文、列表和引用块中的普通文本均复用共享路径扫描规则。
 */
export function* extractMarkdownFileRefs(content: string): Generator<string> {
  for (const reference of extractMarkdownFileReferenceSpans(content)) {
    yield reference.path;
  }
}
