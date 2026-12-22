import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { validateMcpServerForm } from "../src/utils/mcpForm.ts";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");

test("MCP stdio 启动命令只填空白时返回字段内联错误", () => {
  const errors = validateMcpServerForm({
    name: "filesystem",
    transport: "stdio",
    command: "   ",
    url: "",
  });
  assert.deepEqual(errors, {
    command: "stdio 模式必须填写启动命令（例如 npx、node、uvx）",
  });
  assert.deepEqual(validateMcpServerForm({
    name: "",
    transport: "streamable-http",
    command: "",
    url: "file:///tmp/mcp",
  }), {
    name: "请填写 MCP 服务名称",
    url: "请填写合法的 HTTP(S) 服务地址",
  });
});

test("MCP 表单错误位于模态框内部，并与输入字段建立读屏关联", () => {
  const source = read("../src/components/settings/McpServersTab.tsx");
  assert.match(source, /<form className="ext-card" noValidate onSubmit=\{handleSave\}/);
  assert.match(source, /validateMcpServerForm\(\{ name, transport, command, url \}\)/);
  assert.match(source, /aria-invalid=\{Boolean\(formErrors\.command\)\}/);
  assert.match(source, /aria-describedby=\{formErrors\.command \? "mcp-command-error" : undefined\}/);
  assert.match(source, /id="mcp-command-error"[\s\S]*role="alert"/);
  assert.match(source, /if \(nextErrors\.command\) commandInputRef\.current\?\.focus\(\)/);
  assert.match(source, /ref=\{formErrorRef\}[\s\S]*role="alert"[\s\S]*tabIndex=\{-1\}/);
  assert.doesNotMatch(source, /pushToast\("请填写 MCP 服务名称"/);
  assert.doesNotMatch(source, /pushToast\("stdio 模式必须填写启动命令/);
  assert.match(source, /upsertMcpServer\(\{[\s\S]*\}, \{ silent: true \}\)/);
});

test("静默保存把错误交回表单，不再创建模态框外的错误 Toast", () => {
  const store = read("../src/stores/workbench.tsx");
  const types = read("../src/stores/workbenchTypes.ts");
  assert.match(types, /upsertMcpServer: \([\s\S]*options\?: \{ silent\?: boolean \}[\s\S]*Promise<\{ ok: boolean; error\?: string \}>/);
  assert.match(store, /if \(!options\?\.silent\) pushToast\(`已保存 MCP 服务/);
  assert.match(store, /if \(!options\?\.silent\) pushToast\(msg, "error"\)/);
  assert.match(store, /return \{ ok: false, error: msg \}/);

  const css = read("../src/styles/app.css");
  assert.match(css, /\.form-input\[aria-invalid="true"\]/);
  assert.match(css, /\.form-field-error/);
  assert.match(css, /\.mcp-inline-error/);
  assert.match(css, /\.mcp-inline-error button:focus-visible/);
});

test("IDEA 与 fastsh 的 Windows 路径保留反斜杠、空格和分号", async () => {
  const { parseArgsText } = await import("../src/utils/mcpForm.ts");
  const cp = String.raw`C:\Program Files\JetBrains\IntelliJ IDEA\lib\a.jar;D:\工具\b.jar`;
  assert.deepEqual(parseArgsText(`-classpath "${cp}" com.intellij.mcp.Main`), ["-classpath", cp, "com.intellij.mcp.Main"]);
  const binary = String.raw`D:\Dev Tools\fastsh\server.js`;
  assert.deepEqual(parseArgsText(`${binary}\n--stdio`), [binary, "--stdio"]);
  assert.deepEqual(parseArgsText(`"${binary}"`), [binary]);
});
