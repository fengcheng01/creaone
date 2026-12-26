import React from "react";

const structure = new Set([
  "article", "section", "div", "p", "span", "h1", "h2", "h3", "h4", "h5", "h6",
  "hr", "br", "b", "strong", "em", "i", "u", "s", "sup", "sub", "small", "mark",
  "blockquote", "pre", "code", "ul", "ol", "li", "dl", "dt", "dd", "figure", "figcaption",
  "table", "caption", "thead", "tbody", "tfoot", "tr", "td", "th"
]);
const omit = new Set([
  "script", "style", "title", "template", "noscript", "iframe", "object", "embed",
  "audio", "video", "canvas", "button", "select", "textarea", "form"
]);

/** 只在无浏览上下文的模板里解析。重新构造可读结构，不挂载原节点或复制任何属性。 */
export function readDocument(text: string) {
  const template = document.implementation.createHTMLDocument("").createElement("template");
  template.innerHTML = text;
  return staticBody(template.content);
}

export function staticBody(fragment: DocumentFragment) {
  let count = 0;
  let readable = false;
  let limited = false;
  function children(parent: Node, depth: number): React.ReactNode[] {
    const result: React.ReactNode[] = [];
    for (const node of parent.childNodes) {
      if (++count > 4000 || depth > 48) {
        limited = true;
        break;
      }
      if (node.nodeType === 3 /* TEXT_NODE */) {
        const value = node.textContent ?? "";
        if (value.trim()) readable = true;
        result.push(value);
      } else if (node.nodeType === 1 /* ELEMENT_NODE */) {
        const element = node as Element;
        const tag = element.localName;
        if (element.namespaceURI !== "http://www.w3.org/1999/xhtml" || omit.has(tag)) continue;
        const key = count;
        if (tag === "br" || tag === "hr") result.push(React.createElement(tag, { key }));
        else result.push(React.createElement(structure.has(tag) ? tag : React.Fragment, { key }, children(node, depth + 1)));
      }
    }
    return result;
  }
  const content = children(fragment, 0);
  return { content, readable, limited };
}
