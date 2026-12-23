# CreaOne 发布操作手册

正式发布只消费已经冻结并通过验收的候选包。标签不能触发打包，发布工作流也不会执行 `npm ci`、测试、编译或重新打包。

## 一次性配置

以下保护必须由仓库管理员在启用发布前完成，三项缺一不可：

1. 创建 `release-signing` 和 `production-release` 两个 GitHub Environment。
2. 两个环境都只允许 `main` 部署，配置至少一名与触发发布者不同的 required reviewer，并开启“阻止批准人自审”。签名任务和最终公开任务分别需要人工批准；只有一名操作员时，必须先加一名可审批的协作者，不能让唯一审批人批准自己的部署。
3. 把 `CREAONE_UPDATE_SIGNING_PRIVATE_KEY` **只放在 `release-signing` 环境 secret** 中，然后删除同名仓库级 secret。`CREAONE_UPDATE_PUBLIC_KEY` 是公开验签值，可以保存在仓库 variable 中；构建、测试、PR 和普通 artifact 永远不接收私钥。

GitHub secret 只能写入、不能通过 API 回读。迁移必须由管理员从原安全保管位置直接写入 `release-signing`，确认环境 secret 出现后再删除仓库级 secret；不要把私钥贴进 issue、聊天、日志或临时文件。当前仓库若只有一名协作者，`prevent_self_review` 会按设计阻止其批准自己触发的候选签名和最终公开。

配置完成后，由有仓库管理权限且已登录 `gh` 的操作员执行：

```bash
node scripts/verify-release-controls.mjs fengcheng01/creaone
```

该检查会确认两个环境都有审批与 `main` 分支限制、禁止自审，且私钥没有留在仓库级 secret。检查失败时不要触发候选或正式发布。

## 第一步：冻结 SHA 并完成发布前验证

1. 在 `main` 完成版本提交。`package.json`、`package-lock.json` 的 `version` 和 `packages[""].version` 必须一致。
2. 记录该提交的完整 40 位 SHA。之后任何代码、依赖、构建配置或版本变化都会产生新 SHA，不能沿用旧候选。
3. 在 Actions 手动运行 **CreaOne Release Validation**，输入版本号和完整 SHA。该工作流不打包、不签名，只验证这个冻结 SHA：Linux 全量检查、Windows/macOS 各自的全量类型检查、Lint 与单元测试、Windows/macOS 各自的高风险用例连续 10 次，分别作为独立 job 执行。
4. 验证失败时在同一个 run 中只重跑失败 job（例如 `gh run rerun <run-id> --failed`）。每个必需 job 取“最新一次出现”的结果：已成功的同 SHA job 可以跨 attempt 复用，但某 job 最新一次失败时不能回退到更早的成功记录。`finalize` 汇总全部必需 job 后写出 `creaone-validation-<版本>-<完整SHA>`，缺失、过期或任一必需 job 未通过都会阻断后续候选打包。
5. 验证全绿后，再在 Actions 手动运行 **CreaOne Release Candidate**，输入同一版本号和完整 SHA。候选预检要求同一 SHA 存在成功的最新 `release-validation` run、未过期验证 artifact，并再次校验其中的冻结清单；不会把日常 CI 的跨平台 runner 排队当作发布验证结果。

候选工作流只消费已经通过验证的同 SHA 证据，在 Windows x64 与固定 `macos-15` ARM64 原生环境安装依赖、生成图标、构建、Reader、Smoke、打包、`verify-package.mjs` 和真实安装包启动。Windows 还会安装上一正式版、写入真实数据、原位升级并核验迁移；macOS 也会由上一正式版写入数据后由候选读取。macOS 验收使用本次 job 临时创建、解锁并在结束时删除的独立系统钥匙串，真实通过 `safeStorage` 写入模型密钥，不启用明文回退。候选产物名固定为 `creaone-candidate-<版本>-<完整SHA>`，保留 14 天，包含两个安装包、签名 `latest.json`、`candidate.json`、发布前验证证据、逐项验收与打包阶段报告。

后续版本的最低 macOS 版本集中定义在 `release-compatibility.json`，当前为 15.0，Windows 支持范围不变。后续版本只提供 macOS ARM64：主应用必须只含 `arm64`；`Info.plist` 的 `LSMinimumSystemVersion` 为 15.0；原生 `artifact-reader.dylib` 只含 `arm64`，`LC_BUILD_VERSION.minos` 为 15.0。出现 `x86_64` 切片会阻断候选。真实启动验收还会让打包应用通过审批写入大型合成文件，再经文件快照分页接口读取首页和末页，确认 SQLite 读取扩展被实际加载并完成预览。配置、架构或最低版本不一致会在签名和上传前阻断候选。

打包应用验收的调试页面请求、WebSocket 握手、每次 CDP 调用和状态探测都只能使用启动期限的剩余时间；任一步超时会立即写失败报告并结束本次应用、第二实例和临时模型进程。macOS 启动使用隔离的 userData 并传入 `--use-mock-keychain`，避免临时 ad-hoc 签名访问系统钥匙串时触发授权框，导致把环境授权问题误报成应用启动卡死。失败报告保留平台、失败阶段、具体检查名、首个错误，以及进程 PID/存活状态/stdout/stderr 尾部、CDP 最后探测状态、钥匙串模式与当前默认项、隔离 userData 的 `main-crash.log`/`main-crash.prev.log` 尾部；输出先脱敏再截断，不会留下仍在运行的验收进程。

每个平台的安装包和 JSON 报告会先整理为 `candidate-stage/assets/`、`candidate-stage/reports/` 再上传。签名作业按固定目录合并 artifact，不会保留 `build/release/` 多路径前缀；合并后的安装包必须直接位于 `installers/assets/` 后才能签发清单。

发布前验证与候选打包是两套独立 run。候选打包不会再次运行 Lint、全量测试或稳定性门禁，而是从验证 run 下载同 SHA 的 Linux、Windows/macOS 全量测试与双平台稳定性 artifact，并在冻结候选时再次核对清单。`verify-package.mjs` 同时核对包内 ASAR、Worker、原生库、更新验签能力和 CI 配置的 Ed25519 公钥；构建和测试步骤始终只拿公钥。

单个平台因 runner 或瞬时基础设施失败时，验证 run 只重跑失败测试 job，已成功的同 SHA 结果继续复用；候选阶段如需重跑，也继续复用验证 run 的测试与稳定性证据，只重新执行对应打包与验收作业。最终 `creaone-candidate-*` 只上传一次，已经形成后不得覆盖。若失败来自测试、代码、依赖或构建配置，修复后必须对新 SHA 重新验证并重新生成候选，不能混用两个 SHA 的结果。

## 第二步：查看验收结果并审批

只有同时满足以下条件才进入正式发布：

- 同一冻结 SHA 的 `release-validation` run 成功，`validation-manifest.json` 与 `candidate.json` 中的 run、版本、SHA 和全部必需作业一致，验证证据与平台测试/稳定性 artifact 均未过期；
- 候选 run 的结论是 `success`，head SHA 等于冻结 SHA，输入 SHA 完全一致；
- `candidate.json` 状态是 `accepted`，平台恰好为 `win32/x64` 与 `darwin/arm64`；
- 每个平台都实际执行并通过首次启动、旧数据迁移、核心会话、审批、停止、托盘窗口恢复、通知；Windows 另有独立的任务栏最小化恢复和上一正式版安装升级；
- macOS ARM64 安装包通过 `Info.plist`、主应用与 reader 架构及 `LC_BUILD_VERSION.minos` 校验，并实际完成文件快照分页预览；
- 两个安装包和 `latest.json` 的 SHA256 与清单、候选报告一致，Ed25519 签名可由内置公钥验证；
- 候选产物尚未过期。过期后必须重新生成候选，不能手工延期或复用。

验收通过后，由发布审批人创建指向同一完整 SHA 的 `v<版本>` 标签。标签只记录已批准提交；即使有人先创建了标签，`release.yml` 也会校验候选 run、SHA、产物和原标签完全一致，不会因为标签存在而放行。

## 第三步：正式发布

1. 手动运行 **CreaOne Release**，输入版本号、候选 run ID 和完整 SHA。建议先以 `dry_run=true` 跑一次：它会验证并生成正式签名清单，但不会创建 Draft，也不会公开 Release。
2. 等待 `release-signing` 批准。该作业重新下载原候选安装包，只生成并验证正式签名的 `latest.json`；不会重新安装依赖、测试、编译或打包。
3. 等待 `production-release` 批准。工作流先创建 Draft Release 并上传两个安装包和 `latest.json`，再下载 Draft 实际资产核对文件名、数量、大小和 GitHub SHA256 摘要，全部一致后才执行公开操作。
4. 公开后再次核对 Release 非 Draft、资产仍为三项且摘要一致。失败时保留上一正式版；不删除旧 Release、不覆盖已发布资产、不移动标签。

不要在失败后对同名 Release 执行 `--clobber`。如果候选过期、SHA 不匹配、版本变化、标签不一致、已有同名 Release、缺资产、清单签名无效或任一验收未执行，发布门禁会直接拒绝，必须重新生成候选。

带 `-` 的测试或预发布 SemVer 在正式工作流中只能创建为 GitHub prerelease，Draft 和公开后的核验都会拒绝它变成正式最新版；演练候选不需要执行正式发布。

如果发布在 Draft 已创建、但资产上传或 Draft 完整性核验阶段失败，该未公开 Draft 会占住同名标签，后续运行会 fail-closed。由仓库管理员检查失败 run 和 Draft 内容后手工删除这个未公开 Draft，再重新运行正式发布门禁；绝不修改或删除上一已公开版本。资产在 Draft 全部核齐前不会被公开。

## 更新兼容与旧客户端边界

`latest.json` 继续使用现有 Ed25519 签名算法和载荷格式，不增加会改变签名载荷的字段，因此 Windows 与 macOS ARM64 旧客户端仍可验证新清单。下载集合只允许 `win32` 与 `darwin-arm64`，不生成 `darwin-x64`，也不生成通用 `darwin` 回退项。新版客户端发现 macOS 更新时先读取当前系统版本：14.7、低于 15.0 或版本解析异常都只显示兼容性提示，不提供安装按钮；Intel Mac 也只显示不再提供 Intel 安装包，不提供下载或安装入口。新版客户端的 DMG 暂存流程会在退出旧进程前用系统 `plutil` 读取新包的 `LSMinimumSystemVersion`；字段缺失、损坏、低于 15.0 基线或高于当前系统时，都会拒绝替换并保留旧应用与数据。

已经安装的旧 Intel 客户端仍可能看到新版本号，但旧选择器只会尝试 `darwin-x64` 或通用 `darwin`，两者都不在新签名清单内，因此拿不到适用安装包，不能下载或进入自动安装。这些客户端没有新版架构提示，当前流程无法回追修改，不能声称旧客户端也会显示兼容提示。旧 Intel Mac 可保留已安装版本或迁移到 Apple Silicon。旧客户端同样不包含 macOS 版本校验和 DMG 暂存校验，旧系统用户应保留原版本或先升级 macOS；本项目不为这些旧客户端继续维护兼容分支。破坏性演练只使用专用测试密钥和隔离更新源，正式签名链与用户更新通道不会接收测试包。

## 可观测性与专项稳定性

每个阶段通过 `scripts/run-stage.mjs` 保存平台、命令、开始/结束时间、耗时、退出码、具体测试名和首个错误。`release-timing.mjs` 在全部作业结束后从 Actions API 补记 runner 排队时间，并把 `queuedMs`、`testMs`、`packageMs`、`otherMs` 分开汇总；每个作业结果标记为 `success`、`software`、`cancelled`、`infrastructure`、`skipped` 或 `pending`，runner 未获取、容量不足等基础设施故障不会算成软件测试失败。CI、发布前验证、候选和正式发布各自保留 timing/验证证据；候选 `candidate.json` 中的 timing 是冻结候选时的快照，最终上传和 assemble 耗时以同一 run 的 `candidate-timing-<run ID>-<run attempt>` 为准。

普通 CI 只运行 Lint、TypeScript 和受影响测试，不打包、不签名，也不作为发布前双平台全量验证的替代。影响面无法可靠判断、依赖或构建配置变化时自动回退全量；纯文档只做文档基础校验。跨平台专项集合也由变更计划生成：基础平台用例之外，自主协同、SessionRouter、任务结果汇总与发版验收相关变化会触发对应专项，完整回退集合包含自主协同、SessionRouter、发布治理与启动超时用例。macOS 专项和夜间 stability 固定使用 `macos-15`（ARM64），不跟随浮动的 `macos-latest`，也不再创建 Intel Mac 作业。发布前验证和夜间 stability 会把 Pi 等待模型时响应停止、进程树、ACP/MiMo stderr、SQLite Writer、队列及 Windows 路径用例在对应平台连续执行 10 次。runner 不自动重试失败用例；每次执行都写出独立的 `creaone-stability-iteration` 报告，聚合报告按平台和架构使用独立文件名、冻结进候选证据，失败输出尾部一并保留，任何一次失败或偶发失败记录都会让门禁失败。候选汇总与正式发布门禁会按规范目标逐项核对：每个平台必须包含全部规范目标，每个目标的第 1 至第 10 轮各执行一次且仅一次，逐次报告的文件、目标、轮次、退出码、时间和平台架构必须与聚合记录一致；只减少成功记录但保留 `iterations: 10`、遗漏或重复记录、伪造逐次证据都会被拒绝。

全量后端测试由 `run-full-tests.mjs` 按文件启动独立子进程，默认 4 路并发、每 15 秒输出进度心跳、单文件 180 秒超时。超时前会请求测试进程返回活动句柄、活动请求、资源和定时器信息，并从操作系统采集该进程及其 Git/Worker 子进程树，随后终止整棵进程树。失败文件保留输出尾部并写入 `full-test-diagnostics-*.json`，不会因为同一并发批次里的另一个文件挂起而遮住更早发生的失败。

SQLite 锁竞争测试等待 Worker 发出的真实 `busy` 事件，不再睡固定秒数猜进度；Writer 的完成回执来自提交后的 Worker 回复。ACP/MiMo 诊断等待进程退出、stdout/stderr 自然结束或进程树清理后的管道关闭事件，短暂定时器只作为清理失败的最终兜底。
