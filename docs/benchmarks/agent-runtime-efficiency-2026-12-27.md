# Agent 执行效率基准（2026-12-27）

## 结论

- 短单行提示词的会话标题改为确定性提炼后，**辅助模型调用 1 次/轮 → 0 次/轮**，合成延迟 p50 155.8 ms → 0.5 ms；长文本与多行请求仍走精确绑定的辅助模型（1 次/轮，延迟基本不变）。
- 轻量任务不再暴露 `spawn_subagent` 与 `orchestrator_dispatch_task`：工具定义 29 → 27 个，工具定义 JSON 25,779 → 24,425 字符，按仓库 `estimateTokens` 估算的两次请求输入合计 7,717 → 7,334 tokens。标准任务保持 29 个工具定义不变。
- 首 Token 与总耗时在本合成基准中**没有可证明的改善**：两侧均被模拟模型的固定 120 ms 延迟主导，差异在噪声范围内；不据此宣称延迟提升比例。
- Codex app-server 连接在部署方显式配置空闲预算（本基准 300 ms）后可回收：基线 5/5 次子进程继续存活，候选 0/5 存活；子进程 RSS 约 42.4 MiB 在空闲后降为 0。stub 场景下空闲 CPU 两侧都接近 0，收益主要是常驻进程数与内存。该能力默认关闭，未验证真实后台任务与线程恢复前不自动启用。
- 候选新增的整轮诊断可以复现端到端首 Token 与排队等待：排队 200 ms 场景上报 `queueWaitMs=200`、`firstTokenLatencyMs` p50 342 ms，与外部计时 p50 347.5 ms 同量级；基线没有这些字段。

## 版本与环境

- 基线：`4ec1fe25243d78164371c2f82df6b02ed841e779`（阶段一结束，阶段二开始前的 `feat/bot-v2-productivity`）。
- 候选：`540153f9fba29de88b433d85b24a4fb47da07c8e`（分支 `feat/agent-runtime-efficiency`）。
- 证据：两侧均为干净工作树；同一份 `scripts/benchmark-agent-efficiency.mjs`，候选通过 `--app-root` 指向基线 worktree。
- 主机：Apple M4 arm64，macOS 27.3（Build 26C62），Node `v24.14.0`。
- 未在真实 Windows x64 或 macOS ARM64 CI 机器上采集性能数据；平台行为由 CI 功能测试覆盖（见交付报告）。

运行方式（`<baseline-worktree>` 为主工作区之外的 `feat/bot-v2-productivity` worktree）：

```bash
node scripts/benchmark-agent-efficiency.mjs \
  --app-root=<baseline-worktree> --iterations=5 --json > base.json
node scripts/benchmark-agent-efficiency.mjs \
  --iterations=5 --json > candidate.json
```

## 方法

- **会话标题**：`SessionTitleService` + `MockLanguageModelV3` 辅助模型，固定延迟 150 ms，返回 `辅助模型标题`。分别对短单行提示词（`修复登录页按钮遮挡`）和长提示词（跨模块全局辅助模型路由分析）各跑 5 次，记录辅助模型调用次数与 `waitIdle()` 耗时。
- **Agent 轮次**：真实 `AgentLoop` + 临时 SQLite/工作区。模拟模型收到请求后固定等待 120 ms；第 1 个请求只发起一次 `list_dir` 工具调用，第 2 个请求返回最终文本。记录 `start()` 到首个 `text_delta`/`tool_call` 的外部耗时（首输出）、到 `turn_completed` 的总耗时、模型请求数、工具调用数、工具定义数与字符数。Token 由模拟模型按实际序列化请求（prompt + tools）用 `estimateTokens` 估算后写入 `usage`；**不是供应商计费数据**。
- **排队**：发送前先等待 200 ms 模拟持久队列等待，再把 `queueWaitMs=200` 与 `startedAt` 传给候选的 `AgentLoop`（基线忽略未知字段）。外部计时从用户发送时刻开始，用于核对候选上报的 `firstTokenLatencyMs`。
- **Codex 闲置回收**：用真实 `CodexAdapter` 启动 `node -e` 的 app-server stub，完成一轮后等待 1,200 ms（`idleTimeoutMs=300`）。每 1,200 ms 窗口内采样子进程 RSS/CPU（`ps`）与主进程 `process.cpuUsage()`。两侧使用同一 stub 与同一采样脚本。

## 结果（5 次迭代，合成基准）

| 指标 | 基线 `4ec1fe2` | 候选 `540153f` |
| --- | ---: | ---: |
| 短提示词标题辅助模型调用 | 1 次/轮 | 0 次/轮 |
| 短提示词标题耗时 p50 / p95 | 155.8 / 158.7 ms | 0.5 / 0.5 ms |
| 长提示词标题辅助模型调用 | 1 次/轮 | 1 次/轮 |
| 长提示词标题耗时 p50 / p95 | 155.4 / 156.0 ms | 155.7 / 158.5 ms |
| 轻量任务工具定义数 | 29 | 27 |
| 轻量任务工具定义 JSON 字符数 | 25,779 | 24,425 |
| 轻量任务估算请求输入 Token（2 次请求合计） | 7,717 | 7,334 |
| 轻量任务模拟模型上报总 Token | 15,593 | 14,827 |
| 轻量任务模型请求数 / 工具调用数 | 2 / 1 | 2 / 1 |
| 轻量任务首输出 p50 / p95 | 140.8 / 156.7 ms | 141.6 / 154.4 ms |
| 轻量任务总耗时 p50 / p95 | 287.6 / 310.6 ms | 286.0 / 306.4 ms |
| 标准任务工具定义数 | 29 | 29 |
| 标准任务首输出 p50 / p95 | 140.7 / 141.9 ms | 139.5 / 141.5 ms |
| 标准任务总耗时 p50 | 285.5 ms | 283.9 ms |
| 轻量任务上报首 Token（`firstTokenLatencyMs`）p50 | 未记录（字段不存在） | 137 ms（外部 141.6 ms） |
| 排队 200 ms 场景外部首输出 p50 / p95 | 350.6 / 355.0 ms | 347.5 / 351.6 ms |
| 排队 200 ms 场景上报 `queueWaitMs` | 未记录 | 200 ms |
| 排队 200 ms 场景上报首 Token p50 | 未记录 | 342 ms |
| Codex 空闲 1.2 s 后子进程存活 | 5/5 | 0/5 |
| Codex 子进程 RSS 任务后 / 空闲后 p50 | 43,456 / 43,456 KiB | 43,424 / 0 KiB |
| Codex 子进程空闲 CPU（1.2 s 窗口）p50 | 0% | 0%（已退出） |
| 主进程空闲 CPU（1.2 s 窗口）p50 | 0.0% | 0.2% |

## 解读与未验证范围

- **标题**：收益来自去掉一次不必要的辅助模型往返。该行为变化同步调整了 `scripts/verify-smoke.mjs` 中对短请求标题的断言（`请验证写入`）。
- **工具暴露**：轻量任务仍保留查询、等待、读取、停止现有任务的工具，以及 `read_session_history`；仅移除会引导额外 Agent 启动的两个定义。审批与权限检查不变。
- **首 Token / 总耗时**：本基准没有观测到显著差异；模型固定延迟掩盖了工具定义体积的影响。真实供应商下工具定义减少对 TTFT 与计费的收益**未测**。
- **Codex 回收**：功能上，回收后的下一条消息使用精确 `externalSessionId` 执行 `thread/resume`（由 `test/codex-adapter.test.mjs` 验证）；本基准只测资源回收，不测真实 Codex 线程恢复耗时。Windows/macOS 真实 CI 的性能数据未测。
- **内存 / CPU**：本机为 macOS arm64 采样；Windows x64 未测。子进程 CPU 在 stub 场景下接近 0，不能据此推断真实 Codex 进程的 CPU 收益；主进程 0.2% 差异属噪声。
- 四个阶段二场景均只依赖合成模型与临时数据库，不产生真实供应商请求与费用。
