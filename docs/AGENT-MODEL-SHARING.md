# 外部 Agent 模型共享

Claude Code、Codex、Pi Agent、MiMo Code、OpenCode（1.x）、Oh My Pi 和 DeepSeek Harness 默认继续读取各自的原生配置。用户在 **设置 → 模型服务** 中保存的供应商也会自动出现在会话模型菜单的「CreaOne」分组中，不需要再为同一供应商重复填写协议地址。

## 普通使用

1. 在 **设置 → 模型服务** 保存供应商、模型列表、API Key 和接口类型。
2. 打开 Claude Code、Codex、Pi Agent、MiMo Code、OpenCode（1.x）、Oh My Pi 或 DeepSeek Harness 的模型菜单，在「CreaOne」分组选择该供应商下的模型。也可以在 **设置 → Agent 引擎 → 外部 Agent 使用 CreaOne 模型** 设置默认来源。
3. 在支持 CreaOne 模型的编排角色中同样可以直接选择自动接入的供应商与模型。

普通配置不要求再创建「Agent 模型连接」。只有旧网关需要把推理地址、协议或鉴权方式单独拆开配置时，才使用 Agent 引擎设置中的「高级兼容连接」。

## 自动接入与协议

| Agent | 模型服务中的供应商类型 | 实际路径 |
| :--- | :--- | :--- |
| Claude Code、Pi Agent | Anthropic | 同协议转发 Anthropic Messages |
| Claude Code、Pi Agent | OpenAI、OpenAI Compatible | CreaOne 将 Anthropic Messages 转换为 Chat Completions，并把响应转换回来 |
| Codex | OpenAI | 自动使用 OpenAI Responses |
| Codex | 其他协议 | 需在「高级兼容连接」中明确提供 Responses 地址；Chat Completions 不会冒充 Responses |
| MiMo Code | OpenAI、OpenAI Compatible | 同协议转发 OpenAI Chat Completions；通过 `MIMOCODE_CONFIG_CONTENT` 内存环境变量注入临时供应商与短期票据 |
| OpenCode（仅 1.x） | OpenAI、OpenAI Compatible | 同协议转发 OpenAI Chat Completions；在无插件隔离环境下通过 `OPENCODE_CONFIG_CONTENT` 内存环境变量注入临时供应商与短期票据 |
| Oh My Pi (`omp`) | OpenAI、OpenAI Compatible | 同协议转发 OpenAI Chat Completions；每轮创建临时 `PI_CODING_AGENT_DIR` 与 `models.json`（仅引用票据环境变量名），保留受限审批参数并软链接共享会话目录以支持跨轮续接 |
| DeepSeek Harness (`deepseek-harness`) | OpenAI、OpenAI Compatible | 同协议转发 OpenAI Chat Completions；每轮通过临时 `--patch` 注入 `creaone_shared`（仅引用票据环境变量名）并禁用原生 `llm-deepseek` / `llm-deepseek-account`，隔离 `DSH_HOME`（不复用原生凭据目录，原有原生 ACP 插件不会自动继承）并关闭遥测 |

MiMo Code、OpenCode（1.x）、Oh My Pi 和 DeepSeek Harness 的共享模型配置只在当前子进程环境或受限临时目录中生效，不写入项目配置、全局配置或用户凭据目录；临时目录和 patch 文件在轮次结束时立即清理，切回「跟随 Agent 默认」后不残留临时配置。DeepSeek Harness 原生与共享模式启动时均会按 CreaOne 会话权限和 Worker 类型显式锁定沙箱策略，并统一注入工具执行前审批闸门插件（禁用 `tool-plugin-manager`、`tool-workflow`、`workflow-ptc`、`ptc-runtime`、`tool-registry-ptc`、`tool-subagent`、`tool-subagent-fork`、`tool-subagent-control`、`tool-agent-team` 等不可在宿主审计的进程内插件）：所有命令、写入与越界操作均必须经 ACP `session/request_permission` 交由 CreaOne 权限引擎裁决，避免动态脚本或内联写文件绕过审批；只读 Worker 强制 `read-only` 并由闸门插件硬拒绝写入和权限升级（仅静态 `L1` 只读命令可通过审批）；续接旧线程前会以有界异步流式扫描核对持久化会话日志中的实际权限，不一致、超界或无法核对时自动安全新建线程并带入交接上下文。共享路由按「连接 ID + 协议 + 模型」识别；连接失效、票据过期、上游错误或子进程未加载目标共享模型时明确报错并保留重试入口，不会静默回退到原生模型。

OpenCode 当前仅开放已实测通过的 **1.x** 版本；2.x 或无法确认主版本的安装会被显式阻止启用共享模型。Qwen Code 等其他 ACP 引擎不在当前共享模型范围内。

协议转换覆盖 Claude Code 常用的系统提示、用户和助手文本、图片、工具定义、工具调用增量、工具结果回传、流式结束原因与 Token 用量。Chat Completions 响应里的 `reasoning_content` 会转换为 Anthropic `thinking` 块，Claude Code 在下一轮工具请求中回传后重新写入 `reasoning_content`。本机票据内还会按工具调用 ID 暂存思考内容作为兜底，票据撤销时一起释放，不写入日志或导出。`count_tokens` 由宿主按请求体估算，不会向只支持 Chat Completions 的上游发送不兼容请求。

Anthropic 服务端工具、文档块和未知内容块不会伪造为 Chat Completions 能力。需要这些能力时仍应选择原生 Anthropic 协议；转换暂不支持的内容会明确报错，不会把压缩包或二进制内容当正文发送。

[Pi Agent](./QUICKSTART.md#使用-pi-agent) 的共享模式会为每轮建立临时配置目录。模型配置通过环境变量引用短期票据，退出时删除临时配置，原生 Pi 的凭据和模型文件保持独立。

## 运行边界

- 每次共享模型轮次创建独立的本机回环路由和短期票据。真实 API Key 只在宿主内存中解密并注入上游鉴权，不进入 CLI 参数、子进程环境、项目目录、MCP、界面、日志或导出。
- 自动连接按「供应商 ID、接口类型和地址」生成稳定版本。修改地址或接口类型会改变路由，旧编排计划会暂停确认；只轮换 API Key 不改变版本，已有会话可以继续使用原线程。
- 路由只开放目标 Agent 所需端点（Anthropic Messages、OpenAI Responses 或 OpenAI Chat Completions），不跟随重定向、不接受任意代理路径、不指向自身，并限制并发、请求数、请求体与响应体大小。轮次结束或取消时立即撤销票据，连接断开时中止上游请求。
- 切换模型或自动连接会改变接收身份，复用现有交接和上下文预算。单纯生成新票据不会重建外部线程。
- 编排运行在启动时把解析出的模型来源、模型、连接版本、协议、地址和鉴权方式冻结进计划快照。阶段派发、批准、恢复和重试都会核对绑定；自动连接地址或接口类型变化时以 `model_route_changed` 暂停。
- 原生模式和共享模型是显式选择。配置、连接被删除或模型被移出列表时会在发送前提示，不会静默退回官方服务、另一模型或 Magpie。

## 保持不变的能力

- 原生配置、CC Switch 自动刷新和正在执行的原生轮次不受 CreaOne 共享模型配置影响。
- Magpie 的探测、同步和内置模型路由保持原方式。只有用户在模型菜单中明确选择某个 CreaOne 模型时才会经过本机共享模型票据。
- 其他未列入上述表格的 ACP 引擎（如 Qwen Code、Antigravity、Gemini CLI、Qoder/CN、ZCode）暂不自动接入共享模型连接。
- 协议兼容性由真实流式运行和连接测试共同验证。Claude Code 的 Chat Completions 桥接会保留 DeepSeek 思考模式所需的 `reasoning_content`；其他第三方供应商对图片、工具调用、工具选择或其他思考字段的支持仍有差异，遇到不支持的参数时应以该供应商的协议能力为准。

## 思考等级

聊天输入框底部在模型按钮旁提供轻量的「思考：自动 ▾」入口；窄窗口（输入框容器宽度 `<= 680px`）会自动收进模型菜单内，避免挤压发送、停止和附件按钮。界面始终只展示一套选择器。

可用档位由 **Agent + 模型来源 + 模型 + 协议** 共同决定，默认为「自动（跟随模型）」且不发送覆盖参数。仅展示确认可传到目标端的档位（`低 / 中 / 高`）；当前组合不支持或尚未验证时隐藏入口并自动按「自动」处理。

| 引擎 / 线路 | 思考等级支持情况 |
| :--- | :--- |
| CreaOne 内置（OpenAI） | 按具体模型能力开放（如 `o1 / o3 / o3-mini / o4-mini / gpt-5 / gpt-5.4` 开放 `low / medium / high`；映射为 `reasoningEffort`）；非推理模型（如 `gpt-4o / gpt-4.1 / gpt-5-chat-latest`）与未知模型默认自动且不发送覆盖参数 |
| CreaOne 内置（Anthropic 思考型模型） | 支持 `low / medium / high`（映射为 `thinking.budgetTokens`） |
| CreaOne 内置（OpenAI Compatible） | 默认不开放，不向兼容上游强行发送推理参数 |
| Codex（原生 / Responses 共享） | 原生按 `model/list` 上报能力开放；Responses 共享按具体模型能力开放（如 `o1 / o3 / o3-mini / o4-mini / gpt-5 / gpt-5.4 / gpt-5-codex / o1-pro / o3-pro` 开放 `low / medium / high`，`gpt-5.2-pro` 开放 `medium / high`，`gpt-5-pro` 仅开放 `high`）；非推理模型与未知模型默认自动 |
| Claude Code（原生 / Anthropic 直连共享） | 原生按 `supportedEffortLevels` 开放；直连 Anthropic 的 Claude 4+ 模型开放 `low / medium / high`；Chat Completions 桥接不开放 |
| Pi Agent（原生 / Anthropic 直连共享） | 原生按 `reasoning` / `thinkingLevelMap` 开放；直连 Anthropic 思考型模型开放 `low / medium / high`（仅显式选择时写入 `reasoning: true` 并传 `--thinking`）；Chat Completions 桥接不开放 |
| MiMo Code / OpenCode / 其他 ACP | 当前版本不开放 |

思考等级按「会话 + Agent」记忆，切换模型或 Agent 时重新校验，不把不兼容的档位带过去。更改只影响此后发送的消息，不中断正在进行的回复；排队消息使用入队时冻结的模型、连接与思考等级。

## 模型测试（模型验真）

「设置 → 模型服务」每个供应商的「测试模型」和 Agent 默认模型来源旁的「测试这条链路」只在点击后运行，不在启动、刷新或切换选择时自动发起。每次最多发送三次极短的真实请求（可能产生少量费用），内容只有一句固定提示和一个无副作用的 `creaone_ping` 工具定义，不发送项目内容；工具只校验模型给出的名称与参数，不执行任何文件、命令或网络动作。

结果依次报告三个阶段，前一阶段未通过时后续阶段记为「未测」：

| 阶段 | 通过的含义 |
| --- | --- |
| 连接可达 | 模型服务的推理接口给出了 HTTP 应答。401、404、429 等算「已连上但被拒绝」，记在下一阶段 |
| 流式有效 | 返回 `text/event-stream`，流里有实际内容并按协议正常结束。HTTP 200 的纯 JSON 应答、只有结束帧或中途断开都不算 |
| 工具调用有效 | 强制调用 `creaone_ping` 时返回名称与参数都正确的工具调用，回传结果后对话能正常继续并给出文本 |

失败按类别说明原因：鉴权、模型不存在、限流或额度不足、协议不兼容、返回内容不合规、超时、网络、服务端异常。原因里不包含供应商原始报文与密钥。HTTP 200、模型列表可读或纯文本回复都不算工具能力通过。

「测试模型」走内置引擎使用的 SDK 链路；「测试这条链路」走该 Agent 实际使用的本机转发链路（含协议转换）。结果只对被测的连接、协议、模型和地址有效，换了任一项都要重新测试。上游链路通过不代表客户端本身已通过：可用链路上的客户端标为「未验证」，需在客户端里各启动一次对话确认；未经这条链路的客户端标为「不经这条链路」。
