<img src="assets/brand/creaone.svg" width="76" height="76" alt="CreaOne 纸燕" />

# CreaOne

**面向 Windows 与 macOS 的本地优先多 Agent 桌面工作台。**

CreaOne 将编码实现、问题排查、需求评审与办公自动化集中在一个工作台内，支持多引擎对话、跨 Agent 上下文交接、可视化编排、权限审批、文件快照与本地数据管理。

[下载最新版本](https://github.com/fengcheng01/creaone/releases) · [快速上手](./docs/QUICKSTART.md) · [系统架构](./docs/DESIGN.md) · [开发路线图](./docs/ROADMAP.md)

当前版本：`v1.3.20`

本版本的系统要求：Windows x64 支持范围不变；macOS 仅支持 **15.0 及以上 Apple Silicon（`arm64`）**，不再提供 Intel Mac 安装包。`v1.3.6` 及更早版本的标签和历史安装包保持不变。

---

## 核心特性

### 多 Agent 对话与任务管理

- 内置 CreaOne 引擎，可接入 OpenAI、Anthropic 与兼容中转接口，也可连接 Claude Code、Codex、[Pi Agent](./docs/QUICKSTART.md#使用-pi-agent) 以及经 ACP 接入的 DeepSeek Harness、OpenCode、MiMo Code、Antigravity、Qoder、ZCode、Gemini CLI 和自定义本地 Agent。
- 会话内可逐轮切换引擎、模型与权限模式。外部 Agent 的模型菜单按「CreaOne 模型」和「Agent 原生模型」分组，并区分「跟随 Agent 默认」「固定原生模型」和「使用 CreaOne 共享模型」。通过 CC Switch 等工具改动 Claude Code、Codex 或 OpenCode 的原生配置后，回到 CreaOne 或发送下一条消息时会自动探测新模型；正在执行的轮次保持原配置。切换引擎时支持原会话续接、增量交接和首次完整交接，交接内容受目标模型上下文窗口约束，并可通过 `read_session_history` 回查被省略的历史。
- Claude Code 与 Codex 的本机会话可从侧栏只读导入。导入会精确匹配原工作目录、保留可见文字历史与来源时间，并明确区分「仅导入历史」和「继续原会话」；导入不启动模型、不重放工具、不继承原权限、MCP、插件或附件。继续原线程只允许真实路径一致的编码工作区，原目录未登记时可在同一步登记并续接，发送前还会核对实际传入 Agent 的工作目录、运行状态和时间线。CreaOne 续聊后按本次发送返回的原生轮次或消息 ID 登记已落盘内容，送达后停止或断线也会保留已确认归属；再同步时只追加外部新增消息。若回读前另有窗口写入，并发消息不会被当作本会话内容，并会在后续同步中补入。历史被改写、截断或尚未同步完整时不会静默续接。
- Claude Code、Codex 与 Pi Agent 会直接使用「模型服务」中已经配置的供应商，普通场景不再要求另建协议连接；MiMo、DeepSeek 等 Chat Completions 模型可由宿主转换为 Claude Code 和 Pi Agent 使用的 Anthropic Messages，并在工具多轮中保留、回传思考字段，避免思考模式在第二轮丢失 `reasoning_content`。编排角色也能分别继承默认、明确使用原生配置或绑定共享连接。宿主通过仅监听本机回环地址的转发替换鉴权，子进程只拿到限模型、限请求量、可撤销的短期票据；编排计划会冻结连接版本，路由变化时暂停确认，原生配置与 Magpie 路由保持原样。配置说明与协议边界见 [外部 Agent 模型共享](./docs/AGENT-MODEL-SHARING.md)。
- 同一项目中的普通主会话轮次保持串行，避免两个会话同时写入同一目录时，一个会话的快照混入另一个会话的修改并由普通回滚误覆盖。只读 Worker 与独立 Git Worktree 任务仍可并行，未隔离的直接写入 Worker 之间继续互斥。
- 交接卡可按来源轮次选择同名附件、历史摘录或代码引用。默认不重传旧附件，也不把本机路径写入交接内容。只有目标引擎确认收到消息后才推进同步游标。
- 主会话可通过 `spawn_subagent` 并行派发只读调研与复核任务。上下文达到阈值后，可由辅助模型自动生成摘要并换窗，完整历史仍保留在本地数据库中。
- 输入框支持消息排队、本轮引导、附件和多模态输入。普通对话与多 Agent 编排共用同一会话队列，可编辑、调序、暂停、继续或撤回。
- 「任务中心」汇总各会话状态、后台队列、等待审批、任务用量与异常分类。未暂停的队列会直接说明正在等待当前轮次、当前编排、协同任务、审批还是写入核对，暂停队列继续显示准确暂停原因。「历史与趋势」可在近 24 小时、7 天或 30 天的完整范围内搜索，并按状态和异常分类筛选；状态标签、成功率、耗时中位数、Token 与调用统计及趋势图均按当前筛选的完整结果由服务端计算，不受每页 200 条限制，并可继续读取更早任务；CSV 可一次导出当前筛选出的完整结果，并设有记录数和体积上限。
- 待确认、失败和完成的桌面通知默认开启，可分别关闭，支持跨午夜勿扰时段与按会话静音。点击通知可恢复窗口并定位到对应会话、审批卡片或编排运行。

### 编码、权限与安全闭环

- 工作区路径执行严格边界校验，阻止路径穿越、越界访问与链接逃逸。写入和命令执行接入三级审批闸门，支持标准审批、工作区自动与单会话完整访问。
- 应用退出后可检查中断写入，并仅对仍与写前一致的文件执行确认补写。冲突文件保留本地改动，不会静默覆盖。
- 写入前自动生成 SHA-256 文件快照与 Unified Diff，支持单文件或整轮撤销。Git 项目还会建立每轮检查点，可按文件或整轮回滚。
- 并行写入任务可使用独立 Git Worktree，在合入前保持与主工作区隔离。内置跨平台 UTF-8 Shell，超时或取消时会清理完整进程树。
- 代码预览支持选中代码后引用到对话，例如 `src/OrderService.java:42–67`。引用可在发送前编辑，并可在跨 Agent 交接时按上下文预算明确选择携带。
- Agent 回复支持选中一段内容后右键「引用到对话」。输入区会显示可单独移除的引用卡片，发送后仍在用户消息中保持卡片样式，不会把 `>` Markdown 直接摊在输入框或聊天气泡里；单条消息最多引用 4 段，并为后续追问保留输入额度。
- 右侧产物支持 MP4、M4V、WebM、MOV 与 OGV 视频直接播放，运行时按会话授权流式读取并支持拖动进度，不会把整份视频一次传给界面。

### 办公文档、评审与扩展

- 使用 `exceljs`、`papaparse`、`mammoth`、`docx` 和 `unpdf` 读取 Excel、CSV、Word 与 PDF，无需单独安装 Python。
- 在设置中启用 MCP 服务后，CreaOne 会自动发现工具，并通过会话桥接共享给支持接入的主 Agent。已启用的 MCP 工具在完整访问下直接执行，标准与工作区模式仍按风险等级确认。详见[接入说明](docs/QUICKSTART.md#共享-mcp-服务)和[实测矩阵](docs/benchmarks/mcp-sharing-2026-12-22.md)。
- Codex、Claude Code 和支持 HTTP MCP 的 ACP 引擎会通过当前会话的 CreaOne MCP 通道直接使用办公导出与工作浏览器工具。个人空间也能生成 Word、Excel 并在右侧打开预览。工具仍遵守插件开关、路径校验和当前审批模式，完整访问下不会重复弹出非红线确认。
- 右侧面板支持交互式表格筛选排序、ECharts 统计图、需求评审清单和 `.xlsx` / `.docx` 报告导出。Agent 给出默认图，用户可在侧栏直接切换柱状、折线、横向条形与环形图，并重新选择分类列和数值列。搜索时图表默认跟随筛选，也可显式切换到全表，标题会标出当前范围与项数；原表和导出顺序不受影响。评审进度按会话持久化。
- 内置 MCP 客户端，支持 `stdio`、`Streamable HTTP` 与 `SSE`，并对凭据参数和输出做脱敏。
- 支持本机、项目级 Skill 与 `.zip` 插件热安装、重载和卸载。团队配置包可通过 JSON 或订阅地址增量合并，不覆盖本地已保存的加密 API Key。
- API Key 使用 Electron `safeStorage` 写入系统钥匙串。Magpie 网关探测在后台执行并缓存结果，未安装或未配置时不会在模型中展示无效入口。

### Orchestrator Studio 编排指挥台

- 提供规划、前端、后端与审测四角色编排画布，可分别指定引擎、模型、提示词、并行依赖与失败策略。
- 支持独立或顺序实现、按问题影响面定向返工、自动审测、最多三个只读专项审查与重大问题中止。纯样式修改且接口不变时只返工责任端；行为变化沿真实依赖传播；接口契约变化会作废当前模式下受影响的前后端旧结果。
- 运行抽屉展示泳道轨迹、实时输出、Diff、检查点、试运行路径对照、当前交付依据、结构化审测问题单、按安装、构建、测试、其他或未知分组的失败证据与脱敏摘要、耗时拆解、专项执行汇总、恢复记录与同会话近期运行趋势。交付依据会逐项核对当前计划批准版本、各必要角色的落盘或复核证据、当前审测结论和尚未合入的改动，可直接打开对应阶段，也会进入运行 Markdown 导出。任一实现角色返工后，旧工作区上的“无需变更”复核会失效，未重新核对的角色会阻断交付。近期趋势和跨规则对比分开显示“已核验交付”和“历史未核验”，交付耗时中位数只使用已核验样本；状态完成但依据有缺口的记录不会计入交付数。总耗时采用运行开始到结束的实际经过时间，模型与工具轨迹累计单独列出，不会反向抬高总耗时。
- 右侧运行抽屉提供关闭按钮与 Esc 关闭。运行诊断会汇总人工确认、自动拦截、工具改写引导及主要原因，普通只读工具不会反复写入轨迹。
- 画布节点与右侧抽屉顶部徽标都只反映当前节点自身的状态，已完成、已跳过或未被分配到本轮返工的节点不会因为整轮仍在运行而显示运行中，只有所选节点自身运行中才展示心跳与卡住提示。当前会话的新审批会直接出现在对话中，不依赖任务中心打开；同一会话只保留一个在途补拉，旧快照作废会合并重查，补拉网络失败且仍有刷新排队时继续补拉一次，连续失败则等待下次重连或聚焦恢复，迟到的空快照不会覆盖新审批，已解决的卡片也不会复活。
- 节点详情会显示该阶段实际收到的任务、接口与验收约定、可修改范围和已授权验证命令，并分开记录等审批、等并发名额、实际执行、合并以及审测与验证的时间。没有真实事件的时间显示“未记录”，不会按节点总时长猜测。
- 恢复中断运行时，会核对阶段输入摘要、接口契约、上游产物版本和落盘文件摘要。旧记录缺少复用证据、文件无法核对或上游版本变化时会重跑受影响阶段；旧尝试的迟到结果会被丢弃，不能覆盖当前轮次或用于放行交付。
- 审测期间明确检测到工作区变化时，本轮结论会作废并最多自动复查一次。持续变化时会暂停交付，等待编辑完成。
- 内置与外部编排 Worker 共用审批判定：工作区内静态只读命令链免弹窗。内置 Worker 与只读子代理可通过受控的 `search_dependency` 按包名或明确目录检索依赖源码，外部 Worker 沿用各自的原生读取工具。首次遇到无法静态验证的只读动态探查会提示改用文件工具，不执行原命令；原样重试才进入审批，用户拒绝后同类改写不再重复申请。
- 依赖准备、构建和测试不以 Worktree 写权限替代授权。计划确认卡可勾选已启用且已信任的 Maven 预设，以及项目根明确解析出的 npm `ci` / `build` / `test` 动作。`npm ci` 必须单独选择并冻结 `package-lock.json`，不会随 build/test 自动放行。隔离目录缺少已声明依赖时，构建或测试在启动脚本前返回“依赖未准备”并提示先运行 `npm ci`，不会误报成代码失败。授权仅对本次运行的原角色、实际 Worktree、动作、参数与冻结运行时有效，失败自动重试继续复用；改脚本、改 lockfile、换运行时或目录、重启恢复及运行结束后均失效。越界、只读 Worker 写入、引擎强制确认及高危操作仍按原边界处理。

### 内置工作浏览器与桌面能力

- 工作浏览器提供持久化登录区与隔离临时区。Agent 通过受控 CDP 语义动作操作页面，观察先用一次布局快照筛选当前视口控件，再保留最多 150 项。正文也通过一次批量布局计算当前视口摘要，再按 Chromium 语义树子节点顺序和 Unicode 字符分页读取，标题、链接和当前视口摘要都携带正文中的字符偏移。Agent 可在同一快照中直接跳到对应章节、链接上下文，或从当前屏幕内容继续阅读，也能用 `browser_scroll_to` 把标题、链接、关键词或视口偏移所在段落实际滚到眼前，再观察和截图；首个可见段落不在已采集正文内时，视口偏移为空。默认只返回表单标签与状态，输入值和未提交的 `contenteditable` 草稿仅在显式开启后包含，结果用 `redactions` 说明排除了哪类内容。结果带采集时间，可用关键词定位正文并分页取回全部匹配，也能绑定续读快照，链接按浏览器解析结果遵循页面 `<base href>`。点击前核对实际命中节点以避免误触遮挡元素，新窗口被拦截时会明确返回提示，延迟请求的结果也会保留到下一次浏览器工具读取。可在面板关闭网页并保留持久化登录态，人工接管期间会拒绝关闭，避免窗口消失后接管仍然挂起。隐藏且闲置 30 分钟的窗口会释放内存，执行中的操作和等待人工接管的页面不会被回收。遇到登录、2FA 或验证码时可交给用户人工接管。
- 视频产物在右侧按会话授权直接流式播放，仅请求播放需要的字节并支持拖动。每个预览地址绑定文件状态与身份版本，同名文件被覆盖后旧地址会返回 `409`，不会把两版内容混进同一播放器。点击「重试播放」会重新获取文件信息和新地址，再重建播放器并尽量恢复上次播放位置；新版本更短时会停在临近结尾处，切换文件或工作表则重新开始。
- 关闭窗口后应用可隐藏到托盘继续执行后台任务。可选的托盘低内存模式会在隐藏一段时间后释放工作台渲染进程，同时保留草稿、会话位置、消息队列和待审批任务。
- 设置页可按需查看主进程、界面、GPU、Utility 与外部子进程的内存占用，并复制脱敏诊断文本。该功能不常驻轮询，也不会自动终止 Agent。
- 基于 `electron-builder` 生成 Windows NSIS 安装包及 macOS 15+ Apple Silicon DMG，并支持 GitHub Releases 或内网更新清单。

---

## 技术栈与目录结构

- **渲染层**：React 19、TypeScript、Vite
- **桌面与运行时**：Electron、Node.js ESM、本地 HTTP / SSE、Vercel AI SDK、`node:sqlite`（WAL、FTS5）

```text
creaone/
├── electron/               # Electron 主进程、preload、钥匙串、托盘、快捷键与浏览器宿主
├── src/
│   ├── platform/           # 数据目录、路径边界与跨平台子进程清理
│   ├── runtime/            # 本地 Runtime、Agent Loop、编排器、权限闸门与更新检查
│   │   └── harnesses/      # Claude Code、Codex、Pi RPC、ACP 适配与跨引擎交接
│   ├── shared/             # 共享契约、Zod Schema 与结构化错误
│   ├── storage/            # SQLite 迁移、快照、检查点、Worktree 与空间维护
│   └── tools/              # 文件、Shell、办公文档、MCP、插件、浏览器与项目验证工具
├── renderer/               # React 前端、编排指挥台与前端单元测试
├── assets/builtin/plugins/ # 内置插件与出厂扩展资源
├── build/                  # 应用图标与打包资源
├── scripts/                # 图标生成、发布清单、冒烟验证与性能基准
├── test/                   # 后端单元测试与本地模拟集成测试
├── docs/                   # 架构设计、快速上手、开发路线图与功能评审记录
├── .github/workflows/      # Windows / macOS 持续集成与 Release 工作流
├── electron-builder.yml    # NSIS / DMG 打包配置
└── package.json            # 构建、测试、校验与打包命令
```

---

## 本地运行与构建

开发环境需要 **Node.js `^24.14.0`**。已打包应用自带 SQLite 读取扩展，从源码构建还需准备以下工具。

- macOS 15.0 及以上 Apple Silicon 环境安装 Xcode Command Line Tools。构建脚本使用 `xcrun clang` 仅编译 `arm64` 读取扩展，并显式将最低系统版本设为 15.0。
- Windows x64 安装 LLVM Clang、Visual Studio C++ 构建工具和 Windows SDK，并确保 `clang.exe` 可被找到。
- 首次构建会从 sqlite.org 下载 SQLite 3.51.2 归档并校验 SHA-256。离线环境可提前将归档放到 `node_modules/.cache/creaone/sqlite-amalgamation-3510200.zip`。

安装依赖并启动桌面工作台。

```bash
npm ci
npm ci --prefix renderer
npm run build
npm start
```

### 运行时环境变量

`CREAONE_WORKER_TIMEOUT_MS` 设置后台 Worker 总时限，默认 45 分钟。`CREAONE_WORKER_IDLE_TIMEOUT_MS` 设置空闲时限，默认 10 分钟。两者均使用毫秒正整数，等待人工审批期间不计时。`CREAONE_APPROVAL_TIMEOUT_MS` 设置普通对话审批等待上限，默认 120 秒，设为 `0` 表示持续等待。

多个目录使用系统路径分隔符，Windows 为 `;`，macOS 为 `:`，技能目录也接受 `;`。

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `CREAONE_HOME` | `~/.creaone` | 运行数据目录，保存 SQLite、插件、技能、附件、快照、导出与隔离工作树。 |
| `CREAONE_SKILL_DIRS` | 用户目录下常见 Agent 技能目录及工作空间内的 `.creaone/skills`、`.agents/skills` | 技能扫描目录。设置后仅扫描指定目录，设为空字符串可关闭扫描。 |
| `CREAONE_PLUGIN_DIRS` | `<数据目录>/plugins` | 追加本地插件目录。内置插件与 `<数据目录>/team-extensions` 始终加载。 |
| `CREAONE_UPDATE_FEED_URL` | 内置发布清单地址 | 更新检查使用的 `latest.json` 地址，用于内网镜像或自定义发布源。 |
| `CREAONE_MAGPIE_URL` | `http://127.0.0.1:3425` | Magpie 模型网关地址，末尾 `/v1` 可省略，不允许包含凭证。 |
| `CREAONE_ISLAND_BRIDGE_PATH` | Windows 默认外部悬浮面板路径 | Island 状态桥接文件。其他平台默认不启用。 |
| `CREAONE_DEVTOOLS` | 未设置 | 设为 `1` 时，打包版保留 Electron 开发者工具。日常使用无需设置。 |

---

## 权限模式与审批

每个会话可独立选择权限模式。出厂默认是「标准审批」，新会话默认值可在「设置 → 权限与偏好」中配置；用户可以显式把「完整访问」设为新会话默认，首次切换时会提示作用范围。已存在的会话保持各自当前模式，升级后沿用原有完整访问语义，无需重新授权。

| 模式 | 行为 |
| --- | --- |
| 标准审批 | 只读操作自动放行。工作区写入与常规研发命令首次确认。其他命令逐次确认。 |
| 工作区自动 | 工作区内写入与常规研发命令自动放行。越界和高危操作仍需确认。 |
| 完整访问 | 可在单个会话内开启，也可在设置中显式设为新会话默认。会话内不再逐次弹审批（含常规 `force_confirm` 类操作），非红线工具与命令直接执行；绝对红线与角色边界仍直接拒绝。 |

标准与工作区模式下，远程脚本管道、动态求值、提权、强制推送、MCP 工具与修改 MCP 服务仍按风险确认；完整访问下已启用的 MCP 工具与其它非红线操作一样直接执行。普通对话中受信任项目的 Maven 验证动作仍逐次确认；编排计划中明确勾选的 Maven 或 npm 项目验证预设只在本次运行内免重复确认。触发护栏时，审批卡片会显示规则来源。并行 Worker 只有在同一会话、实际目录、完整动作、风险、护栏和授权作用域均一致时才合并为一张卡，卡片会列出涉及的 Worker 与实际目录；批量按钮明确写着“同时允许全部（N 项）”，不会把单个“允许本次”悄悄变成批量放行。不同目录、命令或风险继续分别确认，每条 Worker 审批日志保持独立。

新会话的默认 Agent 同样可在「设置 → 权限与偏好」选择。未指定时优先使用已就绪的外部 Agent；没有可用外部 Agent 才回退内置。创建会话时会直接保存最终选中的 Agent，首条消息与重启后继续沿用。

完整判定见 [架构设计 7.1 节](./docs/DESIGN.md#71-三级权限审批模型)。

---

## 校验、基准与发布

### 常用校验

```bash
npm run lint
npm run typecheck
npm --prefix renderer run typecheck
npm test
node --test "renderer/test/*.test.mjs"
npm run verify:reader
npm run verify:smoke
npm run verify:browser-host
```

推送到 `main` 或创建目标为 `main` 的 PR 后，[CI 工作流](./.github/workflows/ci.yml)会在 Windows 与 macOS 上执行静态检查、类型检查、单元测试、构建和冒烟验证。

<details>
<summary>性能与稳定性基准</summary>

```bash
npm run benchmark:history
npm run benchmark:artifacts
npm run benchmark:large
npm run benchmark:writes
npm run benchmark:index
npm run benchmark:search
npm run benchmark:search -- --distinct
npm run benchmark:search -- --shifted
npm run benchmark:structured
npx electron scripts/benchmark-structured.mjs --prepare
npm run benchmark:export
npm run benchmark:preview-memory
npm run benchmark:preview-memory -- --distinct
npm run benchmark:preview-memory -- --last
npm run benchmark:preview-memory -- --distinct --last --revisit
npm run benchmark:desktop -- --app build/release/mac-arm64/CreaOne.app
```

基准覆盖长会话分页、大型工具输出、深层 JSON、工作簿差异导出、持续写入、日志检索、并发预览、托盘低内存与桌面进程分类。每项脚本均使用隔离数据，不会修改日常数据目录。

</details>

### 本地打包

```bash
npm run generate:icons
npm run dist:dir
npm run dist:win
npm run dist:mac
npm run dist:mac:arm64
```

Windows 输出 NSIS 安装包。macOS 仅输出 Apple Silicon 的 `CreaOne-<版本>-mac-arm64.dmg`，要求 macOS 15.0 及以上；后续版本不再提供 Intel Mac 安装包。最低系统版本集中定义在 [`release-compatibility.json`](./release-compatibility.json)，构建与候选校验会阻止配置、架构或二进制最低版本不一致的包。

### 持续集成与发布

[`.github/workflows/ci.yml`](./.github/workflows/ci.yml) 负责日常快速 CI：普通推送与 PR 只做 Lint、TypeScript 和受影响测试，不打包、不签名；涉及数据库、Agent 适配器、进程管理、Electron、更新器、构建配置或依赖时自动扩大专项范围，无法可靠判断影响面时回退全量。平台矩阵只有 Windows x64 与固定 `macos-15`（ARM64）。

正式发布只消费已经冻结并通过验收的候选包，详见[发布操作手册](./docs/RELEASE-PROCESS.md)：

1. 手动运行 `release-candidate.yml`，对冻结的完整 SHA 在 Windows x64 与 macOS ARM64 上完成全量测试、打包、签名清单和真实安装验收。
2. 查看候选报告并完成受保护环境审批；任一门禁失败、哈希不符、旧 SHA、缺资产或验收未执行都会拒绝进入发布。
3. 手动运行 `release.yml` 消费原候选安装包，只生成正式签名清单、核验后发布，不重新安装依赖、编译或打包。标签本身不能绕过候选验收。

---

## 相关文档

- [快速上手](./docs/QUICKSTART.md)
- [`v1.3.20` 更新说明](./docs/NEXT-RELEASE.md)
- [发布操作手册](./docs/RELEASE-PROCESS.md)
- [系统架构与模块说明](./docs/DESIGN.md)
- [分阶段开发路线图](./docs/ROADMAP.md)
- [功能评估与实测记录](./docs/AGENT-REVIEW.md)
- [GitHub Releases](https://github.com/fengcheng01/creaone/releases)
