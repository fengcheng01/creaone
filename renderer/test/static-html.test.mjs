import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { staticBody } from "../src/utils/staticHtml.ts";

const element = (localName, ...childNodes) => ({
  localName, childNodes, nodeType: 1, namespaceURI: "http://www.w3.org/1999/xhtml",
  attributes: { style: "display:none", id: "other", href: "https://example.invalid/" }
});
const text = textContent => ({ nodeType: 3, textContent });

test("静态正文保留结构与转义文本，不复制链接、样式、表单、脚本和外部资源", () => {
  const page = staticBody(element("body",
    element("style", text("忽略")), element("script", text("忽略")),
    element("form", text("忽略")), element("img"), element("iframe", text("忽略")),
    { ...element("svg", text("忽略")), namespaceURI: "http://www.w3.org/2000/svg" },
    element("article", element("h1", text("测试报告")),
      element("p", element("a", text("42 < 186")), element("br"), text("结果")))
  ));
  assert.equal(page.readable, true);
  assert.equal(page.limited, false);
  assert.equal(renderToStaticMarkup(page.content), "<article><h1>测试报告</h1><p>42 &lt; 186<br/>结果</p></article>");
});

test("无正文、过深和超大结构触发源码回退", () => {
  assert.equal(staticBody(element("body", element("script", text("忽略")))).readable, false);
  let nested = text("正文");
  for (let i = 0; i < 60; i++) nested = element("div", nested);
  assert.equal(staticBody(nested).limited, true);
  assert.equal(staticBody(element("body", ...Array(5000).fill(text("正文")))).limited, true);
});

test("FilePreview 为 StaticHtmlPreview 传 key，定位变化时切到源码并防护重复 showModal", () => {
  const preview = readFileSync(new URL("../src/components/FilePreview.tsx", import.meta.url), "utf8");
  const html = readFileSync(new URL("../src/components/StaticHtmlPreview.tsx", import.meta.url), "utf8");
  assert.match(preview, /<StaticHtmlPreview\s+key=\{path\}/u);
  assert.match(html, /useEffect\(\(\)\s*=>\s*\{\s*if\s*\(located\)\s*setSource\(true\);/u);
  assert.match(html, /if\s*\(!dialog\.current\?\.open\)\s*\{/u);
});
