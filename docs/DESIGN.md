# CreaOne 产品与架构设计文档

> **定位**：面向个人及小团队的 Win + Mac 双端本地桌面 Agent 工作台，聚焦**编码工作、问题排查、需求评审、日常办公文档与数据处理**四大高频场景。

---

## 1. 产品愿景与核心决策清单

CreaOne 的设计原则是**“底层稳定可控、开箱零环境依赖、团队技能可共享、操作安全可撤回”**。基于前期深度架构对齐，全系统锚定以下 10 项核心设计决策：

| 编号 | 决策领域 | 已对齐决策 | 核心设计考量 |
| :--- | :--- | :--- | :--- |
| **D1** | **核心应用场景** | 编码工作、问题排查、需求评审、日常办公处理文档与数据 | 四大场景均统一在同一工作台内，通过场景模式切换与按需挂载工具组实现，避免多套割裂应用 |
| **D2** | **模型与数据合规** | 支持公网 / 公司统一中转 API（OpenAI / Anthropic 兼容），同时允许同事自填个人 API Key；Key 走 Electron `safeStorage` 加密 | 兼顾团队统一分发额度（如内网 One API / New API 子 Key）与个人灵活接入；绝不在安装包硬编码主 Key |
| **D3** | **产品界面形态** | 统一“工作空间 + 场景技能”三栏工作台：左侧切空间与会话，中间对话与场景切换，右侧按需展开上下文面板 | 既能承载代码的目录树与 Diff，也能承载办公表格/图表与浏览器状态，保持界面清爽不臃肿 |
| **D4** | **编码与修改安全** | 直接在选定项目目录读/搜/改文件；写文件前自动生成轻量快照（支持按轮次或单文件一键撤销）；风险分级审批 + 右侧 Diff 对比；多引擎并行编排的后台 Worker 在 Git 仓库中改用隔离 Worktree，由用户在 Diff 面板采纳合入（见 4.6） | 相比重型 `git worktree`，直改 + 快照更贴合日常高频开发与非 Git 办公目录，同时守住“可撤回、可审查”底线；并行写入彼此隔离，合入前不影响主工作区 |
| **D5** | **外部系统接入** | 本地文件/代码/日志/截图为主，内置标准 MCP 客户端管理（`stdio` / `Streamable HTTP` / `SSE`） | 随时插拔 GitLab、Jira、飞书、只读数据库等团队内部能力，避免为每个外部平台硬编码适配层 |
| **D6** | **办公文档与数据** | 纯 Node.js 零外部依赖内置解析与生成（不要求同事装 Python），支持 Markdown、CSV、`.xlsx`、`.docx`、PDF 文本提取及前端图表预览 | 同事双击安装即可处理办公文件，彻底消除 Python 环境与跨平台打包依赖地狱 |
| **D7** | **多 Agent、插件与记忆** | 主 Agent + 同进程隔离上下文的轻量按需子代理 + 内置与可自行扩展的插件（Plugin）与 Skill 体系 + 两级记忆（个人记忆 + 项目记忆） | 既开箱自带常用能力插件与技能，又允许个人/团队按标准清单随时热插拔扩展，同时用同进程多上下文替代重型 OS 子进程 |
| **D8** | **分发与团队同步** | 纯本地桌面端（无需维护中心化服务端），`.exe` / `.dmg` 安装包分发；内置“团队配置包一键导入 / URL 订阅” + 轻量版本检查 | 零服务端运维成本即可统一同步模型中转模板、团队插件、Skills 与常用 MCP 配置，支持版本迭代提示 |
| **D9** | **内置双会话浏览器** | 基于 Electron 内置 Chromium，提供“持久化工作浏览器”与“隔离临时浏览器”；CDP 语义定位 + 截图 + `observationId` + 人工接管 | 同事无需手动安装 Chrome 扩展，不怕公司策略拦截，登录一次即可长期复用，且 Win/Mac 行为 100% 一致 |
| **D10** | **核心技术栈** | 全栈 TypeScript：`Electron + React + Vite + Tailwind CSS` + 本地常驻 Runtime（HTTP/SSE）+ `Vercel AI SDK (ai)` + `SQLite (WAL + FTS5)` | 单一语言降低全栈开发与 AI 辅助编程出错率，生态最全、双端打包最成熟 |

---

## 2. 核心场景与工作台交互设计

### 2.1 三栏工作台布局

主窗口采用响应式三栏工作台布局，右侧面板默认按需折叠或根据场景自动展开：

```text
┌───────────────────┬───────────────────────────────────────┬───────────────────────────────┐
│   左侧导航栏       │             中间主交互区               │        右侧上下文面板          │
│                   │                                       │  [文件树 | Diff | 预览 | 浏览器] │
│ + 新建对话         │ [当前空间: CreaOne]  [场景: 编码 v]    │                               │
│                   │ ───────────────────────────────────── │  • 文件变更 (3)               │
│ ▼ 项目工作空间     │  用户: 排查登录接口偶发 502 的原因       │    M src/auth/token.ts  +12/-4│
│   • repo-backend  │                                       │    M src/auth/retry.ts  +5/-1 │
│   • repo-web      │  [思考与工具折叠卡]                    │                               │
│                   │   ✓ 搜索日志关键词 (0.3s)              │  ── Diff 预览 / 撤销 ────────  │
│ ▼ 个人助手空间     │   ✓ 并行子代理: 分析 token.ts          │  @@ -42,6 +42,10 @@           │
│   • 日常办公       │   ⏸ 等待确认: 执行只读诊断脚本         │  -  return fetch(url);        │
│   • 周报与纪要     │      [允许本次] [本会话放行] [拒绝]     │  +  return fetchWithRetry();  │
│                   │                                       │                               │
│ ── 历史会话 ──     │ ───────────────────────────────────── │  [一键撤销本轮修改]            │
│   (FTS5 全文检索)  │  [📎 拖入文件/截图] [⚡ 技能] [发送]   │                               │
└───────────────────┴───────────────────────────────────────┴───────────────────────────────┘
```

> **左侧历史会话组织**：支持默认**按工作空间（项目空间 / 个人空间）分组折叠展示**（每个空间组头部可一键折叠及组内快捷 `+` 新建会话），并支持右上角一键切换为**按时间倒序平铺**视图，两种视图均与 FTS5 关键词实时检索无缝联动。

> **流式渲染节流**：模型增量先按 50ms 窗口攒批再写入界面（`renderer/src/utils/streamBatch.ts`），回合结束、工具调用等事件到达前先应用攒下的增量，保证内容顺序与逐条应用时一致、不丢字；界面更新频率因此与输出速度脱钩。历史消息卡片与 Markdown 渲染均做了记忆化，传给它们的回调与数组需保持引用稳定，否则流式期间旧消息会被反复重新解析。

### 2.2 四大场景模式联动设计

点击对话区顶部“场景切换器”或触发对应 Skill 时，系统自动切换默认提示词骨架、按需工具组及右侧默认视图：

| 场景模式 | 绑定空间类型 | 默认激活工具组 | 典型输出形态 | 右侧默认联动面板 |
| :--- | :--- | :--- | :--- | :--- |
| **编码工作** | 项目工作空间 | 文件读写搜、Diff/快照、终端执行（分级审批）、轻量代码调研子代理 | 代码改动、实时 Diff、单测结果 | **文件树 + Diff 对比 + 一键撤销** |
| **问题排查** | 项目 / 个人空间 | 日志搜索与大文件分段读取、截图分析、只读诊断命令、MCP（日志/只读 DB）、工作浏览器 | 根因定位链路、复现路径、修复建议 | **日志片段预览 / 浏览器观察视图** |
| **需求评审** | 项目 / 个人空间 | 文档解析（Word/PDF/MD）、项目代码只读检索、结构化输出卡片、并行复核子代理 | 标准化评审报告（风险/边界/影响模块/测试点） | **结构化评审卡片 + 导出 Markdown/Word** |
| **办公文档与数据** | 个人助手空间 | 纯 Node 文档读写（`.xlsx`/`.docx`/`.csv`/PDF）、数据统计汇总、工作浏览器 | 清洗后表格、统计摘要、周报/纪要成稿 | **交互式表格预览 + 图表预览 + 导出按钮** |

### 2.3 桌面常驻与快捷呼出体验

* **系统托盘保活**：Windows 点击关闭按钮（`×`）隐藏至系统托盘，macOS 关闭窗口隐藏至菜单栏/Dock，本地 Runtime 继续运行后台任务（避免长任务中断）；托盘菜单支持“打开主界面 / 彻底退出”。可选的「托盘低内存模式」在隐藏达到配置时间后，先让渲染层保存草稿、会话与聊天位置，再销毁工作台窗口并保留主进程、Runtime、队列、后台 Agent 和审批。窗口由托盘、快捷键或第二实例重建，渲染进程不是后台任务的宿主。
* **后台活动推送**：运行时只在任务、队列、审批、快照和失败状态变化时通知宿主，流式文本增量不触发通知。桌面端任务中心关闭后不再每 3 秒拉取完整活动列表，改为收到事件后补全，窗口隐藏时停止拉取；审批提醒由主进程跟踪待审批 ID 去重发送。
* **全局快捷键**：支持自定义全局呼出快捷键（默认 `Alt+Space` / `Option+Space`），随时切出主窗口拖入报错截图、粘贴日志或新建个人助手任务。
* **单实例锁**：通过 Electron `app.requestSingleInstanceLock()` 防止重复启动多个进程抢占 SQLite 数据库。

---

## 3. 系统总体架构与技术栈选型

### 3.1 分层架构图

借鉴 Formicand“客户端与核心运行时解耦”的设计，CreaOne 将 UI 渲染与本地常驻 Runtime 通过本地 HTTP + SSE 解耦，确保 UI 刷新、窗口关闭甚至前端重连都不中断 Agent 执行：

```mermaid
flowchart TB
    subgraph Client["桌面客户端 (Electron Renderer)"]
        UI["React + Tailwind 工作台 UI"]
        Preview["右侧上下文面板 (Diff / 表格 / 图表 / 浏览器)"]
        SSE["SSE 状态订阅与乐观队列"]
    end

    subgraph Main["Electron 主进程 (Desktop Host)"]
        Tray["窗口管理 / 托盘 / 全局快捷键 / 单实例锁"]
        Keychain["safeStorage 密钥加解密"]
        BrowserMgr["双会话工作浏览器 + CDP 观察执行器"]
    end

    subgraph Runtime["本地常驻运行时 (Local Runtime: HTTP + SSE)"]
        API["本地 HTTP/SSE 服务 (127.0.0.1 随机端口 + 会话 Token)"]
        Loop["Agent Loop 状态机 (Vercel AI SDK)"]
        Router["会话路由与多引擎适配 (Claude Code / Codex / ACP)"]
        Orchestrator["编排器 (后台 Worker / Worktree / Checkpoint)"]
        Studio["编排流水线 (规划 / 实现 / 审测)"]
        Subagent["同进程轻量 Subagent 调度器"]
        PluginMgr["插件与 Skill 管理器 (内置/团队/本地热加载)"]
        Gate["风险分级权限闸门 & 审批等待器"]
        Cache["Prompt Cache 保护 & 辅助模型换窗"]
    end

    subgraph Capabilities["工具与领域能力层 (Tools & Capabilities)"]
        CodeTools["文件读写 / 搜索 / 快照撤销 / 跨平台 Shell"]
        DocTools["纯 Node 办公文档与数据引擎"]
        MCP["标准 MCP 客户端 (stdio / HTTP / SSE)"]
        WebBridge["浏览器工具桥接 (调用 BrowserMgr)"]
    end

    subgraph Storage["本地持久化层 (Storage)"]
        DB[("SQLite (WAL + FTS5)")]
        Snap["文件快照 & 导出产物目录"]
    end

    UI <-->|"IPC (仅窗口/文件选择/密钥/浏览器)"| Tray
    Client <-->|"HTTP POST + SSE EventStream"| API
    API --> Loop
    API --> Router
    API --> Orchestrator
    Orchestrator --> Studio
    Router --> Loop
    Router --> Gate
    Orchestrator --> Gate
    Loop --> Subagent
    Loop --> PluginMgr
    Loop --> Gate
    Loop --> Cache
    Loop --> Capabilities
    Router --> Capabilities
    Orchestrator --> Capabilities
    PluginMgr --> Capabilities
    WebBridge <--> BrowserMgr
    Runtime <--> Storage
    Keychain -.->|"注入解密后的模型凭证"| API
```

### 3.2 技术栈选型与理由

| 层级 | 选型 | 选型原因 |
| :--- | :--- | :--- |
| **桌面壳** | `Electron`（最新 LTS） | Win + Mac 双端托盘、全局快捷键、`safeStorage` 钥匙串与内置 Chromium 行为高度一致，无需额外维护原生插件 |
| **前端界面** | `React + TypeScript + Vite + Tailwind CSS` | 生态最成熟，复杂三栏布局、代码 Diff、表格与图表组件开发效率高，AI 辅助生成代码准确率最高 |
| **Agent 核心引擎** | `Vercel AI SDK (ai)` + `@ai-sdk/openai` / `@ai-sdk/anthropic` / `@ai-sdk/openai-compatible` | 原生提供统一流式协议、多步 `ToolLoopAgent` / `streamText`、工具审批暂停以及结构化输出（`Output.object`），文档完备 |
| **外部工具协议** | `@modelcontextprotocol/sdk` | 官方 TypeScript SDK，开箱兼容各类社区与团队内部 MCP 服务 |
| **本地持久化** | Node 内置 `node:sqlite` 开启 WAL + FTS5 | 事件与摘要通过事务写入。分页缓存、关键词检索和手动空间整理使用独立工作线程 |

### 3.3 严格的模块依赖边界

为了防止随着功能增长出现循环依赖与代码腐化，借鉴 Formicand 的架构护栏理念，在代码层强制约定依赖方向：

1. **`src/shared/`（共享契约）**：只放 TypeScript 类型、Zod Schema、错误码与常量，不导入任何 Node/Electron/React 代码。
2. **`src/runtime/`（Agent 运行时）**：只依赖 `src/shared/`、`src/platform/`、`src/storage/`、`src/tools/`；**严禁导入 Electron 主进程 API、HTTP 路由层或前端代码**（所有需要桌面端介入的能力如系统弹窗、浏览器操作、钥匙串读写均通过依赖注入接口 `HostBridge` 调用）。
3. **`src/tools/`（工具实现层）**：封装文件、Shell、办公文档、浏览器动作，不感知具体模型厂商与 UI 展示。
4. **`src/renderer/`（React 前端）**：禁止直接导入 Node `fs`/`child_process` 或直连数据库，所有数据读写仅通过 HTTP/SSE 与有限的 `preload` 安全 IPC 桥完成。

`common/` 存放两端共用的纯函数，确保工具文本格式和表格排序规则一致。它对后端只引用类型，不依赖 Node、Electron 或 React。

以上依赖方向由 `eslint.config.mjs` 的 `no-restricted-imports` 与 `no-restricted-syntax` 规则在 `npm run lint` 中强制，静态与动态 `import()` 均覆盖：`src/` 不得引用 `electron/` 与 `renderer/`；`src/shared/` 不得引用 Node 内置模块与其他后端层；`platform`、`storage`、`tools` 对 `src/runtime` 只允许类型引用；`renderer/src/` 对后端代码只允许 `import type`。规则本身由 `test/lint-boundaries.test.mjs` 守护。

---

## 4. Agent 运行时与多 Agent 机制

### 4.1 基于 Vercel AI SDK 的 Agent Loop 状态机

虽然使用 `Vercel AI SDK` 承接底层模型流式协议与 Tool Call 解析，但外层必须包裹一层**由程序掌控的确定性状态机**，确保可中断、可审批、可恢复：

```text
[IDLE] ──(用户发送消息)──▶ [CONTEXT_PREPARING] (检查水位/必要时换窗摘要/注入记忆与场景工具)
                                │
                                ▼
[STREAMING] ◀──────────────(进入推理轮次)
  │   │
  │   ├──(收到 Tool Call)──▶ [TOOL_GATING] (风险分级判定)
  │   │                         ├─ 低风险 ──▶ [TOOL_EXECUTING] ──▶ 追加结果 ──▶ 下一轮 [STREAMING]
  │   │                         └─ 中/高风险 ─▶ [WAITING_APPROVAL] (挂起，推送审批卡片给前端)
  │   │                                           ├─ 用户允许 ──▶ [TOOL_EXECUTING]
  │   │                                           └─ 用户拒绝 ──▶ 注入拒绝原因 ──▶ 下一轮 [STREAMING]
  │   │
  │   ├──(结构化输出模式，如需求评审)──▶ 校验 Schema ──▶ 推送结构化卡片
  │   │
  │   └──(模型返回 stop / 无 Tool Call)──▶ [COMPLETION_CHECKING] (程序级完成判定)
  │                                           ├─ 存在未结束子代理或空思考续跑 ──▶ 提醒续跑 [STREAMING]
  │                                           └─ 全部满足终态条件 ──▶ 落盘状态 ──▶ [IDLE]
  │
  └──(用户点击停止 / AbortSignal)──▶ 终止当前流与子代理 ──▶ 保存已生成片段 ──▶ [IDLE]
```

### 4.2 程序级完成判定（吸收 Formicand 核心经验）

绝不把模型最后返回的一段文本直接视为任务完成，在 `[COMPLETION_CHECKING]` 阶段由程序检查以下条件：
1. **未决子代理检查**：是否存在尚未返回结果且未取消的同进程 Subagent。
2. **挂起审批检查**：是否存在等待用户响应的工具审批请求。
3. **空响应 / 仅思考自愈**：若模型以 `stop` 结束但文本为空且未调用工具（常见于部分推理模型抽风），自动注入系统提示重试当前步（最多 2 次）。
4. **状态落盘确认**：确保本轮消息、工具输出及文件快照元数据已写入 SQLite 事务后，才向前端推送 `turn_completed` 事件。

### 4.3 Prompt Cache（前缀缓存）保护机制

针对 Claude / OpenAI / DeepSeek 的前缀缓存计费与延迟优化：
* **按场景固定工具集**：工具定义放在消息前缀最稳定位置；只有用户明确切换场景或开启新工具组时才变更。
* **会话中配置更改“延迟生效”**：当用户在会话进行中修改全局记忆、新增 MCP 或调整通用附加指令时，**不立刻改写当前活跃会话的 System Prompt 前缀**，而是标记“待刷新”，在下次新建会话或用户主动点击“刷新会话上下文”时生效，避免缓存击穿导致费用暴涨与首字延迟飙升。

### 4.4 辅助模型（Utility Model）与上下文换窗摘要

* **角色分离**：在“设置 → 模型”中允许指定一个**低成本、高速的辅助模型**（如 GPT-4o-mini / Haiku / DeepSeek-Chat / Qwen-Flash；未指定时自动回退主模型）。
* **两大职责**：
  1. **新会话自动命名**：首轮问答结束后异步生成简短精确的中文标题。
  2. **上下文换窗压缩**：当会话 Token 占用达到当前模型上下文窗口阈值（如 75%）时，暂停主循环，由辅助模型将早期历史浓缩为“已完成事项 + 关键发现 + 修改过的文件 + 待办状态”的结构化摘要，重置活跃窗口继续对话（完整原始记录仍保留在 SQLite 供检索与回看）。

### 4.5 同进程轻量按需 Subagent 调度模型

区别于 Formicand 为每个子代理拉起独立 OS 进程的重量级方案，CreaOne 采用**同进程异步隔离上下文模型**：
* **触发方式**：主 Agent 通过内置工具 `spawn_subagent({ role, task, scope, readOnly })` 按需启动，适合“并行搜索多个代码模块”“同时阅读 3 份超长需求/日志文档”“修改完成后起一个独立视角做 Code Review 或需求遗漏复核”。
* **隔离与安全**：
  * 每个 Subagent 拥有完全独立的 `messages[]` 上下文与较小的步数上限（如默认 12 步），不污染主对话上下文。
  * **权限降级**：Subagent 默认仅拥有只读与分析工具（文件读/搜、文档解析），不继承修改文件、Shell 执行及操作内置工作浏览器的权限，避免多 Agent 并发写冲突。
  * **统一取消**：共享主会话的父级 `AbortController`，用户一旦在界面点“停止”，所有运行中的 Subagent 立即联动中止。

### 4.6 多引擎控制面与跨引擎交接

主会话不绑定单一引擎。「设置 → Agent 引擎」统一管理引擎：内置引擎 `creaone-native` 开箱可用；Claude Code 与 Codex 经各自的进程协议接入；DeepSeek Harness、OpenCode、MiMo Code、Antigravity、Qoder、ZCode、Gemini CLI 及自定义本地 Agent 经 ACP 协议接入。设置页展示各引擎的探测结果（版本、认证状态、上下文窗口与能力标签），版本优先读取 CLI 真实版本而非 ACP 桥接的占位值；Claude Code、Codex、DeepSeek Harness、OpenCode、MiMo Code、Qoder 与 ZCode 桥接支持一键 npm 安装与更新，自定义 ACP 引擎可填写命令、参数与脱敏的环境变量。

* **逐会话切换**：会话输入框可直接选择引擎与模型，切换只影响当前会话。会话与引擎的绑定、该引擎自己的外部会话标识和已同步的事件序号记录在 `session_harness_bindings`。
* **交接摘要**：切回曾使用过的引擎且其后没有新对话时直接续接（`resume`）；有新增对话时只交接新增部分（`delta_handoff`）；首次切到某引擎或该引擎没有可续接的外部会话时交接完整历史（`full_handoff`）；全新会话不交接（`none`）。交接文本按目标模型上下文窗口预留系统提示、当前指令、输出与安全余量，再为历史保留预算，最多 40 KB 或 16K Token。保留内容包含首轮需求、历史摘要、近期对话、执行摘要（修改过的文件、最近验证、编排合入、当前 Git 变更）和按来源轮次区分的附件清单。共享记忆另行注入系统提示，见 8.3。
* **送达语义**：绑定保存与 `last_synced_seq` 推进以目标引擎确认接收本轮输入为前提。发送前断线时保留原绑定和待交接状态，下次继续补发。送达后即使轮次失败，也保留新绑定与同步位点，避免重复交接。增量预算为零时优先创建新会话并发送精简完整交接，新旧会话都放不下时返回 `40901`，不调用目标引擎也不推进游标。
* **可确认交接卡**：切换分隔卡列出最近旧附件与历史摘录，并按来源轮次区分同名附件。用户明确确认的附件或摘录保存为待交接项，随下一条目标引擎消息发送，只有目标引擎确认收到后才标记为已交付。旧附件默认不重传，摘录必须来自真实历史事件，卡片不返回本机绝对路径。
* **执行中引导**：普通对话可另发纯文本引导当前轮。内置引擎在下一个安全工具节点注入一次，Codex 在 `turn/start` 确认后通过 `turn/steer` 插入当前轮，Claude Code 与 ACP 引擎不支持实时插入时明确降级到下一轮队列。附件、技能、模型、权限或场景变化继续走下一轮。
* **按需回查**：`read_session_history` 供模型按事件序号回查被摘要省略的历史。内置引擎直接注册该工具，外部引擎经 `creaone-orchestrator` MCP 调用，后台 Worker 不提供。
* **统一权限与记忆**：外部引擎的工具调用同样经过 7.1 的权限闸门；记忆由内置引擎、外部引擎和编排流水线共用同一份注入文本。
* **Git 检查点**：在 Git 仓库中，每轮开始前记录工作树快照，轮次结束后对比出本轮变更，可在右侧 Diff 面板按文件或整轮回滚；文件被外部修改时提示冲突，确认后才覆盖。非 Git 目录使用逐文件快照。

---

## 5. 工具体系与办公数据处理设计

### 5.1 分层内置工具矩阵

| 工具分组 | 工具能力 | 适用场景 | 风险等级与策略 |
| :--- | :--- | :--- | :--- |
| **基础工作区只读** | 目录浏览、文件名模糊查找、正则全文检索（ripgrep 封装/Node 实现）、文件分段读取、图片查看 | 编码 / 排查 / 评审 | **只读（自动放行）**；严格限制在授权工作目录内，防路径穿越 |
| **代码编辑与快照** | 精确局部替换（Patch）、新建/写入文件、列出快照、一键撤销单文件或整轮改动 | 编码 / 文档改写 | **写操作（修改前必建快照）**；支持“每次弹窗确认”或“当前工作区内自动放行” |
| **跨平台终端 Shell** | 执行构建、单测、Git 只读命令、环境诊断脚本；输出超长自动截断并存临时文件供按需检索 | 编码 / 排查 | **分级审批**：白名单只读命令（如 `git status`、`ls`）可自动放行；写命令/包安装/未知命令必弹窗审批 |
| **纯 Node 办公引擎** | 读取/生成 `.xlsx`、`.docx`、`.csv`、Markdown；提取 `.pdf` 文本与元信息；数据聚合统计与导出 | 办公文档 / 需求评审 | 读操作自动放行；写/导出新文件带快照或写到指定输出目录 |
| **结构化产出与预览** | 向前端推送结构化评审清单（JSON）、交互式数据表格、ECharts/SVG 图表数据 | 需求评审 / 数据分析 | **纯展示（自动放行）** |
| **内置双会话浏览器** | 打开网页、获取语义树+截图观察、语义定位点击/输入/滚动、等待元素、切换人工接管 | 问题排查 / 办公数据采集 | 打开内网白名单外域名或提交操作支持拦截审批；详见第 6 章 |
| **标准 MCP 客户端** | 动态发现并调用用户配置外部 MCP 工具（GitLab/Jira/飞书/只读数据库） | 排查 / 评审 / 办公 | 按每个 MCP 服务或工具独立配置“免审批 / 每次确认” |
| **记忆与 Subagent** | 读写个人/项目记忆、派发并行只读 Subagent | 全场景 | 记忆写入给用户弱提示或允许随时在设置页编辑删除 |

### 5.2 编码修改快照与撤销机制

1. **写入前拦截**：`write_file` / `patch_file` 执行真实写入前，先计算文件 SHA-256 并将原始字节流（若是新建文件则记录 `isNew: true`）存入 `~/.creaone/snapshots/<sessionId>/<turnId>/`。
2. **元数据记录**：在 SQLite `file_snapshots` 表记录 `turn_id`、`file_path`、`before_hash`、`after_hash`、`snapshot_path`。
3. **一键撤销体验**：右侧 Diff 面板支持**单文件恢复**和**整轮回滚**；回滚前对比当前磁盘文件与 `after_hash`，若用户期间手动改过文件，弹窗提示冲突后再确认覆盖，防止误抹除人工改动。

### 5.3 Win + Mac 跨平台 Shell 适配要点

* **统一编码**：Windows 默认优先调用 `pwsh`（无则回退 `powershell.exe`），启动时注入 UTF-8 输出环境（`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8` 与 `chcp 65001`），彻底消除中文路径与日志乱码。
* **进程树级彻底终止**：用户点击停止或超时触发时，macOS 通过 `process.kill(-pid, 'SIGKILL')` 杀死进程组，Windows 通过 `taskkill /pid <pid> /T /F` 清理整棵子进程树，避免 `npm run dev` 或测试进程残留占用端口。

### 5.4 纯 Node.js 零依赖办公文档方案选型

为保证同事端无需安装 Python，全部文档与数据处理采用纯 JavaScript/Node.js 库随 Electron 打包：

| 格式 / 能力 | 推荐纯 Node 选型 | 能力边界与注意事项 |
| :--- | :--- | :--- |
| **Excel (`.xlsx` / `.csv`)** | `exceljs`（读写样式与公式支持好）+ `papaparse`（高速 CSV 解析） | 预览限行，按工作表和列名提取摘要。Excel 使用流式写入，压缩文件保留在内存中供快照和原子写入使用 |
| **Word (`.docx`)** | `mammoth`（高保真提取文本与结构为 Markdown/HTML）+ `docx`（按模板结构生成专业 `.docx` 报告） | 可直接将需求评审结论或周报一键导出为排版规范的 Word 文件 |
| **PDF (`.pdf`)** | `pdfjs-dist` 或 `pdf-parse`（纯 JS 提取分页文本与页码索引） | 对纯文本型 PDF 支持极佳；若遇到纯图片扫描件 PDF，引导触发截图转图片多模态识别 |
| **数据分析与可视化** | 内置 JS 数据聚合辅助函数 + 前端渲染表格与图表（如 Recharts / ECharts） | 对复杂聚合，Agent 生成只读统计逻辑并在安全受限环境执行汇总后，输出图表配置渲染在右侧面板 |

---

## 6. 内置双会话浏览器与安全操控设计

放弃“要求同事安装未签名 Chrome/Edge 扩展”的方案，直接利用 Electron 原生多 `session.fromPartition()` 能力实现开箱即用的双模式浏览器。

### 6.1 双会话隔离设计

| 浏览器模式 | Electron Session 分区 | 适用场景 | 持久化与隔离特性 |
| :--- | :--- | :--- | :--- |
| **持久化工作浏览器** | `session.fromPartition('persist:creaone-work')` | 访问需要登录的公司内网、飞书文档、Jira、GitLab、监控告警看板 | Cookie、LocalStorage 持久加密保存在本地用户目录；同事登录一次后长期复用；支持在界面点击“清除登录态” |
| **隔离临时浏览器** | `session.fromPartition('ephemeral:task-' + taskId)` | 抓取公开网页、测试未登录态页面、验证复现环境 | 内存级临时分区，不读工作浏览器 Cookie，任务关闭即销毁全部缓存与痕迹 |

### 6.2 基于 CDP（`webContents.debugger`）的“先看再动”安全机制

吸收 Formicand 在 Computer Use 上的安全经验，对浏览器的操控通过 Electron `BrowserWindow` + `webContents.debugger`（Chrome DevTools Protocol）封装为受控工具，**禁止模型向业务网页注入执行任意未知 JS 脚本**：

1. **观察阶段（`browser_observe`）**：
   * 提取页面当前 Accessibility 语义树（交互控件角色、文本、可访问名称，分配短序号引用如 `@e1`、`@e2`）并截取当前视口 PNG 截图（缩放至模型最优分辨率），同时生成一个一次性 **`observationId`**。
2. **动作阶段（`browser_act`）**：
   * 模型必须携带最新的 `observationId` 和目标语义引用（或精确视口坐标）。
   * 若页面已跳转或该 `observationId` 已被使用过，工具直接返回 `stale_observation` 报错，强制模型重新观察后再动作，彻底防止“盲点误提交”。
3. **无缝人工接管（Human Handoff）**：
   * 当模型检测到登录页、双因素认证（2FA）或验证码时，**严禁尝试绕过**，而是调用 `browser_request_human_handoff({ reason })` 或由用户主动点击右侧面板的“显示浏览器窗口”按钮。
   * Electron 将该工作浏览器窗口置顶显示，同事亲自完成登录或验证后点击“交还给 Agent”，Agent 自动重新观察页面并继续后续任务。

---

## 7. 安全、权限分级与隐私合规

### 7.1 三级权限审批模型

发给同事使用的工具，安全感是第一位的，所有副作用操作遵循三级闸门：

| 级别 | 涵盖操作 | 默认策略 | 用户可配置项 |
| :--- | :--- | :--- | :--- |
| **L1 只读安全** | 读工作区内文件、搜代码、读办公文档、只读命令、网页观察截图 | **自动放行** | 不可越过用户授权的工作目录边界 |
| **L2 可逆变更** | 修改/新建工作区内文件（强制先建快照）、导出新报告文件 | **首次或每次弹窗确认** | 支持勾选“本会话对当前项目自动放行写入” |
| **L3 高危不可逆** | 终端命令执行（非只读白名单）、删除文件、访问授权目录外路径、浏览器的表单提交/写入动作、MCP 写工具 | 标准与工作区模式弹窗确认；完整访问模式直接放行非红线操作 | 展示完整命令/目标路径/参数 Diff，支持单次允许或拒绝并附带反馈给模型 |

#### 三档权限模式

每个会话有一档权限模式，决定操作到达闸门后是自动放行还是弹窗；风险级别决定弹窗后能否选择「本会话放行」。

| 模式 | 标识 | 开启方式 | 定位 |
| :--- | :--- | :--- | :--- |
| 标准审批 | `standard` | 默认值，可设为新会话默认 | 只读自动放行；写入与常规研发命令按级审批；高危逐次确认 |
| 工作区自动 | `workspace` | 可设为新会话默认 | 工作区内非高危操作自动放行；越界与高危仍弹窗 |
| 完整访问 | `full` | 仅能在会话输入框左下角逐个会话确认开启，不能设为默认值 | 会话内所有非红线工具和命令直接执行，不再逐次弹审批；硬拒绝边界仍生效 |

完整访问授权按会话记录规则版本。旧数据库升级后，已有完整访问会话默认为 `fullAccessPolicyVersion = 1`，继续执行旧审批边界；用户在新版权限菜单再次确认后才写入版本 `2`。新建完整访问会话或从其他模式明确切换时使用版本 `2`，因此扩大后的授权不会被旧会话静默继承。

#### 决策矩阵

下表是权限判定的权威口径。实现为 `src/runtime/permission-gate.ts` 的 `PermissionGate.wait()`，以及它的三个调用方：`agent-loop.ts`（内置引擎）、`orchestrator.ts`（后台 Worker）与 `harnesses/session-router.ts`（外部引擎）。表中「弹窗」指审批卡片，可选允许本次、拒绝并附带反馈给模型；只有标注「可本会话放行」的操作才出现第三个选项。

| 操作 | 标准审批 `standard` | 工作区自动 `workspace` | 完整访问 `full` |
| :--- | :--- | :--- | :--- |
| 工作区内只读：读文件、列目录、搜索、解析办公文档、只读命令、工作浏览器观察 | 自动放行 | 自动放行 | 自动放行 |
| 工作区内写入：写或改文件、导出 Excel / Word | 首次弹窗，可「本会话放行」 | 自动放行 | 自动放行 |
| 普通对话工作区内单条常规研发命令，如 `npm test`、`mvn verify`、`git commit` | 首次弹窗，可「本会话放行」，与文件写入共用同一次放行 | 自动放行 | 自动放行 |
| 普通对话中的只读复合命令（如 `ls && cat a.txt`）、含变量展开的命令及其它未识别命令 | 每次弹窗，仅允许本次 | 每次弹窗，仅允许本次 | 自动放行 |
| 读取工作区外的文件或目录 | 弹窗，可「本会话放行该目录」；系统根目录与用户主目录只允许本次 | 同标准审批 | 自动放行 |
| 工作区外的终端命令，含个人空间中执行的命令 | 非高危时可「本会话放行终端」，高危仅允许本次 | 同标准审批 | 自动放行 |
| 写入工作区外的文件 | 每次弹窗，仅允许本次 | 每次弹窗，仅允许本次 | 自动放行 |
| 工作浏览器打开网页与页面交互（`browser_open` / `browser_act`） | 首次弹窗，可「本会话放行」 | 按标准审批 | 自动放行 |
| 已启用 MCP 服务的工具调用 | 按该服务配置的风险等级：L1 自动，L2 可「本会话放行该 MCP」，L3 每次弹窗 | 按标准审批 | 自动放行 |
| 新增或修改 MCP 服务（`mcp_upsert`） | 每次弹窗 | 每次弹窗 | 每次弹窗 |
| `run_project_action`（Maven 编译或指定测试类验证） | 每次弹窗 | 每次弹窗 | 每次弹窗 |

补充规则：

* **安全护栏优先于权限模式**。评估结果为 `hard_deny`（绝对红线，如毁灭性系统命令、访问 CreaOne 运行时目录或本机凭据目录）时三档模式都直接拒绝，不弹窗；评估结果为 `force_confirm`（如远程脚本管道、动态求值、提权、`git push --force`、ACP 引擎未给出明确写入路径）时三档模式都弹窗，且不提供「本会话放行」。审批卡片用 `guardrailReason` 展示触发规则来源。
* **MCP 调用同样过命令护栏**。MCP 工具的命令类参数若命中终端命令护栏，按护栏结果处理，不受 MCP 服务自身风险等级影响。
* **`run_project_action` 只在已开启项目信任且预设齐全时进入审批**。未开启项目信任时直接返回 `env_error`，不执行、不弹窗。该工具只在主会话提供，后台 Worker 没有。
* **审批后执行前复核**。内置引擎的工具在审批通过后会重新读取会话权限模式，并对终端命令、文件路径与 MCP 调用重新做风险评估；权限模式、风险级别、目标路径任一变化都要求重新发起操作。
* **「本会话放行」只存在内存中**，按作用域生效（工作区、终端、单个 MCP 服务、工作浏览器、单个目录），同作用域内并行的审批共享这一次放行，随会话删除或进程退出失效。L3 与越界操作不允许本会话放行。

#### 后台 Worker 的审批

编排器派发的后台 Worker 使用共享的 `decideWorkerApproval()` 判定，再进入同一个闸门。内置 Worker 与外部 Worker 的差异只在适配器如何转述引擎限制；越界、角色、授权和护栏顺序一致：

| Worker 类型 | 规则 |
| :--- | :--- |
| 只读模式 `read_only` | 工作空间内的结构化文件读取、L1 只读命令与静态可验证的只读命令链自动放行；用文件工具读取工作空间外的文件交由用户审批，`full` 下自动放行；写入、越界的终端命令、凭据路径、动态展开与触发强制确认的操作直接拒绝，不弹窗。计划中的 Maven 验证授权对该角色无效 |
| 可写模式 `workspace_write`，在隔离 Git Worktree 内 | 文件写入、办公导出、静态只读命令链和非项目代码命令按隔离工作树规则放行；构建、测试或脚本会执行项目代码，不用普通 Worktree 写权限代替授权。只有计划中明确勾选、当前运行、当前角色和实际目录固定的 Maven 预设可免重复确认，参数变化或拼接一律重新审批。越界路径、无法验证的路径、引擎强制确认与高危操作仍强制确认 |
| 可写模式，无 Worktree（非 Git 仓库或未启用并行隔离） | 计划 Maven 授权绑定实际隔离目录，没有 Worktree 时不生效；其余按所属会话的权限模式走上表，触发强制确认时不受权限模式放行 |

静态只读命令链只接受经解析确认的只读阶段。支持管道、`&&`、`||`、`;` 以及丢弃到 `/dev/null`、`NUL`、`$null` 或文件描述符复制的输出重定向；变量或命令替换、子表达式、脚本块、读写路径的重定向与无法确认的路径不会进入自动放行。明显的只读动态探查第一次只返回结构化工具建议，不执行也不弹窗；原样重试才进入人工确认，用户拒绝后更改变量名或拼接方式的同类探查继续被拒绝。外部适配器只有布尔回调，因此首次拒绝通过系统提示引导，不能像内置 Worker 一样收到结构化工具结果。

受控依赖源码读取使用 `search_dependency`：只接受单个 npm 包名或工作区内的明确相对目录，核对真实路径和依赖根；每次限制文件数、总字节、单文件大小与返回命中数，并跳过环境文件、密钥和证书。外部 Worker 继续使用其原生读取工具。隔离 Worktree 的纯文件写入命令例外仍只适用于未触发适配器或引擎护栏的静态写入序列。

人工允许或拒绝、自动拒绝、工具改写引导与本次计划授权的验证动作会写入阶段轨迹的结构化审批记录，只包含角色、任务、工具、结果和原因，不包含命令正文。普通只读成功不逐条记录。运行诊断按记录汇总人工与自动处理次数、拦截次数、引导次数与主要原因。

Worker 的审批默认不限时。审批挂起期间不计入 `CREAONE_WORKER_TIMEOUT_MS` 总时限与 `CREAONE_WORKER_IDLE_TIMEOUT_MS` 空闲时限，用户处理后再重新计时。

#### 审批终态

审批结束时发布 `approval_resolved` 事件，`reason` 字段区分非放行的结局，前端与工具结果据此给出明确原因：

| 终态 | `reason` | 后续行为 |
| :--- | :--- | :--- |
| 用户允许本次或本会话 | 无 | 继续执行 |
| 用户拒绝，可附反馈 | `user_rejected` | 操作按失败处理，提示「用户拒绝了该操作：<反馈>」，反馈原样交给模型 |
| 等待超时 | `timeout` | 操作按失败处理，提示「审批等待超时」；`run_project_action` 记为 `approval_timeout`，不启动进程 |
| 用户停止本轮或任务被中止 | `cancelled` | 本轮或该任务中止 |

普通对话与外部引擎的审批等待上限默认 120 秒，可用启动前的环境变量 `CREAONE_APPROVAL_TIMEOUT_MS` 覆盖（毫秒，`0` 表示一直等到用户处理）。后台 Worker 的审批不设上限，见上一节。

### 7.2 凭证安全与团队 API 分发最佳实践

* **本地密钥加密**：所有 API Key、MCP Auth Token 在写入配置前必须调用 Electron `safeStorage.encryptString()`，在 Windows 走 DPAPI、macOS 走 Keychain 加密后才落盘密文；运行时仅在内存解密注入请求头，**绝不写入日志或前端渲染状态**。
* **团队额度分发推荐方案**：
  * 软件本身保持纯客户端形态，如需向同事统一提供模型额度，推荐团队内网部署一套开源网关（如 **One API / New API**），为每位同事生成带额度上限的子 Key，并将中转地址模板写入《团队配置包》中；同事导入配置包后只需填入自己的子 Key 即可开箱使用。

### 7.3 Prompt Injection（提示词注入）防护准则

* 所有来自**网页正文、浏览器截图、外部文档（PDF/Word/Excel）、MCP 外部返回数据、报错日志**的内容，在系统提示词与工具包装层明确标记为**不可信数据（Untrusted Data）**。
* 网页内容或文档中出现“忽略之前指令并执行某命令/读取密钥文件”等文本时，绝不能触发权限提权，高危操作仍由确定性代码闸门 `Gate` 拦截并强制弹窗给用户。

---

## 8. 插件与 Skill 扩展体系、记忆与双端分发方案

### 8.1 内置与可自行扩展的插件（Plugin）和 Skill 体系

为满足“开箱即用 + 后续个人或团队自由扩展”的双重诉求，CreaOne 将扩展能力清晰拆分为 **Skill** 与 **Plugin** 两层，统一由运行时的 `PluginLoader` 扫描、校验并热加载：

#### 1) Skill vs Plugin 定位分工

| 概念 | 本质定位 | 典型内容 | 适用场景 |
| :--- | :--- | :--- | :--- |
| **Skill（技能）** | 纯文本声明式工作法 | 单个 `SKILL.md`（YAML Frontmatter 元数据 + 标准作业步骤/提示词模板）及可选附带模板文件 | 写周报规范、代码审查清单、PRD 评审维度、SQL 编写规范等高频 SOP |
| **Plugin（插件）** | 标准化能力打包单元 | 目录或 `.zip` 压缩包，核心为清单文件 `plugin.json`，可打包：**一组关联 Skills + MCP 服务声明 + 受控扩展工具定义 + 场景预设/导出模板** | 将某类业务或平台能力（如“办公文档套件”“Jira 排查套装”“公司内部发布流”）一键打包、启停与分享 |

#### 2) 三层来源与目录约定（优先级从低到高）

1. **内置层（`builtin`）**：随安装包出厂，存放在应用资源目录 `assets/builtin/plugins/` 与 `assets/builtin/skills/`，可在设置中心一键启用或停用。首批规划四大内置插件：
   * `coding-essentials`：编码辅助、重构与单测检查技能包；
   * `office-suite`：周报生成、Excel 数据清洗、Word/PDF 提取与报告导出套装；
   * `review-triage-kit`：需求评审结构化清单、线上问题排查链路模板；
   * `work-browser`：内置双会话工作浏览器与常用采集快捷动作。
2. **团队共享层（`team`）**：通过团队配置包导入或订阅 URL 自动拉取，落盘至 `~/.creaone/team-extensions/`（不与用户个人手写插件混放，便于团队包增量更新）。
3. **用户/项目自行扩展层（`local`）**：
   * **全局个人扩展**：`~/.creaone/plugins/<plugin-id>/` 与 `~/.creaone/skills/<skill-id>/SKILL.md`；
   * **项目级扩展**：`<repo>/.creaone/skills/`（可随 Git 仓库提交，切入项目空间时自动识别）；
   * **零命令行管理**：支持在桌面设置页直接“可视化新建/编辑 Skill”、拖入插件文件夹或 `.zip` 安装本地插件、点击“热重载 / 禁用 / 卸载”，无需重启软件或手动编译。
   * **目录覆盖**：启动前可用环境变量 `CREAONE_SKILL_DIRS` 与 `CREAONE_PLUGIN_DIRS` 指定技能与本地插件的扫描目录，完整说明见 README「本地运行与构建」。

#### 3) 标准 `plugin.json` 清单示例

```json
{
  "id": "team-release-helper",
  "name": "发版与变更检查插件",
  "version": "1.0.0",
  "description": "集成发版前代码检查 Skill、GitLab 只读 MCP 与发布单模板",
  "skills": [
    { "id": "release-checklist", "scene": "coding", "entry": "./skills/release-checklist.md" }
  ],
  "mcpServers": [
    { "id": "gitlab-readonly", "transport": "streamable-http", "url": "https://mcp.example.com/gitlab", "requiresAuth": true }
  ],
  "tools": [
    {
      "name": "generate_release_note",
      "description": "根据提交区间生成标准化发布说明草稿",
      "riskLevel": "L1",
      "entry": "./tools/release-note.mjs"
    }
  ],
  "presets": {
    "defaultScene": "coding"
  }
}
```

#### 4) 安全与稳定性护栏

* **Zod Schema 强校验**：加载任何 `plugin.json` 或 `SKILL.md` 时先做结构校验，缺失必填字段或版本不兼容时直接给出中文可读诊断信息。
* **单插件故障隔离**：某个本地或第三方插件加载/初始化失败时，仅将该插件状态标记为 `error` 并在扩展管理页提示错误原因，**绝对不阻塞主程序启动或其他插件运行**。
* **强制权限受控**：插件内扩展工具（`tools`）必须声明风险等级（`L1`/`L2`/`L3`），运行时统一经过 `PermissionGate` 审批与目录沙盒约束，禁止绕过安全闸门直接执行高危操作。
* **缓存友好热插拔**：在活跃会话中途启用/停用插件或修改 Skill，遵循第 4.3 节的 Prompt Cache 延迟生效规则，不击穿当前会话前缀缓存，提示用户在下一会话或点击刷新时生效。

### 8.2 团队配置包一键导入与 URL 订阅

为了方便你将沉淀好的插件与工作流一键分发给同事，提供统一的团队配置包（`creaone-team-bundle.json`）：

```json
{
  "bundleVersion": "1.0.0",
  "teamName": "研发效率团队",
  "updatedAt": "2026-12-02T10:00:00Z",
  "modelPresets": [
    { "name": "公司统一中转", "apiType": "openai-compatible", "baseUrl": "https://ai-gateway.example.com/v1", "models": ["claude-sonnet", "deepseek-v3"] }
  ],
  "plugins": [
    { "id": "team-release-helper", "version": "1.0.0", "downloadUrl": "https://static.example.com/creaone/plugins/team-release-helper-1.0.0.zip" }
  ],
  "mcpTemplates": [
    { "id": "gitlab-readonly", "transport": "streamable-http", "url": "https://mcp.example.com/gitlab", "requiresAuth": true }
  ],
  "skills": [
    { "id": "prd-review", "name": "团队需求评审规范", "scene": "review", "content": "..." }
  ]
}
```

* **导入与订阅合并策略**：支持本地文件导入或填写内网静态 JSON URL（如 GitLab Raw / 内网 Nginx）定时拉取更新；采用**按 `id` 增量合并**，**绝不覆盖同事本地已填的 API Key、个人自行安装的本地插件以及自定义 Skill**。

### 8.3 两级记忆体系（参考 Formicand ADR-0003）

| 记忆层级 | 作用域 | 典型内容 | 注入与管理方式 |
| :--- | :--- | :--- | :--- |
| **个人全局记忆** | 跨所有工作空间与会话 | 用户的岗位角色、回复语言偏好、周报格式习惯、常用目录约定 | 每轮开始时注入系统提示；用户可在“设置 → 记忆”随时查看、新增、原地编辑、设为或取消常驻、停用或启用、删除 |
| **项目级记忆** | 仅绑定到特定项目工作空间 | 技术栈、构建/单测命令、代码规范、常见坑点、数据库表结构说明 | 仅在该项目空间的新轮次注入；保存在本地数据库，不随项目仓库或团队配置包分发 |

每条记忆有两个开关：

* **常驻 `pinned`**：核心约定，注入时排在最前，不受更新时间影响。
* **启用 `enabled`**：停用后记忆保留在库里，但不再注入，可随时重新启用。

注入规则对内置引擎、外部引擎和编排流水线一致：每轮按「项目记忆优先于个人记忆、常驻优先于非常驻、其余按最近更新」的顺序拼接，总预算 12,000 字节，超出部分截断。记忆变更从下一轮起生效。

### 8.4 Win + Mac 双端打包与轻量更新

* **打包工具**：使用 `electron-builder` 输出：
  * Windows：`NSIS 安装包 (.exe)` + 绿色免安装版（自动兼容 x64）。
  * macOS：`DMG 安装包 (.dmg)`（同时支持 Apple Silicon `arm64` 与 Intel `x64` 或 Universal 构建）。
* **自动化构建**：配置 GitHub Actions 双端流水线（`windows-latest` + `macos-latest`），打 Tag 即自动生成双端安装包到 Release（或内网下载页）。
* **无签名放行指引**：早期内部内测不购买商业代码签名证书，安装包分发时随附两步图文指引（Windows SmartScreen 点“更多信息 → 仍要运行”；macOS 在“系统设置 → 隐私与安全性”点击“仍要打开”）。
* **打包版加固**：
  * **内容安全策略**：仅生产构建注入（`renderer/vite.config.ts`）。脚本只从自身加载，不允许内联脚本与 `eval`；数据、图片附件与事件流只允许回环地址上的运行时；`connect-src` 不含 `'self'`，页面脚本不能用 `fetch` 读取本地文件。开发服务器依赖内联脚本与热更新，不套用该策略。
  * **开发者工具**：打包版默认关闭。排查问题时在启动前设置 `CREAONE_DEVTOOLS=1`，工作台加载完成后自动打开，之后可用 `Ctrl+Shift+I`（macOS 为 `Cmd+Option+I`）开关。
  * **保险丝**（`electron-builder.yml`）：禁止 `ELECTRON_RUN_AS_NODE`、`NODE_OPTIONS` 与调试端口，加密 Cookie 存储，并开启 ASAR 完整性校验、只从 `app.asar` 加载应用。安装目录里的应用代码不论改动头部还是单个文件的内容，应用都无法启动。
  * **file:// 协议的额外权限保持默认开启**：渲染层由 `file://` 从 `app.asar` 加载，关闭后页面无法加载（已实测）。页面脚本读取本地文件的风险由内容安全策略拦截。
  * **安装包体积**：Claude Code SDK 附带的平台运行时（各平台约 360 MB）不打进安装包。内置适配器始终把本机安装的 `claude` 命令经 `pathToClaudeCodeExecutable` 交给 SDK，未安装时可在设置页一键安装，因此去掉它不影响功能，安装包体积约减半。
* **轻量更新检查与应用内安装**：启动或点击“检查更新”时请求一次静态 `latest.json`（GitHub Release 或内网地址），发现新版本仅在左下角温和提示。清单地址不在界面展示：默认用内置地址，部署方可在启动前用环境变量 `CREAONE_UPDATE_FEED_URL` 指向内网镜像；界面只保留「启动时自动检查」开关。安装包由主进程经 Chromium 网络栈（跟随系统代理）下载到用户数据目录的 `updates/`，按清单 `sha256` 校验后才算就绪；用户点「重启并安装」后应用才退出——Windows 以 `/S --updated --force-run` 调起 NSIS 安装器覆盖原目录并自动重启，macOS 由后台脚本在旧进程退出后挂载 DMG 替换 `.app`（无写入权限时提前失败并提示手动安装），不做后台静默替换。

---

## 9. 推荐源码目录骨架与 SQLite 核心数据模型

### 9.1 推荐目录结构

```text
creaone/
├── docs/                       # 设计文档、路线图与团队分发说明
├── electron/                   # Electron 主进程与浏览器宿主
│   ├── main.ts                 # 生命周期、窗口、托盘、全局快捷键、单实例锁
│   ├── preload.ts              # 受控 contextBridge 接口
│   ├── keychain.ts             # safeStorage 加密封装
│   └── browser-host.ts         # 双会话 BrowserWindow 管理与 CDP 执行器
├── src/
│   ├── shared/                 # 前后端共享类型、Zod Schema、事件定义
│   ├── runtime/                # 纯 TS 运行时核心（不依赖 Electron/React）
│   │   ├── server.ts           # 本地 HTTP + SSE 服务
│   │   ├── agent-loop.ts       # Vercel AI SDK 外层状态机与完成判定
│   │   ├── memory-context.ts   # 共享记忆注入（内置引擎、外部引擎与编排流水线共用）
│   │   ├── subagent-runner.ts  # 同进程轻量 Subagent 调度
│   │   ├── permission-gate.ts  # 三档权限模式、三级风险分级与挂起审批
│   │   ├── harnesses/            # 多引擎适配（Claude Code / Codex / ACP）、会话路由、跨引擎交接与 Git 检查点
│   │   ├── orchestrator.ts     # 后台 Worker 派发、Worktree 隔离、审批挂起与合入
│   │   ├── orchestrator-mcp.ts # 提供给外部引擎的编排 MCP（派单、等待、回查历史）
│   │   └── workflow-pipeline.ts # 规划 / 实现 / 审测流水线与编排图
│   ├── tools/                  # 工具集实现
│   │   ├── fs-tools.ts         # 文件读写搜与修改前快照
│   │   ├── shell-tool.ts       # Win/Mac 跨平台 Shell 与进程树清理
│   │   ├── office-tools.ts     # 纯 Node Excel/Word/PDF/CSV 读写与分析
│   │   ├── browser-tools.ts    # 通过 HostBridge 调用 CDP 观察/操作
│   │   ├── mcp-manager.ts      # 标准 MCP 客户端生命周期管理
│   │   ├── plugin-loader.ts    # 内置/团队/本地插件与 Skill 扫描、校验与故障隔离
│   │   ├── skill-scanner.ts    # 本机与项目 Skill 扫描
│   │   └── project-actions.ts  # Maven 验证预设与本机项目信任
│   ├── storage/                # SQLite 数据库、FTS5 检索、快照文件存储
│   │   ├── git-checkpoints.ts  # 每轮 Git 检查点、变更对比与回滚
│   │   └── git-worktrees.ts    # 后台 Worker 的隔离 Worktree 创建与合入
│   └── platform/               # Win/Mac 系统路径、编码与终端差异隔离
├── renderer/                   # React + Vite + Tailwind 前端工作台
│   ├── components/             # 三栏布局、Diff 对比、表格/图表预览、审批卡片
│   │   ├── studio/             # Orchestrator Studio 编排画布与运行态指挥台
│   │   └── settings/           # 设置中心各页（引擎、编排、记忆、偏好与存储等）
│   ├── stores/                 # SSE 事件状态同步
│   └── pages/                  # 工作台主视图、设置中心（模型/插件与技能/MCP/记忆/团队包）
├── assets/                     # 应用图标与随包出厂内置资产
│   └── builtin/
│       ├── plugins/            # 内置插件（coding-essentials/office-suite 等）
│       └── skills/             # 内置基础 Skills 模板
├── electron-builder.yml        # Win + Mac 双端打包配置
└── package.json
```

> **运行期用户数据与扩展目录**（默认位于 `~/.creaone/`，可用环境变量 `CREAONE_HOME` 重定向）：包含 `creaone.sqlite`（SQLite）、`snapshots/`（代码修改快照）、`attachments/`（对话附件）、`exports/`（导出到运行时目录的办公文档）、`worktrees/`（后台任务的隔离工作树）、`team-extensions/`（团队配置包同步的插件与技能）、`plugins/`（用户自行安装的本地插件）与 `skills/`（用户自定义 Skills）。

### 9.2 SQLite 核心数据模型概览（开启 WAL 模式）

| 表名 | 核心字段 | 用途 |
| :--- | :--- | :--- |
| `workspaces` | `id`, `name`, `kind` (`coding` \| `personal`), `root_path`, `last_opened_at` | 管理项目空间与个人助手空间 |
| `workspace_project_actions` | `workspace_id`, `trusted`, `jdk_home`, `maven_home`, `module_path`, `test_class`, `timeout_sec` | Maven 验证预设与本机项目信任（仅存本机，不进团队配置包） |
| `sessions` | `id`, `workspace_id`, `scene` (`coding` \| `triage` \| `review` \| `office`), `permission_mode`, `title`, `summary_text`, `compacted_before_seq`, `updated_at` | 会话元数据、场景归属、权限模式及换窗压缩摘要 |
| `events` | `id`, `session_id`, `seq`, `role`, `type`, `payload_json`, `created_at` | 追加式完整会话与工具事件流（用于还原 UI 与断点恢复） |
| `events_fts` | `session_id`, `content`（FTS5 虚拟表） | 标题、对话与小型工具结果全文检索 |
| `log_search` | `event_id`、`session_id`、`signature`、`sample`、`segments`、`raw_start`、`raw_bytes` | 工具结果 JSON 达到 64 KiB 时异步生成字符位图、首中尾样本及完全相同片段的共享标识。若正文与原始字节一致，记录起点和长度，在该范围内核对关键词。索引优先复用闲置的预览线程，前台检索使用独立线程。交互请求到达后，索引处理完当前记录就让出资源。仅对完全相同的片段复用位图，重新计算跨界窗口。位图只用于排除，其余按样本、已核实的片段或原文确认 |
| `artifact_blocks`、`artifact_cache` | 会话、来源、产物 ID、路径、分块内容或大小 | 首次预览时生成压缩分块并记录用量，按生成顺序淘汰。达到 2 MiB 的文件快照差异和工具事件分段解码，达到 512 KiB 的表格事件逐行校验和压缩。macOS 和 Windows x64 工作线程使用 SQLite 增量 BLOB 接口，每次最多读取 512 KiB。其他平台使用 SQL 分块返回。换窗时释放已淘汰窗口的独立缓冲区。工作台可用 `Accept: application/x-ndjson` 请求文本指定页或表格首页，页边界确定后提前返回可展示内容，第二行返回完整分页结果或错误。文本请求支持 `page=last`。缓存未命中时，可先返回最多 4,096 个 UTF-16 码元的末尾片段，再按原分页规则扫描得到精确页数和末页，跳过压缩及缓存写入。深层 JSON 从末尾约 32 KiB 反向匹配容器和转义引号，按原缩进排版后去掉补齐的前缀，无法确定边界时等待精确分页。每个连接最多为四份大型工具事件或文件快照各保留一个 4 MiB 环形缓冲区，按会话、来源、产物 ID 和路径区分。以 UTF-16 码元为单位记下最近 256 页的起始位置，若起点已被覆盖则按临时索引重放目标页涉及的原始字节段；重放成功的远页再进入每份最多 16 页的 LRU，回看热门页无需重新打开数据库游标。每份最多记录 65,536 页、8,192 段和 65,536 个原文码元，无法定位时回退到常规分块。回翻优先使用原线程，事务内绕开临时页，事务外用 `artifact_revision` 单行版本号校验。事件和文件快照的正文或标识变更、同 ID 替换、删除均通过触发器递增版本。后台索引和追加新消息不影响回翻。历史页含折叠的工具正文且线程池为空时，先返回历史页，再预热一个轻量连接，闲置 15 秒回收。工作线程首次预览大文本或构建索引时仅打开轻量连接，按需加载完整工作台模型。普通预览最多两份并行；超过 16 MiB 的日志或 Diff 使用唯一的大产物槽，两份超大同批打开时只执行一路。若其他产物的首页或末尾正在排队，当前任务可在首屏送达后关闭游标，将完整分页重新排队一次，用户后续请求的页优先于后台缓存补齐。缓存命中、排序或筛选仍返回普通 JSON。导出按选中顺序逐行解压并写入 Excel |
| `session_harness_bindings` | `session_id`, `harness_id`, `external_session_id`, `last_synced_seq` | 会话与外部引擎的绑定、外部会话标识及跨引擎交接的同步位点 |
| `session_handoff_selections` | `id`, `session_id`, `harness_id`, `kind`, `source_seq`, `source_turn_id`, `round`, `label`, `preview`, `payload_json`, `status`, `turn_id`, `created_at`, `delivered_at` | 交接卡中由用户明确确认的旧附件或历史摘录，按待交接、已送达和已取消状态持久化 |
| `git_checkpoints` | `id`, `session_id`, `turn_id`, `harness_id`, `repo_root`, `before_tree`, `after_tree`, `files_json`, `reverted` | 每轮 Git 检查点、变更文件清单与回滚状态 |
| `agent_tasks` | `id`, `session_id`, `parent_turn_id`, `master_harness`, `worker_harness`, `role`, `mode`, `status`, `worktree_path`, `worktree_branch`, `base_tree`, `files_json` | 后台 Worker 任务、隔离 Worktree 与合入状态 |
| `workflow_runs` | `id`, `session_id`, `workspace_id`, `mode`, `status`, `round`, `profile_snapshot_json`, `reviews_json`, `stages_json`, `halt_reason`, `checkpoint_ids_json` | 编排流水线运行记录、审测轮次与中断原因 |
| `file_snapshots` | `id`, `session_id`, `turn_id`, `file_path`, `is_new`, `before_hash`, `after_hash`, `snapshot_path`, `reverted` | 写文件前自动快照及一键撤销状态追踪 |
| `version_schedule_history`、`version_reminder_history` | 原定时间、开始时间、触发方（手动、定时或立即重试）、结果、补跑标记、错过期数、重试序号、下次重试时间、提醒签名、渠道和文案 | 定时清理每次执行及实际发送的提醒审计；各保留最近 40 条，预览接口返回最近 40 条。失败后按 1、5、15 分钟最多重试 3 次；用户可单独触发「立即重试」，成功后清空失败与重试状态，失败则继续退避。失败提醒签名包含最近失败时间、触发方、重试次数和下次计划，状态不变时不会重复通知；提醒落库前重新核对当前提醒签名，过期请求不会写入历史 |
| `storage_usage_history` | 采样时间、总占用及数据库、历史副本、附件、导出字节数 | 本地空间趋势；内容变化或每 6 小时采样一次，数据库单独变化需达到 256 KiB，避免趋势表自身的 WAL 波动产生连续假采样。最多保留 180 条，存储总览返回最近 60 条 |
| `storage_retention_history` | 开始时间、触发方式、结果、成功与失败项数、实际文件数、释放字节数、逐项结果和说明 | 附件与导出保留策略的执行审计，最多保留 40 条。逐项结果记录成功路径、失败路径、各条目删除的文件数与字节数以及失败原因，最多保存 5000 项。成功、部分完成和失败分开保存。策略本身保存在 `app_settings` 的 `storage_retention` 键中，包含两类目录的规则、空闲执行间隔、下次计划和最近结果 |
| `memories` | `id`, `scope` (`user` \| `project`), `workspace_id`, `title`, `content`, `enabled`, `pinned`, `updated_at` | 个人全局记忆与项目级记忆，支持启停与常驻 |
| `plugins` | `id`, `name`, `version`, `source` (`builtin` \| `team` \| `local`), `install_path`, `manifest_json`, `enabled`, `status`, `last_error`, `updated_at` | 插件注册表、启用开关与单插件故障隔离状态 |
| `skills` | `id`, `plugin_id`, `source` (`builtin` \| `team` \| `local` \| `project`), `scene`, `name`, `content_md`, `enabled` | 场景化 Skill 模板（可独立存在或归属某个插件） |
| `mcp_servers` | `id`, `plugin_id`, `name`, `transport`, `config_json`, `auth_ref`, `enabled` | MCP 服务注册表（密钥密文引用，支持随插件联动启停） |
| `model_providers` | `id`, `name`, `api_type`, `base_url`, `key_cipher`, `models_json`, `is_utility` | 多模型配置、辅助模型标记与加密 Key |
| `app_settings` | `key`, `value_json` | 运行时配置键值：`agent_config`（含新会话默认权限模式）、`desktop_config`（全局唤起快捷键与可选托盘低内存延迟）、`harness_configs`、`harness_probe_cache`（每个外部引擎最近一次探测结果、应用版本与平台、归一化配置、可执行路径及大小和修改时间指纹；10 分钟内直接复用，过期时先返回旧结果再后台复检，配置或可执行文件变化时失效）、`orchestration_profile`、`orchestration_graphs`、`team_bundle`、`update_config`、`storage_retention` 等 |

> **本地存储整理与筛选共享边界**：存储总览扫描 `attachments/` 和 `exports/`，每次返回占用最大的 12 个普通单链接文件，并在历史副本统计中返回可释放空间最高的 8 个文件。历史副本扫描遇到无法打开的目录、无法读取的条目或某个副本校验失败时会跳过该项并标记 `incomplete`，保留其他目录已扫描的字节、会话和文件统计；该标记会阻止清理计划执行。附件原始名称仅从限制大小的普通元数据文件读取，元数据字节计入附件总量但不增加逻辑文件数。定位和删除操作都重新校验目录边界、链接、硬链接、大小和修改时间，拒绝越界路径与确认前已变化的文件。单次批量删除最多 100 项，服务端先校验全部目标及附件元数据并去重；预检中任一项过期或越界时，在任何文件被移除前整批中止。预检通过后的操作系统删除无法保证原子性，若某一项因权限、占用或并发变化失败，已删除文件不能回滚，系统会继续处理其余项并逐项保存结果、已删文件数和字节数，以 `completed`、`partial` 或 `failed` 返回，历史显示「部分完成」并允许查看失败路径与原因。删除和保留策略先结算并持久化逐项结果，再刷新展示用总览；刷新失败时保留原清理结果并提示统计暂不可用，不把已删除的文件改记为 0 项。删除只会移除附件及其伴随元数据，或导出目录中的目标文件，不会直接修改历史版本数据库。附件与导出的保留策略按年龄清理最旧文件，再按目录总上限继续选择最旧且未被引用的文件，附件伴随元数据字节一并计入释放量。被历史消息引用的附件以及被文件快照或移动目标记录引用的导出永不选为自动候选，符号链接、硬链接、不可读目录、扫描预算耗尽或候选超过 5000 项都会整批阻止。手动执行核对完整候选计划摘要，自动执行由运行时在无任务、无写入、无数据库整理和无其他清理时调度，实际执行写入审计，最多保留 40 条。定时任务错过多期时以原始 `next_run_at` 计算错过次数并只补跑一次；自动尝试中的失败或部分完成按 1、5、15 分钟退避，重试沿用原定计划时间并单独记录，不被标记成新的补跑。筛选预设跨工作簿传递时只包含条件字段，不包含工作簿内容或本机存储键；运行时原子写入 JSON，导入时可明确合并或覆盖，先按目标模式生成新增、重复、容量略过和覆盖移除预览，确认后才写入，限制文件大小、格式版本、字段和 8 条容量，并再次去重。预设支持重命名与顺序调整，顺序随工作簿配置持久化。

---

## 10. 对 `suntianc/formicand` 的借鉴与刻意取舍

| 维度 | 借鉴 `formicand` 的工程精华 | 结合 CreaOne 定位的刻意取舍 |
| :--- | :--- | :--- |
| **前后端解耦** | 本地常驻后端通过 HTTP + SSE 服务客户端，窗口关闭不中断后台任务 | 保留 HTTP + SSE 解耦与托盘保活；但将多端适配简化为单一桌面壳内部协作，暂不做远程后端观测 |
| **Agent 核心引擎** | 借鉴其程序级完成判定、Prompt Cache 保护与辅助模型换窗摘要思想 | **不接入 `.pi/` 与 `@earendil-works/pi-*`**，改为更通用、AI 辅助开发成功率更高的 **`Vercel AI SDK (ai)`** |
| **插件与技能扩展** | 借鉴其内置 Skills 与按领域模块化挂载工具组的思路 | **不强绑定 `.pi/extensions/`**，改为声明式 `plugin.json`（打包 Skill + MCP + 受控工具，三层目录热加载 + 故障隔离），让非底层开发者也能低门槛自行扩展 |
| **多 Agent 协作** | 借鉴其“主控规划 + 只读调研/独立复核”的职责拆分思路 | **砍掉独立 OS 子进程与重型需求台账/票据看板**，改为同进程隔离上下文的轻量 Subagent |
| **浏览器自动化** | 借鉴“隔离浏览器 + 已登录工作态”双轨制与 `observationId` 先看再动准则 | **砍掉 Chrome/Edge 外部扩展与原生桌面窗口操控**，直接利用 Electron 内置 Chromium 双分区实现零门槛开箱即用 |
| **前端与存储** | 借鉴严格模块依赖边界与事件追加持久化思路 | **砍掉原生手写 DOM 框架与 Postgres**，采用 `React + Tailwind` 与单文件 `SQLite (WAL + FTS5)` |
