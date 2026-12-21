import type { Nodes, Root, TableCell } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { deliverablePath } from './deliverable.ts';

// 与前端 MarkdownRenderer 共用同一套 remark（CommonMark + GFM）解析器，避免前后台语法不一致。
const markdownParser = unified().use(remarkParse).use(remarkGfm);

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

/** 当表格单元格仅含纯文本子节点时拼接其文本，与前端 td 仅对纯字符串识别一致。 */
function plainTableCellText(cell: TableCell): string | null {
  if (cell.children.length === 0) return null;
  let text = '';
  for (const child of cell.children) {
    if (child.type !== 'text') return null;
    text += child.value;
  }
  return text;
}

/** 按文档顺序遍历语法树并提取文件引用目标。 */
function* walkMarkdownNodes(node: Nodes, definitions: Map<string, string>): Generator<string> {
  // 跳过围栏/缩进代码块与仅用于引用的定义节点。
  if (node.type === 'code' || node.type === 'definition') return;

  if (node.type === 'link') {
    const path = extractLinkPath(node.url);
    if (path) yield path;
    // 与前端 MarkdownRenderer 一致：已解析链接标签内的行内代码不作为独立文件引用提取。
    return;
  }

  if (node.type === 'linkReference') {
    const url = definitions.get(node.identifier);
    if (url !== undefined) {
      const path = extractLinkPath(url);
      if (path) yield path;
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
    if (path) yield path;
    return;
  }

  if (node.type === 'table') {
    const [headerRow, ...bodyRows] = node.children;
    if (headerRow) {
      for (const cell of headerRow.children) {
        for (const child of cell.children) {
          yield* walkMarkdownNodes(child, definitions);
        }
      }
    }
    for (const row of bodyRows) {
      for (const cell of row.children) {
        const plain = plainTableCellText(cell);
        if (plain !== null) {
          const path = deliverablePath(plain);
          if (path) yield path;
          continue;
        }
        for (const child of cell.children) {
          yield* walkMarkdownNodes(child, definitions);
        }
      }
    }
    return;
  }

  if ('children' in node) {
    for (const child of node.children) {
      yield* walkMarkdownNodes(child, definitions);
    }
  }
}

/**
 * 使用与前端 MarkdownRenderer 相同的 remark（CommonMark + GFM）语法树提取回复中的文件引用：
 * - 完整支持尖括号链接、换行链接目标、平衡圆括号、HTML 实体解码（如 `&amp;`）与文档级引用式定义；
 * - 跳过围栏/缩进代码块以及已解析链接标签内部嵌套的行内代码；
 * - 表体单元格仅在为纯文本时整体匹配，其余节点按文档顺序递归提取。
 */
export function* extractMarkdownFileRefs(content: string): Generator<string> {
  // 文件引用必然包含扩展名分隔点，纯无点文本直接跳过解析。
  if (!content || !content.includes('.')) return;
  const tree = markdownParser.parse(content) as Root;
  const definitions = new Map<string, string>();
  collectDefinitions(tree, definitions);
  yield* walkMarkdownNodes(tree, definitions);
}
