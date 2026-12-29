# CreaOne P1：Agent 运行时成本失控、缓存命中及编排恢复专项修复报告

- 分支：`fix/agent-runtime-cost-control`
- 基线提交：`d4eb43b`（`origin/main`）
- 独立工作树：`/Volumes/pico-workspace/Github/creaone-agent-runtime-cost-control`
- 状态：已完成代码修复与 macOS 离线回归验证，**未合入 `main`，未打包发版**，待审查。

---

## 一、已确认的根因与实际复现证据（按严重程度排序）

### 严重度 P1：缺乏统一逻辑任务级预算账本，刷新租约/切换阶段可绕过 120 次请求上限

- **现场证据**：2026-12-29 Windows 账单记录 299 次 API 请求、126,689,296 Token、¥69.10；三次执行合计 107,374,751 Token，其中 34,799,596 为未命中输入，输出仅 343,475。
- **已确认根因**：
  1. `src/runtime/local-model-relay.ts` 仅在单张短期票据内存对象（`Grant`）上维护 `generationRequests`（默认 120），没有跨阶段、续发、重试、切模型、换租约及重启持久化的任务级账本。
  2. `src/runtime/orchestrator.ts` 调用 `sharedModels.issue()` 时未传入 `onMetric` 回调，导致共享模型 Worker 丢失 Relay 级请求计数与真实用量。
- **修复前基线复现**（`scratch/baseline-repro.mjs`，基线 `d4eb43b`）：
  - 发起 300 次大输入请求（每次 200,000 输入 / 80,000 未命中），仅在触发 429 后刷新租约即可绕过限制：**直达上游 300 次，累计模拟输入 60,000,000 Token**。

### 严重度 P1：429 与非认证错误误报为登录态问题，错误分类缺失本地/余额区分

- **现场证据**：执行返回 429「本次任务的模型生成请求次数已达上限」，Claude Code 适配器仍可能走兜底误报。
- **已确认根因**：
  1. `src/runtime/harnesses/claude-code-adapter.ts` 的 `resultError()` 将无法通过 `providerFailure` 归类的全部错误（含 `ticket_request_limit`、`error_max_turns` 等）统一兜底为「`Claude Code 未成功完成请求，请检查登录态或会话配置`」。
  2. `src/runtime/local-model-relay.ts` 对本地拒绝错误未统一附带 `x-creaone-relay-failure` 响应头，上游真实 429 未显式透传 `Retry-After` 与 `x-creaone-upstream-status`。
- **修复前基线复现**：
  - `ticket_request_limit` → `"Claude Code 未成功完成请求，请检查登录态或会话配置"`
  - `error_max_turns` → `"Claude Code 未成功完成请求，请检查登录态或会话配置"`

### 严重度 P1：Anthropic → Chat Completions 桥接回迁动态 `system` 污染前缀缓存

- **真实 Claude Code CLI `2.1.337` 离线抓包证据**（二进制 `/Users/tangh/.cache/magpie/claude-code/2.1.337/claude`，隔离临时配置目录，未修改用户全局环境）：
  - Anthropic 直连出站请求中，`body.system`（7,064 B，3 个 text 块）和 `body.tools`（6,090 B）跨连续 4 次请求保持稳定；
  - Claude Code 会在 `body.messages` 中插入 `role: 'system'` 的动态提醒消息（含 `<system-reminder>`）。
- **已确认根因**：
  1. `src/runtime/anthropic-chat-bridge.ts` 原先将 `body.messages` 中**任意位置**的 `role: 'system'` 全部抽离并拼接进首条 `messages[0]`；后续动态提醒一变，`messages[0]` 即变化，导致 OpenAI Chat Completions 供应商整段历史前缀缓存失效。
  2. `translateTools()` 未对工具 `input_schema` 对象键序做规范化。
  3. `src/runtime/agent-loop.ts` 工具集合未按键名排序。
- **修复前基线复现**：
  - 模拟 50,255 B 对话（静态 system 20 KB + 历史 30 KB），仅在对话尾部新增一条动态 `system` 提醒后：**`stable=0B, simulatedPrefixRatio=0%, firstDiff=messages[0]`**。
- **客观边界说明**：上述抓包证明了桥接回迁是已确认的缓存前缀破坏根因之一；由于缺乏故障当天的逐请求原始日志，**不把全部缓存命中下降武断归结为唯一原因**。

### 严重度 P1：大型 Git/Java 多模块仓库审测熔断且实现失败阶段丢失改动证据

- **现场证据**：审测报告提示工作区超过 256 MiB 扫描上限、本次运行没有可核验的文件改动，无法安全完成交付。
- **已确认根因**：
  1. `src/runtime/workflow-workspace-fingerprint.ts` 对仓库执行无差别的目录全量遍历（上限 8,000 文件 / 256 MiB），未识别 Git 忽略的 `target/`、`build/` 等大型构建产物。
  2. `src/runtime/orchestrator.ts` Worker 失败/超时/取消分支写死 `files: []`，且直接清理隔离工作树，丢失真实改动证据。
  3. `src/runtime/workflow-pipeline.ts` 的 `changedWorkspaceFiles()` 仅筛选 `stage.status === 'completed'`，忽略了失败/暂停阶段已产生的真实改动。

### 严重度 P2：用量统计混淆 Agent 执行次数与真实 API 请求数，缺乏诊断导出

- **已确认根因**：原 `TaskUsage` 未区分外部 Agent invocation 与内部真实模型 API 请求数；缺乏加权缓存、已知/未知费用区分、阶段明细、预算剩余、扩容恢复与一键脱敏诊断导出。

---

## 二、每项修复及精确源码位置

| 模块 | 主要修复内容 | 源码位置 |
| :--- | :--- | :--- |
| **P1-1 统一任务预算账本** | 新增 SQLite 持久化表 `task_budget_ledgers`（带 revision 守卫）；实现 `TaskBudgetLedger`（默认软预警 75%、普通对话 80 req/12M input/2.5M uncached、编排 160 req/25M input/6M uncached、不依赖审批模式关闭）；同步原子预留 `reserveRequest`、流式实时更新、按 `requestId` 去重（Relay 权威优先）、显式 `increaseBudget`、未知单价保持 `knownCostUsd: null / costStatus: 'unknown'`、原生 CLI `recordObservedUsage` 标记 `advisory_stream` | `src/runtime/task-budget.ts`、`src/storage/schema.ts`、`src/storage/db.ts`、`src/storage/database-write-worker.ts`、`src/storage/database-writer.ts`、`src/shared/contract.ts` |
| **P1-1 路由/编排/循环接入** | Relay 发往上游前原子预留并流式结算；`SharedModelRouter` 透传预算与前缀诊断；`OrchestratorEngine` 派单前 `assertNotPaused`、修复 Worker 丢失 `onMetric` 并按 `requestId` 去重；`AgentLoop` 与 `SessionRouter` 全链路接入（续发/预算暂停继承同一 `logicalTaskId`）；Claude Code 原生模式透传可选 `maxTurns` | `src/runtime/local-model-relay.ts`、`src/runtime/shared-model-router.ts`、`src/runtime/model-stream-telemetry.ts`、`src/runtime/orchestrator.ts`、`src/runtime/agent-loop.ts`、`src/runtime/harnesses/session-router.ts`、`src/runtime/harnesses/claude-code-adapter.ts`、`src/runtime/server.ts` |
| **P1-2 429 分类与恢复边界** | 新增 `DetailedErrorKind`、`classifyDetailedErrorKind`、`parseRetryAfterMs`；严格区分 `task_budget_exhausted`、`ticket_request_limit`、`ticket_count_limit`、`insufficient_balance`、`rate_limited`、`auth_failed`、`model_mismatch`、`protocol_incompatible`、`context_overflow`、`network`；彻底移除 Claude Code 适配器非认证错误的登录态误报兜底；禁止对预算/余额/认证/模型不匹配及已有改动阶段自动重试；真实 429 透传并尊重 `Retry-After`；新增 `haltReason: 'budget_exhausted'` | `src/shared/errors.ts`、`src/runtime/local-model-relay.ts`、`src/runtime/harnesses/claude-code-adapter.ts`、`src/runtime/harnesses/turn-outcome.ts`、`src/runtime/workflow-pipeline.ts` |
| **P1-3 缓存前缀稳定与诊断** | 新增 `PromptCacheDiagnosticsStore`（仅存分段字节长度、短摘要与 `simulatedPrefixRatio`，严禁存正文/凭据）；`anthropicToChatCompletionRequest` 仅合并首部连续 `system`，后续动态 `role: 'system'` 保留原位，深排序工具 schema 键序且不透传 `cache_control`；`AgentLoop` 工具按键名排序且仅在直连 Anthropic 时启用 `cacheControl: { type: 'ephemeral' }` | `src/runtime/prompt-cache-diagnostics.ts`、`src/runtime/anthropic-chat-bridge.ts`、`src/runtime/agent-loop.ts` |
| **P1-4 上下文复用与循环收敛** | 新增 `task-context.ts`（`extractStructuredPlanSummary`、`formatImplementationPlanDigest`、`formatReviewFocusContext`、`formatReworkMinimalContext`、`canReuseNativeSession`、`compactToolOutput`）；返工仅携带未解决 blocker/major 与关联文件/可复用通过验证；跨模型/权限/引擎严禁盲目复用原生会话；`TurnProgressGuard` 新增 `recordContextGrowth` 与静态文件重复读取 `nudge`（不误伤 `list_dir` 长链路） | `src/runtime/task-context.ts`、`src/runtime/progress-guard.ts`、`src/runtime/workflow-pipeline.ts`、`src/runtime/agent-loop.ts` |
| **P1-5 大仓库审测与证据恢复** | 不放宽 256 MiB 全量扫描上限；新增 `captureGitWorkspaceFingerprint`（基于 Git HEAD + `status --porcelain=v1 -z` + 未跟踪业务文件 + 关键构建/依赖配置文件摘要，安全忽略 `.gitignore` 构建产物）；`captureReviewWorkspaceSnapshot` 在 Git 仓库全量超限时优先升级为 `git-baseline`；Worker 失败/超时/取消先捕获真实 `files` 并在有未合并改动时保留工作树；`changedWorkspaceFiles` 纳入失败/暂停阶段改动证据 | `src/runtime/workflow-workspace-fingerprint.ts`、`src/runtime/orchestrator.ts`、`src/runtime/workflow-pipeline.ts` |
| **P2-6 用量展示与诊断导出** | 后端提供 `POST /api/v1/task-budgets/:logicalTaskId/increase` 与 `GET /api/v1/task-budgets/:logicalTaskId/diagnostics`；`TaskUsageTracker` 聚合账本（严格区分真实 `0%`、`partial`、`unknown` 与加权命中率）；前端 `UsageBadge` 区分 Agent 执行次数与真实 API 请求数、展示未命中 Token、加权缓存、已知费用（未知明示）、阶段明细、增加预算并准备继续、一键导出脱敏诊断 | `src/runtime/task-usage.ts`、`src/runtime/server.ts`、`renderer/src/types/contract.ts`、`renderer/src/api/client.ts`、`renderer/src/utils/orchestration.ts`、`renderer/src/components/UsageBadge.tsx` |
| **CI 影响面映射** | 注册 `task-budget`、`prompt-cache-diagnostics`、`task-context` 与 5 个新增测试文件映射 | `scripts/ci-plan.mjs` |

---

## 三、修复前后量化对比（离线模拟实测）

> **口径声明**：以下 `simulatedPrefixRatio` 与 `mockUsage` 均为本地离线模拟上游测得的出站前缀与预算控制指标，**不等同于真实厂商线上 KV Cache 命中率或真实计费账单**。

| 验收维度 | 修复前（基线 `d4eb43b`） | 修复后（本分支实测） |
| :--- | :--- | :--- |
| 300 次大输入请求（换租约/切模型/缓存骤降） | 300 次全部直达上游，累计 60,000,000 Token | 达到未命中输入上限（1,000,000）立即熔断，仅前 10 次到达上游；后续 290 次本地拦截；重启与换租约/切模型均不可绕过，仅显式扩容后放行 |
| Claude Code 错误分类（`ticket_request_limit` / `error_max_turns`） | 均误报「请检查登录态或会话配置」 | 精确归类为 `budget_exhausted` / 保留脱敏真实错误，不再误报登录态 |
| 动态 `system` 消息前缀稳定率（离线 50KB 对话） | `stable=0B (0%)`, `firstDiff=messages[0]` | `firstDiff=append_only`, `simulatedPrefixRatio > 99%`，且不向 Chat 上游透传 `cache_control` |
| 真实 Claude Code `2.1.337` CLI 离线桥接多轮调用 | 动态 `system` 被合并至 `messages[0]` | `messages[0]` 跨全部请求字节一致，动态 `system` 保留原位（`systemIndices.length >= 2`），后续全部请求 `firstDiff=append_only` 且 `simulatedPrefixRatio >= 95%` |
| 中等规模编程任务上下文与前缀对比（`BENCH_CONTEXT_COMPARE`） | `beforeTotal=37212B`, `beforeStable=0B (0%)`, `beforeUncached=37212B` | `afterTotal=21383B`, `afterStable=20770B (97.1%)`, `afterUncached=613B`（日志从 `7844ch` 压缩至 `131ch` 并保留关键 `AssertionError`） |
| >256 MiB（270 MiB `target/bundle.jar`）、1,050 文件 Java/Maven Git 仓库 | 全量扫描失败：`超过 256 MiB 的扫描上限` | 全量上限仍严格保持 256 MiB；Git 基线快照核验通过，且对外部编辑、新增未跟踪业务文件、修改 `pom.xml` 均准确检测拦截 |

---

## 四、第二轮独立复审 5 组 P1 缺陷与协议回退修复

独立复测否决首轮合并后，针对实测复现的 5 组生产入口 P1 缺陷及严格上游协议适配完成全面修复，并通过真实 `startRuntime()` HTTP 入口、SQLite 重启与模拟原生事件流端到端验证：

1. **P1 续发/增额恢复/重启/编排转普通对话绕过预算**：
   - 根因：`session-router.ts` 原先仅在内存 `activeLogicalTaskBySession` 且仅在 `isPaused()` 时继承，增额恢复后重建账本、重启丢失映射、编排转普通对话分账。
   - 修复：新增持久化表 `session_active_logical_tasks`（`src/storage/schema.ts`、`src/storage/db.ts`、`database-write-worker.ts`、`database-writer.ts`）；`TaskBudgetLedger` 新增 `resolveSessionLogicalTask`、`bindSessionLogicalTask`、`markSessionTaskCompleted`；`pause()` 写入 `paused`、`increaseBudget()` 写入 `resumed_after_increase`；`messageInput` 支持 `newTask`/`logicalTaskId`；`SessionRouter.send()` 前置统一解析锚点并立即 `assertNotPaused`（绝不启动 Agent），异常/中止轮次保持 `active`；`WorkflowPipelineEngine` 与 `DagWorkflowEngine` 同步绑定 `workflow:<runId>` / `dag:<runId>` 会话锚点。
2. **P1 生产执行入口未全面接通统一账本**：
   - 根因：原生外部 Worker（无 `providerId`）、内置 `AgentLoop.runWorker`、只读 `runSubagent`、`DagWorkflowEngine.dispatchNode` 及普通对话自主协同存在分账或漏接。
   - 修复：`HarnessTurnRequest` 与 `NativeTurnOptions` 透传 `budgetContext`；`session-router.ts` 注入 `orchestration.context.budgetContext`；`orchestrator.ts` 统一 `workerBudgetContext` 并接入原生外部 Worker 实时记账/终态对账/超限中止及不可观测保守记录；`agent-loop.ts`（主循环与 `runWorker`）、`subagent-runner.ts` 和 `workflow-dag-engine.ts` 全链路接入 `TaskBudgetLedger` 并注入 `server.ts`。
3. **P1 原生 Claude Code 重复计量、流式不完整漏计、跨重启不幂等**：
   - 根因：`session-router.ts` 将单请求 `requestUsage` 与终态 `authoritative` 分别按不同 ID 记账导致翻倍，且内存去重重启丢失、首次流式快照不完整会丢弃后续增量。
   - 修复：`PersistedTaskBudgetRecord` 持久化 `settledRequests`（有界 512）与 `reconciledTurns`（有界 128）；同来源同 `requestId` 合并正向差值不增请求次数（既不翻倍也不漏计 `output` 增量）；新增 `reconcileTurnUsage` 对终态权威汇总仅补正向缺口；`session-router.ts` 与 `orchestrator.ts` 按 `requestUsage` / `authoritative` 精确分流。
4. **P1 硬预算穿透、在途预留丢失、吞写库错误与 120 次租约割裂**：
   - 根因：`reserveRequest` 未预估费用、缺失 usage 按 0 结算、在途预留仅内存、`server.ts` 异步吞错、`local-model-relay.ts` 与 `agent-loop.ts` 硬编码 `estimatedUncachedTokens: 0` 且 120 次租约未与账本统一。
   - 修复：`reserveRequest` 保守估算未命中输入（无稳定命中率时 100% 计未命中）与已知模型费用并发送前硬拦截，未知单价标记 `hardCostGuaranteed: false`；缺失 usage 保守计入预算守卫下界（`estimatedTokensIncluded`）；持久化 `inFlightReservations` 且强制同步严格写库（失败回滚并抛错阻断上游，移除 `server.ts` 吞错异步回调）；崩溃重启保留未对账在途预留；绑定 `budgetLedger` 时由任务预算权威管控请求次数不再被孤立 120 次租约割裂。
5. **P1 Git 审测快照可被隐藏标志绕过**：
   - 根因：`captureGitWorkspaceFingerprint` 仅依赖 `HEAD + git status + 根部 13 配置文件`，`--assume-unchanged`、`--skip-worktree` 修改、暂存区变化、子模块 `pom.xml` 和显式依赖被忽略文件会漏检。
   - 修复：`src/runtime/workflow-workspace-fingerprint.ts` 执行 `git ls-files -v -z` 强制检测小写/`S` 隐藏标志并计算真实磁盘 SHA-256；通过 `git write-tree` 纳入暂存区树摘要；枚举全部已追踪文件对全层级子模块构建配置算 SHA-256、其余做 `lstat` 元数据核验；支持 `extraRequiredFiles` 强制核验显式依赖（含被忽略文件）；校验 `realpath` 防仓库外符号链接逃逸。
6. **缓存前缀严格上游协议自适应回退**：
   - 修复：`anthropic-chat-bridge.ts` 新增 `midSystemMode: 'preserve' | 'inline_user_tag'`（默认原位保留）；`local-model-relay.ts` 在严格上游返回 400/422 拒绝中段 `role: 'system'` 时自动按连接切换为原位 `[System Update]` user 标记块重试一次，**严格保持 `messages[0]` 字节级不变**，不将动态 system 回迁。
7. **前端同步与 HTTP 端点补充**：
   - `server.ts` 新增 `GET /task-budgets/:logicalTaskId`；`renderer/src/components/UsageBadge.tsx` 对单价未知模型明确展示“单价未知，不保证硬费用上限”。

---

## 五、测试与验证结果

### 第二轮真实 HTTP 端到端与专项回归测试
- `test/runtime-cost-control-e2e.test.mjs`：**6/6 通过**
  - 缺陷 1：消耗 300 万 Token 暂停 -> 重启 `startRuntime()` 未增额直接续发被 HTTP 429 拦截且 Agent 调用 0 次 -> HTTP 增额后发“继续”继承原账本并保留 300 万累计 Token -> 编排转普通对话自动关联原 `workflow:<runId>` 账本
  - 缺陷 2：原生外部 Worker（超限暂停/不重复计次）、只读 `runSubagent`（共账）及真实 `DagWorkflowEngine.start` 单节点运行（`dag:<runId>` 账本与会话锚点绑定）
  - 缺陷 3：原生 Claude Code 流式补齐（1000/0 → 1000/10）与终态权威汇总（1000/10）精确计为 `1 次请求 / 1000 输入 / 10 输出`，跨重启幂等
  - 缺陷 4：`$0.01` 费用上限拦截 100 万预计输入（上游 0 次）；缺失 usage 5×900 在 1000 上限下只放行 1 次（含真实 Relay HTTP 回归）；并发未命中输入 4×600 在 1500 上限下只放行 2 次；在途预留崩溃重启后 1 次上限拦截第 2 次；写库失败抛错阻断；绑定账本后上限 130 顺利通过第 121~122 次请求
  - 缺陷 5：检出 `assume-unchanged`、`skip-worktree`、暂存区变化、子模块 `pom.xml`、显式忽略依赖 `generated-input.txt` 并拦截指向仓库外的符号链接
  - 缓存协议适配：严格上游 400 拒绝中段 `system` 后自动原位回退重试成功，`messages[0]` 字节级完全不变
- 全组专项回归（`runtime-cost-control-e2e`、`task-budget-control`、`cache-prefix-stability`、`large-workspace-review-recovery`、`context-efficiency-benchmark`、`usage-diagnostics-export`）：**21/21 通过**
- 核心受影响既有回归（`errors`、`model-check`、`task-usage`、`claude-code-adapter`、`automatic-model-sharing`、`turn-reliability`、`orchestrator`、`autonomous-orchestrator`、`workflow-pipeline-recovery`、`workflow-dag`、`workflow-pipeline-core`）：**196/197 通过（0 失败，1 跳过）**
- `npm run typecheck`（主进程 + renderer）：**通过（0 错误）**
- `npm run lint`：**通过（0 错误）**
- `npm run test:renderer`：**670/670 通过**

### 同步更新的 3 条旧行为测试断言（均对应本次修复缺陷本身）
1. `test/claude-code-adapter.test.mjs` L250：旧断言期望 `error_max_turns` 返回误导性兜底文案 `'Claude Code 未成功完成请求，请检查登录态或会话配置'`；现已更新为断言保留真实脱敏原因 `'Claude Code 未成功完成请求：Reached max turns'`。
2. `test/automatic-model-sharing.test.mjs` L138：旧断言期望出现在 `user` 之后的动态 `system` 消息被合并回 `messages[0]`；现已更新为断言其保留在原顺序位置以保护首部前缀稳定。
3. `test/turn-reliability.test.mjs` L268：旧断言期望 `rate limit exceeded` 归类为 `'quota'`；现已更新为 `'rate_limited'`，并新增 `'insufficient_balance'` 与 `'budget_exhausted'` 断言。

---

## 五、第三轮补充：缓存命中与 Agent 会话连续性优化

在保留全部 5 组 P1 预算治理修复的基础上，继续在同一分支 `fix/agent-runtime-cost-control` 完成会话连续性、增量上下文投递、压缩成本策略与缓存失效归因优化。

### 1. 参考的实现机制（借鉴要点，未照搬整个运行时）
- **T3 Code PR #10689**（`fix(server): give completed turns a full session idle window`）：空闲回收计时严格从轮次真正结束时刻起算，给予完整空闲窗口，避免长任务刚结束即销毁进程引发冷重启；配合 `maxIdleConnections` 回收超额最久未活动空闲连接，保留资源边界。
- **T3 Code `docs/user/providers-claude.md`**：依据上下文窗口占用、增长速率与冷缓存风险在原生压缩与结构化交接之间权衡，避免在已失效的大历史缓存上直接执行高成本冷写入后再丢弃。
- **Orca PR #71711**：持久化已确认送达的上下文块 SHA-256 短指纹；仅在引擎确认接收（`delivered`）后落库，失败或中止绝不提前标记已送达；压缩、会话重建、模型/路由/权限/目录变更时按实际失效范围重新投递。
- **Orca Issue #55866**：MCP 工具列表与 `inputSchema` 键序必须确定性排序，避免工具表抖动破坏前缀缓存；工具集合变化时记录 `tool_schema_changed` 诊断，绝不擅自禁用用户 MCP 或 Skill。
- **DeepSeek 官方 KV Cache 指南**：前缀匹配严格从第 0 个 token 开始；静态内容前置、动态内容与对话增量后置；不依赖硬编码统一 TTL，也不为维持命中率发送空请求或保活 ping。

### 2. CreaOne 已接入的生产入口与源码位置
| 能力 | 源码位置 | 接入说明 |
| :--- | :--- | :--- |
| 持久化表与同步读写 | `src/storage/schema.ts`、`src/storage/db.ts` | 新增 `worker_session_bindings` 与 `context_delivery_fingerprints` |
| 上下文增量投递追踪 | `src/runtime/context-delivery.ts` | `planDelivery` 只读比对差异，`commitDelivery` 仅在 `delivered` 后提交，支持作用域/会话级失效 |
| 压缩成本决策器 | `src/runtime/compaction-policy.ts` | 不硬编码统一 TTL；冷缓存高占用优先 `structured_handoff`；`neverSendKeepAlivePing: true` |
| 7 类失效归因与连续性记录 | `src/runtime/prompt-cache-diagnostics.ts`、`src/shared/contract.ts`、`src/runtime/task-budget.ts` | 区分 `new_session` / `model_or_route_changed` / `prefix_changed` / `tool_schema_changed` / `context_compacted` / `possible_cache_expiry` / `unobservable_external_prefix` / `none`，随诊断 JSON 导出 `continuityEvents` |
| Codex / ACP / Claude 会话连续性 | `src/runtime/harnesses/codex-adapter.ts`、`src/runtime/harnesses/acp-adapter.ts`、`src/runtime/harnesses/claude-code-adapter.ts`、`src/runtime/harnesses/types.ts` | `CodexAdapter` 增 `maxIdleConnections`（生产 `5m / 4`）；`AcpAdapter` 新增受控空闲连接池与回调代理切换，放行显式授权的可写 Worker 复用；`ClaudeCodeAdapter` 仅对未授权 `persistNativeSession` 的 Worker 设 `ephemeral` |
| 编排与返工原生会话复用 | `src/runtime/orchestrator.ts`、`src/runtime/workflow-pipeline.ts` | `dispatchTask` 透传 `externalSessionId`/`persistNativeSession`/`onExternalSessionBound`；统一实现返工经 `canReuseNativeSession` 严格校验后复用原实现 Worker 原生会话与增量上下文，只读 `planner`/`reviewer` 严格隔离 |
| MCP 确定性排序 | `src/tools/mcp-manager.ts` | 工具按 `serverId + name` 排序，内联 `canonicalizeJsonValue` 规范化 `inputSchema` 键序（遵守后端依赖方向），新增 `toolSchemaDigest` |
| 会话路由增量投递 | `src/runtime/harnesses/session-router.ts`、`src/runtime/local-model-relay.ts` | `externalSystemPrompt` 拆分为具名 `ContextBlock`；`resume` 时跳过未变化块，仅在 `delivered` 回调提交，`resumeFallback` 立即失效作用域；外部原生 CLI 标注 `unobservable_external_prefix`；Relay 补充 `connectionIdentity`、`modelSource`、`protocolFallback` |
| 压缩预算约束与失效 | `src/runtime/agent-loop.ts`、`src/runtime/background-summary.ts` | 手动/自动压缩与后台摘要全部受同一 `TaskBudgetLedger` 约束（`phase: 'compaction'`，暂停态跳过）；压缩落盘后调用 `contextDelivery.invalidateSession` 与 `prefixDiagnostics.markCompacted` |
| 共享实例与前端展示 | `src/runtime/server.ts`、`renderer/src/components/UsageBadge.tsx`、`scripts/ci-plan.mjs` | 统一注入共享 `ContextDeliveryTracker`、新增 `compaction` 阶段标签与缓存说明文案（仅用排版 CSS 类，无内联固定字号） |

### 3. 外部引擎与厂商边界（CreaOne 目前无法保证）
- **外部原生 CLI 内部前缀**：当 Claude Code、Codex 或其他 CLI 直连原生厂商且绕过 CreaOne 本机 Relay 时，CreaOne 无法观察或改写其完整出站 payload 与工具 schema；诊断中诚实标为 `unobservable_external_prefix`，不伪造前缀稳定率或命中率。
- **真实上游 KV Cache 命中与 TTL**：实际命中率、缓存失效窗口和计费口径由上游模型厂商服务端决定；报告中的 `simulatedPrefixRatio` 仅代表本地出站 payload 字节级前缀比对结果。
- **严格兼容协议的中段 `system`**：若厂商不支持中段 `role: 'system'` 且触发 `inline_user_tag` 回退，指令角色由原位标记块承载以保护 `messages[0]` 不变，但不能保证所有厂商对不同角色标记的语义权重完全一致。
- **不擅自修改用户环境**：不禁用用户已配置的 MCP/Skill，不修改 CC Switch 或全局 CLI 配置。

### 4. 本轮实测对照与全量回归结果
- 连续 10 轮中等复杂度模拟对照（`BENCH_10TURN_CONTINUITY`）：
  - 修复前（动态提醒污染 `messages[0]`）：累计模拟未命中 **`173,689 B`**
  - 修复后（稳定前缀 + 增量追加）：累计模拟未命中 **`18,504 B`**（下降 89.3%），末轮 `simulatedPrefixRatio = 98.7%`（注：此为本地模拟指标，非厂商真实线上命中率）
- `test/cache-continuity-optimization.test.mjs`：**8/8 通过**（覆盖连续 10 轮去重与失败不提前提交、Worker 绑定与权限隔离、`startRuntime` 跨重启恢复、MCP 稳定序与工具变更归因、压缩策略与后台暂停跳过、`CodexAdapter`/`AcpAdapter` 连接池复用与空闲回收、7 类失效归因与脱敏、10 轮对照）
- 全部 7 组专项与端到端测试（`cache-continuity-optimization`、`runtime-cost-control-e2e`、`task-budget-control`、`cache-prefix-stability`、`large-workspace-review-recovery`、`context-efficiency-benchmark`、`usage-diagnostics-export`）：**29/29 通过**
- 全部 14 组核心既有回归测试（`errors`、`model-check`、`task-usage`、`claude-code-adapter`、`codex-adapter`、`acp-adapter`、`automatic-model-sharing`、`turn-reliability`、`orchestrator`、`autonomous-orchestrator`、`workflow-pipeline-recovery`、`workflow-dag`、`workflow-pipeline-core`、`background-summary`）：**276/278 通过（0 失败，2 跳过）**
- `npm run typecheck`（主进程 + renderer）：**通过（0 错误）**
- `npm run lint`：**通过（0 错误）**
- `npm run test:renderer`：**670/670 通过**

---

## 六、第四轮复审 4 组 P1 缺陷修复

独立复审针对边界场景进一步复现了 4 组 P1，已全部修复并补充端到端回归验证：

1. **P1-1 中文续发重置预算 + 跨会话显式账本校验 + 明确「新任务」入口**：
   - 根因：`task-budget.ts` 原先在中文续发正则末尾误用 `\b`，导致「继续」「继续执行」「接着做」不匹配而新建账本；显式 `explicitLogicalTaskId` 未校验会话归属；前端缺少显式「开启新任务」入口。
   - 修复：`resolveSessionLogicalTask` 彻底废除关键词猜测——只要未显式传 `newTask: true` 且会话存在持久化锚点（含 `completed`），一律继承原账本；对 `explicitLogicalTaskId` 严格校验归属当前会话（跨会话返回 HTTP 403，不存在返回 404）；新增 `TaskBudgetLedger.startNewSessionTask`、`POST /sessions/:id/new-task` 及前端 `UsageBadge`「开启新任务」按钮（旧账本完整保留存档）。
2. **P1-2 乱序用量（终态先到、明细后到）重复记账**：
   - 根因：`reconcileTurnUsage` 仅支持“明细先到、终态后到”，终态先到建立 `${turnKey}:final` 后，真实明细到达会再次累加导致 2 次请求、Token 翻倍。
   - 修复：`PersistedSettledRequestState` 增加 `isSynthetic`，`PersistedReconciledTurnState` 增加残差追踪字段；新增 `rollbackSettledSynthetic`、`rollbackReconciledDelta` 与 `applyReconciledDelta`。真实明细后到时先精准回滚先到合成记录及残差，再写入真实明细并重新计算 `target - sum(real)` 正向残差。单请求乱序与多请求乱序及跨重启重放全部严格守恒。
3. **P1-3 协议兼容回退绕过请求预算并降权 `system` 为 `user`**：
   - 根因：`local-model-relay.ts` 遇严格上游 400/422 拒绝中段 `role: 'system'` 时复用同一预留重发第 2 次 HTTP 请求（上限 1 次时实际发出 2 次）；`anthropic-chat-bridge.ts` 的 `inline_user_tag` 将 `role: 'system'` 降权为 `role: 'user'`。
   - 修复：移除 `inline_user_tag`，改为语义等价的 `merge_leading_system`（全部系统指令保持 `role: 'system'` 合并至首部，绝不降权成 `user`，诚实接受前缀重建）；`forwardAnthropicToChat` 在发第 2 次兼容请求前先结算第 1 次失败请求，并对第 2 次重新执行独立的 `reserveRequest` 与租约校验（上限 1 次时直接返回 HTTP 429 `task_budget_exhausted`，绝不发出第 2 次 HTTP 请求）。
4. **P1-4 切模型沿用旧 100% 缓存率穿透预算 + 未纳入输出成本上限**：
   - 根因：`estimateUncachedTokens` 按整个账本历史高缓存率打折，切到冷缓存新模型时低估未命中输入；`reserveRequest` 未强制纳入 `maxOutputTokens` 成本上限。
   - 修复：发送前硬预算预留一律按冷启动 **100% 未命中** 保守预留，严禁借用旧模型或旧路由命中率（结算时按真实 `usage` 校准释放）；新增 `routeCacheStats` 按实际路由隔离记录真实缓存统计；`reserveRequest` 纳入 `maxOutputTokens`（未提供时按保守下界 1024 估算并标为 `estimated_pre_request`、`hardCostGuaranteed: false`）。`local-model-relay.ts` 与 `agent-loop.ts` 均已透传 `connectionIdentity` 与 `maxOutputTokens`。

### 第四轮验证结果
- `test/runtime-cost-control-e2e.test.mjs` 新增 P1-1 / P1-2 / P1-3 / P1-4 回归测试，全部 7 组专项与端到端测试：**32/32 通过**
- 全部 14 组核心既有回归测试：**276/278 通过（0 失败，2 跳过）**
- `npm run typecheck`（主进程 + renderer）：**通过（0 错误）**
- `npm run lint`：**通过（0 错误）**
- `npm run test:renderer`：**670/670 通过**

---

## 七、第五轮复审 4 组边界 P1 缺陷修复与真实 CLI 多轮返工回归

独立复审对提交 `7ec4352` 再次复现了 4 组边界 P1，并提出补充真实 Claude Code CLI 多轮返工离线回归。现已全部修复并通过验证：

1. **P1-1 原生会话恢复失败丢失上下文 + 原生切换模型未纳入路由身份**：
   - 根因：
     - `src/runtime/harnesses/session-router.ts` 在 `resumeFallback()` 时虽调用 `invalidateScope`，但未清除原增量 `_deliveryPlan`、也未将 `request.systemAppend` 恢复为完整上下文；随后 `delivered()` 提交旧计划并回退绑定已失效的旧 `request.externalSessionId`，导致新线程当轮和下一轮均丢失上下文（0 字符）。
     - `routeId` 原先仅在存在 `providerId` 时计算，原生外部引擎切换模型（如 Sonnet → Opus）时 `routeId` 恒为空串，仍沿用旧原生会话 ID 与上下文去重指纹。
   - 修复：
     - 新增私有方法 `deliveryRouteIdentity` 与 `harnessRouteIdentity` 解耦去重指纹与线程绑定身份：所有外部引擎（含原生模式）的 `deliveryRouteId` 只要指定具体模型（非空且非 `default`）均纳入 `native:${modelId}`，确保任何引擎切模型都绝不沿用旧上下文去重指纹；线程绑定 `harnessRouteIdentity` 对 `claude-code` 等原生切模型（如 Sonnet → Opus）断开旧原生会话，同时保留原生 `codex`（支持 `turn/start` 逐轮切模型）由 `resumeFitsContextWindow` 窗口检查控制「放得下续接、放不下重建或拒绝」的既有契约。
     - `send()` 保存完整 `_fullSystemAppend`、`_initialSystemAppend`、`_deliveryScope`、`_deliveryBlocks` 并启用 `requireExternalSessionMatch: true`；`resumeFallback()` 触发后立即作废作用域、清除旧计划、将 `request.systemAppend` 还原为完整上下文（同时无损保留 `appendHostGuidance` 追加的宿主提示后缀），并重建全量待提交计划。
     - `delivered()` 在触发 `resumeFallback` 后严禁回落使用旧 `request.externalSessionId`；若先触发 `delivered()` 后到达 `bind(newExtId)`，通过 `deferredCommitPlan` 暂存待收到真实新线程 ID 后再提交，失败或未获得新线程 ID 时绝不误标已送达。
2. **P1-2 编排新建 Worker 丢失附件**：
   - 根因：`src/runtime/context-delivery.ts` 的 `checkInvalidation` 仅在 `nextExt && existing.externalSessionId` 双方均非空时比较；新建 Worker 无 `externalSessionId` 时未判定失效，且 `src/runtime/workflow-pipeline.ts` 省略附件时缺少 `reuseExternalSessionId` 守卫。
   - 修复：`ContextDeliveryScope` 新增 `requireExternalSessionMatch?: boolean`；`checkInvalidation` 在 `requireExternalSessionMatch && !nextExt` 或 `prevExt !== nextExt` 时一律判定 `external_session_changed` 全量重投；`commitDelivery` 在要求匹配但无真实原生会话 ID 时拒绝落库并清理作用域；`workflow-pipeline.ts` 统一以 `canReuseDelivered = Boolean(reuseExternalSessionId && workerDeliveryPlan && !workerDeliveryPlan.rebuilt)` 控制需求、指令、附件省略与连续性统计，新建 Worker 永远完整携带附件摘要。
3. **P1-3 费用硬上限被缓存创建溢价穿透 + 估算保护误宣称为 `hardCostGuaranteed=true`**：
   - 根因：`src/runtime/task-budget.ts` 的 `reserveRequest` 发送前仅按普通输入单价 `inputPerMillionUsd` 估算费用，未纳入缓存写入溢价（如 Sonnet 4 为 `$3.75/M`、Opus 4 为 `$18.75/M`），`$3.10` 上限会放行 100 万输入 Token 请求并结算至 `$3.750015`；同时 `snapshot()` 对参考目录单价与字节近似估算误标 `hardCostGuaranteed: true`。
   - 修复：新增 `computeConservativeReserveCostUsd`，输入单价取 `max(inputPerMillionUsd, cacheCreationPerMillionUsd, cacheReadPerMillionUsd)`，非精确输入估算（`inputTokenExact !== true`）按 `1.2x` 安全余量上浮预留；`PersistedTaskBudgetRecord` 新增 `estimatedInputSeen`、`unverifiedPricingSeen`；收紧 `snapshot().hardCostGuaranteed`，在默认参考目录单价或近似输入估算下严格返回 `false`、`budgetGuardKind: 'estimated_pre_request'`，并同步更新导出诊断 `notice` 说明。
4. **P1-4 伪造同会话前缀但不存在的 `logicalTaskId` 绕过暂停**：
   - 根因：`resolveSessionLogicalTask` 对数据库中不存在但符合 `turn:${sessionId}:` 前缀的显式 `logicalTaskId` 直接放行新建账本，可绕过已暂停任务返回 HTTP 200 并启动 Agent。
   - 修复：显式续接只接受数据库中真实已存在且归属当前会话的账本；`!existing` 时无论是否带会话前缀一律抛出 `ApiError(40401)`。开启新任务必须走显式 `newTask: true` 或 `POST /sessions/:id/new-task`。

### 真实 Claude Code 2.1.337 CLI 多轮返工离线回归（验收 3d）
- 在 `test/cache-prefix-stability.test.mjs` 新增「验收 3d」，使用本机缓存的真实原生二进制 `/Users/tangh/.cache/magpie/claude-code/2.1.337/claude`、真实 `startLocalModelRelay`、`TaskBudgetLedger`、`PromptCacheDiagnosticsStore`、`ContextDeliveryTracker` 与本地可控 mock OpenAI Chat 上游，跑通「第 1 轮实现 → 第 2 轮返工（`--resume`）→ 第 3 轮返工（`--resume`）」3 轮完整链路：
  - 3 轮严格复用同一原生会话 ID（`sid1 === sid2 === sid3`）；
  - 上游总请求数 `>= 6`，全部出站请求的 `messages[0]` 与工具 schema 跨 3 轮字节一致；
  - 后续请求 `firstDiffSegment === 'append_only'`，不含专有 `cache_control`，离线模拟前缀稳定率 `>= 90%`；
  - `ContextDeliveryTracker` 在第 2/3 轮跳过未变化基础块（`skippedKeys.length >= 2` / `>= 3`、`savedBytes > 0`）；
  - `TaskBudgetLedger` 的 `generationRequests` 与上游实际收到的 HTTP 请求数 **1:1 严格吻合**，无重复计量。
  - **口径说明**：本用例验证的是本地模拟上游下的真实出站前缀稳定率、工具 schema 稳定性与会话/预算一致性，**不代表真实厂商线上的 KV Cache 命中率**。

### 第五轮验证结果
- `test/session-router.test.mjs` 与 `test/handoff*.test.mjs`：**66/66 通过（0 失败）**
- 全部 7 组专项与端到端测试（含新增第五轮 P1-1~P1-4 端到端回归与真实 Claude Code `2.1.337` CLI 3 轮返工离线回归）：**37/37 通过（0 失败，0 跳过）**
- 核心既有回归套件（15 组，含 `turn-input`）：**301/303 通过（0 失败，2 跳过）**
- `npm run typecheck`（主进程 + renderer）：**通过（0 错误）**
- `npm run lint`：**通过（0 错误）**
- `npm run test:renderer`：**670/670 通过**

---

## 八、第六轮复审剩余 P1（返工 Worker 回退）与 P2（费用估算标注）修复

独立复审确认提交 `8de6be6` 上轮 4 组原复现场景全部通过后，指出剩余 1 个 P1（编排返工 Worker 原生会话续接失败丢上下文）和 1 个 P2（参考单价费用仍标 `costStatus=exact` 并显示「已知费用」）。现已全部修复并通过验证：

1. **P1 编排返工 Worker 原生会话续接失败（`resumeFallback`）完整补齐需求、附件、角色要求与投递记录重建**：
   - 根因：`src/runtime/orchestrator.ts` 未向 `Work`/`dispatchTask` 透传 `resumeFallbackPrefix` 与 `onResumeFallback`，也未绑定 `callbacks.resumeFallback`；当 `src/runtime/workflow-pipeline.ts` 已在增量返工提示中省略未变化的需求/附件时，原生会话失效新建线程的 Worker 无法拿到原始用户需求与附件。
   - 修复：
     - `src/storage/db.ts`：新增 `deleteWorkerSessionBinding(runId, role)` 按角色精准清除失效绑定。
     - `src/runtime/orchestrator.ts`：`Work` 与 `dispatchTask(..., authorization)` 新增 `resumeFallbackPrefix`、`onResumeFallback`；构造 `request` 后绑定 `callbacks.resumeFallback`，触发时清空旧 `externalSessionId`、将 `request.handoffPrefix` 更新为完整 `resumeFallbackPrefix` 并调用 `work.onResumeFallback?.()`（同时兼容 ACP/Codex/Pi 与直接调用 `turnPrompt(request)` 的引擎）。
     - `src/runtime/workflow-pipeline.ts`：返工尝试复用旧原生会话时预先构造含原始用户需求、完整角色要求与规划上下文、附件清单及摘录的 `workerResumeFallbackPrefix`；触发 `onResumeFallback` 时清空旧 `boundWorkerSessionId`、删除旧绑定记录、作废并重建全量 `workerDeliveryPlan`、写入 `fallback_handoff` / `worker_resume_failed` 诊断事件；完成阶段若未拿到新线程 ID 则绝不提交旧会话指纹。
2. **P2 参考单价费用诚实标记为 `costStatus='estimated'`，前端明确显示「估算费用」**：
   - `src/shared/contract.ts`：`TaskCostStatus` 扩展为 `'exact' | 'estimated' | 'partial' | 'unknown'`。
   - `src/runtime/task-budget.ts`：新增 `resolvePricingInfo(modelId)` 区分外部已确认费率（`verified=true`）与内置参考目录单价（`verified=false`），并在预留/结算/对账补差全链路记录 `unverifiedPricingSeen`；`costStatusOf` 与阶段明细 `item.costStatus` 在参考单价下统一返回 `'estimated'`（如 `$0.30075`），仅在注入外部已确认 `pricingResolver` 且无未验证单价时才返回 `'exact'`。
   - `renderer/src/components/UsageBadge.tsx`：新增 `formatCostLabel`，参考单价/部分估算/未知统一显示「估算费用」，`estimated` 金额显示为 `约 $0.301（参考单价）`，`partial` 显示为 `约 $0.123（部分估算）`，仅 `exact` 显示「已确认费用」。同步更新弹窗控制模式括号说明。

### 第六轮验证结果
- `test/runtime-cost-control-e2e.test.mjs`：**15/15 通过（含新增第六轮 P1 真实编排 HTTP 入口回归与第六轮 P2 费用状态回归）**
- 7 组专项及端到端测试（`special-e2e-suite`）：**39/39 通过（0 失败，0 跳过）**
- 编排与路由交接回归（`session-router` + `handoff*` + `workflow-pipeline-recovery` + `workflow-pipeline-core` + `orchestrator` + `unified-workflow`）：**165/165 通过（0 失败）**
- `npm run typecheck`：**通过（0 错误）**
- `npm run lint`：**通过（0 错误）**
- `npm run test:renderer`（含新增 `renderer/test/usage-badge-cost.test.mjs`）：**671/671 通过**

---

## 九、未验证事项与后续建议

1. **Windows 真实 CLI / 运行时验收**：本次全部测试在 macOS（Node `v24.14.0` + 缓存的 Claude Code `2.1.337`）完成，Windows 下的实际 Claude Code / Codex CLI、路径分隔符与进程信号行为需在 Windows CI 或 Windows 实机进一步验收。
2. **真实付费模型小额验证**：按规范要求，本次未冒用任何付费订阅执行测试；真实上游厂商（DeepSeek / MiMo / Anthropic / OpenAI）的线上缓存命中率与计费账单核对，需在用户确认小额预算后另行执行。
3. **本机全局 `claude` 命令未安装原生二进制**：探查发现 `/Users/tangh/.npm-global/bin/claude` 缺少原生二进制；本次离线测试使用本机已有缓存 `/Users/tangh/.cache/magpie/claude-code/2.1.337/claude`，**未改动用户全局 npm 或 CC Switch 配置**。
4. **未提前合入 `main` 与发版**：当前所有变更均停留在独立分支 `fix/agent-runtime-cost-control`（worktree `/Volumes/pico-workspace/Github/creaone-agent-runtime-cost-control`），等待审查通过后再决定合入与发版节奏。
