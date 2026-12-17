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
