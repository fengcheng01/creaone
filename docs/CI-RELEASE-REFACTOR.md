# CI/CD 与发版流程重构：审计与实测对比

本文记录 CreaOne 发版流程重构的审计结论与真实 GitHub Actions 数据。除特别说明外，时间均为 UTC，数据直接来自 GitHub Actions API 的 run、attempt、job 与 artifact 记录（采集于 2026-12-24）。`排队` 指 GitHub 托管 Runner 的分配等待，不属于 10–20 分钟关键路径目标。

## 结论摘要

- 改造前 v1.3.8 与 v1.3.9 的自动发布端到端实际墙钟分别为 **42m41s** 与 **48m19s**：验证 → 候选 → 正式发布严格串行，验证与候选各自重新排队、安装依赖和跑平台测试。
- 改造前三层验证缺失：合并 CI 没有覆盖 fastsh、UI Skill 等平台专项；发版验证在每个平台把 full 与 stability 拆成两个独立作业，重复排队和安装依赖；1.3.9 的 Windows fastsh 与 UI Skill 回归直到发版阶段才暴露。
- 改造后同平台 full 与 stability 合并在一个作业共享安装与 Runner；证据 artifact 按 SHA、环境、内容指纹与文件摘要冻结；发版前只补缺失门禁；候选构建与验证并行且只构建一次；恢复时只重跑未成功作业。
- 1.3.9 的 Windows fastsh 与 UI Skill 两类失败已在合并 CI 的真实 Windows Runner 上复现并拦截（run `51535007608`、`51535009193`），不再等到发版。
- 真实 Windows 2025 x64 + macOS 15 ARM64 非生产整链演练覆盖构建、安装、旧版本原位升级、真实启动验收、一次性 Ed25519 签名、临时 Draft 上传下载验签与清理，不读取任何正式发布 secret，不触碰正式版本。
- 实测：演练 run `51550220385` 整链成功，不计 Runner 排队的有效执行关键路径约 **4m42s**，依赖安装 3 次、每平台候选包只构建 1 次；合并 CI run `51538562155` 有效关键路径约 **9m40s**，Windows fastsh / UI Skill 平台专项在合并阶段即可拦截。

## 一、改造前审计

### 1.1 基线发版记录

| 版本 | 自动发布 run | 端到端墙钟 | Validation | Candidate | Release | 依赖安装 | 候选构建 / 打包 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1.3.8 | `51317029781` | 42m41s（11:07:37 → 11:50:18） | 11m00s（`51317081502`） | 28m08s（`51319234199`，attempt 2） | 2m31s（`51324555209`） | 7（验证 5 + 候选 2） | 2 个平台各 1 次 |
| 1.3.9 | `51525924212` | 48m19s（06:22:21 → 07:10:40） | 37m44s（`51525972621`，attempt 3） | 6m13s（`51531912280`） | 2m40s（`51532908249`） | 7（验证 5 + 候选 2） | 2 个平台各 1 次 |

分阶段排队与执行（同一次运行内各作业相加，不等于关键路径）：

| 子 run | 排队合计 | 执行合计 | 测试耗时 | 说明 |
| --- | --- | --- | --- | --- |
| v1.3.8 validation `51317081502` | 11m13s | 30m35s | 15m36s | macOS full 排队 5m12s、stability 排队 5m11s |
| v1.3.8 candidate `51319234199` | 6m18s（最终 attempt） | 8m39s | 34s | attempt 1 的 macOS 作业排队 15m01s 未获 Runner 被取消；attempt 2 macOS 再排队 5m02s |
| v1.3.8 release `51324555209` | 36s | 1m52s | 0s | 不安装依赖、不打包 |
| v1.3.9 validation `51525972621` | 39s（最终 attempt） | 29m07s | 15m16s | 3 个 attempt；macOS 共 3 次 15m01s 未获 Runner 被取消 |
| v1.3.9 candidate `51531912280` | 31s | 9m13s | 32s | 打包步骤 4m27s |
| v1.3.9 release `51532908249` | 40s | 1m56s | 0s | 不安装依赖、不打包 |

v1.3.9 的验证 run `51525972621` 三次 attempt：

- attempt 1（06:22:40–06:38:17）：macOS full 与 stability 均在 06:22:59 入队，06:38:00 因未获 Runner 被取消（各 15m01s），`finalize` 失败。
- attempt 2（06:40:54–06:56:12）：macOS stability 06:40:57 获得 Runner 并成功（4m39s）；macOS full 再次排队 15m01s 被取消，`finalize` 失败。
- attempt 3（06:56:48–07:00:24）：仅重跑 macOS full（06:56:50–07:00:01，3m11s），其余成功作业由 GitHub 复用，`finalize` 成功。

### 1.2 1.3.7–1.3.9 实际失败记录

- **v1.3.7**：验证 run `51293960242` attempt 1 的 macOS full/stability 在 09:22:31 因未获 Runner 被取消，attempt 2 成功（总计 31m14s）；候选 run `51300314979` 17m40s；正式发布两次失败：`51304126462` 在“生成发布说明”步骤执行 `git log --no-merges --pretty=format:%s main` 失败（浅检出），`51304617848` 在“下载 Draft 实际资产并逐项核验”步骤因 Draft 标签查询 `gh: Not Found (HTTP 404)` 失败。v1.3.7 最终于 10:07:27 公开。
- **v1.3.8**：候选 run `51319234199` attempt 1 的 macOS 作业 11:19:42 入队、11:34:43 被取消（15m01s，未获 Runner），attempt 2 重跑 macOS 后成功；验证 run `51317081502` 的 macOS full/stability 各排队约 5m10s。
- **v1.3.9**：成功 run 之前还有两次自动发布 run `51489554906`（02:14:07–02:29:53）与 `51520184792`（05:43:46–05:59:12）被人工取消；成功 run 的验证经历 3 个 attempt 与 3 次 macOS 15m01s 容量取消。更关键的是，Windows fastsh 与 UI Skill 两类回归在 1.3.9 发版阶段才暴露，而合并 CI 当时并不覆盖这两类平台专项。

### 1.3 失败注入：合并 CI 能提前发现 1.3.9 两类 Windows 回归

在独立分支上通过 `workflow_dispatch` 注入与 1.3.9 相同的两类故障，合并 CI 在 Windows 平台作业即失败：

- run `51535007608`（`scope=failure-fastsh`）：`platform (windows-2025, win32-x64, win32, x64)` 失败，日志为 `Error: 1.3.9 回归模拟：Windows fastsh 工作空间边界校验失效`；Linux quick 与 macOS 作业成功。
- run `51535009193`（`scope=failure-ui-skill`）：Windows 平台作业失败，日志为 `Error: 1.3.9 回归模拟：Windows 重启后内置 UI Skill 丢失`；macOS 作业因容量取消，quick 成功。

两次注入均不需要进入发版验证或候选构建阶段。

### 1.4 结构性问题

1. **串行关键路径**：验证完成后才派发候选，候选完成后才派发正式发布；v1.3.8/v1.3.9 的端到端时间几乎等于三个子 run 之和。
2. **重复排队与重复安装**：验证阶段每个平台把 full 与 stability 拆成两个作业，每个作业各自排队、各自 `npm ci`；候选阶段两个平台再各安装一次，共 7 次依赖安装。
3. **重复构建**：每次发版都要在验证完成后重新构建两个平台候选包；同 SHA 重试没有可复用的候选与测试证据。
4. **验证层次错位**：平台专项（fastsh、UI Skill、MCP、ACP、IDEA、安装更新）没有进入合并 CI 的可靠映射；高风险稳定性对所有变更无条件重跑，普通 UI/文档变更也会付出稳定性成本。
5. **证据不可复用**：测试结果没有可校验的 SHA/环境/内容指纹清单；跨 attempt 与跨 SHA 只能整体重跑，无法只补缺失门禁。
6. **恢复不幂等**：1.3.7 的发布说明生成依赖浅检出 `git log main`，Draft 核验失败后只能重新走流程；没有 attempt 审计约束已成功作业不得无故重跑。

## 二、改造内容

### 2.1 三层验证

- **合并 CI**（`.github/workflows/ci.yml`）：`scripts/ci-plan.mjs` 作为唯一影响规则来源，补齐 fastsh、UI Skill、MCP、ACP、IDEA、安装/升级、更新调度、打包、窗口/进程生命周期等平台映射。Linux 跑受影响用例或全量；Windows x64 与 macOS 15 ARM64 跑受影响平台专项；无法证明影响范围时回退全量。平台 full 与 stability 合并到同一 Runner 作业，共享依赖安装。
- **稳定性**：仅数据库、并发调度、进程生命周期、取消恢复、窗口恢复及其直接依赖触发双平台连续 10 次；普通 renderer UI、文档、无关测试不触发；夜间执行全套稳定性。真实失败立即阻断并保留首个断言与输出尾部，不自动重试。
- **发版验证**（`.github/workflows/release-validation.yml`）：冻结 SHA 后先查询已有证据，只补缺失、失败或过期门禁；同 SHA 已成功且未过期的证据直接复用；跨 SHA 稳定性仅在内容指纹、环境、依赖、工具链、配置完全一致时复用，并同时记录 `sourceSha` 与 `releaseSha`。

### 2.2 证据与复用

- `scripts/stability-fingerprint.mjs`：基于 git 完整 tree（`ls-tree -r --full-tree`，在任意子目录执行结果一致）生成稳定性内容指纹，覆盖 `src/`、`common/`、`electron/`、稳定性测试与 fixture/helper、测试脚本、锁文件与构建配置。
- `scripts/evidence-ledger.mjs`、`scripts/create-ci-evidence.mjs`：生成 `ci-evidence-<platform>-<suite>-<fingerprint>` artifact，记录 workflow、run/job、source SHA、固定 Runner image、Node 版本、源码指纹、有效期及逐文件 size/SHA256。
- `scripts/resolve-release-evidence.mjs`：通过 GitHub API 按 artifact 名发现候选，逐文件下载校验，输出每个门禁 `reuse` 或 `run`；只接受来自 `main` 成功 CI run 的合格证据，查询或校验失败一律回退执行。
- `scripts/finalize-validation-evidence.mjs`、`scripts/verify-release-validation.mjs`：把新执行与复用记录冻结为 schema 2 清单，保留来源 SHA、复用依据、环境、指纹与文件摘要，供候选与发布前再次校验。

### 2.3 候选、发布与恢复

- 自动发布先确保验证 run，再并行派发候选构建；候选 `assemble` 等待同 SHA 验证清单通过并逐文件核对摘要后才生成不可变候选 artifact。Windows x64 与 macOS 15 ARM64 候选包各只构建一次。
- 同版本自动发布使用单一 concurrency group 且不取消运行中发布，防止两个 SHA 并发抢占；同 SHA 已成功且未过期的候选直接复用。
- 恢复使用 `gh run rerun <id> --failed`：成功作业由 GitHub 克隆复用；`release-timing.mjs` 的 attempt 审计把相同执行指纹识别为复用，已成功业务作业出现新执行指纹即阻断；`timing` 汇总作业（含复用工作流前缀的 `... / timing`）允许每个 attempt 重算。
- 正式发布只消费冻结候选；Ed25519、SHA256、版本/架构、更新清单与在线更新检查保留；签名私钥只在 `release-signing` 环境，发布流程无人工审批但不提供跳过门禁的开关。

### 2.4 非生产整链演练

`.github/workflows/pipeline-rehearsal.yml` 由 CI 的 `scope=rehearsal-release` 触发：在真实 Windows 2025 x64 与 macOS 15 ARM64 Runner 上构建候选包，安装上一正式版并原位升级、真实启动验收；每次生成一次性 Ed25519 密钥，上传到唯一 `pipeline-rehearsal-<run>` 临时 Draft，重新下载验签后删除 Draft 与临时标签。不读取任何 `secrets.*`，不使用 SemVer 标签或正式 `latest`。

## 三、改造后实测

### 3.1 合并 CI（run `51538562155`，SHA `d91952337622af081ad07b6f775cc175a945f87c`）

| 作业 | 入队 → 开始（排队） | 执行耗时 | 结论 | 关键步骤 |
| --- | --- | --- | --- | --- |
| plan | 6s | 12s | success | 影响分析 |
| quick（Linux 全量） | 2s | 3m32s | success | 安装 12s、Lint 8s、TypeScript 14s、全量单元测试 152s |
| platform Windows x64 | 2s | 10m38s | success | 安装 13s + renderer 依赖 7s、TypeScript 11s、Lint 9s、全量测试 284s、稳定性 10 次 285s |
| platform macOS 15 ARM64 attempt 1 | 15m01s | 0s | cancelled | 未获 Runner（基础设施） |
| platform macOS 15 ARM64 attempt 2 | 5m03s | 9m26s | success | 全量 + 稳定性同一 Runner |
| timing | — | 10s | success | attempt 审计通过 |

- run 墙钟 31m46s（07:43:50 → 08:15:36），其中 macOS Runner 容量取消与再排队 20m04s；不计该排队时有效执行关键路径为 plan 12s + macOS 平台作业 9m26s ≈ **9m40s**（Linux 3m32s、Windows 10m38s 并行）。
- 成功作业排队合计 5m18s，执行合计 24m05s（各作业相加），测试耗时 12m24s。
- 依赖安装：主依赖 3 次（quick、Windows、macOS 各 1 次）+ renderer 依赖 2 次（Windows、macOS 各 1 次）；full 与 stability 不再各装一次。
- 恢复：只重跑被取消的 macOS 平台作业，quick、Windows 与 plan 复用；`timing` 汇总作业重算不视为违规。
- 证据 artifact：`ci-evidence-linux-x64-full-4960a15f2b607ac6`（88,514 B）、`ci-evidence-win32-x64-full-4960a15f2b607ac6`（87,117 B）、`ci-evidence-win32-x64-stability-4960a15f2b607ac6`（40,985 B）、`ci-evidence-darwin-arm64-full-4960a15f2b607ac6`（87,774 B）、`ci-evidence-darwin-arm64-stability-4960a15f2b607ac6`（41,352 B）；macOS 两份证据在 attempt 2 重跑成功后上传，fingerprint 与 Linux/Windows 一致。

### 3.2 证据查询实测

以真实 GitHub API 执行 `node scripts/resolve-release-evidence.mjs --sha d919523… --repository fengcheng01/creaone --node-version 24.14.0`：耗时 **5.72s**，五个门禁全部输出 `run`。原因是解析器只接受来自 `main` 的合格 CI 证据，分支 CI artifact 不具备发布资格——证据不足时 fail-closed 回退执行，而不是误复用。

### 3.3 非生产整链演练

演练 run `51550220385`（`scope=rehearsal-release`，SHA `e9b3a0e9e6a50800da9c0d60678e9c193eae398e`）在真实 Windows 2025 x64 与 macOS 15 ARM64 Runner 上完成整链：

| 作业 | 排队 | 执行 | 结论 | 关键步骤 |
| --- | --- | --- | --- | --- |
| rehearsal-release / prepare | 0s | 27s | success | 发布治理测试、隔离标签/Draft 演练、生成一次性 Ed25519 密钥 |
| package Windows x64 | 0s | 3m28s | success | 安装 26s、构建 38s、打包 73s、安装上一版并原位升级候选包 30s |
| package macOS 15 ARM64 attempt 1 | 15m01s | 0s | cancelled | 未获 Runner（基础设施） |
| package macOS 15 ARM64 attempt 2 | 5m04s | 2m48s | success | 安装 15s、构建 46s、打包 62s、读取旧版数据并启动候选包 21s |
| rehearsal-release / sign | 3s | 34s | success | 一次性密钥签发演练清单并逐字节验签 |
| rehearsal-release / draft | 2s | 50s | success | 创建临时 Draft、上传、重新下载验签、删除 Draft 与临时标签 |
| rehearsal-release / timing | 3s | 14s | success | attempt 审计 `ok=true` |

- 演练 run 墙钟 **25m46s**（08:56:07 → 09:21:53），其中 attempt 1 的 macOS 15m01s 容量取消与 attempt 2 的 5m04s 排队共 20m05s；attempt 2 自身 9m46s，不计排队的有效执行关键路径约 **4m42s**（prepare 27s → 平台并行 max(3m28s, 2m48s) → sign 34s → draft 50s 及调度间隙）。
- 依赖安装 3 次（prepare、Windows、macOS 各 1 次）；候选包每个平台只构建 1 次（Windows `rehearsal-input-win32-x64` 127,360,680 B；macOS `rehearsal-input-darwin-arm64` 145,029,347 B；签名输入 `rehearsal-signed` 272,380,027 B）。
- 恢复：容量取消后 `gh run rerun --failed` 只重跑 macOS 作业及下游 sign/draft/timing，attempt 1 已成功的 prepare、Windows 包、quick 等由 GitHub 复用；attempt 审计确认没有重新执行已成功业务作业。
- `rehearsal-draft-verification`：`{"ok":true,"draft":"pipeline-rehearsal-51550220385-2","temporaryTag":"pipeline-rehearsal-51550220385-2","productionTouched":false}`。全程未读取任何 `secrets.*`，未使用 SemVer 标签，未触碰正式 Release。

## 四、改造前后对比

| 指标 | 改造前 v1.3.8 | 改造前 v1.3.9 | 改造后（真实 CI / 演练） |
| --- | --- | --- | --- |
| 端到端墙钟（含 Runner 排队） | 42m41s | 48m19s | 演练 25m46s（macOS 容量取消 15m01s + 排队 5m04s）；合并 CI 31m46s（容量取消 15m01s + 排队 5m03s） |
| 依赖安装次数 | 7（验证 5 + 候选 2） | 7（验证 5 + 候选 2） | 演练 3（prepare + Windows + macOS）；合并 CI 主依赖 3 + renderer 2，full 与 stability 共享安装 |
| 候选构建 / 打包次数 | 2 平台各 1 次，且仅在验证后 | 2 平台各 1 次，且仅在验证后 | 演练 2 平台各 1 次，与验证并行（Windows 3m28s / macOS 2m48s） |
| 平台 full 与 stability | 每平台 2 个作业，各自排队、各自安装 | 同左 | 每平台 1 个作业共享安装与 Runner |
| 重试 / 取消 | candidate 1 次 macOS 15m01s 取消 | validation 3 次 attempt、3 次 macOS 15m01s 取消 | 演练/CI 各 1 次 macOS 15m01s 容量取消，只重跑 macOS 作业及下游 |
| 关键路径 | 验证 11m → 候选 28m → 发布 2m31s 串行 | 验证 37m44s → 候选 6m13s → 发布 2m40s 串行 | 演练有效执行 ≈ 4m42s（prepare 27s → 平台并行 → sign 34s → draft 50s）；合并 CI 不计排队 ≈ 9m40s |
| 发版前证据复用 | 无，整体重跑 | 无，整体重跑 | 同 SHA 复用；跨 SHA 仅限指纹一致的稳定性；缺失/过期/篡改回退执行 |
| 合并 CI 平台专项 | 不覆盖 fastsh / UI Skill 等 | 同左 | 显式映射并在 Windows 真实 Runner 拦截 1.3.9 两类回归 |

## 五、验收覆盖映射

| 验收要求 | 自动化测试 / 真实记录 |
| --- | --- |
| 同 SHA 复用 | `test/release-evidence.test.mjs`：同 SHA 证据直接复用，过期或来源不同立即拒绝 |
| 无关变更复用稳定性 | 同上：无关变更跨 SHA 复用稳定性，相关源码、环境或非稳定性证据不接受 |
| 相关变更触发稳定性 | 同上：高风险代码触发稳定性，普通 UI、文档与非稳定性专项不重复触发 |
| 证据缺失 / 过期 / 篡改拒绝 | 同上：证据文件被篡改或缺失时拒绝；过期拒绝 |
| 单平台失败恢复 | 同上：单平台缺失只补跑该平台；`release-governance.test.mjs`：attempt 审计与 `rehearsal-release / timing` 重算 |
| 并发发布冲突 | `test/release-evidence.test.mjs`：同版本自动发布串行化，防止两个 SHA 并发抢占 |
| 真实失败不可掩盖 | `release-governance.test.mjs`：稳定性失败保留首个断言与输出尾部、模式未命中 fail-closed；失败注入 run `51535007608`、`51535009193` |
| 候选包 SHA 不一致拒绝发布 | `release-governance.test.mjs`：候选门禁拒绝缺资产、哈希不符、伪造验收、旧 SHA 与已存在 Release |
| 1.3.9 Windows fastsh / UI Skill 在合并 CI 发现 | 同上计划测试 + 真实失败注入 run `51535007608`、`51535009193` |
| 非正式整链演练 | run `51550220385`（见 3.3） |

## 六、边界说明

- macOS 15 ARM64 托管 Runner 容量不足时，GitHub 会在作业入队 15m01s 后以 `The job was not acquired by Runner of type hosted even after multiple attempts` 取消作业；这是基础设施事件，记录中与软件失败分开统计，但被取消的作业绝不能作为通过证据，只能重跑。
- 10–20 分钟目标以不计 Runner 排队的关键路径衡量；本文同时给出包含排队的真实墙钟，便于区分流程改造收益与平台容量波动。
- 演练使用一次性测试密钥与临时 Draft，不读取正式签名私钥，不发布正式版本，不修改 `latest.json` 正式地址。
- 验证期间 run `51550220244` attempt 1 的 Windows 全量测试出现一个与本次改动无关的既有间歇失败（`test/workflow-pipeline-worktree.test.mjs` 的“返工时最新改动文件排在审测优先清单前面”，本分支未修改该测试及对应源码）；按“不自动重试掩盖失败”的原则保留记录并人工重跑失败作业，未修改该无关测试。

## 七、风险分级验证提速（待下一次正常发版实战验证）

### 7.1 规则与证据模型

- 稳定性指纹从“整个 `src/common/electron` 一个整包摘要”改为 scopeVersion 3 的逐目标依赖闭包：从目标测试文件与测试模式出发解析 import/require、`new URL`、静态相对路径和 Worker 入口，纳入 `test/fixtures/**`、`native/**` 与无界动态本地引用的保守回退，绑定目标 ID、平台、架构与文件摘要。
- `package.json`、锁文件和 `contract.ts` 只规范化纯版本字段；依赖、锁定包版本、脚本、原生模块、构建/工作流配置和其余契约仍参与判定。纯 UI、CSS、文档和单纯版本号不再使无关稳定性失效。
- 数据库、队列、ACP/Pi、打包取消等变化只选择闭包命中的目标；公共依赖、工具链、工作流、未知路径或高风险文件未命中任何闭包时回退完整稳定性。
- 跨 SHA 稳定性复用前直接比较证据 `sourceSha` 与冻结 SHA 的变更，并调用与普通 CI 相同的 `planCi`；纯 UI/CSS 可复用，未知路径或无法读取来源提交时回退该平台全部稳定性目标，不再只比较指纹。
- 夜间仍对 Windows x64、macOS ARM64 全部目标执行十轮。全量证据只能复用同 SHA；稳定性证据逐目标允许同 SHA 或指纹、平台、架构、Node、Runner 镜像完全一致时跨 SHA 复用。
- CI 与 Release Validation 的稳定性 artifact 包含真实 run/attempt，内部按目标保存指纹和报告。preflight 从成功 CI run 的真实 artifact ID/名称复制已选目标；finalize 连同真实 artifact 身份、原始门禁清单摘要和目标来源一起冻结。
- 证据解析检查更新的失败 CI：同 SHA 失败阻断更早全量与稳定性证据，相同目标指纹的失败阻断跨 SHA 复用，无法计算失败提交指纹时保守阻断全部目标。解析器与 `release-auto.mjs` 共用失败分类器；明确基础设施失败只使旧证据失效并允许补跑，当前冻结 SHA 的真实测试/类型检查/构建/稳定性失败和无法归因的失败在生成计划前直接阻断。历史 SHA 失败只阻止复用失败前的旧证据，不会因无关目标指纹相同阻断整个发布，新 SHA 在受影响门禁上的通过证据可以解除。
- Release Validation 平台作业在全量测试通过后立即独立保存全量证据，再运行稳定性；稳定性证据按通过目标保存并以真实 attempt 命名，续跑先校验并复用上一 attempt 已通过目标，只补缺失或失败目标。

### 7.2 阶段耗时预估

下表是用于容量规划的估算，不是本分支的真实验收结果。全量拆分依据文档中已测的 Windows 合并作业 `10m38s`、macOS `9m26s` 与其中稳定性约 `285s`；候选构建使用此前实际候选包 `4m13s/3m38s`；签名与上传使用演练实测 `34s/50s`。Runner 排队受容量影响，历史上单波可达 0–15 分钟，无法用固定均值承诺。

| 阶段 | 改造前每版 | 改造后：普通 UI/版本号 | 改造后：高风险单模块 |
| --- | --- | --- | --- |
| Runner 排队 | Validation、Candidate、Release 三波，均可能 0–15m+ | 基本波次不变；减少缺失证据导致的验证重跑与全量重跑 | 同左，仅补目标不代表免排队 |
| Linux 全量 | 约 3–4m | 同 SHA CI 全量一次，约 3–4m；验证阶段已通过则复用 | 约 3–4m，缺失时才执行 |
| Windows x64 全量 | 与稳定性合并约 10m38s | 同 SHA 全量一次，估计 5–6m；验证复用 | 全量 5–6m + 命中目标稳定性 |
| macOS ARM64 全量 | 与稳定性合并约 9m26s | 同 SHA 全量一次，估计 4–5m；验证复用 | 全量 4–5m + 命中目标稳定性 |
| 双平台稳定性 | 粗粒度指纹下常全目标两次，各约 4m45s | 目标均未变化时为 0，全部复用 | 仅命中目标；按五目标成本均摊预估每平台约 1–3m |
| 候选打包 | Windows 约 4m13s、macOS 约 3m38s，并行 | 不变；每平台仍只构建一次 | 不变 |
| 候选签名 | 约 34s | 不变 | 不变 |
| 上传、回验与公开 | 约 50s；在线更新验证另计 | 中断续跑只补缺失上传，不重复公开 | 不变 |

典型无高风险源码变化的发版，不计排队和候选并行重叠时，验证侧有效工作预计从“全量约 5–6m + 全稳定性约 4m45s”降到只保留一次同 SHA 全量约 5–6m；高风险单模块预计为全量加约 1–3m 命中目标稳定性，而不是再加完整 4m45s。候选仍是一条独立的 3m38s–4m13s 并行路径。最终采用值以下一次正常产品发版的 timing artifact 为准，本分支不额外创建版本或正式发版。

### 7.3 离线与平台验收边界

本地回归覆盖指纹规范化、风险回退、同 SHA 全量复用、目标级跨 SHA 复用、过期/篡改/平台工具链错配、三次 attempt 混合来源、历史 timing 不进入候选汇总以及失败不自动重试。候选签名、上传中断续跑和公开后只读复验继续由真实 Ed25519 离线夹具与 release rehearsal 断言。正常 CI 完成后仍只有 Linux 本机/托管日志能代表本轮代码验证；真实 Windows/macOS Runner 结果与下一次正常产品发版的在线更新验证必须单独记录，不能用本节估算替代。

### 7.4 本分支正常 CI 实测（run `51722954962`，SHA `f693d571`）

- 该提交修改了工作流与稳定性脚本，属于公共工具链变化，按规则保守运行 Linux 全量、Windows 全量加全部五个稳定性目标；因此这一轮不代表普通发版的裁剪结果。
- `quick`（Linux）242s：Lint 10s、TypeScript 15s、全量单元测试 184s，其余为依赖安装、证据生成与上传。
- Windows 作业 911s：全量测试 450s、高风险用例连续 10 次（全部五个目标）347s、TypeScript 21s、Lint 14s，其余为安装与证据归档。对应全量证据与逐目标稳定性证据均成功生成并保存。
- macOS 作业两次 attempt 都在 `runner_name` 为空时被取消；GitHub annotations 明确为 `The job was not acquired by Runner of type hosted` 与 `macOS arm64 runners ... capacity constraints`。这是基础设施排队取消，不是测试失败；本轮未取得 macOS 真实 Runner 结果，也未通过修改检查或放宽断言绕过，需在后续正常 CI/发版的 macOS 作业中补足平台验证。

### 7.5 复审修复后的正常 CI 实测（run `51734759800`，SHA `557c9ac0`）

- 本轮只修改治理脚本与回归测试；Linux `quick` 284s（Lint 11s、TypeScript 21s、全量单元测试 217s），`plan`/`timing` 各 12s。
- Windows 作业 553s：安装后 TypeScript 21s、Lint 14s、全量测试 449s；`ci-plan.mjs` 不在任何稳定性目标的依赖闭包内，按风险规则未执行稳定性步骤。
- macOS 作业 302s：TypeScript 21s、Lint 14s、全量测试 223s，稳定性步骤同样按风险规则跳过；本轮真实 Windows x64 与 macOS ARM64 Runner 均成功，未再遭遇容量取消。
