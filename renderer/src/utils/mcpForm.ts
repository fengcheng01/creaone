export type McpFormErrorField = "name" | "command" | "url" | "form";
export type McpFormErrors = Partial<Record<McpFormErrorField, string>>;

export function validateMcpServerForm(input: {
  name: string;
  transport: "stdio" | "streamable-http" | "sse";
  command: string;
  url: string;
}): McpFormErrors {
  const errors: McpFormErrors = {};
  if (!input.name.trim()) {
    errors.name = "请填写 MCP 服务名称";
  }
  if (input.transport === "stdio") {
    if (!input.command.trim()) {
      errors.command = "stdio 模式必须填写启动命令（例如 npx、node、uvx）";
    }
  } else if (!/^https?:\/\/.+/i.test(input.url.trim())) {
    errors.url = "请填写合法的 HTTP(S) 服务地址";
  }
  return errors;
}

/** Windows 路径的反斜杠是字面值。多行时每行是一个参数，单行支持引号包裹的路径。 */
export function parseArgsText(raw: string): string[] | undefined {
  const value = raw.trim();
  if (!value) return undefined;
  if (value.includes("\n")) return value.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  return value.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/gu)?.map(arg => arg.replace(/"([^"]*)"|'([^']*)'/gu, "$1$2"));
}
