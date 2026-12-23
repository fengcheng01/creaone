import type { Nodes, Parent, Root, Text } from 'mdast';
import { findDeliverableReferences } from '../../../common/deliverable.ts';

function collectDefinitions(node: Nodes, identifiers: Set<string>): void {
  if (node.type === 'definition') {
    identifiers.add(node.identifier);
    return;
  }
  if ('children' in node) {
    for (const child of node.children) collectDefinitions(child, identifiers);
  }
}

function splitText(node: Text, allowWhitespacePath = false): Text[] {
  const references = findDeliverableReferences(node.value, { allowWhitespacePath });
  if (!references.length) return [node];
  const result: Text[] = [];
  let cursor = 0;
  for (const reference of references) {
    if (reference.start > cursor) {
      result.push({ type: 'text', value: node.value.slice(cursor, reference.start) });
    }
    result.push({
      type: 'text',
      value: node.value.slice(reference.start, reference.end),
      data: {
        hName: 'span',
        hProperties: {
          'data-file-ref': reference.path,
          'data-file-kind': reference.kind,
        },
      },
    });
    cursor = reference.end;
  }
  if (cursor < node.value.length) {
    result.push({ type: 'text', value: node.value.slice(cursor) });
  }
  return result;
}

function walk(node: Nodes, definitions: Set<string>): void {
  if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'definition' || node.type === 'link') return;
  if (node.type === 'linkReference' && definitions.has(node.identifier)) return;
  if (!('children' in node)) return;
  const parent = node as Parent;
  if (node.type === 'tableCell' && node.children.length > 0 && node.children.every(child => child.type === 'text')) {
    const value = (node.children as Text[]).map(child => child.value).join('');
    parent.children = splitText({ type: 'text', value }, true) as Parent['children'];
    return;
  }
  for (let index = 0; index < parent.children.length; index++) {
    const child = parent.children[index];
    if (child.type === 'text') {
      const parts = splitText(child);
      if (parts.length !== 1 || parts[0] !== child) {
        parent.children.splice(index, 1, ...parts);
        index += parts.length - 1;
      }
      continue;
    }
    walk(child, definitions);
  }
}

/** 将普通文本中的文件与目录引用拆成带 data 属性的节点，由 MarkdownRenderer 渲染为 FileLink。 */
export function applyFileRefs(tree: Root): void {
  const definitions = new Set<string>();
  collectDefinitions(tree, definitions);
  walk(tree, definitions);
}

export function remarkFileRefs() {
  return (tree: Root) => {
    applyFileRefs(tree);
  };
}
