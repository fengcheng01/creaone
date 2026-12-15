<img src="assets/brand/creaone.svg" width="76" height="76" alt="CreaOne 纸燕" />

# CreaOne

**CreaOne（v1.2.5）** 是一款面向 **Windows + macOS** 双端的本地优先多 Agent 桌面工作台，聚焦**编码实现、问题排查、需求评审与日常办公文档/数据处理**四大复合场景，兼顾本地安全边界与团队一键分发能力。

---

## 核心能力一览

- **以对话为主的工作台**
  - 集成「编码 / 排查 / 评审 / 办公」四大场景，支持浅色与石墨暗色主题。默认显示会话侧栏和对话区，点击右上角的工作面板可查看产物。
  - 左侧支持按空间分组折叠历史会话、按时间视图切换、组内快捷新建以及跨标题、消息和工具日志的全文检索。
  - 在「设置 → 权限与偏好 → 本地存储」查看数据库、历史副本、会话附件和个人空间导出，支持逐项或批量删除、按年龄和空间上限自动清理以及空间时间线。历史副本中个别目录不可读时会跳过该目录，保留其余会话、副本、附件和导出统计并标记不完整，清理操作不会使用残缺统计。删除前会完整校验全部目标；系统删除阶段若某项因权限或占用失败，会继续处理其余项并保留已删数量、字节数和逐项结果，历史显示「部分完成」，失败文件仍留在选择中便于重试。清理结果会先保存，随后刷新空间统计；统计刷新失败时不会把已完成的删除改记为失败，而会提示统计暂不可用。任务结束后可点击「整理数据库」，保留会话、附件和回滚记录。
  - 在「设置 → 场景与行为」设置任务 Token 和耗时预算。主对话、只读子代理、协同任务与编排返工按任务汇总。点击回复或编排卡片上的用量可看明细，外部引擎上报的实际用量计入预算，估算部分仅用于显示，达到额度后在下次调用前确认是否追加。
  - 普通对话或编排运行时按 Enter 可把指令和附件加入会话队列，多 Agent 编排也可排队启动。展开队列即可编辑、调序、暂停或撤回，普通消息与编排任务会按顺序自动衔接。输入纯文本后按 `Alt + Enter` 或点击「引导本轮」可尝试向当前轮补充要求。内置引擎在下一个安全工具节点注入，Codex 在轮次接收后通过 `turn/steer` 实时插入，其他引擎明确降级到下一轮队列。
  - 「任务中心」的「最近任务」按会话展示当前状态、编排阶段、预算占用和异常分类，可跳转到原始审批卡片或编排记录。有后台队列时会显示消息与编排组成及暂停原因，并可直接暂停或继续；展开「队列」可查看具体待发项、调整顺序、编辑内容或逐项撤回，编辑时会自动暂停队列。等待确认或本轮补充未送达时会阻止继续，提示先回原会话处理。打开面板时约每 3 秒同步，关闭面板后桌面版改由运行时事件更新，窗口隐藏时停止拉取并在回到前台后补全。「历史与趋势」可回看近 24 小时、7 天或 30 天内的已结束任务，汇总成功率、中位耗时、模型调用和已上报 Token，并按时间分桶显示趋势。桌面通知默认关闭。
  - 长会话先显示最近 24 轮。翻阅历史时可跳到已加载消息的顶部或「回到最新」，更早的消息按需加载。工作面板保留早期产物。
  - 按 `Cmd/Ctrl + F` 查找提问、本轮补充和答复，可继续加载更早的消息。长回复提供分节目录，长代码可折叠和完整复制。执行时间线按首次出现顺序列出工具和子代理，标出耗时最长的步骤。可只看失败与中断，并为最近一轮拟定恢复指令。
  - 工具参数、输出、文件差异和表格按页读取。普通产物最多同时处理两份，搜索期间也保留首页与当前页优先；超过 16 MiB 的日志或 Diff 自动改用单路，避免两份顺序扫描同时持有大量临时窗口。回看频繁跳转的远页时，每份产物最多保留 16 页的 LRU 缓存，减少重复打开读取游标。支持复制工具全文，搜索、排序和导出全部匹配行。高清附件在消息和草稿中显示缩略图，点击可查看已保存的图片。
  - 代码预览支持选中一段代码后点击「引用到对话」，自动把相对文件路径、起止行号和摘录追加到当前会话草稿，例如 `src/OrderService.java:42–67`。发送后，用户消息和助手回复中的引用可点击，在当前聊天右侧打开原文件、滚动到对应行并高亮；文件缩短、改行或超过前 64 KiB 预览范围时会明确提示。引用是可编辑文本，发送前可以删改；不会创建附件副本或默认重传整份文件，跨 Agent 交接时可在切换卡的「代码引用」页签明确选择历史引用并纳入现有上下文预算检查。
  - 在「会话产物 → 已删除」可按名称、类型或原目录筛选。批量查找新位置后，一对一且无冲突的同源同目标目录匹配会进入「目录映射预览」，可展开核对路径并选择整组，最终仍需确认关联；多候选、重复目标、已有历史或搜索截断时继续逐项处理。
  - 通过 `Cmd/Ctrl + N` 新建对话，`Cmd/Ctrl + K` 搜索会话。空白会话中的示例只预填指令和切换场景，确认后再发送。
  - 主对话区支持 `/` 斜杠命令（选择 Skill、触发 `/compact` 手动压缩等）与输入框快捷切换模型，助手过程说明可折叠查看，最终答复保留完整 Markdown 排版。底部遥测栏按会话累计轮次、步骤与 Token，实时展示当前引擎的生成速度、缓存命中率和上下文占用；切换引擎时保存并恢复各引擎的快照，缺少上报的数据以「≈」标明估算。
- **编码安全闭环**
  - 工作区路径边界严格校验（禁止路径穿越与链接逃逸），高风险写入与命令执行接入 L1 / L2 / L3 三级权限审批闸门，并按会话提供「标准审批 / 工作区自动 / 完整访问」三档权限模式；触发安全护栏时审批卡片标出规则来源，并区分用户拒绝、等待超时与取消。
  - 应用意外退出后，「任务中心 → 待核对」可检查中断写入。已落盘的文件不会重写，仍与写前一致的项目文件可逐项确认补写。发生冲突时保留本地改动。
  - 写前自动生成基于 SHA-256 的轻量化文件快照与 Unified Diff，支持单文件或整轮一键撤销与 `40901` 外部修改冲突提醒；Git 仓库中每轮另建检查点，可按文件或整轮回滚。内置跨平台 UTF-8 Shell（超时清理完整进程树）。
- **纯 Node.js 办公与需求评审引擎**
  - 内置 `exceljs`、`papaparse`、`mammoth`、`docx`、`unpdf`，零 Python 依赖即可读取 Excel / CSV / Word 与分页 PDF。
  - 右侧上下文面板支持交互式表格筛选/排序与 SVG 图表预览、分组需求评审清单勾选与追加，评审进度按会话和清单自动保存，并可一键导出 `.xlsx` / `.docx` 报告（项目目录下同步保存二进制快照）。
- **MCP、插件热安装与团队配置包**
  - 内置 `@modelcontextprotocol/sdk` 标准客户端，支持 `stdio`（凭据参数/输出自动脱敏）、`Streamable HTTP` 与 `SSE` 传输。
  - 支持扫描本机与项目 Skill、`.zip` 插件包热安装/重载/卸载（含 Zip Slip 路径校验与单插件故障隔离），以及团队配置包（JSON / 内网订阅 URL）按 ID 增量合并，绝不覆盖本地已保存的加密 API Key。
- **多模型、Magpie 本地路由与钥匙串加密**
  - 基于 Vercel AI SDK（`ai`）接入 OpenAI / Anthropic / 兼容中转接口，支持模型发现、连通性测试与本地 Magpie 路由同步；凭据通过 Electron `safeStorage` 钥匙串加密落盘。启动时在后台探测 Magpie 网关，未启动或响应较慢时不会阻塞模型、技能、工作空间等配置加载。探测结果缓存 30 秒并合并并发请求，过期时先显示上次结果再后台复检，手动「探测」会强制刷新。若本机未检测到 Magpie 安装、未显式配置地址、网关未在线且没有已保存的 Magpie 供应商，模型选择器和设置页不显示 Magpie 入口；已保存的供应商仍可继续管理。
- **同进程只读 Subagent 与自动换窗摘要**
  - 支持主 Agent 通过 `spawn_subagent` 并行委派独立只读调研/复核任务，联动父会话中止；当上下文达到 `75%` 阈值且满足历史轮次条件时由辅助模型自动压缩换窗。
- **多引擎控制面与跨引擎交接**
  - 内置引擎开箱可用，另可接入 Claude Code、Codex，以及经 ACP 协议接入的 DeepSeek Harness、OpenCode、MiMo Code、Antigravity、Qoder、ZCode、Gemini CLI 与自定义本地 Agent。
  - 「设置 → Agent 引擎」列出各 Agent 的本机 CLI 版本。最近一次探测结果与模型列表会保存在本地，10 分钟内重新打开应用直接复用，不重复拉起外部进程；缓存过期或引擎配置、可执行文件变化时先返回上次结果，再在后台复检并更新，启动阶段也不等待它完成。点击「检查 Agent 更新」后，可按安装渠道一键升级受支持的引擎，并自动复查版本。ZCode CLI 由原安装渠道更新，ACP 桥接可独立安装。会话内可逐轮切换引擎与模型。
  - 切换引擎时按原引擎绑定直接续接、只交接增量或进行完整交接，保留首轮需求、近期对话、执行摘要与当前 Git 变更；交接文本按目标模型上下文窗口预留系统提示、本轮指令和输出空间，模型可用 `read_session_history` 按序号回查被省略的历史。
  - 交接绑定和同步游标只在目标引擎确认收到消息后推进。发送前断线会继续补发，送达后失败不会重复发送。增量预算不足或同一引擎换到明确装不下旧上下文的小窗口模型时，自动改用新会话发送精简交接；新旧会话都放不下时拒绝发送并保留原状态。
  - 引擎选择器按当前会话显示「已有原会话 · 可续接」「首次交给此引擎 · 精简历史交接」和「全新起步」。切换分隔卡可展开交接卡，按来源轮次选择同名旧附件、历史摘录或代码引用，明确确认后才随下一条消息交给目标引擎。代码引用只从真实历史消息中提取，确认后只交接该段摘录并继续受目标模型上下文预算约束，不读取或重传整份文件。旧附件默认不重传，本机路径也不会进入交接内容。
  - 发送前停止或断开且目标引擎未确认送达时，结束事件和底部状态栏沿用上次已提交的用量，不把未送达尝试的上下文写入会话统计或下一次模型窗口判断。
- **Orchestrator Studio 编排指挥台**
  - 标题栏可在「对话」与「编排」之间切换。设计态提供编排画布，可为规划、前端、后端、审测四个角色分别指定引擎与模型，并基于内置模板派生自定义编排图。
  - 「执行规则与试运行」可让前端、后端独立实现或指定先后依赖，按问题归属选择返工或停止，并可添加最多 3 个内置模板或自定义只读专项审查。专项按保存顺序在综合审测前执行，问题合并到同一轮判定。运行抽屉展示执行依据与历次执行，导出的 Markdown 也包含执行依据。
  - 运行抽屉的「对照」页签可切换试运行假设，并排比较预测路径与实际执行，解释返工责任、问题来源、自动重试和手动重跑。面板同时按专项审查节点汇总执行次数、轮次、耗时与最近结论，导出的 Markdown 包含运行诊断和专项汇总。
  - 展开「对照 → 近期趋势」，可比较本会话同一编排图、同一模式且冻结执行规则一致的最近 10 次已结束运行。规则修改前后按指纹分组，布局调整不拆分组；界面会注明其他规则版本的运行次数，并可显式选择另一规则版本，对比交付、返工、耗时中位数与冻结配置差异。点击记录可查看该次执行路径。
  - 运行时意外退出后，中断横幅与「对照」页会列出已保存规划、已落盘文件、检查点、已完成和待补阶段。恢复前核对实现文件与审测时的工作区摘要，仍一致时才复用阶段和审测结论，有改动或无法确认会重跑实现或只读审测；待确认规划重新审批，工具权限照常检查。
  - 每次恢复的动作、复用或重跑的阶段以及原因会保存为「恢复记录」，可在运行抽屉「对照」页回看，并随 Markdown 导出。若审测后修改了工作区，恢复会保留这些改动并重新审测，通过后才交付。
  - 只读审测执行期间若检测到工作区文件发生变化，本轮结论会作废并保留当前文件，最多自动重新只读审测一次；重审期间仍持续变化时会暂停交付，提示完成编辑后从同一轮重新检查。
  - 运行态按规划、实现、只读审测推进，支持计划审批、多轮审测与重大问题自动中止，并提供泳道轨迹、实时输出、Diff 与检查点回滚抽屉。
  - 会话正在执行普通轮次、已有活跃编排或仍有待发项时，从对话或指挥台发起的新编排会加入同一会话队列。队列条显示编排模式、需求摘要和附件数量，支持编辑、调序、暂停、继续与撤回；空闲时加入会立即启动，编排完成后自动推进下一条。
  - 主会话的模型也可通过编排工具直接派发后台任务、等待结果、读取输出或中止任务。
- **Git Worktree 隔离**
  - Git 项目中的并行写入任务各自在独立 Worktree 中执行，合入前不影响主工作区；完成后由用户在 Diff 面板采纳，合入时建立检查点。只读任务与非 Git 目录不创建 Worktree。
- **多模态附件**
  - 输入框可拖入或粘贴截图与文件，单条消息最多 12 个附件，单个不超过 20 MB。PNG / JPEG / WebP / GIF 作为图片输入；UTF-8 文本文件内联进提示词；Word、Excel、PDF 作为文档附件交给办公读取工具解析。
  - 当前模型不支持图片输入时自动降级为附件清单，并提示切换模型。
  - 发送前先完成附件校验、上下文窗口与交接预检，只有预检通过后才为外部引擎生成临时副本。预算不足或预检拒绝时不会在临时目录留下本次附件，原草稿和已有会话附件保持不变；需要提前复制时也只回收本次新建且确认未被接收的副本。
- **Electron 内置双会话工作浏览器与人工接管**
  - 基于 `session.fromPartition()` 实现「持久化工作区（`persist:creaone-work`，开启 `enableCookieEncryption` 保留登录态并支持一键清除）」与「隔离临时区（关闭即销毁，不读工作区 Cookie）」。
  - 通过 CDP 暴露受控语义动作（禁止任意脚本注入），校验一次性 `observationId`（过期返回 `stale_observation`）；遇到登录、2FA 或验证码时触发人工接管置顶窗口，完成操作后一键交还给 Agent。
- **桌面常驻**
  - 关闭窗口即隐藏到托盘，本地 Runtime 继续运行；单实例锁避免多个进程抢占数据库。全局唤起快捷键默认 `Alt+Space`，可在「设置 → 权限与偏好」修改或关闭，新快捷键无效或被占用时保留原设置。
  - 「设置 → 权限与偏好 → 托盘低内存模式」可选在隐藏 1、5、15 或 30 分钟后释放工作台渲染进程。释放前先保存输入草稿、当前会话和聊天位置；后台 Agent、消息队列与待审批任务继续运行，重新打开时按原会话恢复。后台待确认提醒由主进程按运行时事件去重发送，窗口可见或重新唤出时不补发旧提醒。默认关闭。
  - 「设置 → 权限与偏好 → 进程内存诊断」可按需读取一次主进程、界面、GPU、Utility 与 Codex、Qoder、Java 等外部子进程的当前占用，并复制不含本机路径、提示词或密钥的诊断文本。全部合计是各进程工作集直接相加，未扣除共享内存。不会常驻轮询，也不会自动终止 Agent 进程。
- **Win / Mac 双端打包与轻量更新检查**
  - 基于 `electron-builder` 输出 Windows `.exe`（NSIS）及 Apple 芯片和 Intel 芯片各自的 macOS `.dmg`。支持启动时自动检查或手动检查 GitHub Releases / 团队内网静态 `latest.json` 清单，并在左下角提示更新。

---

## 技术栈与目录结构

- **前端渲染层**：React 19 + TypeScript + Vite（`renderer/`）
- **桌面宿主与运行时**：Electron + Node.js（ESM）+ 原生 `http` / SSE + `node:sqlite`（WAL + FTS5）+ Vercel AI SDK

```text
creaone/
├── electron/               # Electron 主进程、preload 桥接、钥匙串、全局快捷键、双会话工作浏览器宿主与 CDP 封装
├── src/
│   ├── platform/           # 数据目录定位、路径边界校验、跨平台子进程清理
│   ├── runtime/            # 本地 HTTP/SSE Runtime、AgentLoop、权限闸门、编排器与流水线、Subagent、浏览器管理与更新检查
│   │   └── harnesses/      # 多引擎适配（Claude Code / Codex / ACP）、会话路由与跨引擎交接
│   ├── shared/             # 前后端共享契约类型、Zod Schema 与结构化错误定义
│   ├── storage/            # SQLite 建表迁移（WAL/FTS5）、写入快照、Git 检查点与 Worktree 管理
│   └── tools/              # 文件工具、Shell 工具、纯 Node 办公读写导出、MCP 管理、插件加载、项目验证动作与浏览器工具
├── renderer/               # 独立 Vite + React 桌面前端工程、编排指挥台与前端单元测试（renderer/test/）
├── assets/builtin/plugins/ # 内置插件打包目录占位与出厂扩展资源
├── build/                  # 应用双端打包图标资源（icon.png / icon.ico）
├── scripts/                # 图标生成、发布清单（latest.json）、冒烟验证、实窗浏览器与打包资源校验脚本
├── test/                   # 后端单元测试与本地假模型/内存浏览器桩集成测试
├── docs/                   # 架构设计（DESIGN.md）、路线图（ROADMAP.md）与同事快速上手指南（QUICKSTART.md）
├── .github/workflows/      # GitHub Actions 双端自动构建与 Release 工作流（release.yml）
├── electron-builder.yml    # Windows NSIS / macOS DMG 打包与 Electron Fuses 配置
└── package.json            # 工程构建、测试、校验与打包脚本入口
```

---

## 本地运行与构建

开发环境需要 **Node.js `^24.14.0`**。已打包应用自带 SQLite 读取扩展。从源码构建时还需要以下工具。

- macOS 安装 Xcode Command Line Tools，构建脚本使用 `xcrun clang` 编译 arm64 和 x86_64 通用扩展。
- Windows x64 安装 LLVM Clang、Visual Studio C++ 构建工具及 Windows SDK，确保 `clang.exe` 在 PATH 中。首次构建从 sqlite.org 获取 SQLite 3.51.2 归档，校验 SHA-256 后仅提取两个头文件。离线构建可预先将相同归档放在 `node_modules/.cache/creaone/sqlite-amalgamation-3510200.zip`。

1. 安装根目录与前端依赖：

```bash
npm ci
npm ci --prefix renderer
```

2. 构建主进程与前端静态产物并启动桌面工作台：

```bash
npm run build
npm start
```

内置和外部引擎的后台 Worker 共用编排器的超时配置。启动应用前可设置 `CREAONE_WORKER_TIMEOUT_MS`（总时限，默认 45 分钟）和 `CREAONE_WORKER_IDLE_TIMEOUT_MS`（空闲时限，默认 10 分钟）。两个变量均接受以毫秒为单位的正整数。Worker 等待人工审批期间不计时，且审批不设等待上限。

`CREAONE_APPROVAL_TIMEOUT_MS` 控制普通对话的审批等待上限，默认 120 秒，设为 `0` 表示一直等到用户处理。

其余环境变量同样在启动应用前设置，多个目录用路径分隔符分隔（Windows 为 `;`，macOS 为 `:`，技能目录也接受 `;`）：

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `CREAONE_HOME` | `~/.creaone` | 运行期数据目录，存放 SQLite 数据库、插件、技能、附件、文件快照、导出文件与隔离工作树。 |
| `CREAONE_SKILL_DIRS` | 用户目录下的 `.creaone/skills`、`.agents/skills`、`.gemini/antigravity/builtin/skills`、`.gemini/config/skills`、`.claude/skills`、`.codex/skills`，以及各工作空间下的 `.creaone/skills`、`.agents/skills` | 技能扫描目录。设置后只扫描这些目录，不再扫描工作空间内的项目级技能；设为空字符串即关闭扫描。 |
| `CREAONE_PLUGIN_DIRS` | `<数据目录>/plugins` | 追加的本地插件目录。内置插件与 `<数据目录>/team-extensions` 始终加载，经安装接口装入默认目录的插件也会继续读取。 |
| `CREAONE_UPDATE_FEED_URL` | 内置的发布清单地址 | 检查更新时请求的 `latest.json` 地址。界面不展示更新源，团队使用内网镜像时由管理员在启动应用前设置此变量。 |
| `CREAONE_MAGPIE_URL` | `http://127.0.0.1:3425` | Magpie 模型网关地址，用于探测网关状态与发现模型。须为不含凭证的 HTTP 或 HTTPS 地址，末尾的 `/v1` 可省略。 |
| `CREAONE_ISLAND_BRIDGE_PATH` | Windows 为 `%APPDATA%\com.epoint.SplitMergeTool\island\external-agents.json`，其余平台不启用 | Island 状态桥接文件，运行时把会话、任务与待审批状态写入该文件，供外部悬浮面板读取。 |
| `CREAONE_DEVTOOLS` | 未设置 | 设为 `1` 时，打包版保留 Electron 开发者工具：工作台加载完成后自动打开，之后可用 `Ctrl+Shift+I`（macOS 为 `Cmd+Option+I`）开关。仅用于排查界面问题，日常使用不要设置；`npm start` 的开发模式下始终可用。 |

---

## 权限模式与审批

每个会话有一档权限模式，在输入框左下角切换；「设置 → 权限与偏好」可设定新会话的默认值。

| 模式 | 行为 |
| :--- | :--- |
| 标准审批（默认） | 只读操作自动放行；工作区内写入与单条常规研发命令首次弹窗，可选「本会话放行」；其余命令每次确认 |
| 工作区自动 | 工作区内的写入与常规研发命令自动放行；越界与高危操作仍弹窗 |
| 完整访问 | 仅限单个会话确认开启，不能设为默认值；自动放行未触发安全护栏的操作 |

无论哪一档模式，绝对红线都直接拒绝，强制确认项都逐次弹窗且不能「本会话放行」，例如远程脚本管道、动态求值、提权、`git push --force`、新增或修改 MCP 服务，以及受信任项目的 Maven 验证动作。触发安全护栏时，审批卡片会标出规则来源。

各操作在三档模式下的完整判定见 [架构设计 7.1 节](./docs/DESIGN.md#71-三级权限审批模型)。

---

## 校验与测试命令

```bash
# ESLint 静态检查
npm run lint

# 后端与前端 TypeScript 类型检查
npm run typecheck
npm --prefix renderer run typecheck

# 后端单测与前端纯函数单测
npm test
node --test "renderer/test/*.test.mjs"

# 隔离数据目录下的全链路冒烟测试
npm run verify:smoke

# 构建后验证实际的 SQLite 读取路径、跨块字符和日志匹配
npm run verify:reader

# Electron 实窗双会话工作浏览器、CDP 截图与人工接管验证
npm run verify:browser-host

# Electron 长会话压测和翻页验证，使用独立临时目录
npm run benchmark:history

# Electron 大型工具输出、文件差异和表格压测，校验首屏响应体与末页内容
npm run benchmark:artifacts

# Electron 单份大产物分块读取和 24 张 4K 附件的渲染进程工作集采样
npm run benchmark:large

# Electron 主进程连续写入大型工具输出和表格，记录耗时、定时器间隔及数据库大小
npm run benchmark:writes

# Electron 运行时后台回填 600 条历史日志，分别测量空闲、交互和路径各异的日志场景
npm run benchmark:index

# Electron 历史日志全文检索与两份超大产物并发首屏，核对索引持久化和预览末页
npm run benchmark:search

# 让每个会话使用不同的构建路径，单独测量无法复用相同日志片段时的检索耗时
npm run benchmark:search -- --distinct

# 同时改变路径与命中位置
npm run benchmark:search -- --shifted

# 测量嵌套 JSON、千行大表、额外 24 层 JSON 的首次分页和内存峰值，验证中间页、末尾片段、连续回翻 128 页和跨窗口跳页
npm run benchmark:structured

# 单独记录工作线程预热耗时和预热完成后首次请求的等待时间
npx electron scripts/benchmark-structured.mjs --prepare

# 从表格预览接口按倒序导出千行宽表，采样内存并读回 Excel 校验
npm run benchmark:export

# Electron 四份百万行产物同时预览，采样主进程常驻内存并核对末页
npm run benchmark:preview-memory

# 同样的四份产物，每行加入唯一序号，排除重复页对压缩耗时的影响
npm run benchmark:preview-memory -- --distinct

# 四份非重复产物在无缓存时直接读取末页，校验末尾片段、最终页数和回翻后的缓存写入量
npm run benchmark:preview-memory -- --last

# 重复回看远页：先测第一遍冷读，再统计同样热页的连续回看
npm run benchmark:preview-memory -- --distinct --last --revisit

# 打包版桌面基线：空闲、托盘 5 分钟、打开大预览峰值、退出后 60 秒；
# 分开记录主进程、渲染、GPU 与外部 Codex/Qoder 等 CLI
npm run benchmark:desktop -- --app build/release/mac-arm64/CreaOne.app
```

推送到 `main` 或提交以 `main` 为目标的 PR 后，[CI 工作流](./.github/workflows/ci.yml)会在 Windows 和 macOS 上运行 ESLint、类型检查、前后端单测、构建和冒烟测试。Windows CI 还会验证 Electron 并发读取末页、深层 JSON 末尾预览、连续回翻和浏览器实窗。

---

## 打包与 GitHub Actions 发布

### 本地打包

```bash
# 从 assets/brand/creaone.svg 生成 PNG、ICO 和托盘图标，再构建 unpacked 目录用于本地校验
npm run generate:icons
npm run dist:dir

# 按目标平台分别打包
npm run dist:win   # 输出 Windows NSIS 安装包：CreaOne-<version>-win-x64.exe
npm run dist:mac   # 同时构建 Apple 芯片和 Intel 芯片的两个 DMG
npm run dist:mac:arm64   # 仅构建 Apple 芯片 DMG
npm run dist:mac:x64     # 仅构建 Intel 芯片 DMG
```

Apple 芯片 Mac 下载 `CreaOne-<版本>-mac-arm64.dmg`，Intel 芯片 Mac 下载 `CreaOne-<版本>-mac-x64.dmg`。

### GitHub Actions 自动发布

仓库工作流 [`.github/workflows/release.yml`](./.github/workflows/release.yml) 支持两种触发方式：

- **手动触发（`workflow_dispatch`）**：在 `windows-latest` 与 `macos-latest` 并行运行前后端检查、打包并上传 `.exe` 与 `.dmg` 构建产物（Artifacts）。
- **标签发布（推送 `v*` 标签，例如 `v1.0.0`）** 要求标签版本与 `package.json` 的 `version` 一致。双端构建完成后，`scripts/release-manifest.mjs` 生成含下载 URL 与 SHA-256 校验值的 `latest.json`。工作流自动创建 GitHub Release 并上传 Windows EXE、两个 macOS DMG 和更新清单。

---

## 相关文档

- 同事安装与使用指引：[快速上手指南（docs/QUICKSTART.md）](./docs/QUICKSTART.md)
- 系统架构与模块说明：[架构设计（docs/DESIGN.md）](./docs/DESIGN.md)
- 分阶段里程碑规划：[开发路线图（docs/ROADMAP.md）](./docs/ROADMAP.md)
