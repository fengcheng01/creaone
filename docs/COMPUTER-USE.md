# 电脑操作（Computer Use）

内置的桌面操作能力：在普通 Agent 对话里按需提供 `desktop_*` 工具，由内置 Agent 与全部外部 Agent 共用同一个 `DesktopControlManager`、能力契约、权限门禁和遥测反馈。语义优先（增量观察、结构化直读、受控翻页、状态断言与微批执行），默认关闭，未启用时不启动 helper、不采集画面、不增加模型请求。

## 结构

| 层 | 位置 | 职责 |
| --- | --- | --- |
| 纯契约 | `common/computer-use.ts` | 协议版本、限制（`batchSteps = 8`）、角色、能力、错误码、`stagePolicy`、视觉状态与执行轨迹类型、v1 -> v2 平滑迁移 |
| 视觉规格 | `common/model-specs.ts` | 解析 `/models` 视觉模态字段与官方规格，按「运行时实测 > `/models` 声明 > 官方规格 > 型号族 > `unknown`」自动判断视觉能力 |
| 共享契约 | `src/shared/contract.ts` | `desktop_*` 入参 schema、`DesktopHostBridge`、设置视图、`visionStatus`、`execution.computerUse` 轨迹与流事件 |
| 集成层 | `src/integrations/computer-use/` | Manager（统一自适应调度、任务级授权、租约、回执、防盲点门禁、缺权限单次提醒、停机屏障）、观察、直读、帧句柄、视觉定位、原生驱动、helper 清单核验 |
| 工具层 | `src/tools/desktop-tools.ts` | 内置 Agent 与外部 Agent 共用的工具定义、统一引导文案与 `buildDesktopExecutionTrace` 纯函数 |
| 入口 | `src/runtime/agent-loop.ts`、`src/runtime/session-host-tools.ts`、`src/runtime/orchestrator-mcp.ts` | 内置 Agent 与外部 Agent 统一调用同一 Manager 并输出一致的 `execution.computerUse` 遥测 |
| 路由 | `src/runtime/routes/computer-use-routes.ts` | 设置、停止、清除授权、自检、权限刷新、人工接管交还、会话状态 |
| 宿主桥 | `electron/desktop-host.ts` | 核验清单后按需启动 helper；核验失败不影响应用启动 |
| 前端界面 | `renderer/src/utils/computerUse.ts`、`renderer/src/components/settings/ComputerUseCard.tsx`、`renderer/src/components/chat/TurnActivity.tsx` | 移除用户可见 M1/M2/M3 档位，提供高级折叠视觉设置、macOS 按用途权限引导、对话精简状态与展开能力明细 |
| 原生 helper | `native/desktop-helper/` | macOS（Swift / AX）、Windows（Rust / UI Automation），stdio 按行 JSON-RPC（本次优化未修改原生驱动源码） |

线协议版本 `COMPUTER_USE_PROTOCOL_VERSION = 1`，helper 版本 `COMPUTER_USE_HELPER_VERSION = 0.1.0`，二者都写入安装包内的 `manifest.json`，宿主启动 helper 前核验版本、协议、平台、架构与可执行文件的 SHA256。

## 统一能力调度与平滑迁移

设置项保存在 `computer_use_config_v1`（默认关闭，`configVersion: 2`，`stagePolicy: 'adaptive'`）。

- **移除用户可见档位**：设置页与普通对话不再暴露 M1/M2/M3 选择项。普通语义任务默认启用增量观察（`delta`）、结构化直读、受控翻页（`allowPaginate`）、动作/等待后附带最新观察（`observeAfter` 默认开启）及低风险微批执行（上限 8 步）。
- **内部兼容回退**：原有 `stage`（`m1` / `m2` / `m3`）与 `stagePolicy: 'legacy'` 仅作为内部兼容、诊断与回退机制保留；显式传入 `stage: 'm1' | 'm2'` 且未指定 `stagePolicy` 时自动切入 `legacy` 策略，兼容既有外部 Agent 会话与基线对照脚本。
- **v1 -> v2 平滑迁移**：`migrateComputerUseConfig` 在读取旧配置时保留原有的 `enabled` 开启/关闭状态与明确的用户限制；若旧配置为 `m1` 或 `m2`，残留的图像外发开关强制收紧为 `false`；即使旧配置为 `m3`，若未指定明确的 `visionModel` 覆盖目标，悬空的 `visionServiceAllowed` 也会收紧为 `false`，绝不因升级自动开启截图外发、静默放行自动匹配的辅助模型或扩大既有授权。
- **能力选择顺序**：优先语义控件；仅在语义能力不足、系统权限与任务授权均满足时，才按需使用视觉辅助或真实键鼠。

## 任务授权体验与安全边界

- **完整访问模式首次授权卡片**：用可读中文分点展示四项要素——目标应用、任务目的、预期操作范围及必要的数据去向。用户批准后，在既定窗口与任务范围内，读取、填写、导航、受控翻页、可逆操作等复用已有授权；不因工具切换、重传同窗口 `targetRef` 或重复观察再次询问。
- **集中补授与标准审批约束**：授权不足时集中说明新增范围，避免对同类操作反复弹窗；标准审批模式保持原有逐项/逐页强约束。
- **独立限制不变**：新增应用、超出已批准的任务范围、截图发往新的服务、高后果操作（如含「提交」「删除」「发送」等语义的动作）及敏感控件（如密码框）仍严格遵守独立强确认或拦截限制，绝不为了减少弹窗放宽安全校验。
- **防盲点坐标硬门禁**：禁止因语义操作失败或结果不确定就直接盲点坐标；语义能力充足或命中可用语义控件时拒绝 `click_point`。
- **租约、停机与接管**：桌面同一时刻只有一个租约；停机必须得到 helper 的 `session/stop` 确认（`released: true, inFlight: 0`），否则进入隔离直到用户确认；回执 `unknown` 的动作不自动重放，须先重新观察核实；完整保留撤销授权、停止屏障、人工接管与异常隔离机制。
- **最小权限与零采集**：helper 仅获得最小环境变量，不含模型凭据或运行时令牌；白名单外方法一律拒绝；密码框的值在源头不回传；普通语义任务零截图采集，画面仅进入紧随其后且获准的模型请求，不落入工具事件或会话历史。

## 视觉配置自动化与 macOS 权限引导

- **视觉能力自动判断**：按「高级设置视觉覆盖 > 当前会话模型 > 已配置全局辅助模型」的优先级自动判断视觉是否可用；未配置支持图片的模型时给出明确中文说明。普通设置区不要求用户先选视觉模型即可使用语义操作；模型显示统一为「模型名 · 厂商名」。
- **高级视觉权限与模型覆盖折叠区**：保留视觉模型覆盖下拉与三项带完整名称、用途及风险说明的独立开关行（`会话模型读取截图`、`外部 Agent 接收截图`、`视觉定位模型服务接收截图`）。更换或清空覆盖模型时自动重置 `visionServiceAllowed` 为 `false`。
- **严格目的地授权边界（禁止静默外发截图）**：`visionServiceAllowed` 仅对用户手动指定的覆盖模型且服务、模型、共享连接完全一致时生效；自动匹配的辅助模型（`source: 'utility'`）或其他新服务绝不继承旧授权，每次发送给新目的地前弹出独立强确认（`allowSession: false`）。会话模型本轮临时确认同样绑定精确 `providerId:modelId`，切换模型后须重新确认。用户拒绝后零采集，仍可继续不依赖视觉的语义工作。对外部 Agent 既有 MCP 会话，若 `externalImageProjection` 关闭但已配置其他视觉去向或定位能力，仅返回句柄（`projection: 'none'`），不打断会话且绝不静默传图。
- **macOS 权限探测、签名提示与状态语义**：完整保留 2.0.7（`2d406de`）的 macOS 真实权限探测（`probeStatus` / `probeError` / `restartTarget`）、焦点/可见返回空闲安全重启 helper（活跃租约严格禁止重启）与 `signing`（ad-hoc 覆盖升级提示）机制。辅助功能用于语义观察与操作，屏幕录制仅在需要视觉/截图时申请，输入监控仅在真实键鼠（`drive`）需要时提示。设置卡片顶部状态严格区分「已就绪（绿色）」「使用中（绿色）」「待授权（琥珀色，含辅助功能未授权与需重启生效）」「已启用（未检测/检测中）」「检测失败（红色）」。

## 执行效率与可观测性

- **复用观察减少往返**：自适应模式下 `desktop_act`（未显式传 `observeAfter: false` 时）与命中的 `desktop_wait` 默认附带最新观察（若 `waitFor` 已取得新观察则直接复用，不重复采集两份），避免「观察 -> 操作 -> 再观察」冗余往返；微批上限由 4 步提升至 8 步，支持一轮内批量填写表单。
- **收敛失败与单次提醒**：缺系统权限在同一轮次内只提醒一次并立即收敛等待用户决定，恢复权限并刷新后清除提醒标记；重复无进展失败被限制并附上可读原因与恢复建议。
- **精简状态与展开明细**：普通对话收起态仅显示「正在读取窗口」「正在操作应用」「等待权限」「等待人工接管」「已完成」等精简状态；展开后可查看实际使用的能力标签（语义/视觉/键鼠）以及工具次数、耗时、失败次数、截图次数与单步恢复建议。
- **统一遥测**：内置 Agent（`agent-loop.ts`）与外部 Agent（`session-host-tools.ts`、`session-router.ts`、`telemetry.ts`）统一写入 `execution.computerUse` 轨迹与 `lastTurnTelemetry` 统计（`desktopActions`、`desktopScreenshots`、`approvals`、`handoffMs`）。

## 直读完整性的依据

`desktop_read` 的 `completeness` 只在三个依据同时成立时才是 `complete`：helper 明确给出总量、确认到达末尾、合并后的行数与总量一致。

- `partial`：已知还有没读到的行，`truncatedReason` 说明原因（分页、行数或字节预算，重复页，表头或数据版本变化，无法受控翻页 `pagination_unavailable` 等）。当目标控件在 `window/scroll` 时返回 RPC 4004（`scroll_unavailable`，例如部分 WinForms `DataGridView` 的 Custom 行缺少 `IUIAutomationScrollItemPattern`），`manager.ts` 会保留已读页并如实标为 `partial` + `pagination_unavailable`，不再丢弃首屏数据。
- `unknown`：总量或末尾没有依据。辅助功能与 UI Automation 都只暴露当前可访问的条目：可访问条目数不是数据总量，页内位置也不是行号；虚拟化的列表、折叠的分组都可能不在结果里。
- 行没有应用声明的标识或绝对行号时，跨页只去掉与上一页首尾完全重叠的可见窗口，并标记 `ambiguousIdentity`。这种合并是推断，跨页后一律 `unknown` + `ambiguous_identity`；显示值相同的合法记录不会按值合并。
- 各平台的依据来源：macOS 的表格、列表、树以及由子文本收集的正文一律不声明总量与末尾，`index` 为空；Windows 表格采信 `GridPattern.RowCount`，列表采信 `ScrollPattern`（不能滚动即全部可见，在中间即后面还有），树不声明总量。
- `text` 模式的 `query` 每批最多 20 个匹配，`nextMatchOffset` 非空时作为 `matchOffset` 继续取下一批；匹配偏移按原文字符计算。

## 验证

```bash
# 单元、驱动、Manager、宿主桥、运行时闭环、视觉与打包离线测试
node --test test/computer-use-*.test.mjs
node --test test/agent-loop-telemetry.test.mjs test/telemetry.test.mjs test/runtime.test.mjs
npm --prefix renderer test
npm run typecheck && npm run lint

# Windows / macOS 易用性与效率优化端到端验收脚本
node scripts/verify-computer-use-adaptive.mjs --mode contract --desktop real
node scripts/verify-computer-use-adaptive.mjs --mode live --desktop real --no-compare --timeout 60000
node scripts/verify-computer-use-adaptive.mjs --mode live --desktop real --skip-probe --agents claude-code,codex,deepseek-harness --timeout 120000

# 现有平台资产与实机语义脚本
npm run verify:computer-use-assets                # 核验构建产物内的 helper（真实进程握手）
npm run verify:computer-use-mac                   # macOS 实机语义闭环（需辅助功能与屏幕录制权限）
```

CI 映射见 `scripts/ci-plan.mjs`：电脑操作各层源码变更会运行专项测试，并按保守口径触发现有全部稳定性目标。本次优化未修改 `native/desktop-helper/` 与任何发版、打包、签名或工作流文件，不额外触发全量打包或发版。

### 当前验证状态（2026-12-27，基于 2.0.7 `2d406de`）

> 审查修复说明：已将分支 `feat/computer-use-adaptive-experience` 同步到最新 `main`（`2d406de` / 2.0.7），完整保留新版 macOS 权限探测、签名诊断与设置布局修复，并修复视觉授权边界（覆盖授权不扩展到辅助模型或其他服务）、恢复带名称与用途说明的高级视觉开关及「模型名 · 厂商名」顺序、修正权限未授权时状态徽标为「待授权 / 已启用 / 已就绪 / 检测失败」。
> 验收口径说明：下列结果主要为自动化专项测试、静态检查与脚本级 Windows 验证，**不等同于签名安装版 Windows/macOS 及完整双端真实外部 Agent 实机验收**；合入 `main` 并通过正常 CI 后需再执行安装版实机验收。

#### 1. 离线回归与静态检查

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| Computer Use 全套专项 | `node --test test/computer-use-*.test.mjs` | **115 passed, 0 failed, 1 skipped**（含 `manager` 54 passed，覆盖 v1->v2 迁移、统一自适应调度、缺权限单次提醒、防盲点门禁、拒绝视觉目的地、RPC 4004 翻页回退） |
| 遥测与运行时 | `node --test test/agent-loop-telemetry.test.mjs test/telemetry.test.mjs test/runtime.test.mjs` | **18 passed, 0 failed** |
| 前端单元测试 | `npm --prefix renderer test` | **601 passed, 0 failed**（含 `computer-use-ui.test.mjs`） |
| TypeScript 与 ESLint | `npm run typecheck && npm run lint` | **0 错误**（覆盖新增 `scripts/verify-computer-use-adaptive.mjs`） |

#### 2. Windows x64 实机 8 大验收场景（真实 CreaOne 运行时 + 真实隔离 WinForms 窗口）

> 环境说明：本机 Windows x64 未安装 Visual Studio MSVC，原生 helper 使用默认 Rust host target（`x86_64-pc-windows-gnu`）执行 `cargo build --release --locked` 生成本地实机验证可执行文件 `native/desktop-helper/windows/target/release/creaone-desktop-helper.exe`，仅用于本地实机功能与交互验收，不替代 CI MSVC 候选包构建与签名门禁。

| 场景 | 结果 | 实测详情 |
| --- | --- | --- |
| 1. 表单填写（6 字段 + 保存） | 通过 | 改造后 `adaptive` 确认 1 次、截图 0 次、工具 4 次（旧 M1: 16 次）、模型往返 5 次（旧 M1: 17 次）、正确率 100% |
| 2. 跨页表格读取（真实 DataGridView） | 通过 | 读取 15 行 / 1 页，`completeness=partial(pagination_unavailable)`（WinForms Custom 行缺 `ScrollItemPattern` 返回 4004，已修复为保留首屏行不丢弃），确认 1 次、截图 0 次 |
| 3. 语义不可识别控件（`DesktopCanvasTest`） | 通过 | 独立无标题栏按钮自绘窗体真实返回 `semanticCoverage=limited`，元素数 2 |
| 4. 缺权限单次提醒 | 通过 | `observe` 调用 1 次即收敛停止（注：Windows 无 TCC 拒权开关，采用模拟缺权限驱动验证单次提醒与收敛） |
| 5. 拒绝视觉后继续 | 通过 | 弹窗 2 次（首授 + 视觉目的地强确认），拒绝后截图 `ok=false`、采集次数 0，会话继续并正常完成 |
| 6. 用户接管与交还 | 通过 | 已挂起并完成交还 |
| 7. 停止并释放租约 | 通过 | `stopped=true`，`binding=null` |
| 8. 授权撤销 | 通过 | 撤销后 `binding=null` |

#### 3. 改造前后同任务端到端对照（表单 6 字段填写 + 保存，真实 Windows `DesktopAdaptiveTest`）

**A. 内置运行时全链路对照（真实 HTTP + SSE + FakeModel + 真实 Windows 窗口）**

> 说明：本机环境未配置 `CREAONE_NL_MODEL_BASE_URL` / `CREAONE_NL_MODEL_API_KEY` / `CREAONE_NL_MODEL_ID`，内置 Agent 真实外部 LLM 对话耗时未执行；下表记录的是真实 CreaOne HTTP+SSE 运行时闭环操控真实 Windows 窗口的端到端数据（不包含真实云端 LLM 推理耗时）。

| 模式 | `totalElapsedMs` | 模型往返 | 工具调用 | 错误重试 | 用户确认 | 截图次数 | 任务正确 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| 改造前 `legacy m1` | 5542 ms | 17 | 16 | 0 | 1 | 0 | 是 |
| 改造后 `adaptive` | **3453 ms**（-37.7%） | **5**（-70.6%） | **4**（-75.0%） | 0 | 1 | 0 | 是 |

**B. 实际安装的外部 Agent 探测矩阵（真实 Windows `DesktopAdaptiveTest`，只读探测）**

本机检测到 9 个支持 MCP 注入的可用外部 Agent，其中 8 个已认证（`mimo-code` 凭据未验证未纳入默认探测）；实机探测结果如下：**6/8 调通** `desktop_*` 与 `execution.computerUse` 遥测：

| 外部 Agent | 版本 | 探测结果 | `totalElapsedMs` | 工具（`desktop_*/trace`） | 审批 | 截图 | 备注 |
| --- | --- | :---: | ---: | :---: | ---: | ---: | --- |
| `claude-code` | 2.1.351 | 通过 | 14305 ms | 0 / 2 | 1 | 0 | 通过（MCP 别名见 trace） |
| `codex` | 0.178.0 | 通过 | 17334 ms | 0 / 2 | 1 | 0 | 通过（MCP 别名见 trace） |
| `pi` | 1.10.0 | 通过 | 20471 ms | 2 / 2 | 1 | 0 | 通过 |
| `deepseek-harness` | 0.2.2-rc.5 | 通过 | 12538 ms | 0 / 2 | 1 | 0 | 通过（MCP 别名见 trace） |
| `opencode` | 1.19.6 | 通过 | 23103 ms | 0 / 2 | 1 | 0 | 通过（MCP 别名见 trace） |
| `zcode` | 0.18.4 | 通过 | 51262 ms | 0 / 2 | 1 | 0 | 通过（MCP 别名见 trace） |
| `antigravity` | 1.5.32 | 未调用 | 17223 ms | 0 / 0 | 0 | 0 | 完成但未调 desktop 工具 |
| `omp` | 18.20.3 | 失败 | 21430 ms | 0 / 0 | 0 | 0 | `40001` 未找到可用的引擎程序 |

**C. 外部 Agent 真实自然语言改造前后对照（同一任务：填写 6 字段 + 点击「保存」，真实 Windows `DesktopAdaptiveTest`）**

| 外部 Agent | 模式 | `totalElapsedMs` | 模型往返 | 工具调用（`cuTraces`） | 错误重试 | 用户确认 | 截图次数 | 任务正确 | 备注 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | :---: | --- |
| `claude-code` | 改造前 `legacy m1` | 30142 ms | 12 | 10（10） | 0 | 2 | 0 | 是 | 第 2 次审批为重复/扩展 `desktop_observe` |
| `claude-code` | 改造后 `adaptive` | **21870 ms**（-27.4%） | **6**（-50.0%） | **4**（-60.0%） | 0 | 2 | 0 | 是 | 第 2 次审批因模型填写 `purpose: "点击保存按钮提交表单"` 含「提交」触发高后果独立强确认 |
| `codex` | 改造前 `legacy m1` | 54990 ms | 未上报 | 17（17） | 0 | 2 | 0 | 是 | 第 2 次审批因含「提交」触发高后果独立强确认 |
| `codex` | 改造后 `adaptive` | **44148 ms**（-19.7%） | 未上报 | **8**（-52.9%） | 0 | 2 | 0 | 是 | 第 2 次审批因含「提交」触发高后果独立强确认 |
| `deepseek-harness` | 改造前 `legacy m1` | 64065 ms | 未上报 | 25（25） | 0 | 1 | 0 | 是 | 通过 |
| `deepseek-harness` | 改造后 `adaptive` | **14877 ms**（-76.8%） | 未上报 | **4**（-84.0%） | 0 | 1 | 0 | 是 | 全程 **1 次确认、0 截图、4 次工具** |

> 说明：Codex 与 DeepSeek Harness 运行时未向 CreaOne 上报 `modelRequests`，表中如实记为「未上报」。`claude-code` 与 `codex` 在 `adaptive` 模式下点击保存按钮时主动在 `purpose` 中写了「提交表单」，触发安全门禁的高后果独立强确认，体现了「不因减少弹窗而跳过安全校验」。

#### 4. 尚未验证与待办事项

- **macOS 15 ARM64 实机真对话验收（待补测）**：本次执行环境为 Windows x64，没有 macOS 真机，**未伪造或替代任何 macOS 验收数据**。请在已授予辅助功能（以及视觉场景所需的屏幕录制）权限的 macOS 15 ARM64 设备上补跑以下命令：
  ```bash
  npm run verify:computer-use-mac
  node scripts/verify-computer-use-adaptive.mjs --mode contract --desktop simulated
  node scripts/verify-computer-use-adaptive.mjs --mode live --desktop real --timeout 120000
  ```
  （`verify-computer-use-adaptive.mjs` 的自动真机隔离窗口目前仅实现 win32；macOS 真对话验收需配合真实 CreaOne 应用与已安装外部 Agent，覆盖 8 大场景、TCC 按用途授权引导以及覆盖升级后授权失效修复。）
- **内置 Agent 真实模型端到端对照**：如需补充内置 Agent 连接真实在线 LLM 的耗时对照，可在配置 `CREAONE_NL_MODEL_BASE_URL` / `CREAONE_NL_MODEL_API_KEY` / `CREAONE_NL_MODEL_ID` 后重跑 `--mode live`。
- **候选包 MSVC 门禁与签名权限归属**：Windows MSVC 正式候选包构建、签名后的 macOS `CreaOne.app` TCC 权限归属及 CI 运行记录仍按既有发版/CI 门禁验收，不在本次改动范围内。

### 2026-12-28 实用性、稳定性与效率专项优化（分支 `fix/computer-use-reliability`）

基于最新 `main`（`96f64d6` / 2.0.10，已同步 `baf7bb0` 与 Windows 测试路径修复）在独立 worktree 中针对可靠性、重复审批、目标一致性、执行效率与 UI 状态展示完成专项治理，维持原有「原生语义优先、视觉按需辅助」架构。

#### 核心修复
- **前置条件与语义提交（P1）**：
  - `src/integrations/computer-use/manager.ts`：新增 `freshElementByPath()`，修复控件重定位后 `expectationHolds()` 仍查询旧路径的缺陷；将 helper 省略的空字符串值归一化为 `""`；返回脱敏结构化失败详情（仅字段键名，绝不泄漏输入原文），并识别 `set_value` 误把 `action.expect` 当作动作后期望结果的场景提示改用顶层 `waitFor`。
  - `native/desktop-helper/windows/src/main.rs`：加固 `set_value(submit: true)`（先聚焦再写入、优先投递到有效控件 HWND 并回退窗口 HWND、使用 `MapVirtualKeyW` 计算扫描码发送完整 `WM_KEYDOWN` / `WM_CHAR` / `WM_KEYUP` `lParam`），全流程保持后台语义不注入全局真实键鼠。
  - `native/desktop-helper/windows/src/main.rs`：修复 `mode == "list"` 混入 `HEADER` / `HEADER_ITEM` / `SCROLL_BAR` 装饰控件的缺陷（优先只取 `LIST_ITEM | TREE_ITEM | DATA_ITEM`，回退时也排除装饰控件），根治 WinForms `ListView` Details 模式把表头与滚动条误计入数据行（15 行变 17/34 行）的问题。
- **失败原因细分、重复审批与授权透明度（P1）**：
  - `common/computer-use.ts` / `src/integrations/computer-use/errors.ts` / `src/tools/desktop-tools.ts`：新增 `scope_mismatch`、`mode_not_granted`、`action_blocked`、`verification_failed` 枚举与精准恢复提示，统一复用 `errors.ts` 映射，消除 `action_blocked` / `pagination_not_allowed` 误报 `approval_denied`；`buildDesktopExecutionTrace()` 补充后置验证失败追踪。
  - **高后果正则误报治理**：将 `DESKTOP_HIGH_IMPACT_ACTION_PATTERN` 中的裸词 `公开` 收紧为 `公开发布|公开分享|公开可见|设为公开|转为公开|对外公开`，消除已授权 Edge 浏览器导航到「公开测试页」时误触发第 2 次强制 L3 审批的问题，同时保留全部高后果动作独立强确认。
  - 保留既有安全契约：`allow_once` 同轮变更 `taskSummary`（场景 C）仍需重新确认但明确说明变更原因；`desktop_read({ allowPaginate: true })` 缺权限（场景 D）仍抛出 `pagination_not_allowed` 并精确归类 `scope_mismatch`。`publicState().binding` 如实暴露 `actionGrant` 与 `targetKind`（先标准后完整访问如实显示 `strict`，不暗中升权）。
- **目标一致性与端到端效率（P1）**：
  - `src/runtime/agent-loop.ts`：锁定 `desktop_browser` 或排除工作浏览器时本轮直接裁剪 `browser_*` 工具定义；新增 `collapseStaleDesktopObservations()` 即时折叠过期观察控件数组（始终保留最新 1 次）。
  - `src/runtime/progress-guard.ts`：对桌面/浏览器观察结果剥离易变元字段（`observationId`/`revision`/`capturedAt`/`snapshotId`/`elapsedMs` 等）识别无进展空转（第 3 次 nudge / 第 4 次 stop）；`desktop_act` 规范目标键忽略易变 `actionId`；`approval_denied` / `cancelled` 第 1 次立即收敛。
- **UI 状态胶囊、浮层防偏移与脱敏统计（P2）**：
  - `renderer/src/utils/desktopStatusPill.ts` / `computerUse.ts` / `ChatStage.tsx` / `TurnActivity.tsx` / `app.css`：新增 `waitingApproval` 优先级、清晰展示目标类型（本机浏览器/桌面应用）与确认策略；为展开浮层增加 `visualViewport` 缩放/滚动与 `ResizeObserver` 防 DPI 缩放偏移；窄窗口保留 `.desktop-grant-badge`；展开态细化失败原因标签。
  - `src/integrations/computer-use/telemetry.ts`：保持 `summary()` 完全脱敏不暴露原因字段，新增独立 `failureSummary()` 返回脱敏原因码计数。

#### 验收脚本复审修复（P1/P2）
- 抽取纯函数模块 `scripts/computer-use-reliability-criteria.mjs` 并补充故障注入单测 `test/computer-use-reliability-criteria.test.mjs`：`assembleTaskResult()` 先展开 `...metrics` 再覆写最终 `completed`/`status`（杜绝业务断言失败被覆盖成成功）；`evaluateEdgeNavigation()` 严格要求每轮导航前后窗口标题切换至 `CreaOne 合成公开测试页 R${round}` 且正文匹配唯一标题/校验串/表格特征；`evaluatePagedTableRead()` 严格校验全部 15 行（顺序 `001`..`015`、前导零、小数、空值、3 行重复值、末行 `015/99.90/合成行015`），兼容二维数组行结构，并明确区分 `complete` 与 `partial`（`pagination_unavailable` / `repeated_page`）。

#### 四口径验收结果

1. **实际安装版验收结果**：未在本机执行签名安装版（2.0.10 打包版）回归验收，也未把旧 2.0.10 安装版当作新分支验收。
2. **本地调试版验收结果**（Windows x64 + 最新 release 编译 helper + 真实 CreaOne HTTP+SSE 运行时 + 模拟模型 + 严格隔离 WinForms 窗口与独立 profile 本机 Microsoft Edge，运行 `node scripts/verify-computer-use-reliability.mjs --rounds 3`，**exit code 0**，`summary: { totalRuns: 18, passedCount: 12, completeCount: 0, partialCount: 6, failedCount: 0, skippedCount: 0 }`）：
   - **任务 1（本机 Edge 语义地址栏导航 R1/R2/R3 并严格校验标题/正文，×3）**：**3/3 通过**（`Edge 隔离起始页`→`R1` `3503ms`、`R1`→`R2` `1239ms`、`R2`→`R3` `1332ms`），全部 `actState: verified`、`readLen: 122`、`hadPreconditionFailed: false`、`approvals: 1`、`failures: 0`、`screenshots: 0`、`modelRequests: 5`、`toolCalls: 4`、`tokens: 6520`。
   - **任务 2（独立 WinForms 窗口 6 字段填写 + 勾选 + 保存验证，×3）**：**3/3 通过**，耗时 `6434 / 5935 / 5360 ms`，`approvals: 1`，`failures: 0`，`screenshots: 0`，`modelRequests: 5`，`toolCalls: 4`，`tokens: 6520`。
   - **任务 3A（15 行 WinForms `ListView` Details 模式，×3）**：全部 15 行（顺序 `001`..`015`、空值、3 行重复值与末行 `["015","99.90","合成行015"]`）精确匹配，**如实标记 `status: partial`（`completeness: partial`, `truncatedReason: repeated_page`, `pagesRead: 1`, `rowsTotal: 15`, `dupCount: 3`）**；耗时 `2713 / 4081 / 3060 ms`，`approvals: 1`，`failures: 0`，`screenshots: 0`，`modelRequests: 4`，`toolCalls: 3`，`tokens: 5216`。
   - **任务 3B（15 行 WinForms `DataGridView`，×3）**：全部 15 行逐行顺序与重复值精确匹配，**如实标记 `status: partial`（`completeness: partial`, `truncatedReason: pagination_unavailable`, `pagesRead: 1`, `rowsTotal: 15`, `dupCount: 3`）**；耗时 `2819 / 2606 / 2775 ms`，`approvals: 1`，`failures: 0`，`screenshots: 0`，`modelRequests: 4`，`toolCalls: 3`，`tokens: 5216`。
   - **任务 4（连续追问锁本机 Edge 目标一致性，×3）**：**3/3 通过**（未调用 `browser_*`），耗时 `788 / 634 / 660 ms`，`approvals: 1`，`failures: 0`，`screenshots: 0`，`modelRequests: 5`，`toolCalls: 3`，`tokens: 6520`。
   - **任务 5（停止任务后零派发，×3）**：**3/3 通过**（停止后动作全部 `not_dispatched` + `cancelled`，`binding: null`），耗时 `1531 / 1569 / 1666 ms`，`approvals: 1`，`failures: 1`（预期被阻断），`screenshots: 0`，`modelRequests: 5`，`toolCalls: 4`，`tokens: 6520`。
   - **4 项反向安全回归**：拒绝授权不重复弹窗且不绕过（通过）、撤销授权清空绑定（通过）、敏感密码框脱敏与拦截（通过）、目标变更/窗口关闭后拒绝派发（通过，`failureReason: window_changed`）。
   - **口径说明**：本调试版验收采用模拟模型驱动真实运行时与真实桌面；**暂不能认定真实在线 MiMo Flash 模型下的审批频率及执行耗时已经改善**。
3. **自动化单测及模拟测试结果**：
   - Rust `cargo test`：**11 passed, 0 failed**（含新增 `list_chrome_control_excludes_header_and_scrollbar` 与 `return_key_lparam_encodes_scancode_and_transition_flags`）；`cargo build --release --locked`：**成功**。
   - 严格判定与故障注入单测 `node --test test/computer-use-reliability-criteria.test.mjs`：**3 passed, 0 failed**。
   - Computer Use 与效率回归 `node --test test/computer-use-*.test.mjs test/browser-route.test.mjs test/agent-efficiency.test.mjs test/agent-loop-telemetry.test.mjs test/session-host-tools.test.mjs`：rebase 后首次并行 **155/156 passed, 1 skipped**；二次并行仅 `agent-efficiency.test.mjs:296` 超时，单独复跑 **15/15 passed**（4.45s）。
   - 前端单元测试 `npm --prefix renderer test`：**649 pass, 0 fail**（同步 `96f64d6` 后 100% 全绿）。
   - `npm run typecheck && npm run lint`：**0 错误**。
4. **未验证事项**：
   - macOS 15 ARM64 实机 5 大任务 × 3 轮及反向安全回归（本机为 Windows x64）；
   - 签名安装版 Windows/macOS 客户端端到端实测与 UI 窄窗口/Windows 125%/150% DPI 缩放真机人工目检；
   - 连接真实在线 LLM（如 MiMo Flash）的端到端审批频率、延迟、Token 用量实测；
   - Windows 上真正可产生多页增量（`pagesRead >= 2` 且 `completeness === 'complete'`）的虚拟化 UIA 表格控件实测；
   - DeskDive MCP 仅保持现有独立状态边界，未执行页面操作对比或替代。

## 上游引用

实现时参考了上游项目 Freefall（MIT License, Copyright (c) 2026 Freefall contributors，提交 `a85dec96ac00fbbd59b36a1f308a3b57c9a1c16a`）的边界划分，未复制其源代码；引用同时记录在 helper 清单的 `upstream` 字段。
