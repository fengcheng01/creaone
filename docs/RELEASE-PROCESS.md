# CreaOne 发布与验证手册

正式发布只消费已经冻结、验收并验签的候选包。标签不能触发打包，正式发布工作流不会安装依赖、运行测试、编译或重新打包。常规发版目标关键路径为 10–20 分钟，不含 GitHub 托管 Runner 不可控排队。

## 三层验证

### 1. 合并 CI

`CreaOne CI` 对每次 push 和 PR 执行影响分析：

- 文档变更只跑文档检查。
- 明确的单模块变更只跑映射测试；Linux 跑后端受影响用例和完整 lint/typecheck，Windows x64 与 macOS 15 ARM64 跑受影响的跨平台专项。
- 无法证明影响范围、依赖、锁文件、构建/测试工具链或共享配置变化时自动回退 Linux 全量；跨平台平台作业也执行完整测试，禁止把空测试集视为通过。
- fastsh、UI Skill、MCP、ACP、IDEA、安装/升级、更新调度、打包、窗口与进程生命周期有显式平台映射。新增未知平台模块不会静默跳过。
- 普通 renderer UI 变更在 Linux 回退全量，但不重复稳定性检查，也不无条件让两个可选平台各跑一遍全量。
- 数据库、队列、ACP/Pi 取消恢复、进程生命周期、窗口恢复及打包取消等高风险改动，按各目标真实依赖闭包只补对应目标的连续 10 次稳定性测试。
- 公共依赖、锁文件、测试工具链、工作流或无法可靠归因的变更回退到相应平台全部稳定性目标；未知源码路径同时回退完整测试。
- 夜间任务执行 Linux、Windows、macOS 全量测试和双平台稳定性检查。

稳定性和全量测试共享同一平台 Runner、依赖安装和构建环境，不拆成重复排队的作业。每次成功检查会生成 `creaone-ci-evidence` artifact，记录工作流、run、job、源 SHA、固定 Runner image、Node 版本、源码范围指纹及逐文件 SHA256。稳定性证据按 `win32`/`darwin`、`run ID` 与 `attempt` 分 artifact，内部按目标分别记录。

### 2. 稳定性证据

稳定性指纹 scopeVersion 3 以每个目标测试文件和 `--test-name-pattern` 为根，递归解析本地 `import`、`export ... from`、动态 `import()`、`require()`、`new URL(..., import.meta.url)`、静态相对路径与 Worker 入口，只纳入该目标真实依赖闭包；`test/fixtures/**` 与 `native/**` 作为真实测试/原生输入参与判定。无法静态界定的动态本地文件引用（例如 `new URL('../' + variable, import.meta.url)`）会保守纳入全部非文档文件，而不是跳过。目标是稳定 ID，而不是容易错配的元组：

- Windows x64：`windows-stability`、`acp-adapter`、`pi-adapter`、`database-writer`、`workflow-queue`。
- macOS ARM64：`package-cancel-cleanup`、`acp-adapter`、`pi-adapter`、`database-writer`、`workflow-queue`。

每个目标指纹绑定目标 ID、测试文件、测试模式、平台、架构和依赖文件的 git blob/规范摘要。公共依赖、`package.json`、`package-lock.json`、renderer 依赖、TypeScript/打包/Vite 配置、发布兼容性配置、CI 工作流及稳定性运行/收集脚本参与全部目标判定。`package.json` 只规范化排除顶层 `version`；根锁文件还只排除顶层和 `packages[""]` 的 `version`，依赖、锁定包版本、脚本和原生模块仍参与；`src/shared/contract.ts` 只规范化 `VERSION` 字面量，其余契约变更正常失效。纯 UI、CSS、文案和设计文档不在运行稳定性目标的闭包内。

只有以下条件全部满足时，单个稳定性目标才能跨 SHA 复用：

1. 平台、架构、Node 版本和固定 Runner image 完全一致；
2. 该目标指纹、测试文件、测试模式及完整依赖摘要完全一致；
3. 证据来源 SHA 与冻结 SHA 之间的变更经同一套 `planCi` 判定不会影响该目标；未知路径、无法读取来源提交或无法可靠归因时，保守阻断该平台全部目标；
4. 证据来自成功完成的生产 CI run；artifact ID 与名称对应真实 run/attempt，状态为 passed 且未过期；
5. 该目标的十轮报告及清单中的文件大小、SHA256 全部一致。

任何目标指纹变化、证据缺失/过期、清单与文件不一致、环境或工具链不一致都会只补跑缺失目标，不允许用缓存命中代替测试结果。跨 SHA 记录同时保留 `sourceSha` 与 `releaseSha`，并标明 `basis=content-fingerprint`。旧 schema 1 的整包稳定性证据不会冒充 schema 2 的目标证据。

普通 UI、文档、版本号和无关测试修改不触发常态稳定性；依赖、工具链、工作流或无法证明影响范围的变更回退到完整稳定性。高风险文件若未落入任何目标的真实依赖闭包，也按解析不确定性回退完整稳定性。

| 变更范围 | 验证策略 |
| --- | --- |
| renderer UI、CSS、文案、设计文档 | 相关前端/文档检查；不使运行稳定性证据失效 |
| 单纯版本号 | 仍执行冻结 SHA 所需全量验证；规范化后的稳定性指纹不变时复用全部目标 |
| 数据库 Writer、锁竞争与恢复 | 依赖闭包命中的目标，通常含 `database-writer` 及其调用方 |
| 消息/编排队列、自主编排 | 依赖闭包命中的 ACP、Pi、工作流队列等目标 |
| ACP/Pi 停止、取消与进程生命周期 | 真实引用这些模块的目标；生命周期公共模块可扩大到一个平台的全部目标 |
| 打包取消/超时 | `package-cancel-cleanup` 及其真实依赖目标 |
| 依赖、锁文件、公共工具链、工作流或稳定性脚本 | 全部目标；规范化后确无变化时除外 |
| 未知路径、高风险文件未命中任何闭包 | 全部正式目标，必要时再加完整平台测试 |
| 夜间 `schedule` / `nightly-stability` | Windows x64 与 macOS ARM64 全目标各十轮 |

### 3. 发版验证

`CreaOne Release Validation` 先查询当前冻结 SHA 的成功验证以及可复用 CI 证据，再只补跑缺失门禁：

- `linuxFull`、`winFull`、`macFull` 只接受同 SHA 证据。
- `winStability`、`macStability` 按目标独立决定复用或补跑；同 SHA 直接复用，跨 SHA 仅在目标指纹与运行环境完全一致时复用。
- Windows/macOS 的全量与缺失稳定性目标合并在同一个平台 Runner 上，依赖只安装一次；稳定性步骤通过目标列表只执行缺失项。一个平台失败不会重跑另一个已经成功的平台。
- 全量证据在通过全量测试后、稳定性测试之前立即独立上传。稳定性证据按通过的目标分别保存，artifact 名称绑定真实 `run_attempt`；平台作业续跑前通过 `resume-stability-targets.mjs` 校验并复用同一 run 上一 attempt 已通过的目标，只补缺失或失败目标，且不会重新运行已保存的全量证据。
- 所有新执行和复用记录由 `finalize-validation-evidence.mjs` 冻结为 schema 2 清单。清单包含门禁来源 SHA、最终发布 SHA、复用依据、目标指纹、环境、真实 artifact ID/名称、原始 run/attempt/job 以及每个证据文件（含原始门禁清单）的 SHA256。来源作业 ID 必须按证据记录的 run/attempt 读取该 attempt 的真实作业列表解析并核对成功状态；缺失、歧义、失败或与清单记录冲突时阻断汇总。
- `release-validation` 自身出现同 SHA 成功且未过期的完整证据时，自动发布直接复用该 run，不再创建重复验证。

证据只能通过匹配 SHA、来源、环境、指纹、有效期和文件摘要进入清单。修改报告但不更新清单、修改清单摘要、缺失逐轮记录、失败或取消作业都不能通过。

证据解析还会扫描同一 14 天窗口内的 CI 失败记录：较新的同 SHA 失败阻断更早的全量与稳定性证据，较新的同目标指纹失败阻断该目标跨 SHA 复用；无法计算失败提交指纹时保守阻断对应平台全部目标。解析器读取失败 run 的真实 jobs/steps，并复用与 `release-auto.mjs` 相同的失败分类器：Runner 未分配、依赖安装、上传、汇总等明确的基础设施失败只使旧证据失效，由计划补跑缺失门禁；当前冻结 SHA 上的真实产品验证失败以及无法归因的失败在生成发版计划前直接阻断。历史 SHA 的产品失败只保留候选证据屏障，拒绝失败前的旧证据；新 SHA 在受影响的同一门禁上产生更新的通过证据后即可解除，不再永久阻断整个发布。

## 候选包链路

`CreaOne Release Candidate` 在 Windows x64 和固定 `macos-15` Apple Silicon ARM64 原生 Runner 上各构建一次正式候选包。自动发布会先创建验证 run，再并行启动候选构建；候选的 `assemble` 在所有门禁完成并通过前不会生成最终不可变 artifact。因此测试与构建共享关键路径，同时不把未验证包发布为候选。

候选工作流执行：

1. 安装依赖、生成图标、构建、Reader 与 Smoke 验证；
2. 构建 Windows NSIS x64 与 macOS ARM64 DMG；
3. 校验 ASAR、Worker、原生库、架构、最低系统版本和包内 Ed25519 公钥；
4. 安装实际候选包，完成首次启动、旧版本数据迁移、核心会话、审批、停止、窗口恢复和通知验收；
5. Windows 执行上一正式版安装、写入数据、原位升级；macOS 由上一正式版写入数据后由候选读取，并使用隔离钥匙串完成真实启动与文件快照预览；
6. 等待同 SHA 验证清单并逐文件核对摘要；
7. 生成 `candidate.json`，完成 Ed25519、SHA256、版本、平台架构和资产集合自校验后才上传 `creaone-candidate-<版本>-<SHA>`。

macOS 最低版本集中定义在 `release-compatibility.json`（当前 15.0）。继续只发布 Windows x64 与 macOS ARM64，不生成 Intel 或通用 `darwin` 更新项。

同一 SHA 已有成功、未过期的候选 artifact 时，自动发布直接复用它。候选期中途失败后只能重跑失败/未完成作业；成功的平台构建、安装验收和签名输入会由 GitHub attempt 复用。新 SHA 必须重新构建，不能混用旧包。

## 正式发布

推荐唯一入口是 **CreaOne Automated Release**，输入版本号和完整 SHA：

1. 校验版本文件及 `main` 可追溯性。每个派发点再次读取远端 `main`，发现前进即停止。
2. 若同 SHA 已有候选，直接复用；否则先确保验证 run，再并行派发候选。候选汇总会阻塞到验证清单通过。
3. 验证和候选均成功后，幂等创建精确指向同一 SHA 的 `v<版本>` 标签。
4. 触发 `CreaOne Release`：核验候选、正式 Ed25519 签名、按真实 Release ID 创建或续传 Draft、上传、下载回验并公开。
5. 从公开 `releases/latest/download/latest.json` 下载清单和两个安装包，验证签名、版本、URL 与 SHA256。

同一版本的自动发布使用单一 concurrency group 且不取消正在运行的发布，两个 SHA 不能并发抢占同一版本。发布工作流按版本串行，标签与资产校验 fail-closed。

签名私钥只存在于 `release-signing` 环境 secret；`production-release` 不读取私钥。两个环境只允许 `main`、不设人工 reviewer，自动发布无需审批。仓库中任何测试、PR、候选构建或演练都不读取正式私钥。管理员可用以下命令复核环境边界：

```bash
node scripts/verify-release-controls.mjs fengcheng01/creaone
```

## 失败恢复与幂等

- 同一 run 失败后使用 `gh run rerun <id> --failed`；成功作业由 GitHub 克隆复用，不重新排队或执行。
- 候选汇总按白名单下载 `candidate-input-*` 与 `candidate-manifest`，不下载各 attempt 的历史 `candidate-timing-*`；真正证据的同名文件冲突仍会阻断汇总。
- 验证汇总的可复用证据 artifact 名称不绑定 attempt，续跑时复用原始成功 preflight 作业上传的同一 artifact，不按当前 attempt 重新拼名称。preflight 按真实 artifact ID/名称从成功 CI run 选择目标证据，复制时只保留已选目标，并把原始 artifact 身份写入派生清单。
- 第 1、2、3 次 attempt 可由不同目标分别复用；最终清单逐目标保留真实 `sourceSha`、run、attempt、job 与 artifact 身份。失败、缺失、过期或被篡改的目标单独补跑，不把旧成功回退成新失败，也不改写来源 SHA。
- attempt 审计把相同执行指纹识别为复用；已成功业务作业若出现新的开始时间和 Runner，会被视为无故重跑并在冻结前阻断。
- 测试真实失败记录首次断言和输出尾部，稳定性运行不自动重试。基础设施取消与软件失败分开统计，但都不能作为通过证据。
- Draft 已创建但上传或回验失败时保留同一 Draft ID；后续只补缺失、确认仍为空的 starter 资产，不覆盖正常资产。
- 已公开 Release 只做只读复验；摘要、签名、标签或资产集合任一不一致立即失败，禁止 `--clobber` 覆盖。

## 非生产整链演练

`CreaOne Pipeline Rehearsal` 只在手动触发时运行：

- 在真实 Windows 2025 x64 与 macOS 15 ARM64 Runner 构建、安装、升级、启动并验收；
- 每次生成一次性 Ed25519 密钥，不使用仓库或环境保护 secret；
- 上传到唯一 `pipeline-rehearsal-<run>` 临时 Draft，重新下载验签后删除 Draft 与临时标签；
- 不使用 SemVer 标签，不更新 `latest.json` 正式地址，不触碰现有正式 Release。

演练 artifact 和 timing 保留真实 Runner 的排队、执行、依赖安装与构建记录，作为容量和关键路径调整依据。

演练清单的标签必须匹配 `pipeline-rehearsal-<run>-<attempt>`。`release-manifest.mjs` 只在 `CREAONE_RELEASE_REHEARSAL=1` 且标签满足该格式时才接受非 `v<版本>` 标签；该变量只在演练工作流设置，正式发布与候选工作流不得设置（有静态测试约束）。改造前后真实 CI 记录见 `docs/CI-RELEASE-REFACTOR.md`。

演练按治理变更触发，不作为普通功能或文档改动的合并门槛。只有打包、签名、发布脚本、依赖或工作流治理路径变更时才重新执行并保留记录；正式发版仍按上文对每个平台的新版本候选包构建一次、验证一次并复用原产物。

## 可观测性

`run-stage.mjs` 记录每个阶段的平台、命令、开始/结束时间、退出码和首个错误。`release-timing.mjs` 从 Actions API 补记 Runner 排队时间，将排队、测试、打包和其他耗时分开，并标记 success、software、cancelled、infrastructure、skipped、pending。CI、发版验证、候选、正式发布和演练均保留 timing artifact；这些记录用于验证 10–20 分钟目标，而不是用理论估算代替。

带 `-` 的预发布版本只能作为 GitHub prerelease；正式发布门禁会拒绝它成为最新正式版。旧 Intel macOS 客户端仍可能看到新版本号，但更新清单不提供 `darwin-x64` 或通用 `darwin`，因此不能下载或安装；新版客户端会显示兼容性提示。
