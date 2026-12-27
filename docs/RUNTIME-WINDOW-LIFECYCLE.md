# Runtime 与桌面窗口生命周期解耦（轻量设计）

> 阶段三后续扩展设计，本轮不实现。继续沿用现有 Electron 架构，不替换桌面框架、不引入 Go/MyGo 或 Herdr，也不改变现有 HTTP API 与本地鉴权方式。

## 1. 现状与问题

现状（`electron/main.ts`、`electron/window-restore.ts`、`electron/tray-low-memory.ts`、`src/runtime/server.ts`）：

- Electron 主进程在 `bootstrap()` 中 `await startRuntime(...)`，运行时与窗口共享同一个进程；`runtime` 持有会话、队列、调度、SSE、数据库写入 Worker 与外部 Agent 连接。
- 窗口关闭到托盘时保留运行时（`window-all-closed` 为空实现）；`before-quit` 时先阻止默认退出，再等待 `runtime.close()`（当前 8 秒超时后强制退出）。
- 托盘低内存只暂停/恢复渲染进程（`prepare`/`suspend`），不停止运行时。
- `window-restore.ts` 管理可见/最小化/托盘状态；`main.ts` 中同时负责 tray、更新、审批提醒、任务提醒、快捷键、IPC 与运行时生命周期。

由此带来以下耦合：

1. 窗口创建/重建与运行时启动/关闭交织在同一生命周期里，窗口崩溃或重载会影响对运行时状态的判断。
2. 运行时退出只有 `close()` 一个粗粒度动作，缺少“停止接收新工作 → 等待/记录中断 → 刷新写入 → 关闭连接”的可观测阶段。
3. 运行时异常退出后的恢复路径（运行中的轮次、排队任务、外部会话绑定）没有统一的监督者来重放或标记中断。
4. 多窗口（或未来分离的调试窗口）缺少明确的 attach/detach 契约，只能依赖全局 `window` 单例。

## 2. 目标与非目标

**目标**

- 运行时生命周期独立于任意一个窗口：窗口可以隐藏、销毁、重建或额外打开，只要应用未被用户退出，运行时保持运行。
- 用户退出、更新安装或单实例退出时，以可观测的阶段有序停机和恢复，不谎报完成、不丢已确认写入。
- 保留现有 Electron 进程模型（主进程内嵌运行时）；不强制迁移为外部服务或多进程架构。
- 复用现有 `startRuntime`、`SessionRouter.close()`、持久队列、数据库写入 Worker 与 SSE 事件序列。

**非目标**

- 不拆成独立 Node 服务、不引入 Go/MyGo/Herdr、不改动发布治理。
- 不把运行时搬到云端；不改变本地 Bearer token 鉴权与 localhost 绑定。
- 不在本轮实现多用户/多租户；多窗口共享同一本机用户的运行时与数据目录。

## 3. 设计

### 3.1 三个正交角色

1. **RuntimeSupervisor（主进程）**：拥有且仅拥有运行时的启动、停止、重启与健康状态。对外暴露 `status()`、`start()`、`stop()`、`restart()`、`subscribe()`。
   - 状态：`starting | running | draining | stopped | failed`。
   - 持有最近一次启动错误与恢复动作建议；失败时按指数退避（1s、2s、4s…上限 30s）重试，连续失败达到阈值后停止自动重试并通知窗口（不得无限重启）。
   - 正常退出/更新安装时调用 `drain()`：开始拒绝新轮次/新调度 → 记录活动轮次的中断（复用现有取消/审计语义）→ 等待写入 Worker 与消息队列落盘 → 调用 `runtime.close()`（其内部已有 `shutdown`、`SessionRouter.close()`、`registry.close()`、标题任务 `waitIdle()` 与适配器关闭）。
2. **WorkbenchWindowHost**：只管理窗口。创建、显示、隐藏到托盘、最小化、恢复与尺寸状态继续由 `window-restore.ts` 负责；不再直接调用运行时内部对象。
   - 窗口通过 preload 暴露的 IPC 读取 `runtime:status` 与 `baseUrl/token`；SSE 连接断开后按既有 `Last-Event-ID` 重连。
   - 窗口销毁不触发运行时停止；托盘低内存只需对窗口渲染执行 prepare/suspend，不改变运行时状态。
3. **运行时内部（`src/runtime/server.ts`）**：继续以现有 `startRuntime` 返回的 `config` + `close` 为对外契约；新增只读 `health()` 与结构化关闭日志，不改变现有路由。

### 3.2 生命周期状态机

```
starting ──ok──▶ running ──user quit/update──▶ draining ──flushed/closed──▶ stopped
    │               │                                  │
    └──error──▶ failed ◀──crash detected───────────────┘（重启后重新 bootstrap）
```

- **starting**：`startRuntime` 完成、健康检查通过、IPC 与窗口可用。
- **running**：窗口可随时 attach/detach；第二次实例仍由 `app.requestSingleInstanceLock()` 聚焦已有窗口。
- **draining**：停止接收新的用户轮次/后台新任务（复用现有队列暂停入口与 `checkAvailable`），对进行中的轮次调用既有停止路径，等待 `DatabaseWriter` 排空与状态写入，再 `runtime.close()`；超时后记录首个错误并保留未完成事实，不伪造 `turn_completed`。
- **stopped**：`app.quit()` 完成；`before-quit` 只调用一次 `supervisor.stop()`，不再直接 `waitWithTimeout(runtime.close())`。
- **failed**：仅当自动重启策略允许且非用户退出/安装更新时重启；窗口显示明确错误与“重试/查看日志”，不静默假装恢复。

### 3.3 中断恢复

- 非正常退出（崩溃/断电）后，下次启动沿用现有恢复基础：`MessageQueues` 持久队列、`ExecutionRun`/`ProjectTask` 状态、`pendingExternalSessionTurns`、`WriteRecovery` 与外部会话续接核对。
- 启动时把“上次仍处于 running/awaiting_approval 的轮次”交给现有恢复路径：能核对到原生线程结果的继续核对；不能核对的明确标记中断/失败并保留首个错误，不猜测会话、不自动重放有副作用的工具调用。
- 外部 Agent 连接（如 Codex 连接池）不在重启后复用旧进程；使用已持久化的 `externalSessionId` 续接原线程（阶段二实现），无法可靠恢复时保持原引擎 defaults，不强行恢复。
- 托盘低内存的用户可见状态改为“窗口已休眠/已恢复”，运行时健康独立显示，避免把渲染休眠误认为运行停止。

### 3.4 多窗口与单实例

- 同一次启动可以创建多个工作台窗口（后续能力）；每个窗口仅 attach 当前会话视图，写入仍经同一运行时与同一数据库 Writer（单写者不变）。
- 多窗口共享 token 与 SSE 事件序列；窗口关闭仅释放其渲染缓存（沿用 `SessionMessageCache` 上限），不触发清理运行时缓存。
- 第二阶段可把运行时移入 Electron `utilityProcess`，但本设计不要求；若迁移，`RuntimeSupervisor` 的接口保持不变，仅把进程内调用替换为 IPC 代理。

## 4. 接口清单

主进程职责（TypeScript 模块，建议 `electron/runtime-supervisor.ts` 与 `electron/window-host.ts`）：

```ts
type RuntimeLifecycle = 'starting' | 'running' | 'draining' | 'stopped' | 'failed';

interface RuntimeSupervisor {
  start(): Promise<void>;
  stop(options?: { reason: 'quit' | 'update' | 'manual'; graceMs?: number }): Promise<void>;
  restart(options?: { reason: 'manual' }): Promise<void>;
  status(): { state: RuntimeLifecycle; baseUrl?: string; since: string; error?: string; restartAttempt: number };
  subscribe(listener: (status: RuntimeSupervisor['status']) => void): () => void;
  drain(graceMs: number): Promise<{ flushed: boolean; interruptedTurnIds: string[]; error?: string }>;
}

interface WindowHost {
  createWorkbenchWindow(options?: { sessionId?: string }): Promise<void>;
  showWindow(): void;
  hideToTray(): void;
  attach(windowId: string): Promise<{ baseUrl: string; token: string }>;
  detach(windowId: string): void;
  broadcast(channel: string, payload: unknown): void;
  dispose(): void;
}
```

IPC（沿用 `creaone:` 前缀，preload 只转发白名单通道）：

| 通道 | 方向 | 说明 |
| --- | --- | --- |
| `creaone:runtime-status` | main → renderer | 状态变化推送（不含 token） |
| `creaone:runtime-status-request` / invoke | renderer → main | 拉取当前状态（用于首屏与重连） |
| `creaone:runtime-restart` | renderer → main | 用户显式重启（先确认，不影响其他窗口的数据） |
| `creaone:window-visibility` | main → renderer | 与现有托盘低内存 prepare/suspend 对齐 |
| `creaone:attach-session` | renderer → main | 聚焦/打开指定会话（可选窗口参数） |

运行时接口（`src/runtime/server.ts`，保持现有契约）：

- `startRuntime(options)` → `{ config: { baseUrl, token }, close(), health(), subscribeActivity(...), ... }`（现有字段不变）
- `health()`：返回 `{ status, activeTurns, pendingApprovals, unfinishedTasks, databaseQueueDepth, startedAt }`（只读，不改变任务状态）
- `drain(deadline)`：在 `close()` 前停止接收新工作并等待写入刷新；返回未完成轮次列表与错误原因
- 现有 HTTP 路由、SSE、鉴权、`SessionRouter.close()` 与适配器 `close()` 不改语义

持久化与状态：

- 不新增第二套任务/队列存储；沿用 `sessions`、`sessions.stats`、`execution_runs`、`message_queue`、`write_recovery`、`external_session_*`。
- 方案审计/生命周期日志可追加到现有 crash log / 诊断文件：`runtime_started`、`runtime_drain_started`、`runtime_drain_completed`、`runtime_failed`、`runtime_restarted`（包含时间、原因、耗时、未完成轮次 ID，不记录密钥或用户正文）。

## 5. 迁移步骤（实现时）

1. 从 `electron/main.ts` 抽出 `RuntimeSupervisor`，先保持进程内 `startRuntime` 调用与现有 `before-quit` 行为等价；用 `runtime_health` 事件驱动状态。
2. 把窗口创建/显示/销毁与运行时状态解耦；`window-all-closed`、托盘低内存、单实例聚焦继续由窗口宿主负责。
3. 给 `startRuntime` 增加只读健康信息与 drain 回调（复用 `SessionRouter.close()`、数据库 Writer 排空与队列暂停）。
4. 补齐失败重启退避、用户显式重启、连续失败停止与错误提示。
5. 可选：把 `startRuntime` 放入 `utilityProcess`；保持同一组 supervisor IPC 契约。

## 6. 验证计划

- 单元/集成：
  - 隐藏窗口、关闭到托盘、销毁并重建窗口 → 运行中轮次不受影响，SSE 按 `Last-Event-ID` 续接；
  - `drain` 期间新消息/新定时触发被拒绝或推迟，已有写入完整落盘，未完成轮次标记中断而非完成；
  - 运行时启动失败/重启成功/连续失败的退避与停止自动重试；
  - 退出超时后不伪造成功，保留错误与未完成事实。
- 复用现有关键测试：`test/tray-low-memory.test.mjs`、`test/window-appearance.test.mjs`、`test/message-queue.test.mjs`、`test/workflow-queue.test.mjs`、`test/session-router.test.mjs`、`test/session-deletion.test.mjs`、`test/event-stream.test.mjs`、`test/write-recovery.test.mjs`、`renderer/test/session-first-paint.test.mjs`、`renderer/test/session-stream.test.mjs`。
- 平台：Windows x64 与 macOS ARM64 需要真实 CI 覆盖窗口生命周期与进程退出/恢复；本机模拟不能替代。
- 涉及 Electron 窗口恢复与进程生命周期的改动属于高风险范围，按 `scripts/ci-plan.mjs` 的指纹闭包触发对应连续 10 次稳定性门禁，不手工绕过。

## 7. 非目标

- 本轮只交付设计与接口清单，不修改 Electron、不拆服务。
- 不在本设计中引入新的调度器、任务系统、数据库或发布治理改动。
