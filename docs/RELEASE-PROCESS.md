# CreaOne 发布与验证手册

正式发布只消费已经冻结、验收并验签的候选包。标签不能触发打包，正式发布工作流不会安装依赖、运行测试、编译或重新打包。常规发版目标关键路径为 10–20 分钟，不含 GitHub 托管 Runner 不可控排队。

## 三层验证

### 1. 合并 CI

`CreaOne CI` 对每次 push 和 PR 执行影响分析：

- 文档变更只跑文档检查。
- 明确的单模块变更只跑映射测试；Linux 跑后端受影响用例和完整 lint/typecheck，Windows x64 与 macOS 15 ARM64 跑受影响的跨平台专项。
- 无法证明影响范围、依赖、锁文件、构建/测试工具链或共享配置变化时自动回退 Linux 全量；跨平台平台作业也执行完整测试，禁止把空测试集视为通过。
- 系统字体枚举由 `scripts/build-system-fonts.mjs` 在构建主进程时编译，macOS 使用 Swift/CoreText，Windows 使用 MSVC/DirectWrite。候选包通过 `asarUnpack` 携带当前平台的 `creaone-system-fonts` 可执行文件，不分发字体。双平台专项 `test/system-fonts.test.mjs` 在临时目录独立验证编译、枚举及元数据。打包演练需在安装后从「外观与字体」读取本机并重新扫描，确认两个入口可用。
- fastsh、UI Skill、MCP、ACP、IDEA、安装/升级、更新调度、打包、窗口与进程生命周期有显式平台映射。新增未知平台模块不会静默跳过。
- 普通 renderer UI 变更在 Linux 回退全量，但不重复稳定性检查，也不无条件让两个可选平台各跑一遍全量。
- 数据库、队列、ACP/Pi 取消恢复、进程生命周期、窗口恢复及打包取消等高风险改动，按各目标真实依赖闭包只补对应目标的连续 10 次稳定性测试。
- 公共依赖、锁文件、测试工具链、工作流或无法可靠归因的变更回退到相应平台全部稳定性目标；未知源码路径同时回退完整测试。
- 夜间任务执行 Linux、Windows、macOS 全量测试和双平台稳定性检查。

稳定性和全量测试共享同一平台 Runner、依赖安装和构建环境，不拆成重复排队的作业。每次成功检查会生成 `creaone-ci-evidence` artifact，记录工作流、run、job、源 SHA、固定 Runner image、Node 版本、源码范围指纹及逐文件 SHA256。稳定性证据按 `win32`/`darwin`、`run ID` 与 `attempt` 分 artifact，内部按目标分别记录。

### 2. 稳定性证据

稳定性指纹 scopeVersion 3 以每个目标测试文件和 `--test-name-pattern` 为根，递归解析本地 `import`、`export ... from`、动态 `import()`、`require()`、`new URL(..., import.meta.url)`、静态相对路径与 Worker 入口，只纳入该目标真实依赖闭包；`test/fixtures/**` 与 `native/**` 作为真实测试/原生输入参与判定。无法静态界定的动态本地文件引用（例如 `new URL('../' + variable, import.meta.url)`）会保守纳入全部非文档文件，而不是跳过。目标是稳定 ID，而不是容易错配的元组：

- Windows x64：`windows-stability`、`acp-adapter`、`pi-adapter`、`database-writer`、`workflow-queue`、`context-delivery-recovery`、`workflow-rework-recovery`。
- macOS ARM64：`package-cancel-cleanup`、`acp-adapter`、`pi-adapter`、`database-writer`、`workflow-queue`、`context-delivery-recovery`、`workflow-rework-recovery`。

`context-delivery-recovery` 与 `workflow-rework-recovery` 覆盖取消恢复与返工恢复：投递确认的代次竞态、续接回退、返工续接失败与返工证据有效性。两份恢复测试文件本身、`src/runtime/context-delivery.ts` 与 `src/runtime/harnesses/session-router.ts` 在无指纹的静态选路下也进入稳定性；取得指纹后按依赖闭包精确到目标。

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
| 取消恢复、投递确认与返工恢复 | 依赖闭包命中的 `context-delivery-recovery`、`workflow-rework-recovery`；会话路由同时被 `database-writer` 闭包引用 |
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

### 更新公钥与缺钥客户端恢复

所有使用仓库配置的打包入口（含直接调用 `electron-builder` 和目录包）都执行 `scripts/embed-update-key.mjs`。打包前从 `CREAONE_UPDATE_PUBLIC_KEY` 或 `build/update-public-key.pem` 读取 Ed25519 SPKI 公钥。两处同时提供时必须一致。缺少配置、误填私钥或仅有旧的 `electron/dist` 文件均中止打包。打包后从实际 `app.asar` 读取 `electron/dist/update-public-key.pem`，缺失、被解包到外部或与本次配置不符时中止。候选工作流仍独立运行 `verify-package.mjs`。演练使用一次性公钥，演练包不可用于日常更新。

客户端提示缺少受信更新公钥时，先核对安装器 SHA-256 与[官方发布页](https://github.com/fengcheng01/creaone/releases)的对应资产。相同版本号可能来自不同构建。缺钥客户端无法自行建立信任。请使用独立可信的正式公钥核验官方更新清单签名，核对平台、架构和安装包 SHA-256，正常退出应用后在原目录覆盖安装，再到设置中检查更新。不要手动改写 ASAR，也不要用环境变量替代正式客户端的验签公钥。

电脑操作原生 helper（`electron/dist/desktop-helper/<platform>-<arch>/`）随 `build:main` 一并构建，经 `extraResources` 放入 `Resources/desktop-helper`（不进入 asar），并附版本、协议、平台、架构与 SHA256 清单。构建 Runner 缺少 Swift 或 Cargo 工具链时构建步骤本身不失败，只让安装包内的这项能力显示为不可用；但 macOS 与 Windows 的候选包在已有的 package-verify 阶段会被 `scripts/verify-package.mjs` 拦下：候选包内缺少 helper，或清单、版本、协议、架构、SHA256 任一不符，整包不放行。其他平台不打包 helper，也不检查。手动核验实际候选包内的 helper（含真实进程握手）：

```bash
npm run verify:computer-use-assets -- --resources "<候选包的 Resources 目录>"
```

构建步骤是否改为严格模式（`CREAONE_REQUIRE_DESKTOP_HELPER=1`，需要改候选工作流的构建步骤）仍是治理决策，见 `docs/COMPUTER-USE.md`；现有工作流没有为此新增步骤。

#### macOS helper 标识与稳定 Developer ID 签名路径

- macOS helper 使用独立且稳定的签名标识 `com.creaone.workbench.desktop-helper`（主应用为 `com.creaone.workbench`），构建时严格保持「`swiftc` 编译 → `chmod` → `codesign` 签名 → 写出 `manifest.json` SHA256 摘要」顺序，且 `electron-builder.yml` 通过 `mac.signIgnore` 跳过对 helper 的二次签名，避免修改 Mach-O 破坏清单摘要。
- 如需构建具备跨版本覆盖升级保留系统授权能力的正式签名包，请使用 `scripts/package-macos.mjs` 并显式提供 `CREAONE_MAC_CODESIGN_IDENTITY`（或 `CSC_LINK` + `CSC_KEY_PASSWORD`），同时构建 helper 与主应用；若已配置公证凭据（`APPLE_ID`/`APPLE_APP_SPECIFIC_PASSWORD`/`APPLE_TEAM_ID`、`APPLE_API_KEY`/`APPLE_API_KEY_ID`/`APPLE_API_ISSUER` 或 `APPLE_KEYCHAIN_PROFILE`），将自动开启 `notarize`。
- `scripts/verify-package.mjs` 会调用 `verifyMacCodeSignatures` 校验主应用与 helper 的 `Identifier`、签名模式与 `TeamIdentifier` 一致性（设置 `CREAONE_REQUIRE_MAC_DEVELOPER_ID=1` 可在正式发行门禁中强制拒绝 ad-hoc 包）。
- 当前仓库默认 CI 与无证书构建环境未配置正式 Apple Developer ID Application 证书与公证凭据，因此默认产物仍采用 ad-hoc 签名（`CSC_IDENTITY_AUTO_DISCOVERY=false`，不自动拾取本机开发证书）。**ad-hoc 安装包不承诺跨版本覆盖升级后永久保留 macOS 系统授权**；若用户在升级后遇到授权失效，需在「系统设置 → 隐私与安全性」重新确认或先移除旧条目再重新添加。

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
- 全量测试为每个测试文件设置 300 秒有界超时；到期后保留进程树、已通过项与输出尾部，不能把未完成文件视为通过。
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

## 证据生产自检与打包前交叉校验（Schema 2）

Schema 2 的 `validation-manifest.json` 在生产、候选、最终发布三端共用同一套规则：

1. **生产方自检（上传前阻断）**：`finalize-validation-evidence.mjs` 写入清单后立即调用 `verifyValidationBundle`（内部再调 `verifyValidationManifest`、内层 `evidence.json` 的 `verifyEvidenceManifest`/`verifyStabilityEvidenceManifest`，以及磁盘文件大小/SHA256 双向核对与 `jobsForRun` 真实 Job ID 核对）。自检失败时删除 `validation-manifest.json` 并使 `finalize` 失败，不上传不合格证据。
2. **候选并行预检（`validation-preflight`）**：`release-candidate.yml` 在打包并行启动的同时，若同冻结产品 SHA 已有成功验证 run，则下载验证包做内容级校验（`verify-release-validation.mjs manifest --directory ...`），失败会使 `assemble` 不执行；若验证尚未完成，预检标记 `ready=false` 且不阻塞候选并行打包，由 `assemble` 在组装前执行同等完整交叉校验。
3. **候选组装与最终发布**：`build-candidate-report.mjs` 支持 `--validation-dir` 将验证目录与平台候选输入分开，并对同名文件做字节/SHA256 一致性检查（同名不同内容直接拒绝，同名同内容不重复计为冲突）；组装后调用 `verifyCandidateBundle` 再次核对候选内嵌验证包。`release-gate.mjs` 的 `candidate-bundle` 同样执行内容级交叉校验。
4. **来源身份约束**：Schema 2 每个门禁与稳定性目标都必须是数字 `jobId` 且与 `requiredJobs` 对应项一致，并核对真实来源 `runId/runAttempt` 的 job 名称与 `success` 结论。外层清单不得改写内层原始 `createdAt/expiresAt`。
5. **日志体积**：CLI 失败统一通过 `release-error.mjs` 的 `conciseError` 输出不超过 600 字符的单行错误（含 run/attempt/job/目标与缺失文件信息），完整证据仅保存在 artifact 中，禁止向日志输出整份数百 KB 的 JSON。

## 跨 SHA 精确复用：从正式 Release Validation 提取单目标证据

`resolve-release-evidence.mjs` 除普通 `ci.yml` 的 `ci-evidence-*` artifact 外，同时检索 14 天内 `main` 上成功的 `release-validation.yml` 验证包（`creaone-validation-*`）：

- 先用 `verifyValidationBundle` 校验整包完整性，再按单个稳定性目标用 `extractValidationTargetCandidates` 提取其内层 `evidence.json` 与文件；`stageReusedTargetEvidence` 只暂存被选中的单个目标文件，避免跨来源合并时把其他目标混入。
- 复用核对保持原有失败屏障、`blockedTargets`、目标指纹、平台/架构、Node 版本、Runner 镜像、有效期和逐文件 SHA256/大小校验；目标在源验证包内原本复用自普通 CI 时，继续沿用其**原始来源 run/attempt/jobId**（例如验证包 `51765932581` 中的 `workflow-queue` 保留原始 CI run `51759526830`），不冒充由验证包重新执行。
- 原始证据有效期不因聚合或重导出而刷新。治理脚本改动若未改变目标闭包指纹，历史稳定性目标可直接复用而不重跑十轮。

## 风险映射与治理变更的稳定性判定

- `src/runtime/routes/activity-workspace-routes.*` 精确映射到 `task-usage`、`task-history`、`session-deletion`、`workspace-order`、`workspace-write-lock` 测试，不再因未知路径回退全部十轮稳定性。
- 仅修改发布治理/证据校验脚本（如 `release-gate.mjs`、`build-candidate-report.mjs`、`release-auto.mjs` 等）和文档时，`ci-plan` 仍执行 Linux 全量 + 平台回归（常规三层 CI），稳定性目标按 `stability-fingerprint` 闭包差异精确计算；闭包未变即为 0 个稳定性目标。依赖、electron-builder、`.github/` 工作流等公共构建输入变更仍保守走常规全量，未知路径仍回退全量+十目标（无指纹输入时保持保守回退）。
- `release-auto.mjs` 区分 Runner 未分配（`runnerUnassigned: true`，无 `runner_id` 且 `steps` 为空）与真实测试失败：前者在同一 run 上仅 `--failed` 重跑失败作业，采用 60s→5min 有限指数退避（默认最多 4 次），超过上限明确报“非代码缺陷”停止；真实产品测试失败保留原始错误并立即暂停，不自动重试。

## 治理修复后复用冻结产品候选（局部受控恢复）

仅当后续提交修复的是**发布末端控制逻辑**（签名、候选/发布门禁、发布脚本、文档），而产品源码、依赖、electron-builder、打包/验收与验证测试输入均未改变时，可显式使用独立入口 `CreaOne Release Governance Recovery`（`.github/workflows/release-governance-recovery.yml`）。普通 `CreaOne Automated Release`（`release-auto.yml`）保持原有输入契约与严格单 SHA 流程，不增加绕过开关。

信任边界与核验规则：

1. `verifyGovernanceRecovery`（`release-policy.mjs governance-delta`）校验 `governanceSha` 在 `origin/main` 可追溯历史中、`productSha` 是 `governanceSha` 的祖先，且两提交 diff 完全落在白名单（`release.yml`、`build-candidate-report.mjs`、`release-gate.mjs`、`release-draft.mjs`、`release-policy.mjs`、`release-notes.mjs`、`release-timing.mjs`、`verify-online-release.mjs`、`verify-release-manifest.mjs`、`verify-run-attempts.mjs` 与 `docs/*.md`）内。**刻意排除** `release-validation.yml`、`finalize-validation-evidence.mjs`、`verify-validation-bundle.mjs`、`verify-release-validation.mjs` 以及任何产品/打包/测试文件，防止改变验证判定的代码复用旧证明。
2. 原始候选平台产物来自原 `productSha` 的候选 run 中**单个平台 `candidate (...)` 成功**的 `candidate-input-<platform>`（不要求整个候选 run 成功，适配“Windows 成功、macOS 排队或 assemble 失败”场景）。只有来源 run 的 `head_sha === productSha` 且平台 job 成功、安装包和验收报告目录齐全时才复用该平台；保留原静态平台契约矩阵，并让 `candidate` 的 `runs-on` 按 `needs.preflight.outputs.package_keys` 路由：待打包平台使用 `matrix.os`，已复用平台回落到 `ubuntu-latest` 且所有打包/验收步骤按 `SHOULD_PACKAGE` 跳过（因此已复用平台绝不申请 `macos-15` Runner），由 Linux `candidate-restore` 作业原样下载并重新上传其 `candidate-input-<platform>`。`candidate` 的 job 条件为 `always() && needs.preflight.result == 'success' && (needs.candidate-restore.result == 'success' || needs.candidate-restore.result == 'skipped')`：首次正常发版时 `candidate-restore` 为 `skipped` 仍正常打包，复用恢复时 `success` 也继续，仅 `failure`/`cancelled` 阻断。所有 workflow 表达式与 job `if` 可由 `node scripts/verify-workflow-expressions.mjs` 与 `actionlint -shellcheck= .github/workflows/*.yml` 离线校验。
3. 身份分离：`candidate.json.sha` 与安装包名、`creaone-candidate-<version>-<productSha>` artifact 名、正式 Tag `v<version>` 全部保持 `productSha`；恢复实际执行治理代码的 `governanceSha` 单独记录在 `candidate.json.delivery`（`mode: governance-recovery`、`productSha`、`governanceSha`）和 run 输入中。`release.yml` 校验 `candidate-run` 的 `head_sha` 等于治理候选 run SHA，同时校验安装包/验证证据与产品冻结 SHA 一致，执行治理白名单 delta 后正常走签名、Draft、上传与线上更新复验。
4. 签名、安装包 SHA256、系统架构、真实安装升级、Tag 精确指向、Draft ID 与线上更新门禁一律不削弱；该模式仅用于治理提交已合入 `main` 后的受控恢复，严禁用于未受信任分支或替换安装包内容。

## macOS ARM64 Runner 容量替代选项（仅评估，不在本分支改动目标）

本分支保持 `macos-15` + ARM64 目标及系统架构门禁不变，不修改产品代码、不通过重复 CI 掩盖 GitHub 容量不足，也不在个人 Mac 上安装公开仓库自托管 Runner。长期可独立评估的选项：

| 选项 | 资源与大致费用 | 信任边界 | 对排队的影响 |
| --- | --- | --- | --- |
| GitHub 官方更大/保障容量 Runner（如带更高配或企业容量承诺的 macOS runner pool） | 按 GitHub 企业合同与分钟计费；macOS 分钟单价高于 Linux | 仍由 GitHub 托管与签名隔离，信任边界最不变 | 可消除共享池 `macos-15` arm64 容量枯竭导致的 15m×N 未分配，但需合同与配额开通 |
| 仓库专属、非公开范围的企业自托管 Mac mini 池（Apple Silicon，独立标签、仅允许受信 `main` 发版 job 调度） | 2–4 台 M2/M4 Mac mini（约 ¥6k–15k/台硬件）+ 机房供电网络与运维 | 自托管机器可持久保存凭据，**禁止**跑不可信 PR/fork 代码；仅用于 `main` 发版、开启 ephemeral/干净还原镜像、钥匙串与 release-signing 环境隔离 | 稳态排队接近 0–30s，机器空闲即取；需专职维护 macOS 安全更新与钥匙串隔离 |
