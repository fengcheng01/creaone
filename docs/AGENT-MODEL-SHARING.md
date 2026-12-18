# 外部 Agent 模型共享

Claude Code、Codex 和 Pi Agent 默认继续读取各自的原生配置。用户在 **设置 → 模型服务** 中保存的供应商也会自动出现在会话模型菜单的「CreaOne」分组中，不需要再为同一供应商重复填写协议地址。

## 普通使用

1. 在 **设置 → 模型服务** 保存供应商、模型列表、API Key 和接口类型。
2. 打开 Claude Code、Codex 或 Pi Agent 的模型菜单，在「CreaOne」分组选择该供应商下的模型。也可以在 **设置 → Agent 引擎 → Claude Code / Codex / Pi Agent 使用 CreaOne 模型** 设置默认来源。
3. 在支持 CreaOne 模型的编排角色中同样可以直接选择自动接入的供应商与模型。

普通配置不要求再创建「Agent 模型连接」。只有旧网关需要把推理地址、协议或鉴权方式单独拆开配置时，才使用 Agent 引擎设置中的「高级兼容连接」。

## 自动接入与协议

| Agent | 模型服务中的供应商类型 | 实际路径 |
| :--- | :--- | :--- |
| Claude Code、Pi Agent | Anthropic | 同协议转发 Anthropic Messages |
| Claude Code、Pi Agent | OpenAI、OpenAI Compatible | CreaOne 将 Anthropic Messages 转换为 Chat Completions，并把响应转换回来 |
| Codex | OpenAI | 自动使用 OpenAI Responses |
| Codex | 其他协议 | 需在「高级兼容连接」中明确提供 Responses 地址；Chat Completions 不会冒充 Responses |

协议转换覆盖 Claude Code 常用的系统提示、用户和助手文本、图片、工具定义、工具调用增量、工具结果回传、流式结束原因与 Token 用量。Chat Completions 响应里的 `reasoning_content` 会转换为 Anthropic `thinking` 块，Claude Code 在下一轮工具请求中回传后重新写入 `reasoning_content`。本机票据内还会按工具调用 ID 暂存思考内容作为兜底，票据撤销时一起释放，不写入日志或导出。`count_tokens` 由宿主按请求体估算，不会向只支持 Chat Completions 的上游发送不兼容请求。

Anthropic 服务端工具、文档块和未知内容块不会伪造为 Chat Completions 能力。需要这些能力时仍应选择原生 Anthropic 协议；转换暂不支持的内容会明确报错，不会把压缩包或二进制内容当正文发送。

[Pi Agent](./QUICKSTART.md#使用-pi-agent) 的共享模式会为每轮建立临时配置目录。模型配置通过环境变量引用短期票据，退出时删除临时配置，原生 Pi 的凭据和模型文件保持独立。

## 运行边界

- 每次共享模型轮次创建独立的本机回环路由和短期票据。真实 API Key 只在宿主内存中解密并注入上游鉴权，不进入 CLI 参数、子进程环境、项目目录、MCP、界面、日志或导出。
- 自动连接按「供应商 ID、接口类型和地址」生成稳定版本。修改地址或接口类型会改变路由，旧编排计划会暂停确认；只轮换 API Key 不改变版本，已有会话可以继续使用原线程。
- 路由只开放 Claude Code、Pi Agent 或 Codex 所需端点，不跟随重定向、不接受任意代理路径、不指向自身，并限制并发、请求数、请求体与响应体大小。轮次结束或取消时立即撤销票据，连接断开时中止上游请求。
- 切换模型或自动连接会改变接收身份，复用现有交接和上下文预算。单纯生成新票据不会重建外部线程。
- 编排运行在启动时把解析出的模型来源、模型、连接版本、协议、地址和鉴权方式冻结进计划快照。阶段派发、批准、恢复和重试都会核对绑定；自动连接地址或接口类型变化时以 `model_route_changed` 暂停。
- 原生模式和共享模型是显式选择。配置、连接被删除或模型被移出列表时会在发送前提示，不会静默退回官方服务、另一模型或 Magpie。

## 保持不变的能力

- 原生配置、CC Switch 自动刷新和正在执行的原生轮次不受 CreaOne 共享模型配置影响。
- Magpie 的探测、同步和内置模型路由保持原方式。只有用户在模型菜单中明确选择某个 CreaOne 模型时才会经过本机共享模型票据。
- ACP 引擎暂不自动接入共享模型连接。
- 协议兼容性由真实流式运行和连接测试共同验证。Claude Code 的 Chat Completions 桥接会保留 DeepSeek 思考模式所需的 `reasoning_content`；其他第三方供应商对图片、工具调用、工具选择或其他思考字段的支持仍有差异，遇到不支持的参数时应以该供应商的协议能力为准。
