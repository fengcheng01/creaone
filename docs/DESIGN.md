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
| **D4** | **编码与修改安全** | 直接在选定项目目录读/搜/改文件；写文件前自动生成轻量快照（支持按轮次或单文件一键撤销）；风险分级审批 + 右侧 Diff 对比 | 相比重型 `git worktree`，直改 + 快照更贴合日常高频开发与非 Git 办公目录，同时守住“可撤回、可审查”底线 |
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

### 2.2 四大场景模式联动设计

点击对话区顶部“场景切换器”或触发对应 Skill 时，系统自动切换默认提示词骨架、按需工具组及右侧默认视图：

| 场景模式 | 绑定空间类型 | 默认激活工具组 | 典型输出形态 | 右侧默认联动面板 |
| :--- | :--- | :--- | :--- | :--- |
| **编码工作** | 项目工作空间 | 文件读写搜、Diff/快照、终端执行（分级审批）、轻量代码调研子代理 | 代码改动、实时 Diff、单测结果 | **文件树 + Diff 对比 + 一键撤销** |
| **问题排查** | 项目 / 个人空间 | 日志搜索与大文件分段读取、截图分析、只读诊断命令、MCP（日志/只读 DB）、工作浏览器 | 根因定位链路、复现路径、修复建议 | **日志片段预览 / 浏览器观察视图** |
| **需求评审** | 项目 / 个人空间 | 文档解析（Word/PDF/MD）、项目代码只读检索、结构化输出卡片、并行复核子代理 | 标准化评审报告（风险/边界/影响模块/测试点） | **结构化评审卡片 + 导出 Markdown/Word** |
| **办公文档与数据** | 个人助手空间 | 纯 Node 文档读写（`.xlsx`/`.docx`/`.csv`/PDF）、数据统计汇总、工作浏览器 | 清洗后表格、统计摘要、周报/纪要成稿 | **交互式表格预览 + 图表预览 + 导出按钮** |

### 2.3 桌面常驻与快捷呼出体验

* **系统托盘保活**：Windows 点击关闭按钮（`×`）最小化至系统托盘，macOS 关闭窗口隐藏至菜单栏/Dock，本地 Runtime 继续运行后台任务（避免长任务中断）；托盘菜单支持“打开主界面 / 暂停任务 / 彻底退出”。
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
    Loop --> Subagent
    Loop --> PluginMgr
    Loop --> Gate
    Loop --> Cache
    Loop --> Capabilities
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
| **本地持久化** | `SQLite`（如 `better-sqlite3` 或 Node 内置 `node:sqlite`）开启 WAL + FTS5 | 零外部数据库运维，单文件支持高并发读写、事务保证及毫秒级历史会话全文检索 |

### 3.3 严格的模块依赖边界

为了防止随着功能增长出现循环依赖与代码腐化，借鉴 Formicand 的架构护栏理念，在代码层强制约定依赖方向：

1. **`src/shared/`（共享契约）**：只放 TypeScript 类型、Zod Schema、错误码与常量，不导入任何 Node/Electron/React 代码。
2. **`src/runtime/`（Agent 运行时）**：只依赖 `src/shared/`、`src/storage/`、`src/tools/`；**严禁导入 Electron 主进程 API、HTTP 路由层或前端代码**（所有需要桌面端介入的能力如系统弹窗、浏览器操作、钥匙串读写均通过依赖注入接口 `HostBridge` 调用）。
3. **`src/tools/`（工具实现层）**：封装文件、Shell、办公文档、浏览器动作，不感知具体模型厂商与 UI 展示。
4. **`src/renderer/`（React 前端）**：禁止直接导入 Node `fs`/`child_process` 或直连数据库，所有数据读写仅通过 HTTP/SSE 与有限的 `preload` 安全 IPC 桥完成。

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
| **Excel (`.xlsx` / `.csv`)** | `exceljs`（读写样式与公式支持好）+ `papaparse`（高速 CSV 解析） | 大文件读取默认限制前 N 行预览 + 按 Sheet/列名提取摘要，避免单次将上万行全塞入模型上下文 |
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
| **L3 高危不可逆** | 终端命令执行（非只读白名单）、删除文件、访问授权目录外路径、浏览器的表单提交/写入动作、MCP 写工具 | **强制弹窗审批** | 展示完整命令/目标路径/参数 Diff，支持单次允许或拒绝并附带反馈给模型 |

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
| **个人全局记忆** | 跨所有工作空间与会话 | 用户的岗位角色、回复语言偏好、周报格式习惯、常用目录约定 | 会话启动时注入前缀（改后延迟生效保缓存）；用户可在“设置 → 记忆”随时查看、编辑、删除 |
| **项目级记忆** | 仅绑定到特定项目工作空间 | 技术栈、构建/单测命令、代码规范、常见坑点、数据库表结构说明 | 仅切换到该项目空间时注入；支持放在项目内 `.creaone/memory.md`（可随 Git 团队共享）或本地私有存储 |

### 8.4 Win + Mac 双端打包与轻量更新

* **打包工具**：使用 `electron-builder` 输出：
  * Windows：`NSIS 安装包 (.exe)` + 绿色免安装版（自动兼容 x64）。
  * macOS：`DMG 安装包 (.dmg)`（同时支持 Apple Silicon `arm64` 与 Intel `x64` 或 Universal 构建）。
* **自动化构建**：配置 GitHub Actions 双端流水线（`windows-latest` + `macos-latest`），打 Tag 即自动生成双端安装包到 Release（或内网下载页）。
* **无签名放行指引**：早期内部内测不购买商业代码签名证书，安装包分发时随附两步图文指引（Windows SmartScreen 点“更多信息 → 仍要运行”；macOS 在“系统设置 → 隐私与安全性”点击“仍要打开”）。
* **轻量更新检查**：启动或点击“检查更新”时请求一次静态 `latest.json`（GitHub Release 或内网地址），发现新版本仅在左下角温和提示并提供下载跳转，不强行中断当前工作。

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
│   │   ├── context-builder.ts  # 记忆/Skill/缓存保护组装与换窗摘要
│   │   ├── plugin-loader.ts    # 内置/团队/本地插件与 Skill 扫描、校验与故障隔离
│   │   ├── subagent-runner.ts  # 同进程轻量 Subagent 调度
│   │   └── permission-gate.ts  # 三级风险分级与挂起审批
│   ├── tools/                  # 工具集实现
│   │   ├── fs-tools.ts         # 文件读写搜与修改前快照
│   │   ├── shell-tool.ts       # Win/Mac 跨平台 Shell 与进程树清理
│   │   ├── office-tools.ts     # 纯 Node Excel/Word/PDF/CSV 读写与分析
│   │   ├── browser-tools.ts    # 通过 HostBridge 调用 CDP 观察/操作
│   │   └── mcp-manager.ts      # 标准 MCP 客户端生命周期管理
│   ├── storage/                # SQLite 数据库、FTS5 检索、快照文件存储
│   └── platform/               # Win/Mac 系统路径、编码与终端差异隔离
├── renderer/                   # React + Vite + Tailwind 前端工作台
│   ├── components/             # 三栏布局、Diff 对比、表格/图表预览、审批卡片
│   ├── stores/                 # SSE 事件状态同步
│   └── pages/                  # 工作台主视图、设置中心（模型/插件与技能/MCP/记忆/团队包）
├── assets/                     # 应用图标与随包出厂内置资产
│   └── builtin/
│       ├── plugins/            # 内置插件（coding-essentials/office-suite 等）
│       └── skills/             # 内置基础 Skills 模板
├── electron-builder.yml        # Win + Mac 双端打包配置
└── package.json
```

> **运行期用户数据与扩展目录**（位于 `~/.creaone/`）：包含 `creaone.db`（SQLite）、`snapshots/`（代码修改快照）、`team-extensions/`（团队配置包同步的插件与技能）、`plugins/`（用户自行安装的本地插件）与 `skills/`（用户自定义 Skills）。

### 9.2 SQLite 核心数据模型概览（开启 WAL 模式）

| 表名 | 核心字段 | 用途 |
| :--- | :--- | :--- |
| `workspaces` | `id`, `name`, `kind` (`coding` \| `personal`), `root_path`, `last_opened_at` | 管理项目空间与个人助手空间 |
| `sessions` | `id`, `workspace_id`, `scene` (`coding` \| `triage` \| `review` \| `office`), `title`, `summary_text`, `updated_at` | 会话元数据、场景归属及换窗压缩摘要 |
| `events` | `id`, `session_id`, `seq`, `role`, `type`, `payload_json`, `created_at` | 追加式完整会话与工具事件流（用于还原 UI 与断点恢复） |
| `events_fts` | `session_id`, `content`（FTS5 虚拟表） | 历史对话与工具结果毫秒级全文检索 |
| `file_snapshots` | `id`, `session_id`, `turn_id`, `file_path`, `is_new`, `before_hash`, `after_hash`, `snapshot_path`, `reverted` | 写文件前自动快照及一键撤销状态追踪 |
| `memories` | `id`, `scope` (`user` \| `project`), `workspace_id`, `title`, `content`, `updated_at` | 个人全局记忆与项目级记忆 |
| `plugins` | `id`, `name`, `version`, `source` (`builtin` \| `team` \| `local`), `install_path`, `manifest_json`, `enabled`, `status`, `last_error`, `updated_at` | 插件注册表、启用开关与单插件故障隔离状态 |
| `skills` | `id`, `plugin_id`, `source` (`builtin` \| `team` \| `local` \| `project`), `scene`, `name`, `content_md`, `enabled` | 场景化 Skill 模板（可独立存在或归属某个插件） |
| `mcp_servers` | `id`, `plugin_id`, `name`, `transport`, `config_json`, `auth_ref`, `enabled` | MCP 服务注册表（密钥密文引用，支持随插件联动启停） |
| `model_providers` | `id`, `name`, `api_type`, `base_url`, `key_cipher`, `models_json`, `is_utility` | 多模型配置、辅助模型标记与加密 Key |
| `app_settings` | `key`, `value_json` | 托盘行为、快捷键、团队配置订阅 URL、权限偏好 |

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
