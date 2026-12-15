import test from "node:test";
import assert from "node:assert/strict";
import {
  flattenHighlightNodes,
  joinCodeSegments,
  splitCodeSegments,
} from "../src/utils/codeHighlight.ts";

test('高亮节点按换行拆行后保留样式、空行与全部原始字符', () => {
  const nodes = [
    {
      type: "element",
      tagName: "span",
      properties: { className: ["hljs-keyword"] },
      children: [{ type: "text", value: "const\nvalue" }],
    },
    { type: "text", value: " = 1;\n\n" },
    {
      type: "element",
      tagName: "span",
      properties: { className: ["hljs-string", "quoted"] },
      children: [{ type: "text", value: '"end"' }],
    },
  ];
  const original = "const\nvalue = 1;\n\n\"end\"";
  const segments = flattenHighlightNodes(nodes);
  const lines = splitCodeSegments(segments);
  assert.equal(lines.length, 4);
  assert.deepEqual(lines[0], [{ text: "const", className: "hljs-keyword" }]);
  assert.deepEqual(lines[1], [
    { text: "value", className: "hljs-keyword" },
    { text: " = 1;" },
  ]);
  assert.deepEqual(lines[2], []);
  assert.deepEqual(lines[3], [{ text: "\"end\"", className: "hljs-string quoted" }]);
  assert.equal(joinCodeSegments(lines), original);
});

test('普通文本拆行保留 CRLF 中的回车与行尾空行', () => {
  const text = "first\r\nsecond\n";
  const lines = splitCodeSegments([{ text }]);
  assert.deepEqual(lines, [
    [{ text: "first\r" }],
    [{ text: "second" }],
    [],
  ]);
  assert.equal(joinCodeSegments(lines), text);
});
