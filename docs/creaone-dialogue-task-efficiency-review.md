# CreaOne 对话任务专题评审：效率、接续、上下文

- 对象：`fengcheng01/creaone` main @ `c6af491`（v2.0.17），Muse 云电脑只读静态评审，未运行代码/测试，未改文件。
- 参考：yetone/alma、pingdotgg/t3code、stablyai/orca（2026-12-31 GitHub 只读调研，未克隆未运行）。
- 量化为静态推算，推测已标注；已有 P0/P1 评审问题不重复。

## 总体判断

creaone 的接续与上下文**设计骨架很好**：增量投递、指纹去重、三档交接、技能渐进加载、历史分页预算、消息排队/本轮引导、任务中心、独立 Worktree、文件快照都已具备。问题在实现层三类系统性浪费：

1. **每轮/每步全量重算**：历史、token 估算、诊断序列化、fallback 交接都按全历史付费，与增量无关；
2. **临时阻塞转永久暂停/失败**，接续靠人工发现；
3. **两套已写好的优化策略没接线**：`compaction-policy`、`compactToolOutput` 在 `src/` 内无调用方，仅测试引用（已核实）。

对照三家参考项目，最值得借的不是界面，而是把对话任务每一步——插话、交接、压缩、等待、恢复——做成**可观测、有预算、有失败语义的状态机**。三家独立收敛到：交接预算化+选材优先级+省略标记、Queue/Steer 双语义+能力声明、压缩时机工程（后台预计算/cache TTL 感知）、按“是否需要我”组织注意力。

---

## 第一梯队：直接决定“能不能接续”

### 1. 交接确认项崩溃后永久卡在 `sending`
- `src/storage/db.ts:1676-1760`：`pendingHandoffSelections()` 返回 pending+sending，但 claim/取消只接受 pending；`session-router.ts:1051,1476` 每轮把含 sending 的 ID 交给 claim。
- claim 后、delivered 前崩溃 → 重启后永远 sending：下次发送抛 409、不能取消、重选也清不掉。ACP delivered 要等首个 update 甚至轮末，暴露窗口不小。
- 建议：启动恢复对无活跃轮次的 sending 对账——可证明未送达回 pending，否则进“待核对”允许放弃/重发；至少不进下一次 claim 集合。置信度高。

### 2. 临时阻塞转永久暂停，阻塞消失不自动接续
- `session-router.ts:1001-1005,1541`、`message-queue.ts:617-723`、`workspace-write-lock.ts:73-75`、`project-control.ts:2009-2027`。
- 同会话有可写后台 Worker 时主会话任何新轮次直接报错（不分只读）；队列撞临时阻塞记 `head_failure` 暂停全队列；任务中心工作区被占直接启动失败而非等待。一个长 Worker 可阻塞其后最多 20 条队列项，时长从“Worker 剩余时间”放大为“直到用户发现手动恢复”。
- 建议：失败分 `retryable_blocker`（记类型+阻塞者 ID，不设 head_failure）与真实失败；Worker 结算/写锁释放事件唤醒队列；任务中心工作区忙入全局等待队列。
- 参考：t3code 的 durable intent + per-thread 顺序 + Stop 独立 lane；alma Inbox 回答前状态复核（409 防答非所问）。

### 3. 重启后所有非空队列需人工确认
- `message-queue.ts:92-101,617-640`：构造时所有有排队项的队列改 `restart` 暂停，不区分队首是否启动过。
- 建议按风险分级：无 turnId、无未确认引导、未消费队首的普通项自动继续；只有 guidance uncertain/已启动 executionRun/权限变化才人工确认。接续成本从 O(会话数) 降为只处理真不确定项。
- 参考：orca 接续分档明示边界（warm-reattach / 布局恢复进程已死 / Quit Completely 三档说清）。

### 4. Claude Code stale resume 无自动回退
- `claude-code-adapter.ts:622-639,826-829` 未声明 `resumeFallbackHandoff`，Codex/ACP/Pi 均有。原生会话被删/移动/损坏后 binding 不失效，每轮同 ID 硬失败。
- 建议：识别 session-not-found 类错误后一次性失效 binding 并 full handoff 新开；非确定性错误不回退。CLI 报错形态需实测。

### 5. 增量游标只在轮末落盘：失败/崩溃重复投递
- `session-router.ts:1031,1407-1410,2318-2345,2985,3018`。指纹 delivered 时提交，但 binding/lastSyncedSeq 轮末才同步；失败回滚到 turnStartSeq。
- delivered 后崩溃→重发最高 40KB、原线程成孤儿；delivered 后失败→下轮 delta 含已进原生线程的本轮消息，模型见重复指令，有重复副作用风险。
- 建议双游标：delivered 立即持久化 `externalSessionId+deliveredThroughSeq`，成功再推 `completedThroughSeq`；失败接续只补未见事件，用“已送达未完成”续作说明替代 verbatim 重发。

---

## 第二梯队：每轮全量重算（首字延迟与长会话成本）

### 6. 每步 2 次全量 token 估算 + 诊断 3 次全量序列化
- `agent-loop.ts:1384-1393` 遍历全部 messages 估算；`:1546-1550` 预算预留再遍历一遍未复用；`:1563-1574` 前缀诊断常开，`prompt-cache-diagnostics.ts:95-115` 每 segment stringify→includes→递归克隆排序×2→stringify→SHA-256；`common/token-estimate.ts:9-13` 逐字符 Unicode 正则。
- 推算：上下文 20 万字符、单轮 50 步，估算扫描 ≈2000 万字符逐字正则，序列化/哈希 ≈3000 万字符量级，随步数二次增长，全部同步阻塞在 `streamText` 前，计入每步首字延迟并拖慢同进程其他会话。Worker/子代理同样每步全量 stringify。
- 建议：增量计数（append 时估算一次缓存 per-message）；estInput 复用 usedTokens；诊断改采样/异步/digest 缓存。预期长工具轮次每步本地开销降一个数量级。

### 7. 每轮全量加载历史 + 两遍脱敏，压缩游标不下推 SQL
- `agent-loop.ts:528` 不传 afterSeq；`db.ts:3655,3682-3835` 无 LIMIT 全量投影（约 97 处 json_extract）；同轮两次 `uncompressedMessages`（:1151,1277）；逐条脱敏且每次扫描排序 process.env + 5 趟正则。后台摘要同样全量加载且缓存判断在加载后；手动压缩读全部事件完整 payload。
- 量化：200 条历史 ≈ 每轮 400 次 env 扫描 + 2000 趟全文正则；已压缩 90% 的 1 万事件会话每轮仍按 1 万行付费。
- 建议：`afterSeq=compactedBeforeSeq` 下推；游标未变复用 retainedHistory；env 密钥表进程级缓存/按 seq 缓存脱敏结果；后台摘要先用 latestEventSeq 判命中。

### 8. 每轮预构建完整 fallback 交接，成功续接全丢弃
- `session-router.ts:1196-1256`：有旧 binding 先 `gitStatus()` 子进程 + build 最高 40KB 完整交接；delta 模式再 build 一份，一轮两次；delta 也扫描全部事件建工具索引、附件全排序（`handoff.ts:910-921,1029`）。
- 建议懒构建：adapter 确认 resume 失败后回调索取 prefix；或按 (historySeq,lastSyncedSeq,budget,gitStatusHash) 缓存；delta 只扫增量。正常 resume 从 O(全历史) 降到近 O(增量)，省每轮一次 Git 子进程。

### 9. 首字串行链过长
- `agent-loop.ts:522-620` 同步全量历史+附件同步整读；串行：beforeTurn→可能前台压缩全历史往返→extensions 全量技能正文（实际只用 ≤4k 目录+≤32k 正文）→记忆无 LIMIT 全量再裁 12KB→`await mcp.tools()` 冷启动最多等 4 秒（`mcp-manager.ts:561-562`）→多次 DB 查询拼 system→等名额→全量序列化→streamText。
- 建议：独立项 Promise.all；MCP 工具表按配置指纹缓存/预热；技能只查元数据正文按需；记忆预裁；附件异步读。冷 MCP 首字省 up to 4s。

---

## 第三梯队：上下文质量

### 10. 压缩触发与策略死代码
- 触发靠上一轮用量 75% 且只在轮首（`agent-loop.ts:1152`）；供应商不上报用量永不压缩，改走静默丢中间历史（:321-350）；轮内暴涨只在 92% 把 >600 字符旧工具输出整段换占位符（:1394-1430），信息全损且改写早期消息使前缀缓存全失效。`compaction-policy.ts`（冷缓存/增长速率/剩余工作量）无调用方。
- 参考：t3code/orca 的 idle cache 感知压缩（≥200k、cache 寿命 90% 处触发）+ 后台预计算压缩 + 压缩事件带 tokensBefore/After；alma 的工具输出清理（只留最近 3 个工具结果、节省不足 8k token 不做以保 cache）+ 摘要缺口审计。
- 建议：本地增量估算兜底触发；接线或删除 compaction-policy；92% 裁剪保头尾/摘要；压缩事件可视化先行（低成本）。

### 11. 压缩吞掉最近对话，摘要上限固定 2048
- 压到 past 末尾不保留最近轮次（:1154,1171）；`compact()` maxOutputTokens 固定 2048。15 万 token 历史压成 ≤2048 且最近一轮细节全丢。
- 建议保留最近 2~4 轮原文；摘要预算随规模缩放；结构化保留路径/未决事项。

### 12. 后台摘要命中脆弱
- 默认关；轮末 ≥75% 才调度无提前量；游标精确相等才取用，中间任何事件作废；compute 每次全量 stringify 发 utility 模型，阈值徘徊反复全量付费。
- 建议调度阈值降至 ~60%、允许小差值补压增量、或增量摘要。命中率需运行时数据。

### 13. 动态内容污染 system 前缀缓存
- `agent-loop.ts:2137-2166` 顺序：浏览器路由指引（随 userText 变）→…→身份→记忆（按 userText FTS 检索每轮可变且写库 touch）→技能→编排。任一变化使 system 后历史前缀失效；轻量任务删工具、fitToolsToBudget 删可选工具也改工具 schema 前缀。
- 参考 alma 前缀纪律：工具集只增不减、动态内容放用户消息前绝不进 system、长线程新工具只附名字 ToolSearch 加载。
- 建议：system 只放静态段，动态段移历史后尾部；工具集按会话冻结，轻量档用 toolChoice 而非删工具；先建缓存命中率度量否则无法验证收益。

### 14. 无统一工具结果截断，`compactToolOutput` 没接线
- `task-context.ts:167-217`（6k 上限、折叠重复行、保错误行）无调用方。各工具自限：read_file 32k、shell 64KB、办公 24k、MCP 无上限透传。并行调用一步可注入 10 万+ token，之后每步全量重发直到 92% 整段抹除；子代理 12 步可累积数十万字符。
- 建议回注层统一压缩按类型设预算（read_file 8~12k、shell 6k），超限给按范围重读指针，MCP 封顶。预期长任务上下文增长降 30~60%（推测）。

### 15. 跨轮不回放工具证据，接续靠重读
- 下轮只回放 user/assistant 文本（`history-messages.ts:14-31`）；TurnReadCache 只防本轮重复读。多轮编码每轮重新探索/读文件。
- 建议轮末紧凑“已读文件清单+关键结论”附历史后，或跨轮只读缓存注入摘要指针。收益需实测。

### 16. 交接预算饿死近期对话 + 重复摘录
- 上限 40KB/约 16K token 且 ≤窗口 25%，未知窗口直接 40KB；各层按比例先取、对话正文拿剩余，小预算时近期对话近零；用户确认摘录可与自动交接同 sourceSeq 重复；省略历史后续 delta 不补发，无 MCP 引擎无法回查。
- 参考：t3code 交接默认 16k tokens 硬预算+动态扣减+未转移清单明示；orca 36k 字符硬预算+选材优先级（对话/工具证据分开预算、单条上限、首条+最新轮最高）+省略 marker+防注入前言+原 provider handle 保留到目标接受一轮（切回可逆）。
- 建议：近期对话最低保留 35~40%；sourceSeq 去重；固定成本全计入；未知窗口更保守；记录 omitted 范围必要时分批补发；旧引擎 handle 保留实现切回可逆。

### 17. Steering 无投递状态（参考项目共性缺口）
- creaone 有排队/本轮引导，但未见“引导有没有被模型看见”的可观测状态。alma 有 queued/delivered/dropped 生命周期 + 待处理 steering 时跳过即将启动的工具调用；orca/t3code 按能力声明 inject/queue 二分并诚实降级。
- 建议：能力声明二分（inject/queue）+ 投递状态呈现，先行状态字段与 UI，外部 CLI 逐个适配语义。

---

## 第四梯队：调度、检索与渲染

### 18. 调度粒度与可观测性
- 同项目整轮持写锁（含思考/审批等待），只读轮次也独占仓库，同项目吞吐上限 1。建议读写/意图锁（共享起步、首次写入升级排他）、任务中心默认隔离 worktree 并行合并串行。
- Worker 写锁可插队饥饿：FIFO 票据+有界优先+等待时长记录。
- 队列严格 FIFO 队首阻塞，priority/dueAt 不参与调度：优先级+老化，只读短任务可越过可写长任务。
- 等待原因不可观测：只有 paused 字符串，无位置/阻塞者/是否自动恢复。建议结构化 waitReason 实时派生——也是第 2 条自动恢复的统一依据。参考 alma Inbox / t3code Working·Snoozed·Settled·Archived / orca 三态状态点+Decision gate：按“是否需要我”组织，含回答前复核、自动 settle 阻止条件。

### 19. 导入外部会话每轮全量 capture/verify，累计 O(N²)
- `external-sessions.ts:102-143,935-999`；capture 无 limit 全历史映射；verify 不能走 revision 快路径时 100 条/页顺序读全历史且持写锁。2000 条会话 verify 最坏约 20 页。
- 建议 stat/revision 零读取快路径；按 message/turn ID 或文件尾部增量；非关键对账移出写锁异步。

### 20. 任务中心历史主线程同步重建 + 5 秒轮询
- `activity-workspace-routes.ts:73,99,105` 未走 DatabaseJobs worker；每次 CREATE TEMP TABLE 全量物化 30 天三路 UNION+逐事件相关子查询，之后 3~4 次全扫描聚合，无索引临时表每页全表排序；前端每 5 秒整表刷新，翻页也全量重建，CSV 导出 2 万条约 100 次全表排序。
- 任务中心开着时主线程每 5 秒被同步 SQL 占用，推高同期 SSE 与发送首字延迟。
- 建议移 worker；快照按 (range,query,status,issue,数据版本) 缓存、轮询改版本比对；临时表建索引；翻页 pageOnly 跳过汇总。

### 21. 首屏预算两条无界旁路
- 预算 1.5MB/800 事件/24 轮，但 capabilities 查询读全部 tool_call 完整 payload 逐条 parse 无上限（`db.ts:3486-3510`），context 查询无 LIMIT 无字节预算（:3531-3540）长会话数千条全随首屏返回。
- 建议 SQL json_extract+截断或写入时预计算；context 封顶计入预算、面板打开再补拉。

### 22. SSE 逐 token 无合并 + 重放窗口过短 + 首字固定等 50ms
- 逐 delta publish，每帧 stringify+两次 byteLength+逐连接 write 无合并；重放桶 128 帧，50 token/s 时窗口约 2.6 秒，断线稍久整页重拉；渲染批量窗口 50ms 首字固定等满。
- 参考 t3code 流式 coalescer（合并保留 sequence 防 resume cursor 跳过）+ stream budget（ACK 释放、catch-up 与 live tail 分离）。
- 建议服务端 16~33ms/字节阈值合并（非增量事件前 flush 保序），重放存合并帧；渲染首帧立即 flush。

### 23. 搜索与回查
- 会话搜索无 LIMIT、短词退化全表扫描；大日志 matchLogs 每搜读全部位图（1 万条约 35.8MB 进 JS）无提前退出；history/search 共用单 search lane 慢搜索堵首屏；FTS 正文双份存储。建议 LIMIT+游标、提前退出、短词位图预筛、history 分 lane、评估 contentless FTS。
- `read_session_history` 每行全文加载脱敏只返 2000 字，关键词不走 FTS 逐页扫，1 万条找一句话最坏约 100 次工具往返。建议 SQL substr 取窗、query 先 FTS 取候选 seq。
- 流式长单块 Markdown 尾块每 50ms 全量重解析 O(n²/窗口)；历史分页渲染端无上限累积。建议尾块逐行增量提交、保留页封顶。
- 交接卡每次全量扫描重建，理论载荷约 64 万字符：尾部增量扫描提前停、分页懒加载。

---

## 参考项目借鉴清单（按性价比）

**先做（低成本高收益）**
- Steering 能力二分 inject/queue + 投递状态 queued/delivered/dropped（alma/orca/t3code 共性）
- 交接硬预算+选材优先级+省略 marker+未转移清单+防注入前言（t3code 16k tokens / orca 36k 字符）
- usage 数据代际失效（压缩/切引擎后旧 usage 不冒充当前窗口，t3code）
- 压缩事件行带 tokensBefore/After（orca）
- 任务三态状态点 + “需要我”聚合视图含回答前复核（alma Inbox/orca/t3code）
- Prompt cache 前缀纪律 + 命中率度量（alma）

**再做（中成本）**
- 工具输出清理式压缩 + 唯一规则簿（alma compaction-view）
- 切回可逆的旧引擎 handle 保留（orca）
- Dispatch/attempt 层 + Decision gate（orca；重试/换引擎不覆盖审计链）
- 后台预计算压缩（可选+用量告知）与 idle cache 感知压缩（t3code/orca）
- 用量状态栏+80% 预警+队列闸门（orca/t3code；三家均无单任务硬顶，creaone 预算问题仍需自修）
- 本地 daemon/journal 接续分档（orca 语义，不做跨设备 relay）

**慎做/不做**
- 跨设备 relay/远程 runtime 全套（与本地优先冲突，只借状态语义：单写者、权威快照、迁移报告）
- 自动账号切换（凭据/ToS 风险）
- 照抄 orca CLI 编排命令面（退役演进中，编排面板暂时不可用）
- 压缩缺口审计默认开（多一次模型调用，先可选验证收益）

注：三家均未见单任务预算硬顶与跨 thread 语义记忆的成熟解法——前者 creaone 需自修，后者是差异化空间。

## 已做得好的地方

增量优先三档清晰、指纹 delivered 后才提交；交接结构化分层限额、附件只交元数据、预算不足明确拒绝；技能渐进加载与工具表排序主动保护前缀；context-delivery 增量设计完整、桌面观察即时折叠、截图不入历史；历史分页三重预算+重型轮次延后+trigram FTS 中文子串；流式渲染隔离与 Markdown 已提交块复用；引导不确定性谨慎、队列幂等、ACP 连接池/Codex 保活、模型名额在工具/审批期释放。

## 未覆盖

未运行测试/构建，耗时为静态推算；ChatStage/workbench 状态竞态、computer-use、adapter 协议细节未深读；Claude resume 失效形态、供应商缓存命中率、后台摘要命中率需运行时数据。

## 建议实施顺序

1. **接续止血**：第 1、2、3、4、5 条——决定任务能否自动接续。
2. **每轮成本**：第 6、7、8、9 条——长会话首字延迟最大头。
3. **上下文质量**：第 14 条统一截断、第 13 条 system 分层、第 11 条压缩保尾、第 16/17 条交接预算与 steering 状态。
4. **调度与观测**：结构化 waitReason、“需要我”视图、优先级/公平、写锁粒度、任务中心移 worker、SSE 合并。
5. 其余按第 10、12、15、19-23 条推进；compaction-policy 与 compactToolOutput 接线或删除，不要留死代码。
