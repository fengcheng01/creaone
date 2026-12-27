# Bot 群聊与共享目标白板（轻量设计）

> 阶段三后续扩展设计，不在阶段一/二实现范围内。目标是复用现有 DAG、任务卡与验收机制，只增加“群聊 + 共享目标视图”，不新建第二套任务系统。

## 1. 边界与原则

- **唯一事实来源**：任务状态只在 `ProjectTask` / `ExecutionRun`（`src/shared/project-control.ts`）与 DAG 运行状态（`DagWorkflow` / `DagRunState`，`src/shared/workflow-dag.ts`）中维护。白板上的卡片是这些记录的**只读投影 + 少量批注**，不得有自己的 `status`、`assignee` 或验收结果。
- **既有能力复用**：`workflow-dag-engine.ts` 负责依赖与重跑，`project-control.ts` 负责任务卡、验收准则与事件，`message-queue.ts` 负责有序对话与持久化，Outbox（`ExecutionRun.notifyState` / `ProjectTaskEvent`）负责通知。
- **权限不因入群扩大**：Bot 加入群聊只获得“在房间内发言/被建议派单”的资格；任何执行仍使用该 Bot 自己的 `authorizedWorkspaceIds`、`permissionCap`、模型、Skill 与预算边界。
- **不跨项目复制会话**：委派只传递最少任务简报与引用（`taskId`、目标、约束、验收准则、产物引用），不附带其他 Bot 的完整会话、记忆原文或工具日志。

## 2. 现有能力盘点

| 能力 | 现有实现 | 群聊中的复用方式 |
| --- | --- | --- |
| 个人/项目 Bot 与权限上限 | `BotProfile`（`kind` / `workspaceId` / `authorizedWorkspaceIds` / `permissionCap` / `maxConcurrency`） | 仅作为房间成员引用；不复制授权 |
| 任务卡与验收 | `ProjectTask`（`acceptanceCriteria`、`parentId`、`activeRunId`、`linkedSessionId`、`dedupeKey`） | 白板卡片直接映射任务卡；共享目标是一个根任务或关联任务集合 |
| 执行与来源追溯 | `ExecutionRun`（`taskId` / `dagRunId` / `sessionId` / `trigger` / `evidenceRefs`） | 委派产生的 Run 原样挂在任务上；白板展示 Run 状态与证据入口 |
| 依赖图 / 重跑 | `DagWorkflow`、`DagNode`、`DagEdge`、`DagRunState`、`DagAttemptRecord` | 白板根据 DAG 边渲染依赖；不另建依赖表 |
| 有序群聊 | `MessageQueues`（持久队列、编辑/撤回、审批暂停） | 每个房间对应一个群聊会话队列；发送仍走现有 `sessions` 与事件序列 |
| 审批与停止 | `PermissionGate`、宿主审批浮层、`SessionRouter` 中止能力 | 群聊中产生的审批继续由宿主展示与决定；房间不能代替用户批准 |
| 通知 | Outbox / `notifyState` / SSE | 继续复用现有通知路径，不新增静默状态 |

## 3. 最小数据模型扩展（仅新增，不改旧表语义）

- `bot_rooms`：`id`、`workspaceId`、`title`、`goalTaskId`（可空，指向 `ProjectTask`）、`status`（`open | paused | archived`）、`createdBy`、`createdAt`、`updatedAt`。
- `bot_room_members`：`roomId`、`botId`、`role`（`owner | member | observer`）、`addedBy`、`addedAt`。
- `bot_room_links`：`roomId`、`targetType`（`task | execution_run | dag_run | workflow_run | session | artifact`）、`targetId`、`note`、`createdAt`。白板坐标/折叠状态作为可丢弃的 UI 偏好保存，不进入任务事实。
- `goal_decisions`：`id`、`roomId`、`kind`（`decision | constraint | question`）、`authorKind`（`user | bot`）、`authorId`、`text`、`taskId`、`createdAt`、`supersededBy`。追加式记录；修正用新记录引用旧记录，不覆盖历史。

共享目标的“目标”本身是一个带 `acceptanceCriteria` 的 `ProjectTask`（`parentId` 作为子任务挂载点）。如果用户创建一个尚不存在任务的房间，由现有任务服务创建根任务，**不**由群聊模块直接写任务表。

## 4. 关键流程

1. **创建房间**：用户在已有 Bot 中选择成员；若指定工作空间，只允许加入在该空间有授权或有全局个人空间的 Bot。房间创建不自动创建任务；用户明确“建立共享目标”时，调用现有任务卡服务创建根任务并写 `goalTaskId`。
2. **群内发言**：房间会话复用 `sessions` / `MessageQueues` / 事件序列。普通发言是聊天，不是执行。请求 Bot 发言时复用 P1-3 的“快速咨询”路径（可追踪来源、无副作用）。
3. **形成任务**：Bot 只能提出 `suggestion`；用户确认或房间 owner 在既有权限内明确“委派”后，才调用现有任务卡创建/更新接口生成 `ProjectTask`，并由用户已授权的目标 Bot 执行（P1-3 独立委派）。
4. **白板投影**：`GoalBoardProjector.project(roomId)` 从根任务、子任务、`ExecutionRun`、DAG 节点/边和 `ProjectTaskEvent` 实时投影。依赖关系取 DAG 边；负责人取任务 `assigneeKind/assigneeId` 或当前 Run 的 Bot；产物取 `evidenceRefs` / 任务附件；决策取 `goal_decisions`。
5. **验收**：验收准则仍在 `ProjectTask.acceptanceCriteria`；验收结论以 `ProjectTaskEvent` 形式写入。白板只显示“待验收 / 通过 / 未通过 / 豁免”投影，不维护独立状态机。
6. **重跑/返工**：直接调用现有 DAG 重跑/返工与任务 revision 机制；投影随事件刷新，不复制 attempt 记录。

## 5. 防循环、防重复与预算

- 每次“委派”请求必须携带 `dedupeKey`，由现有 `ProjectTask.dedupeKey` 与任务创建事务保证幂等；重复请求返回同一任务。
- 跨 Bot 委派有 `parentTaskId` 与 `delegationDepth`（可由 `ExecutionRun.configSnapshot` 继承），达到上限（默认 2 层）拒绝自动委派，只生成建议。
- 同一 Bot 在房间内的并发执行受 `BotProfile.maxConcurrency` 与现有任务并发限制约束；等待审批的 Run 不占模型调用名额。
- 每日 Token/调用/时长/费用预算沿用 `BotProfile` 与 `bot-usage` 计数；超限按 `budgetExceededAction` 处理，房间不能绕过。
- “重复讨论”防护：连续两轮无新任务/新决策/新证据的 Bot 发言只保留最近一次（由房间服务做有界去重），不触发新模型调用；具体阈值作为可配置项，默认保守关闭自动降级。

## 6. 接口清单

领域服务：

- `BotRoomService.create(input: { workspaceId, title, memberBotIds, createdBy })` → 房间 + 成员（不创建任务）
- `BotRoomService.addMember(roomId, botId, role, actor)` / `removeMember(...)`
- `BotRoomService.setGoal(roomId, taskId)`：仅允许关联同工作空间的 `ProjectTask`
- `GoalBoardProjector.project(roomId)` → `{ goal, tasks, edges, owners, artifacts, decisions, runs }`
- `GoalBoardService.recordDecision(roomId, input)`：追加 `goal_decisions`
- `GoalBoardService.delegate(roomId, { taskId?, title, description, targetBotId, acceptanceCriteria, dedupeKey })`：经 `ProjectControl` 创建/更新任务并启动既有执行
- `BotRoomService.postMessage(roomId, input)`：经 `MessageQueues` 入队；`mode: 'chat' | 'consult' | 'suggest' | 'delegate'`

HTTP（沿用现有 API 风格，Bearer 鉴权）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `POST` | `/bot-rooms` | 创建房间 |
| `GET` | `/bot-rooms?workspaceId=` | 列出房间（按工作空间隔离） |
| `PATCH` | `/bot-rooms/:id` | 改名、暂停/归档（不改变任务状态） |
| `POST` | `/bot-rooms/:id/members` | 添加成员（校验 Bot 存在与工作空间边界） |
| `DELETE` | `/bot-rooms/:id/members/:botId` | 移除成员（不撤销该 Bot 已有任务） |
| `POST` | `/bot-rooms/:id/messages` | 发送消息 / 咨询 / 建议 / 明示委派 |
| `GET` | `/bot-rooms/:id/board` | 拉取白板投影（按游标刷新） |
| `POST` | `/bot-rooms/:id/decisions` | 记录决策/约束 |
| `POST` | `/bot-rooms/:id/delegations` | 幂等委派（返回 `ProjectTask` 与 `ExecutionRun` 引用） |

事件：继续通过现有 SSE 发布 `project_control_updated`（资源可扩展为 `room` / `decision`）与 `message_queue_updated`，不新增第二套事件流。

## 7. 验收与测试计划

- 复用：`test/bot-v2-productivity.test.mjs`、`test/project-control.test.mjs`、`test/task-navigation.test.mjs`、`test/dag-workflow.test.mjs`、`test/message-queue.test.mjs`。
- 新增覆盖：
  - 房间成员不含目标工作空间时，委派被拒绝且不泄漏任务内容；
  - 重复 `delegate` 请求（同 `dedupeKey`）只生成一个任务与一个 Run；
  - Bot 循环委派达到深度上限后只产生建议；
  - 任务验收、DAG 重跑、Run 取消后白板投影与 `ProjectTask`/`ExecutionRun` 一致；
  - 房间归档不删除任务卡、执行记录或验收证据。

## 8. 非目标

- 不新增任务/审批/通知/记忆系统，不新增调度器。
- 不实现 Bot 间自由群发或自动批准；不因房间成员关系扩大任何权限。
- 本轮只交付设计与接口清单，不写代码。
