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

## 8. 1.3.30 发版复盘与可恢复交付收敛（feat/release-resumable-delivery，基线 aea0595）

### 8.1 已核实的真实根因与保留的既有修复

1. **第一轮自动发布 `51756256490` → Validation `51756304416` / Candidate `51756321982`**
   - Validation 全部复用（run `51749278300`），Candidate 双端打包与签名成功，Windows 打包 4m23s、macOS 打包 3m33s。
   - `assemble` 失败：验证清单中 `requiredJobs[*].id` 为 `"source-51749278300"`，非真实数字 Job ID。根因是 `f62299d` 前 `jobId: manifest.jobId || 'source-' + runId` 把缺字段写成了 `source-<runId>`。
   - 原始 `validation-manifest.json` 单行紧凑 JSON 为 694,845 字节（包含完整 `fingerprints` 222KB 与目标报告索引 371KB）。失败直到候选打包完成后才暴露。
2. **第二轮自动发布 `51765890228` → Validation `51765932581` / Candidate `51765949488`**
   - Validation 13m55s 全部新跑并产出 Schema 2 十个稳定性目标及 144 个证据文件；Candidate 双端打包与签名成功（macOS 排队 10m02s 后打包 3m38s）。
   - `assemble` 失败：旧 `build-candidate-report.mjs` 在 Schema 2 之外仍要求冗余的平台级 `win32/x64 stability` 计时报告，报 `缺少 win32/x64 的 stability 验收记录`。`aea0595` 已修复并由 47 项专项测试覆盖，本分支完整保留未回退。
3. **第三轮自动发布 `51771866215` / Validation `51771900590` / Candidate `51771916341` / Release `51782770893`**
   - macOS `candidate` 三次 `cancelled`，`runner_id: 0`、`runner_name: ""`、`steps: []`，annotation 为 `The job was not acquired by Runner of type hosted` 与 capacity constraints，三次各 15 分钟未分配机器（约 45 分钟外部容量等待）。
   - attempt 4 恢复时 `verifyReleaseAttempts` 判定 Windows 与 preflight 的跨 attempt 指纹一致为 `reused`，审计 `ok=true`；macOS 实际打包验收 3m38s、签名 19s、assemble 33s、最终 Release 3m16s，恢复后 8m22s 公开。正式 Tag 指向 `aea05951003a8bb474ec43a07b36e32b567afa79`。
   - Validation `51771900590` 的 `evidence-plan.json`：3 个 full 与 2 个 `workflow-queue` 复用，其余 **8 个稳定性目标 `action=run`**。核对真实 `evidence-plan` 的 `rejected` 原因：这 8 个目标在普通 CI run `51759526830` 的 artifact 中不存在或仅部分存在，且 `51749278300` 被 `blockedTargets` 阻断；`resolve-release-evidence.mjs` 原先只查 `ci.yml` 的 `ci-evidence-*`，完全不检索已成功的 `release-validation.yml` 验证包。
   - 离线比对 `32addda` 与 `aea0595` 的 10 个稳定性目标指纹：**10/10 完全一致**。因此 8 个目标重跑纯属证据来源检索缺口，不是风险要求。
4. **保留的同步修复**：`f62299d`（真实 Job ID 解析）、`5b47fc5`（task-usage `writer.flush`）、`32addda`（workflow-queue 等待真实首次请求）与 `aea0595`（Schema 2 逐目标证明）均未回退，也未增加超时、扩大重试或删除断言。

### 8.2 本次最小改动与实测/离线回归证据

- **P0 证据校验前移**：新增 `scripts/verify-validation-bundle.mjs` 作为生产方（`finalize-validation-evidence.mjs` 上传前自检，失败删除 manifest）、候选方（`validation-preflight` 并行预检 + `assemble` 独立 `validation-input` 交叉校验）与发布方（`release-gate.mjs verifyCandidateBundle`）共用的内容级验证器。`release-error.mjs` 保证错误日志不超过 600 字符。
- **P1 精确跨 SHA 复用**：`resolve-release-evidence.mjs` 纳入成功的 `release-validation.yml` 验证包，`extractValidationTargetCandidates` 按单目标提取并保留原始 `runId/runAttempt/jobId/createdAt/expiresAt/workflow` 与原始内嵌 CI 身份；`stageReusedTargetEvidence` 只暂存选中目标。`ci-plan.mjs` 补齐 `activity-workspace-routes` 精确映射，治理脚本/历史夹具改动不天然触发十轮稳定性（仍走常规三层 CI，未知路径与公共构建配置保持保守回退）。
- **P1 分阶段恢复与治理恢复**：`run-failure.mjs` / `release-auto.mjs` 将 `runnerUnassigned` 与真实测试失败分离；独立入口 `.github/workflows/release-governance-recovery.yml` 配合 `release-policy.mjs governance-delta` 白名单（不含任何验证判定脚本）与 `productSha`/`governanceSha` 分离记录复用已通过平台安装包，`release-auto.yml` 原契约未变。

离线验证实测结果（不含网络下载）：

- 56 项治理与证据测试（原 47 项 + 新增 9 项 `test/release-resumable.test.mjs`）全部通过，`eslint`、`npm run typecheck`、`node scripts/workflow-safety.mjs` 通过。
- 真实安装包离线全链路（第二轮真实 139MB DMG + 121MB EXE + 生产 Ed25519 签名 `latest.json` + `51765932581` 验证包，不替换任何字节）：`buildCandidateReport` → `verifyCandidateBundle`（含生产公钥 Ed25519 验签与包 SHA256）总耗时 **864ms** 通过。
- `32addda → aea0595` 从 `51765932581` 验证包提取 10 个稳定性目标并生成复用计划的离线计算耗时 **1,781ms**，结果 **10/10 全部 `reuse`**（其中 `workflow-queue` 保留原始 CI run `51759526830` 的来源身份与原始有效期）；指纹单目标变化、环境不符、过期、来源 Job 失败均只拒绝对应目标。

### 8.3 原实际阶段耗时 / 改造后可实测耗时 / 节省原因 / Runner 排队对比

下表中“实测”来自真实 run/jobs 时间戳或本次离线命令计时；“估计”是根据已测子阶段拼合的预期值，需下一次真实发版 timing artifact 验证。Runner 排队属于外部容量因素，不计入脚本执行时间。

| 阶段 | 原实际耗时（实测） | 改造后可实测耗时（标注性质） | 节省原因 | Runner 排队 |
| --- | --- | --- | --- | --- |
| 1.3.30 端到端准备至公开 | **约 4h45m**（15:27 准备 → 20:12:24 公开，含两轮打包后 assemble 失败与三次 macOS 未分配） | 正常无治理返工发版：估计 **10–20m**（不含外部排队） | 消除校验格式不兼容导致的整轮重打；稳定性跨 SHA 精确复用 | 不计入脚本耗时；macOS 容量不足仍可能 45m+ |
| 首轮验证 `51756304416` | 2m21s（全复用），随后候选白跑 6m02s 在 assemble 15s 失败 | 验证包 `finalize` 同 job 内自检估计 **+1–3s**；离线内容级交叉校验实测 **<0.3s**（不下载） | 不合格验证在上传前阻断；预检与打包并行暴露，不再白打两端包 | 预检在 ubuntu 上秒级排队 |
| 第二轮验证 `51765932581` | 13m55s（fresh 全量+10 目标稳定性） | 治理修复跨 SHA 且目标指纹未变时：8 个稳定性目标重跑降为 **0**；离线检索判定实测 **1.78s**，线上估计解析+下载 **1–2m**（估计） | 新增从已成功 Release Validation 包提取单目标复用 | 复用不占用 Windows/macOS 稳定性 Runner |
| 第三轮验证 `51771900590` | 7m57s（3 full + 2 目标复用，8 目标重跑） | 若命中上述同指纹验证包，估计 **2–3m**（full 仍按现有规则同 SHA/闭包复用） | 同上 | 不计排队 |
| 候选打包 Windows / macOS | Windows 实测 **4m18s**（attempt 1 与恢复均保留），macOS 实测 **3m38s** | 新冻结产品首次候选：仍各打一次，实测基准 **4m18s / 3m38s**；纯治理恢复复用平台候选时该平台打包为 **0m**（直接下载原产物，估计数十秒） | 已完成平台产物原样复用，不重新安装/构建/打包 | macOS 三次未分配各 **15m（共约 45m 外部排队，不承诺也不计入脚本耗时）**；attempt 4 实测排队 **3s** |
| 候选签名 + assemble | 实测 **19s + 33s**（assemble 失败时分别为 14s + 18s） | 不变：签名约 **20s**、assemble 约 **33s**（治理恢复仅重跑这两步而非重打包） | 治理恢复只重跑失败的 assemble/签名 | 秒级至分钟级，单列 |
| 最终 Release `51782770893` | 实测 **3m16s**（verify 21s、sign 1m23s、publish 47s） | 不变：实测基准 **3m16s**，线上验签复验保留 | 无（保留安全门禁） | 单列 |
| 治理修复后末端恢复（复用冻结产品候选） | 1.3.30 因治理修复产生新 SHA，整链重跑 | 估计 **4–6m**（不含 Runner 排队）：候选 run 内 delta 校验 + 原产物恢复/重新 assemble（约 33s）+ Release（约 3m16s）；新治理恢复入口端到端尚未在真实发版执行 | 跳过双端重新打包（节省约 4–8m 执行 + 排队），Tag 仍指向原产品 SHA | macOS 若某平台仍需重打则另计；纯末端恢复不触发 macOS 打包 Runner |

### 8.4 已通过、未验收与外部限制边界

- **已通过（本地离线）**：历史三轮真实验证包、计划、候选报告与 4 attempt 作业快照离线回归；两次历史失败根因复现并证明当前链路通过；全复用、混合复用、全新跑、跨 attempt 保留成功作业、缺文件、错 Job ID、目标缺失、哈希篡改、跨目标路径挪用、同名冲突拒绝；真实生产公钥与双端安装包验签通过。
- **已通过（正常 CI 记录）**：见本分支推送/PR 触发的常规 CI run 记录（run `51790630917`，SHA `89ae0d1`，Linux quick 4m40s / macOS 5m13s / Windows 6m44s 三端全绿，稳定性目标 0 个；仅普通 CI，不发版、不打候选包、不建正式 Release）。
- **真实未验收**：本次刻意**不触发**新的正式发版、双端候选打包演练或十轮全量稳定性演练。`release-governance-recovery.yml`、`validation-preflight` 在 GitHub Actions 上的端到端表现及 10–20 分钟目标，需在下一次真实业务发版或经授权的治理恢复时验收并记录 timing。
- **无法解决的外部限制**：GitHub 托管 `macos-15` ARM64 容量不足是平台容量问题，代码无法承诺分配时间。本分支未在任何个人 Mac 上安装自托管 Runner，未改变 Windows x64 / macOS 15+ ARM64 支持目标。

### 8.5 本分支普通 CI 失败轮次与修复记录（不自动重试掩盖）

- **首轮普通 CI `51787585115`（SHA `ff12d9dd`）**：`plan` 成功，`rehearsal-release` 跳过。`plan` 对首次分支 push（`before` 全零、无指纹输入）保守选择了全量+10 稳定性目标。
  - Linux `quick`（job `160101321936`）与 macOS `platform`（job `160101321910`）失败轮次为各自全量测试的第 1 轮：失败首个错误均为 `Command failed: git ls-tree -r --full-tree aea05951003a8bb474ec43a07b36e32b567afa79` / `fatal: not a tree object`。原因是 `ci.yml` 的 `quick` 与 `platform` job 默认浅克隆（`fetch-depth: 1`），测试直接对历史提交 `32addda`/`aea0595` 计算指纹时本地缺少 git tree 对象。输出尾部同时显示 `pass 5, fail 3` 等真实失败计数，无掩盖。
  - Windows `platform`（job `160101321952`）失败轮次（全量第 1 轮）：除上述 `not a tree object` 外，`release-resumable.test.mjs` 在 Windows 还报 `tar (child): Cannot connect to \D: resolve failed`（`new URL(...).pathname` 产生 `/D:/...` 前导斜杠与盘符冒号被 bsdtar 当作远程主机）；另有一个未改动的业务测试 `test/workflow-pipeline-worktree.test.mjs:311`（`返工时最新改动文件排在审测优先清单前面`）报 `[TypeError: fetch failed] cause: Error: read ECONNRESET`，保留真实错误供新 SHA 复验。
  - **修复（不增加超时、不放宽断言）**：测试内对历史提交指纹计算先尝试本地 git，缺少对象时按 `resolve-release-evidence.mjs` 既有方式 `git fetch --no-tags --depth=1 origin <sha>` 补齐；夹具目录改用 `fileURLToPath` 并统一以 `cwd: FIXTURES` + 相对路径调用 `tar`。修复后在本地真实 `--depth=1` 浅克隆中 9 项测试全部通过。新 SHA 的普通 CI 结果见下节/PR 记录。
- **第二轮普通 CI `51789191164`（SHA `0279c7c2`）**：`plan` 首次真实验证治理脚本变更按闭包输出 `stability: False, stabilityTargets: []`（三端全量回归，0 稳定性目标）。`quick` 通过；Windows `platform`（job `160106449743`）全量第 1 轮仅剩 `release-resumable.test.mjs` 1 个失败（`pass 8, fail 1`），首个错误为 `tar: C\:\Users\... Cannot open`——测试内还有三处绕过 `unpack` 直接对跨盘 `C:\...\Temp` 绝对路径调用 `tar -C`（工作区在 `D:`、临时目录在 `C:`）。上一轮 `workflow-pipeline-worktree` 的 `ECONNRESET` 在本轮已通过，确认其属于偶发网络连接重置。修复方式：这三处统一改用 `unpack(t, ...)` 的相对路径解包。排队中的旧 macOS 作业随后被取消，由新 SHA 重新验证。
- **最终通过轮次 `51790630917`（SHA `89ae0d1ee163c8b78c81b3dbd64b4849d3a2a44d`）**：`conclusion: success`，三端真实 Runner 全部通过且稳定性目标为 0：
  - `plan` 11s；Linux `quick` **4m40s**（全量单元测试、lint、typecheck）；macOS `platform` **5m13s**（全量测试、typecheck、lint）；Windows `platform` **6m44s**（全量测试、typecheck、lint）；`timing` 11s。
  - 整个普通 CI 从 `plan` 开始到三端通过总耗时 **7m22s**（实测，无稳定性目标重跑、无失败自动重试）。这直接实证了“治理脚本变更不触发十轮无关稳定性，但仍完整执行三端全量回归”的裁剪规则。


### 8.6 审查后入口连接修复（对应 4 个 P1 与 1 个 P2）

- **P1-1 普通发版误判治理恢复**：`runAutomatedRelease` 普通模式不再向 `release.yml` 传 `governance_sha`；`release.yml` 仅当 `governance_sha` 非空且不同于 `product_sha` 时才执行 `governance-delta`。闭环测试通过真实 `ensureCorrelatedRun` 捕获派发参数，并在 `bash -euo pipefail` 下直接执行 `release.yml` 的真实校验步骤。
- **P1-2 跨 SHA 暂存断链**：`findStagedCandidate` 匹配条件改为接受 `candidate.directory || candidate.rootDirectory`（提取自验证包的目标只有 `rootDirectory`）。闭环测试对真实 `51765932581` 验证包提取出的 10 个目标逐一调用 `findStagedCandidate` 与 `stageReusedTargetEvidence`，10/10 成功暂存。
- **P1-3 `validation-preflight` 环境变量缺失**：补充 job 级 `TARGET_VERSION`、`TARGET_SHA`（并移除对非默认 `GITHUB_REPOSITORY` 的隐式依赖覆盖问题）。闭环测试在 `set -u` 下用 mock `node` 执行真实预检 Bash 脚本，覆盖有/无已完成验证两种路径。
- **P1-4 治理恢复派发遗漏 `version`**：`ensureCorrelatedRun` 的 `dispatchInputs` 分支改为 `{ version, sha, automation_run_id, ...dispatchInputs }`，同时清理了 `resumeGovernanceDelivery` 中重复的一行断言。闭环测试捕获原始 `-f` 参数并断言无重复键、`version` 必填、`sha` 为产品冻结 SHA。
- **P2 恢复流程仍申请 Mac Runner**：`release-candidate.yml` 的 `candidate` 改为按 `candidate_matrix` 动态矩阵生成（只包含待重打平台），已复用平台完全跳过；新增 `candidate-restore`（`ubuntu-latest`）在 Linux 上下载原平台 `candidate-input-*` 并以同名 artifact 供签名与 `assemble` 消费；`candidate` 保留原静态双平台矩阵，其 `runs-on` 按 `package_keys` 路由：已复用平台回落到 `ubuntu-latest` 且所有打包/验收步骤受 `SHOULD_PACKAGE` 条件保护（不申请 `macos-15` Runner）。测试过程中还发现并修复了该脚本在 UTF-8 locale 下 `$REUSE_RUN_ID）` 全角括号被 Bash 并入变量名的隐患（统一改为 `${REUSE_RUN_ID}`）。


### 8.7 审查修复后首轮普通 CI 失败与收敛（run `51793343591`，SHA `bbc69c9`）

- 本提交区间因前一次误提交并删除了仓库根目录下的调试临时文件（`reuse-inputs/...`、`reuse-run.json` 等），`plan` 按未知路径保守规则命中 `full=true` 与 10 个稳定性目标，随后已在 `bbc69c9` 清除这些临时文件。
- **失败轮次（全量第 1 轮，未自动重跑）**：Linux `quick`（job `160119898642`）、macOS `platform`（job `160119898674`）、Windows `platform`（job `160119898636`）均失败于同一原因——`macos-compatibility.test.mjs:39` 与 `packaging-update.test.mjs:247` 报错 `TypeError: candidate.jobs.candidate.strategy.matrix.include.map is not a function`。原因是当时把 `candidate.strategy.matrix.include` 改成了动态表达式 `${{ fromJSON(...) }}`，破坏了仓库既有的静态支持平台契约测试（要求矩阵静态固定为 `win32-x64` + `darwin-arm64` 且 `os: macos-15`）。
- **修复（保留全部静态契约断言）**：恢复 `candidate` 的原静态矩阵；`runs-on` 改为 `${{ contains(fromJSON(needs.preflight.outputs.package_keys), matrix.key) && matrix.os || 'ubuntu-latest' }}`，所有打包/验收 shell 步骤加 `env.SHOULD_PACKAGE == 'true'` 条件，artifact 上传加 `env.SHOULD_PACKAGE == 'true'`。可复用平台不申请对应 OS Runner，由 `candidate-restore` 在 Linux 提供产物；`sign-candidate-manifest` 与 `assemble` 的 `needs`/`if` 同时接受对应结果。另在 `workflow-safety.mjs` 中新增对 shell 脚本 `$VAR` 紧跟非 ASCII 字符的静态检查（防止 `$REUSE_RUN_ID）` 在 UTF-8 locale 下被 Bash 识别为未定义变量）。修复后本地 103 项相关测试全绿（含 60 项治理专项与平台契约测试）。

### 8.8 审查修复后第三轮普通 CI 失败轮次记录（run `51794955659`，SHA `c9ef993`）

- **计划与范围**：因 `.github/workflows/release-candidate.yml` 与 `scripts/workflow-safety.mjs` 位于稳定性目标指纹闭包内，`plan` 保守选择 `full=true`、`stability=true`（10 目标）。本次未主动触发或重跑任何稳定性演练；`release-candidate.yml` 的 push 另产生一条 GitHub 内部空记录 run `51794953956`（`event: push`，`jobs: []`，未执行任何候选/签名/发布步骤）。
- **Windows 失败轮次（全量测试第 1 轮，job `160124842199`，2026-12-25 13:49:50Z–13:59:23Z，未做失败自动重试）**：
  - 首个失败输出：`[full-tests] TIMEOUT test/workflow-dag-worktree.test.mjs after 180000ms; pid=8156; collecting diagnostics`（`180313ms`）。
  - 汇总：`[full-tests] SUMMARY files=146 passed=145 failed=0 timeout=1 error=0 duration=476054ms`；`release-resumable.test.mjs` 在 Windows 本轮 PASS（约 70s），治理断言失败数为 0。
  - 输出尾部：`✔ 两路真实 Git Worktree 并行写入后只由合并节点落盘 (7440.469ms)`、`✔ 真实合并冲突暂停并保留首个结果，人工处理后重试不重复应用已完成分支 (6299.7478ms)`，随后停在该业务测试第 3 个用例前；诊断信息为 `"activeResources":["PipeWrap","PipeWrap","Timeout"]`，`activeHandles` 仅 stdout/stderr Socket。
  - 判定与边界：`test/workflow-dag-worktree.test.mjs` 是本次未改动的业务 worktree 测试，本次不修改其超时、重试或断言。完整失败日志已留存，最终 CI 结论以本提交后续记录或仅重跑失败作业（`--failed`）后的真实结果为准。
- **macOS**：job `160124842209`（`macos-15`）自 13:49:47Z 起 `queued`（`runner_name: null`），在后续提交推送时于 14:01:44Z 被并发策略取消（未分配机器，不计为脚本执行时间）。
- **后续精准恢复与最终三端通过（同一 run `51794955659`，代码提交仍为 `c9ef993`）**：
  - **attempt 2**（手动 `gh run rerun --failed` 仅重跑失败/未完成项）：Linux `quick` 直接保留原成功结果未重跑（`13:49:49Z` 开始）；Windows `platform`（job `160129870785`）于 14:02:58Z–14:14:05Z **成功（11m07s）**，全量测试 0 超时（`workflow-dag-worktree` 未再复现挂起）并完成 `workflow-queue` 10/10 稳定性闭包（每轮 5 pass / 0 fail，单轮约 3.3s）；macOS `platform`（job `160129870604`）排队满 15 分钟未分配 Runner 被 GitHub 取消（14:02:55Z–14:17:57Z，`runner_name` 为空）。
  - **attempt 3**（仅对 macOS job `160129870604` 执行 `gh run rerun --job`）：macOS 新作业 `160136157940` 立即分配到机器（14:18:50Z–14:28:13Z，**9m23s success**），通过全量测试与闭包内稳定性目标；Windows、Linux 与 `plan` 均保留已成功结果未重跑，run 整体结论为 **`success`**（三端均包含全量与稳定性闭包验证，稳定性闭包由 `plan` 对候选 workflow/治理脚本的保守指纹闭包规则触发，并非为治理测试额外发起）。
  - **附带说明（GitHub 0 作业记录）**：每次 push 分支还会产生一条 `workflowName: CreaOne Release Candidate`（`event: push`，`jobs: []`）的 failure 记录（如 `51794953956`、`51800435271`）。原因是 `release-candidate.yml` 第 3 行 `run-name` 引用 `inputs.version`，GitHub 在 workflow 文件 push 的内部校验上下文中无法解析该 `inputs` 表达式；该记录没有任何 job、不申请 Runner、不上传或发布任何资产，且 `on:` 仅为 `workflow_dispatch`，该写法在 `origin/main` 已存在。本次未改动该行以避免扩大变更范围。
- **闭环测试表达式加固（提交 `596a33d`，仅测试代码）**：`审查闭环 3` 中 `TARGET_VERSION`/`TARGET_SHA`/`GITHUB_REPOSITORY` 改为直接从 `validation-preflight` YAML 的 `env` 表达式解析注入，Runner 路由断言改为对 `wf.jobs.candidate['runs-on']` 的真实 GitHub 表达式求值（不再用手写 `evalRunsOn` 函数模拟）。本地 `release-resumable.test.mjs` 13/13 与 eslint 通过。
- **测试提交 `596a33d` 的普通 CI 记录（run `51800436857`，`plan` 实测 `stability: false, stabilityTargets: []`）**：attempt 1 中 Linux `quick`（job `160142373115`）与 Windows `platform`（job `160142373087`）均成功且 0 个稳定性目标重跑；macOS job `160142373106` 排队 15 分钟（14:34:37Z–14:49:37Z）未分配机器被取消。仅对该 macOS 作业重跑（attempt 2），新 job `160148463116` 排队约 5m03s 后分配到机器（14:55:23Z），全量测试 **4m24s success**（14:59:47Z 完成），Windows 与 Linux 成功结果跨 attempt 原样保留未重跑，run 整体 `conclusion: success`。

### 8.9 复审后 `candidate` 表达式与 job 依赖条件修复

- **复审 P1-1（候选 workflow 表达式语法错误）**：`release-candidate.yml` 步骤 `if` 中 8 处因括号错位出现 `==)` / `==)` 等非法表达式（如 `matrix.target ==) 'mac'`），导致 `push` 触发 GitHub 0-job failure 记录 `51803760460`。全部恢复为合法表达式（如 `env.SHOULD_PACKAGE == 'true' && matrix.target == 'mac'`、`success() && env.SHOULD_PACKAGE == 'true'`、`env.SHOULD_PACKAGE == 'true' && always() && matrix.target == 'mac'`）。
- **复审 P1-2（正常发版跳过 `candidate`）**：`candidate` 依赖 `[preflight, candidate-restore]`，首次正常发版 `candidate-restore` 因无需恢复而 `skipped`，原 `if: needs.preflight.result == 'success'` 受 GitHub 隐式 `success()` 规则影响导致 `candidate` 被跳过。改为 `if: always() && needs.preflight.result == 'success' && (needs.candidate-restore.result == 'success' || needs.candidate-restore.result == 'skipped')`：显式允许 `success` 或 `skipped`，拒绝 `failure`/`cancelled`；下游 `sign-candidate-manifest` 与 `assemble` 原有判断保持不变。
- **离线验证**：本机安装 `actionlint 1.7.12` 执行 `actionlint -shellcheck= .github/workflows/*.yml` 通过（退出码 0；不关闭 shellcheck 时仅剩 5 条仓库原有 shellcheck warning，0 条 `[expression]` 错误）。新增 `scripts/verify-workflow-expressions.mjs`（轻量 GitHub 表达式词法/语法解析与条件求值，覆盖全部 7 个 workflow 的 130 处 `if` 与 `${{ }}` 插值），并在 `test/release-resumable.test.mjs` 新增“审查闭环 5”覆盖正常发版、单端复用（Win 或 Mac）、双端复用、`candidate-restore` 为 `failure`/`cancelled` 拒绝四种场景下的 `candidate`/`runs-on`/`SHOULD_PACKAGE`/`sign`/`assemble` 求值结果。本地 84 项治理与平台契约测试全部通过。
- **普通 CI 记录（提交 `d3bbe0d`，run `51804962392`，`conclusion: success`，无失败自动重试）**：
  - 推送 `d3bbe0d` 时不再产生 `CreaOne Release Candidate` 的 0-job failure 记录，实证 8 处 workflow 语法错误已全部消除。
  - `plan` 按既有 `toolchainInputs` 规则（`scripts/stability-fingerprint.mjs` 将 `.github/workflows/*.yml` 列入全部稳定性目标的工具链输入）判定 `full: true` 与 10 个稳定性目标闭包；Linux `quick` 通过（3m57s，job `160156682301`），macOS `platform` 排队约 7s 后分配机器并通过全量+稳定性闭包（9m20s，job `160156682351`），Windows `platform` 通过全量+稳定性闭包（12m07s，job `160156682340`），三端一次全绿。

## 9. 恢复专项稳定性目标（feat/agent-task-efficiency，测量基线 c6af491f；分支已变基到 c6ce3cf5，仅多一个不改闭包的 personal-assistant 测试修复）

### 9.1 基线覆盖缺口（源码核实）

- 目标清单每平台 5 项：共有 `acp-adapter`、`pi-adapter`、`database-writer`、`workflow-queue`，Windows 另有 `windows-stability`，macOS 另有 `package-cancel-cleanup`。两份恢复专项测试 `test/context-delivery-efficiency.test.mjs` 与 `test/workflow-pipeline-recovery.test.mjs` 未直接成为任何目标，也不在 `platformSuite` 中。
- `planCi` 对 `src/runtime/context-delivery.ts`、`src/runtime/harnesses/session-router.ts` 在无指纹静态选路下为 `platform: true, stability: false`；直接修改上述两份测试文件时为 `platform: false`（仅 Linux 运行）。
- 在 `c6af491f` 用 `computeStabilityTargetFingerprints` 核实：两份测试的依赖闭包均包含 `context-delivery.ts`、`session-router.ts`、`workflow-pipeline.ts`。但依赖变化只能使已定义目标的证据失效，不能使未定义目标的用例被执行。

### 9.2 本次改动

- `scripts/stability-evidence.mjs`：两平台各新增 `context-delivery-recovery`（5 个用例：Tracker 原生压缩恢复、真实 SessionRouter 续发与取消恢复、投递代次确认竞态、任务状态补缺开关、全场景边界回归）与 `workflow-rework-recovery`（6 个用例：返工后重新确认、返工中断恢复、恢复前工作区变化、自动重审触发返工、恢复后重审期间再改文件、返工证据与门禁同源）。目标总数 10 → 14（每平台 7）。
- `scripts/ci-plan.mjs`：两份测试文件加入平台专项与 `stabilityFallback`；新增规则使 `context-delivery.ts`、`session-router.ts` 在静态选路下进入稳定性（不新增测试选择，`platformTests` 不变）。有指纹时仍按闭包精确到目标。
- 治理回归：`release-governance` / `release-evidence` 中写死的 10 / 50 改为按目标清单推导；指纹夹具补齐两份测试文件，并新增“投递确认或返工依赖变化只使对应恢复目标双平台失效”的断言；选路回归覆盖有无指纹、仅改专项测试、只改恢复依赖、普通文档与无关模块。
- 本地实测（Node v24.14.0，macOS）：`context-delivery-recovery` 子集 4 个用例 4.25 s，`workflow-rework-recovery` 子集 6 个用例 5.02 s；真实闭包文件数分别为 271 与 292（双平台一致）。治理回归 47 项通过。
- `test/release-resumable.test.mjs` 回放的真实历史证据产物只含 10 个目标，按现行门禁会被整体拒绝（`稳定性门禁目标集合不完整`），在历史修订上也算出现行目标指纹（`稳定性目标测试文件不存在`）。处理方式：断言原样拒绝、历史计划原样 finalize 被拒、`stabilityReuseBlockedTargets` 在算不出指纹时阻断该平台全部目标；正向路径改在测试内补齐的包上验证（夹具 `test/fixtures/release-history-upgrade.mjs`：历史目标原样保留，缺失目标从同平台同作业的兄弟目标克隆并改写标识，指纹取 HEAD 上的真实闭包指纹）。门禁代码未改。

### 9.3 尚未取得的证据与基线快照

- **2026-12-31 基线 CI 只读快照**：合并前基线 run `52872919738` 已覆盖双平台 14 个稳定性目标共 140 轮。本批（`feat/opt-2.0.18-batch1`）新增改动尚未推送至远端触发 CI，**本地测试结果不能替代真实 Windows/macOS CI 证据**，合入前须按 `docs/RELEASE-PROCESS.md` 在真实 CI 中核对匹配到的用例、每轮结果、平台与来源 SHA。
- 发布证据集合由 10 个目标/平台对变为 14 个；新目标首次产生 CI 证据前，发布验证会要求补跑，不得以旧目标证据替代。此前产生的 10 目标历史证据包在现行门禁下整体不可复用（含闭包未变的旧目标），新目标首次取得证据后跨 SHA 复用才恢复按闭包精确到目标。
