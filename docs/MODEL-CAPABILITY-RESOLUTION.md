# 模型规格识别与全局辅助模型

本文记录模型上下文规格解析、连接级缓存、Magpie 路由容量处理以及全局辅助模型的实现与验证边界。本改动不涉及正式发版流程，也不修改 `docs/RELEASE-PROCESS.md`。

## 解析优先级

前后端共用 `common/model-specs.ts`，后端 `Models.resolveContextWindow()` 是权威入口，前端在缺少服务端解析结果时复用同一函数。

1. 用户逐模型手动覆盖（`providerId + modelId`）
2. 当前实际连接接口上报的元数据（`/models`，含 Magpie）
3. 用户供应商默认配置（`providerId + *`）
4. 已核实的精确官方型号规格
5. 未知型号临时保守预算 128K

官方规格只做小写精确型号匹配，不按 `Claude`、`MiMo`、`GLM-5`、`auto/*` 等宽泛前缀推断。`auto/*` 与 `group/*` 不再写死容量。

官方规格库版本为 `2026.12.27.1`，核验日期 `2026-12-27`。每条规格包含来源 URL；同名型号存在厂商差异时按连接提供商的名称或地址匹配，例如 MiniMax 托管的 `DeepSeek-Flash` 为 1,000,000（支持图片输入），DeepSeek 官方 API 的同名型号为 1,048,576（支持图片输入），`deepseek-v4-pro` 不支持图片输入；小米 `mimo-v2.6-pro`、`mimo-v2.6-flash`、`mimo-v2.6-pro-ultraspeed` 依据官方图像理解文档补充 `supportsVision: true`；无法确认厂商的自定义网关别名不会套用其中任一官方规格。`gpt-5.4-mini` 按官方页修正为 400,000 总窗口、272,000 最大输入、128,000 最大输出。

主要来源：

- MiniMax Text Generation 与模型矩阵：`https://platform.minimax.io/docs/guides/text-generation.md`、`https://platform.minimax.io/docs/guides/text-models-matrix.md`
- Anthropic Models API 与模型总览：`https://platform.claude.com/docs/en/api/models/list.md`、`https://platform.claude.com/docs/en/models/overview`
- DeepSeek List Models 与 Pricing：`https://api-docs.deepseek.com/api/list-models.md`、`https://api-docs.deepseek.com/quick_start/pricing.md`
- OpenAI Models API 与模型页：`https://developers.openai.com/api/reference/resources/models/methods/list.md`、`https://developers.openai.com/api/docs/models.md`
- MiMo：`https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/multimodal-understanding/image-understanding`
- Qwen：Alibaba Model Studio 对应精确型号页
- Kimi：`https://platform.kimi.ai/docs/pricing/chat`

官方规格不代表当前账户、套餐或中转一定支持相同上限，因此优先级低于当前连接实际返回的元数据。

## 字段语义与预算

解析结果区分以下概念：

- `totalContextWindow`：总上下文窗口，输入与输出共用预算
- `maxInputTokens`：独立最大输入限额
- `maxOutputTokens`：最大输出限额；`max_tokens` / `max_output_tokens` / `max_completion_tokens` 只作输出限额，绝不当成上下文长度
- `theoreticalMaxContextWindow`：可选理论/扩展最大窗口；`max_context_window` 只存于此，不覆盖当前 `context_window`
- `effectiveInputLimit`：当前连接实际可用于输入的有效预算
- `source`、`detail`、`updatedAt`、`estimated`：来源、说明、核验日期与是否估算

总窗口模式会为输出预留空间：`min(maxOutputTokens ?? 8192, max(256, floor(total * 20%)))`。输入限额模式已经是纯输入约束，不再重复扣减输出。手动覆盖调整的是总上下文窗口，覆盖后会真正取代接口上报的输入限制，不会出现界面显示新值而后端仍按旧输入上限运行的情况。

内置引擎把 `effectiveInputLimit` 写入 `SessionStats.contextInputLimit`，用于 75% 压缩阈值、历史裁剪与请求体预算；模型切换后立即按新解析预算判断，不沿用会话旧窗口。提示词润色使用同一有效输入预算校验草稿长度。外部 Agent 的原生上下文管理仍优先使用其真实上报值，不被本解析器强制覆盖。

嵌套结构支持 `limits`、`metadata`、`model_info`、`capabilities` 等容器。非法值、非正数、非安全整数、超过 10,000,000 的值会被丢弃；与总窗口矛盾的输入、输出或理论窗口会被约束或丢弃。

## Magpie 与网关路由

继续使用现有 `MagpieStatusMonitor` 与 `discoverModelList`，采信当前连接 `/v1/models` 的有效元数据，并区分固定模型、`auto/*` 自动路由和 `group/*` 路由组。

- 网关明确声明保证按请求长度选择可用上游时标记 `verified`
- 无明确保证但可获取全部可故障转移成员的有效输入预算时，先计算每个成员的总窗口减输出预留与独立输入上限，再与网关声明取最小值，标记 `member-minimum`，按输入限额模式使用
- 任一成员容量不完整时不能声称已取得安全最小值，降级为 `gateway-unverified` 并保留网关声明
- 无成员或无保证时保留网关声明的有效容量，同时标记 `gateway-unverified`，界面显示“网关上报，路由容量未独立验证”
- 不强制 `group/* = 1M`、`auto/* = 256K`，不伪造组内固定型号规格
- `max_context_window` 不覆盖 `context_window`

已用脱敏样本覆盖五个真实实例：

| 模型 | 有效容量 | 说明 |
| --- | --- | --- |
| `group/workbudy` | 1,000,000 | 网关上报，路由容量未独立验证 |
| `group/qwen` | 1,000,000 | 网关上报，路由容量未独立验证 |
| `auto/minimax-m3.1-flash` | 1,000,000 | 网关保证时标记已验证 |
| `auto/mimo-v2.6-pro` | 1,048,576 | 网关保证时标记已验证 |
| `codex/gpt-6.3-astra` | 272,000 | 另有理论最大 872,000，仅展示于详情 |

## 连接级规格缓存

持久缓存键为 `app_settings.model_connection_specs_v2`，键内容包含供应商、连接 ID、协议、认证方式、规范化地址、凭据 SHA256 指纹和连接配置版本。缓存不保存明文密钥。

旧 `discovered_context_windows` 不再读取，避免历史污染值跨连接复用。连接切换、认证变化、地址或协议变化、密钥轮换、连接版本变化都会生成新键；模型删除时移除对应模型缓存项，供应商删除时清理其全部缓存项。持久缓存与内存暂存均使用 30 天有效期。

普通供应商通过新增/编辑时的发现与手动刷新更新规格；共享连接保存后按其自身协议、地址、认证异步刷新，也可调用 `POST /api/v1/agent-model-connections/:id/discover`。不在每轮对话请求 `/models`，不使用大 token 探测，不产生推理费用。

## 全局辅助模型

持久配置为 `app_settings.utility_model_selection_v1`，精确保存 `providerId + modelId`，共享连接另存 `connectionId`。所有辅助任务共用 `Models.utility()` / `Models.resolveUtility()`：

- 提示词润色：`prompt-polish.ts`
- 会话标题：`session-title.ts`
- 后台摘要与压缩：`background-summary.ts`
- 内置引擎压缩：`agent-loop.ts`
- 其他调用方均通过同一入口解析

API：

- `GET /api/v1/models/utility`
- `PUT /api/v1/models/utility`
- `DELETE /api/v1/models/utility`
- `POST /api/v1/models/utility/test`

供应商模型顺序、刷新发现、编辑无关供应商、重启均不改变显式选择。共享连接解析时核对连接当前指向的供应商和模型，不匹配则标记不可用。

辅助任务写入独立 `utility_usage_logs`，不污染主对话 `task_usage` 统计。所有辅助调用不默认使用 `provider.models[0]`。后台摘要的连接指纹包含具体共享连接、协议、认证方式、地址与连接版本；取得请求名额后和写回缓存前都会重新核对当前辅助目标，排队期间目标变化则不再发请求或回写。

### 迁移

升级时在 Store 初始化阶段幂等迁移旧 `is_utility=1` 的供应商：取原实际生效的第一模型，写入精确全局选择，随后清除旧激活标记，不丢密钥和模型列表。已有新选择时迁移不覆盖。之后旧 `isUtility` 字段不再参与辅助模型选择或重新激活；明确取消配置会持久保持为空，编辑或重排供应商不会恢复旧选择。

### 失效与回退

- 未配置、模型删除、供应商删除、连接删除、凭据不可读、共享连接协议不支持直连：明确标记不可用，不静默换用其他供应商或模型
- 提示词润色：仍遵循既有显式确认逻辑，确认后才临时使用当前会话直连模型
- 会话标题：模型不可用或失败时本地提炼标题
- 后台摘要：无可用辅助模型时保留待处理状态/跳过，不阻塞主任务
- 压缩：无可用辅助模型时不伪造摘要，保留原历史并允许主流程继续；不会自动启动外部 CLI

设置页顶部提供唯一的全局辅助模型配置区（供应商/连接、具体模型、测试、保存、取消配置），供应商卡片仅保留测试模型选择与只读辅助标记。模型列表简洁展示窗口与来源，手动覆盖通过小型编辑入口完成。

会话遥测、上下文占用百分比和 75%/90% 提醒与后端一样使用 `contextInputLimit`（实际有效输入预算）；只有缺少该字段的旧会话才回退到总窗口。手动覆盖或清除覆盖时会同步更新会话统计中的 `contextWindow` 与 `contextInputLimit`。

## 视觉能力解析与合成图检测

前后端统一通过 `common/model-specs.ts` 的 `resolveModelVisionSupport()` 解析模型图片输入能力，严格按以下 5 级优先级判定：

1. 有效真实验证结果（`verified`：来自主动合成测试图检测 `verified_test` 或运行期拒绝反馈 `runtime_feedback`）
2. 当前连接 `/models` 接口明确声明（`discovered`：`supports_vision`、`input_modalities`、`modalities.input`、`architecture.modality` 等）
3. 可信官方规格（`official`：仅精确匹配，且跳过 `auto/*` 与 `group/*` 等动态路由模型）
4. 保守型号推断（`heuristic`：同样跳过动态路由模型）
5. 未知（`unknown`）

### 统一合成图检测

- 入口复用模型设置页「测试模型」旁、全局辅助模型卡片、共享连接卡片与 Computer Use 设置卡片（能力未知时出现快捷入口），均仅在用户主动点击后发起单次极短真实请求，可能消耗少量 Token。
- 使用 `src/runtime/vision-check.ts` 纯内存生成的 `192×96` PNG 测试图（随机颜色 + 几何形状 + 两位清晰数字），绝不读取真实屏幕、本地文件或用户会话内容。
- 严格校验颜色、形状、两位数字三项全中才判定为 `supported`；HTTP 200 但未准确识别判定为 `unknown`。
- 明确区分 `supported`、`unsupported`、`unknown`、`unverified_protocol`、`auth_failed`、`rate_limited`、`model_not_found`、`timeout`、`network_error`、`server_error`、`invalid_response`。请求失败绝不等于模型不支持视觉。
- 统一支持 OpenAI、OpenAI-compatible、Anthropic 以及经本机转发器桥接的共享连接（Anthropic Messages、OpenAI Responses、OpenAI Chat Completions）；不支持的协议返回 `unverified_protocol`。

### 连接级视觉缓存与失效

- 持久化键：`app_settings.model_vision_capabilities_v1`，键内容包含 `providerId`、`connectionId`、`protocol`、`upstreamProtocol`、`authMode`、规范化地址、凭据 SHA256 指纹与连接修订号，不保存明文密钥，30 天 TTL。
- 仅 `supported` 与 `unsupported` 确定结果会写入持久化缓存；鉴权失败、超时、限流、网络异常与 `unknown` 均不写入且不覆盖既有有效记录。
- 修改供应商协议/地址/密钥、删除模型、删除供应商、修改或删除共享连接路由时自动清理旧视觉结果，杜绝 Magpie 或共享模型路由错误继承规格。
- `/models` 发现缓存 `model_connection_specs_v2` 现已同步保留 `supportsVision` 布尔声明，重启后完整恢复。

## 验证记录

已执行的 Node 专项测试覆盖：

- 优先级、字段语义、非法值与矛盾字段、理论窗口不覆盖当前窗口
- 五个 Magpie 脱敏实例、路由保证、成员最小容量与未验证标记
- 同名模型跨连接、协议、认证、地址、密钥、连接版本的缓存隔离与 30 天过期
- 非首位辅助模型精确绑定、重排、刷新、重启与旧数据库迁移
- 润色与会话标题精确使用辅助选择；标题不可用时本地降级
- 1M 与 128K 解析预算分别驱动 75% 压缩阈值与历史保留

未在本机执行的验收：

- 真实 Windows 设置页交互（当前环境为 macOS），需由真实 Windows CI/人工验收补齐
- 真实 macOS 桌面应用设置页交互若未启动 Electron GUI，则仅完成后端与渲染层自动化验证
- 未进行正式发版、双端打包、十轮稳定性测试或真实收费推理
