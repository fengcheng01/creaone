# CreaOne 对话任务审查与优化方案 V3

审查日期为 2026-12-31，基线为 [main · 2960a093](https://github.com/fengcheng01/creaone/commit/2960a0932a2e11497a5fcfe1accb33b3795784a3)，已合入任务连续性 V2。范围覆盖内置对话、外部引擎续接、工具结果回查和压缩。原审查、源码行号和附录原型脚本均以该提交为准。

## 开发分支实测

`feat/agent-task-continuity-v3` 已实现第 4 节前三项的核心路径，并在首轮评审后继续修复了多步出站丢失待办（P1）与 Skill 分页折叠断链（P2）。下表使用相同输入回放开发代码，未加载附录的原型替换逻辑。

| 本地回放指标 | main | 开发分支 |
|---|---:|---:|
| 模拟模型首次收到原目标、最新纠正及上一轮末尾下一步 | 0/6 | 6/6 |
| 4K、8K、16K 窗口非系统消息估算 Token | 780、4,057、11,839 | 800、4,078、11,860 |
| 从折叠结果的引用逐条读回正确原文 | 0/10 | 10/10 |
| 9,308 字符长结果 | 首页 2,000，直接加偏移报错 | 按 nextPage 连读 5 页，逐字相等 |
| 需缩减的单条工具输出装入预算（函数级模拟） | 3/7 | 7/7 |

保留约束增加了约 20–21 个估算 Token。Codex、Pi、ACP 和 OMP 的合适续接路径延迟构建备用交接，设置 `CREAONE_DEFER_RESUME_HANDOFF=0` 可恢复提前构建。模拟适配器测试覆盖正常续接与回退。下文 58.6% 是原型局部耗时降幅，线上延迟与计费收益仍待测量。暂未改动数据库读取策略或开启额外付费摘要。

### 首轮评审后 P1、P2 修复对照

首轮提交 `3e6f858e` 评审发现两个问题：内置多步执行中，第二次模型请求会因工具结果膨胀而先删除上一轮待办；长 Skill 分页折叠后丢失 `nextOffset`，参考文件则完全不生成投影。修复如下：

- 首次历史拟合与每次出站共享任务保留集。保留集中的目标、纠正、未决项和最近进展不在阶段 1、3a、3b 中删除。
- 调整压缩顺序。每次出站先对全部 `tool` 消息（含最新一条）做可逆投影，再考虑清理未保护的旧轮次，最后才对非受保护历史助手正文做带序号的首尾节选。
- 省略提示按每次实际出站内容动态生成。用 `fullHistory` 的完整原文核对可见消息，节选或删除过的序号合并为 `#a–#b` 区间，提示 `read_session_history` 按序号回查；无回查工具时只列出序号。首轮完整容纳时不插入多余提示，后续裁剪时自动出现。
- 工具结果压力折叠覆盖末尾工具消息。原循环写死 `messages.length - 2`，最新返回的大工具结果永远折叠不到，只能删历史。现在从旧到新扫描全部 `tool` 消息，保留 `toolCallId` 配对。
- `load_skill` 投影区分已读完正文和未读完分页。带 `nextOffset` 的正文及参考文件输出 `skill`、版本指纹、`referencePath`（如有）、`nextOffset`，并直接给出可执行的 `load_skill({"skill":...,"referencePath":...,"offset":nextOffset})` 参数。有回查能力时附带原事件 `read_session_history` 定位。已读完的普通正文仍提示按原版本核对加载，避免无意义的偏移续读。参考文件只给 `load_skill` 续读参数，不要求 `read_session_history`。

同脚本在 `3e6f858e` 与修复后工作树各回放一次（本地合成数据，非线上指标）：

| 场景 | 修复前（3e6f858e） | 修复后 |
|---|---:|---:|
| 4K、8K 多步历史查询后第 3 次请求仍含末尾下一步待办 | 0/2 | 2/2 |
| 首轮完整容纳、后续大文件读取触发二次裁剪后保留目标且给出 `read_session_history` 定位 | 0/1 | 1/1 |
| 分页 Skill 正文与参考文件投影保留 `nextOffset` 与路径 | 0/2 | 2/2 |
| 真实 AgentLoop 大 Skill 正文/参考文件折叠后模型解析 `load_skill(...)` 参数并成功发起续读 | 未覆盖 | 正文与参考文件均通过 |

### 复审后 Skill 续读预算对齐

复审发现 `SkillOutputBudget` 的重算发生在最终出站裁剪之前，裁剪释放的空间没有计入，导致续读时工具返回 `ok:false, reason:'budget'`。现把重算移到最终出站预算通过之后、发起模型请求之前，按最终保留的 `messages` 和 `projectedFrames` 计算剩余空间，保持原阈值与上限不变，未新增任何限制。

回归测试不再只断言“发起了续读调用”，而是断言模型收到续读原始结果且未被立即折叠，并验证 `ok === true`、`content` 非空及 `nextOffset` 前进。反向验证：还原 `8ff4df0b` 的 `agent-loop.ts` 时正文续读以 `reason: "budget"` 失败；应用修复后正文与参考文件续读均通过。本地专项回归 152 项全部通过，TypeScript、全仓库 lint 与 `git diff --check` 通过。

### 分支内开关对照

临时个人工作区预置 500 轮历史，启动真实 SessionRouter 和模拟 Pi。预热 4 次，在同一逐渐增长的会话中交替关闭、开启延迟构建各 20 次。40 次均走 resume。分位数按升序第 10、19 项取值。

| 备用交接策略 | 预构建非空正文 | preparationMs P50 | P95 |
|---|---:|---:|---:|
| 关闭延迟构建 | 20/20 | 67.878 ms | 83.484 ms |
| 开启延迟构建 | 0/20 | 0.134 ms | 0.342 ms |

该计时从路由准备交接开始，排除了之前的历史读取和之后的模型调用。样本不含 Git 仓库和真实回退，测试时另有验证进程运行。此处与附录的计时起点不同，不能跨表计算降幅。

<details>
<summary>在开发分支仓库根目录运行的复现脚本</summary>

```sh
node --no-warnings <<'JS'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {createKeychain} from './electron/keychain.ts'
import {startRuntime} from './src/runtime/server.ts'
import {Store} from './src/storage/db.ts'
import {handoffMeasurements} from './src/runtime/request-footprint.ts'
const home=mkdtempSync(join(tmpdir(),'v3bench-'))
const db=new Store(home),s=db.createSession({workspaceId:'personal',title:'bench'}), n=500
    db.transaction(() => {
      for (let i=0; i<n; i++) {
        const t = {turnId:'t'+i}, c = {...t, callId:'c'+i, toolName:'run_shell'}
        db.append(s.id,'user','user_message',{...t,content:'继续第'+i+'项。只改文档。'})
        db.append(s.id,'tool','tool_call',{...c,args:{command:'npm test'}})
        db.append(s.id,'tool','tool_result',{...c,ok:true,output:{exitCode:0,stdout:'x'.repeat(4096)}})
        db.append(s.id,'assistant','assistant_message',{...t,content:'已核对。'+'文'.repeat(180)})
      }
    })

db.close()
const fake={id:'pi',name:'pi',resumeFallbackHandoff:true,deferredResumeFallback:true,async probe(config){return {id:'pi',defaultModel:'fake-model'}},async run(r,c){c.bind(r.externalSessionId??'pi-thread');c.delivered?.();c.emit('text_delta',{delta:'已完成'})}}
const runtime=await startRuntime({host:createKeychain(),home,externalHarnesses:[fake]})
try{
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(12_000),
  })).json();
const sessionPath='/sessions/'+s.id,events=async()=>(await api(sessionPath+'/events')).data;
  const waitTerminal = async turnId => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const terminal = (await events()).find(event => event.payload.turnId === turnId &&
        (event.type === 'turn_completed' || event.type === 'turn_error'));
      if (terminal) return terminal;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('轮次未结束');
  };
  const send = async body => {
    const accepted = await api(sessionPath + '/messages', 'POST', body);
    assert.equal(accepted.code, 0, accepted.message);
    const terminal = await waitTerminal(accepted.data.turnId);
    return { turnId: accepted.data.turnId, terminal };

}
await api('/harnesses/pi/config','PATCH',{executablePath:process.execPath,defaultModel:'fake-model'})
let rows=[]
handoffMeasurements.subscribe(e=>{if(e.preparationMs!==undefined)rows.push(e)})
for(let i=-4;i<40;i++){
process.env.CREAONE_DEFER_RESUME_HANDOFF=String(i&1)
const {terminal}=await send({harnessId:'pi',content:'继续核验'})
assert.equal(terminal.type,'turn_completed',terminal.payload.message)
if(i===-1)rows=[]
}
assert.equal(rows.length,40)
for(let k of [0,1]){
let a=rows.filter((e,i)=>i%2===k).sort((a,b)=>a.preparationMs-b.preparationMs)
console.log(k,a[9],a[18],a.filter(e=>e.fallbackBytes>0).length,new Set(a.map(e=>e.mode)))
}
}finally{await runtime.close();rmSync(home,{recursive:true,force:true})}
JS
```

</details>

## 基线审查

**建议先修复“继续”时丢失约束和回查失效，再把完整交接推迟到原线程确实无法续接时。** 在复现样本中，用户明确说过“仅改 CSV，禁止修改 PDF”，下一轮模型却只收到上轮助手回复的开头和“继续核验”。两组都正常结束，单看完成事件发现不了这个问题。

## 1. 优化前后对照

A 为上述 main。B 是针对各问题分别执行的内存原型或函数级对照。表中没有线上用户数据，也没有将局部耗时折算成首字时间或任务完成率。附录包含可直接复现的脚本。

| 优先级与场景 | A · 当前实现 | B · 实验方案 | 能证明什么 |
|---|---:|---:|---|
| P1 内置续聊，最终请求同时含原目标、最新纠正、回复末尾下一步 | 0/6 | 6/6 | 实际 AgentLoop 接模拟模型，检查第一次出站正文 |
| 同组请求含本轮输入 / 产生完成事件 | 6/6、6/6 | 6/6、6/6 | 两项常规指标均未捕获信息丢失 |
| 同组非系统消息估算 Token，按 4K / 8K / 16K 窗口 | 780 / 4,057 / 11,839 | 816 / 4,094 / 11,876 | 为保留约束多用 36–37，未扩大输入窗口 |
| P1 历史查询结果再次折叠，定位原来 10 条消息 | 1 个查询调用 ID，命中 0 条 | 10 个原事件 ID，逐条读回 10 条 | 两种定位方式的可达性，B 逐条验证有额外调用成本 |
| P1 长工具输出续页，9,308 个字符含元数据 | 首页 2,000，直接附偏移量报 40001 | 5 页拼回 9,308，逐字相等 | 现有接口已支持正确参数组合，可先修工具说明与返回值 |
| P1 工具结果超窗，7 个需缩减的样本中能装入预算 | 3/7 | 7/7 | 单条结果的预算逻辑回放，另 1 个无需缩减的对照两边均原样通过 |
| P2 外部线程正常续接，500 轮准备片段 P50 | 85.705 ms | 35.514 ms | 少构建 1 份未使用的交接，局部耗时下降 58.6% |

**样本边界**　Apple M4，macOS 27.3 ARM64，Node 24.14.0，临时 SQLite 数据库。6 组由 3 种窗口 × 2 种回复长度构成，使用相同任务措辞，刻意覆盖长回复挤占预算的边界。没有抽样估计生产发生率。Token 来自[仓库估算器](../src/runtime/request-footprint.ts#L148-L190)，未计入系统和工具定义，不能当作供应商账单。所有本地结果只用于诊断，不能代替 CI 或稳定性证据。

## 2. 审查发现与修复设计

### P1-1　第一次裁剪留下了目标，第二次又删掉了它

**复现**　同一历史轮次依次写入“修复导出逻辑。”、轮中引导“更正，仅改 CSV，禁止修改 PDF。”、含 2 万或 4 万个填充汉字且结尾为“下一步核对空列。”的回复，下一轮发“继续核验”。在 4,096、8,192、16,384 三种窗口下，A 的最终请求均没有原目标、纠正、下一步或省略提示。B 四项均为 6/6。

1. [历史转换](../src/runtime/history-messages.ts#L23-L46)把普通用户消息和轮中引导都转成用户角色。当前轮新到的引导有[专门保护](../src/runtime/agent-loop.ts#L1650-L1661)，进入下一轮后不再享有该保护。
2. [fitHistoryToBudget](../src/runtime/agent-loop.ts#L349-L378)给提示固定留 36 Token，从后向前装入历史。末条过长就只取开头并停止，前一条纠正被跳过。此例省略提示按仓库算法约 60 Token，首轮目标仅 7 Token。
3. [出站阶段 1](../src/runtime/agent-loop.ts#L1856-L1885)发现超限，从最前面删除未保护历史。在该样本里，先删目标仍超限，接着删掉省略提示。此前[裁剪统计](../src/runtime/agent-loop.ts#L1573-L1584)按数组长度差和头部切片计算，三条历史变成“首条、提示、截短回复”时长度差为零，后续删除也没计入该处。

**改法**　由同一份保留清单驱动首次组装和每步出站复核。历史项保留来源事件 ID、序号、任务归属、角色及完整或摘录状态。先扣系统、实际工具、附件、当前输入和必要输出空间，再给同一有效任务的目标、尚有效的明确纠正和未决事项留位。用实际渲染后的提示计费，余量给总结和最近回复的首尾。回复末尾仅作进展线索，不能作为授权或验证通过的依据。

- 复用[已有任务边界判断](../src/runtime/task-state-recovery.ts#L559-L610)，从事件确认所属任务。显式新任务、撤回、改做及已取消计划不沿用旧目标。迟到引导按原 turnId 归属。预算账本只提供候选起点，不能代替任务归属。
- 在下一轮和后续工具步骤按同一优先级缩减。先收缩低优先级回复，保留已脱敏的有效要求原文。装不下时保留精确序号和缺失说明。若动作依赖缺失约束，先只读补齐，无法补齐则停在确认点。保留工具配对、当前输入及现有硬预算检查。
- 在最后一次出站前，按来源事件比较完整、部分、缺失和已替换数量。分别计量删掉的原文与新增的提示。完整历史本来放得下时，保持原消息顺序和前缀不变。

实验 B 仅为三条固定历史调换分配顺序，未覆盖任意长度任务、并发引导或多步再裁剪。上线前必须加入多任务反例，不能在所有会话中无条件固定首条消息。

### P1-2　工具可以调用，结果却未必能用这个 ID 找回

[结果投影](../src/runtime/tool-result-projection.ts#L79-L103)根据有没有历史工具决定是否生成回查指令。[通用工具](../src/runtime/agent-loop.ts#L3187-L3205)会写 tool_result，但 [read_session_history 和 load_skill](../src/runtime/agent-loop.ts#L3271-L3305)直接经 [trackTool](../src/runtime/agent-loop.ts#L2735-L2768)执行，计时与追踪本身不写该事件。[数据库回查](../src/storage/db.ts#L3724-L3751)要求同会话确有对应的 tool_result。

在 8K 窗口内请求 10 条长历史，第二次模型请求实际出现了对查询自身 `my-lookup` 的回查指令。按原指令查询返回空数组。逐一用原事件 ID 和序号能恢复 10/10。这里直接复现了历史工具路径，技能路径属于静态发现，仍需专门回归。

| 结果来源 | 建议传入模型的定位方式 | 不能定位时 |
|---|---|---|
| 已写入的普通工具结果 | 优先同会话 eventId，必要时校验 callId 与轮次，保留失败状态、退出码、首个错误和输出尾部 | [异步写队列](../src/runtime/agent-loop.ts#L516-L519)尚未确认时保留必要证据，按需等对应写入确认，避免每次全局 flush |
| 历史查询返回的页面 | 直接传原条目的事件 ID、序号和页内偏移。连续记录可合并成范围，按需要回查 | 禁止指向查询自身，禁止递归保存整页副本 |
| 技能或参考文件 | 使用技能 ID、版本指纹、相对路径与合法偏移，复核当前可用性和权限 | 失效时说明版本变化，同步清理已加载状态，防止只得到 [alreadyLoaded](../src/runtime/skill-tools.ts#L260-L303) |
| 无历史工具的 Worker | 保留关键失败字段与有界摘录，现有[固定占位符](../src/runtime/agent-loop.ts#L890-L915)会抹掉失败原因 | 不承诺可回查，不重复执行有副作用的命令 |

**续页问题**　[工具说明](../src/runtime/session-history.ts#L6-L30)只提示偏移，实际校验还要求 `fromSeq === toSeq` 且不带 query。建议每条未完结果返回可直接使用的下一页参数。保留原有会话隔离、脱敏、页长和取消检查，避免放宽范围。例子中的 ID 与序号取自上一页。

```json
{"eventId":"evt-42","fromSeq":42,"toSeq":42,"includeToolOutput":true,"textOffset":2000}
```

### P1-3　第一档投影没变短，后面三档都被跳过

[出站阶段 4](../src/runtime/agent-loop.ts#L1998-L2052)依次尝试 1,200、600、240、0 字符。首次加上引用和说明后，若整条消息没有候选满足长度门槛，`if (!shrunk) break` 会停止整个档位循环。较小档仍有机会保住关键信息并满足预算。

固定独立输入上限 4,096，其余输入估算为 3,906，给单个工具结果留 190。使用同一条失败信息、退出码 7 和不同长度的 stderr，按原判断分支与仅跳过当前档的分支分别回放。

| stderr 填充字符 | 原工具部分估算 Token | A | B |
|---|---:|---|---|
| 450 | 159 | 原样 | 原样 |
| 600 / 700 / 780 / 850 | 197 / 222 / 242 / 259 | 均提前结束 | 均选 240 字符档，176 Token |
| 900 / 1,024 / 1,200 | 272 / 303 / 347 | 176 Token | 176 Token |

对 7 个超限样本，B 都保留了 `FAIL`、退出码和调用 ID。建议先将该分支改为继续枚举，始终从原证据生成候选，跳过重复结果，以真实出站估算严格缩小为接受条件。没有回查能力时维持证据下限。没有合格方案仍按原路径报预算不足，不能借机重跑工具。这是单工具分支对照，尚未测多工具整轮的错误率。

### P2-1　正常续接每次都提前做了一份完整交接

[路由入口](../src/runtime/harnesses/session-router.ts#L999-L1029)从序号 0 读取轻量历史。[路由决策](../src/runtime/harnesses/session-router.ts#L1194-L1232)已能区分续接、增量和完整交接。只要适配器允许回退且有原线程等条件成立，[beforeTurn](../src/runtime/harnesses/session-router.ts#L1307-L1344)仍会准备回退正文。[构建器](../src/runtime/harnesses/handoff.ts#L905-L946)再次排序、索引和摘取内容。成功续接时这份文本并未发送。

| 历史轮数 | 事件数 | A P50 → B P50（ms） | A P95 → B P95（ms） | P50 降幅 | 避免预构建的字节/次 |
|---:|---:|---:|---:|---:|---:|
| 10 | 40 | 4.857 → 0.887 | 5.347 → 0.964 | 81.7% | 7,467 |
| 100 | 400 | 20.455 → 6.889 | 21.015 → 7.085 | 66.3% | 14,402 |
| 500 | 2,000 | 85.705 → 35.514 | 89.015 → 37.151 | 58.6% | 14,483 |

从本文再次提取脚本执行时，500 轮 P50 为 84.402 → 35.158 ms，功能项计数与首次一致。

计时包含同一数据库的轻量历史查询、模式判断和后台任务读取。A 另构建完整备用正文，B 在模拟成功续接时跳过，强制需要回退时两边正文逐字相等。每轮含用户消息、工具调用、4 KiB 输出和助手消息。每档各预热 6 次，再交替测 50 对，取升序第 25、48 个值。未包含 Git、检查点、适配器握手、网络或模型。**节省的是本地准备时间，未减少这条成功路径上发给模型的 Token。**

1. 首期只改纯 resume。保留当前轮冻结的历史、选择项、工作流版本、预算、路由与检查点。正常续接不拼备用正文，真正失败时同一尝试最多构建一次。增量交接、主动切换、窗口不足和新建会话先维持原行为。
2. 在适配器实际建新线程前增加可等待的准备步骤。不能仅把构建移入现有回调。[Codex](../src/runtime/harnesses/codex-adapter.ts#L464-L479) 和 [ACP](../src/runtime/harnesses/acp-adapter.ts#L1438-L1446) 会先建线程才通知回退，[Pi](../src/runtime/harnesses/pi-adapter.ts#L379-L389) 和 [OMP](../src/runtime/harnesses/omp-adapter.ts#L1775-L1784) 也有前置检查。无空间仍提前阻止，未知送达和取消不得当作原线程失效。
3. 回退时核对尝试、权限、目录、分支、取消状态与最新工作流版本，沿用[旧投递计划失效和确认提交逻辑](../src/runtime/harnesses/session-router.ts#L2482-L2576)。冻结依据失效就重新预检。保持用户选区、附件和未决审批，不从未经确认的历史赋权。回退会承担延后的构建时间，须单独报 P95。
4. 第二期再测长历史读取。500 轮仍耗时约 35.5 ms，该数包含多项操作。先拆出 SQL、模式判断、任务读取的耗时。仅在绑定有效、游标后无相关变化且无需引用、标题历史和恢复补缺时试验短路。不能直接按游标裁掉跨界的工具调用及迟到结果。

### P2-2　内置压缩补缺会改变多行原文

[任务状态恢复和后台摘要默认关闭](../src/shared/contract.ts#L699-L725)。开启恢复后，[摘要补缺](../src/runtime/history-messages.ts#L58-L95)把连续空白折叠成单个空格，再用这个副本展示。附录的两行验收要求在原摘要缺失时被拼成一行。对 YAML、代码和精确文案可能改变含义。该开关也无法修复 P1-1 中未触发压缩的普通历史裁剪。

建议与[外部恢复](../src/runtime/task-state-recovery.ts#L1303-L1344)共享原文保真规则。只对比脱敏后且统一换行的文本，展示保留内部换行和缩进。摘要无法容纳时注明缺失的序号，不以首尾摘录认定完整覆盖。保留[提交时的收益和窗口检查](../src/runtime/agent-loop.ts#L1172-L1188)、[后台游标及连接版本核验](../src/runtime/background-summary.ts#L191-L207)。首期不新增摘要调用，不默认开启后台摘要。

## 3. 任务接续怎样落到用户操作上

以“修复导出 → 仅改 CSV → 中断 → 继续核验”为例。用户应能看到正在接续什么、依据是什么，以及执行停在哪里。优先复用已有交接卡、审批卡和队列状态，正常续聊不插入额外气泡。

| 触发条件 | 下一步与上下文 | 用户可见结果 |
|---|---|---|
| 同线程正常继续 | 只发新增内容，保留原有投递去重 | 不要求重复确认 |
| 切换小窗口或压缩后继续 | 先检查原目标和最新纠正是否齐全，再取未决项和证据 | 发生裁剪时提示“已保留仅改 CSV 的要求”，可展开查看来源。只有经原文核对才显示已保留 |
| 原线程失效且确认可以回退 | 使用冻结历史重新构建一次，按实际可用工具提供定位 | 显示“已切换线程，待核对空列”，给出原消息入口 |
| 中止前可能已写入工作区 | 先核对检查点、实际变更与最后验证结果。不自动重放写入 | 显示已确认变更、尚未验证项和需要用户决定的动作 |
| 引导送达不明、待审批、应用重启 | 遵守[现有队列暂停语义](../src/runtime/message-queue.ts#L35-L107)，用户说“继续”不等价于审批或重发 | 保留核对、继续队列或撤回入口 |
| 另起任务、撤回或取消 | 不将旧失败、旧目标和旧审批带回当前待办。明确引用仅作资料 | 避免误把上个任务恢复为执行中 |

建议只在恢复事件发生且内容确实缺失时，把有效目标、纠正、未决事项、证据位置追加到本轮已有交接区。保留当前系统前缀、用户最新输入和权限边界。无可靠下一步时展示“待核对”，避免由旧助手推测产生新指令。

### 三个开源实现的取舍

以下为固定提交的源码对照，外部项目不参与上面的数据计算。

| 项目 | 源码中的机制 | 在 CreaOne 的应用 |
|---|---|---|
| [Alma · active-work.ts](https://github.com/yetone/alma/blob/509922b33ec40ea54340bf62a1941585cfd9c1cb/electron/active-work.ts#L14-L65) | 摘要前置在办工作，区分未完成、等待对象和下一步，压缩后首次生成有恢复提示 | 复用已有事件与任务分段，在最终出站时核验缺项。不再额外保存一份完整任务正文 |
| [T3 Code · handoffBudget.ts](https://github.com/pingdotgg/t3code/blob/47b1ec11e16ab21cfff1d0bc2d0b1bb4b04fc74f/packages/provider-core/src/server/handoffBudget.ts#L327-L365) | 为省略清单、计数和 ID 预留渲染空间，[支持按原条目回查](https://github.com/pingdotgg/t3code/blob/47b1ec11e16ab21cfff1d0bc2d0b1bb4b04fc74f/packages/provider-core/src/server/handoffBudget.ts#L455-L464) | 用实际提示成本替换固定 36 Token，回查指向原事件。继续沿用本项目的预算单位和上限 |
| [Orca · Pi 后台压缩](https://github.com/stablyai/orca/blob/3de6b72542f43587c40e3109256ad3c76ff211b2/src/main/pi/rpc/compaction/rpc-background-compaction-extension.ts#L30-L56) | 消费候选时核对模型、分支末端和压缩后的剩余空间 | 通过已有投递代次、会话游标和工作流版本拒用过期候选。Pi 的分支模型和阈值不直接移植到其他引擎 |

## 4. 实施与验收

| 顺序 | 建议交付 | 必须补的回归 |
|---|---|---|
| 1 | 修正工具多档枚举、原事件引用与续页参数 | 在 [投影测试](../test/tool-result-projection.test.mjs) 和 [AgentLoop 测试](../test/agent-loop-errors.test.mjs#L410-L476) 中执行生成的引用直至末页，验证重复 callId、不可回查、跨会话拒绝、异步落库与取消 |
| 2 | 统一首次与末次历史保留顺序，修复补缺格式和统计 | 对最终出站消息断言。覆盖新任务、撤回、跨轮引用、迟到纠正、中文多行、长指令中段、多次工具步骤。补充短对话逐字一致对照 |
| 3 | 纯续接按需构建，按适配器独立启用 | [路由](../test/session-router.test.mjs)、[交接](../test/handoff-delivery.test.mjs) 和 [投递](../test/context-delivery-efficiency.test.mjs) 覆盖成功、失败、代次切换、取消、重启、模型缩窗、零预算和原线程失效。比较最终送达正文与指纹 |
| 4 | 有数据后决定是否优化历史读取与后台压缩 | 按会话长度分组，对比冷启动、热续接、真实回退和多会话并发。保留历史回查原件，检查缓存和摘要重复付费 |

**建议上线指标，待真实任务验收**

- 质量优先。固定回归样本中有效硬约束完整送达或明确标为缺失的比例须为 100%，可容纳场景要求原文完整。错接已撤回任务、未授权重放、重复写入、跨会话回查均为 0。首个可执行步骤由任务脚本或盲审判断是否正确。
- 效率按路径分组。成功纯续接的备用正文构建次数目标为 0，实际回退每次最多 1 次。500 轮同口径准备耗时 P95 目标下降至少 30%。单列提交到首个有效文本或工具动作、恢复到正确下一步的耗时、回退 P95 与任务总时长，避免把成本转移到失败路径。
- 成本以每个正确完成任务为分母，统计供应商实际输入、缓存读写、输出、摘要及回查次数。无供应商报告时标记缺失，估算单列。分引擎、模型、窗口、冷暖缓存和任务长度做配对。建议每个主要分层至少 100 对样本，报告样本数、P50、P95、失败及取消分布。记录计数和原因码，诊断日志不存用户正文、命令输出或密钥。
- 独立控制历史保留策略和延迟交接，先离线回放，再小范围启用。若出现错误继承、越权、重复执行，立即关闭对应策略并保留首次失败。若回退 P95、任务总成本或正确完成率恶化，暂停扩大范围并复核。

**仓库验证边界**　开发分支的代码变更按 [ci-plan.mjs](../scripts/ci-plan.mjs) 进入全量、平台专项和稳定性验证。首次全量发现 3 项基线问题，在独立的 main 工作树上复现后，修正了原生协同引导、冻结并发配置传递与外部主引擎角色说明。修复后本机全量通过 2,869 项，跳过 Windows 专项 8 项及真实 OMP 集成 4 项。类型检查、lint、工作流安全及表达式检查通过。actionlint 仍报告未修改工作流中的 5 项 ShellCheck 告警。正式验收需取得对应提交的 Windows 和 macOS CI 记录，本机结果仅供诊断。

**本地稳定性**　macOS ARM64 上运行 `scripts/run-stability.mjs`，打包取消清理、ACP、Pi、数据库写入、工作流队列、上下文投递和流水线恢复各连续通过 10 轮，共 70/70。

**P1、P2 修复后验证**　全量 `npm test` 后端 2,165 通过、12 项环境条件跳过、0 失败；渲染端 707 通过。`npm run typecheck`、全仓库 `npm run lint`、`git diff --check` 均通过。新增真实 AgentLoop 回归覆盖 4K/8K 多步历史查询后目标与末尾待办保留、首轮完整容纳后二次裁剪的精确序号回查、大 Skill 正文与参考文件折叠后按 `load_skill` 续读参数实际发起续读。以上为本地验证，正式合入仍需对应提交的双平台 CI 证据。

**界面范围**　当前分支在对话裁剪提示中展示实际统计。第 3 节的逐条来源展开、变更核验与下一步提示仍是交互设计，尚未实现完整流程。

## 附录　复现方法

在上述 SHA 且依赖齐备的仓库根目录，将下方 JavaScript 代码块交给 Node 24.14.0 执行。可用以下命令从本文提取。脚本仅使用合成数据和模拟模型，B 的加载钩子只改内存中的实验模块，结束后清理临时库。耗时会随机器和负载波动。

```sh
awk '/^```js$/ {p=1;next} p && /^```$/ {exit} p' docs/AGENT-TASK-CONTINUITY-V3-REVIEW.md | node --input-type=module
```

<details>
<summary>展开完整实验脚本及输出说明</summary>

前三行输出轮数、备用正文字节和两组 [P50, P95]。A/B 中 goal、edit、next、current、ok、marker 分别计数原目标、纠正、下一步、当前输入、完成事件、回查提示。part 每行依次为填充长度、原估算、A 和 B 的结果，null 表示没找到合格档位。pages 校验逐字拼接。summary 展示格式变化。hits 比较按查询自身和原事件定位的命中数。

```js
import {estimateRequestFootprint,resolveSingleRequestBudget} from './src/runtime/request-footprint.ts'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test'
import { AgentLoop } from './src/runtime/agent-loop.ts'
import { Store } from './src/storage/db.ts'
import { Snapshots } from './src/storage/snapshots.ts'
import { HandoffBuilder } from './src/runtime/harnesses/handoff.ts'
import { projectToolResultForBudget as project } from './src/runtime/tool-result-projection.ts'
import { readSessionHistory as lookup } from './src/runtime/session-history.ts'
import { supplementSummaryText } from './src/runtime/history-messages.ts'
const home = mkdtempSync(join(tmpdir(), 'dialogue-review-'))
const db = new Store(home)
const session = () => db.createSession({workspaceId:'personal', title:'bench'})
try {
  const builder = new HandoffBuilder()
  for (const n of [10, 100, 500]) {
    const s = session()
    db.transaction(() => {
      for (let i=0; i<n; i++) {
        const t = {turnId:'t'+i}, c = {...t, callId:'c'+i, toolName:'run_shell'}
        db.append(s.id,'user','user_message',{...t,content:'继续第'+i+'项。只改文档。'})
        db.append(s.id,'tool','tool_call',{...c,args:{command:'npm test'}})
        db.append(s.id,'tool','tool_result',{...c,ok:true,output:{exitCode:0,stdout:'x'.repeat(4096)}})
        db.append(s.id,'assistant','assistant_message',{...t,content:'已核对。'+'文'.repeat(180)})
      }
    })
    const binding = {externalSessionId:'e',lastSyncedSeq:db.latestEventSeq(s.id)}
    const run = (lazy, fail) => {
      const h = db.conversationEvents(s.id,0,{includeFailureDiagnostics:false})
      assert.equal(builder.mode(s,binding,h),'resume')
      const tasks = db.agentTasks(s.id)
      const fallback = () => builder.build(s,undefined,h,undefined,40000,true,[],tasks).prefix
      const p = !lazy || fail ? fallback() : undefined
      return fail ? p : undefined
    }
    const p = run(false,true)
    assert.ok(p && p === run(true,true))
    const a = [[],[]]
    for (let i=-6; i<50; i++) for (const j of i%2 ? [0,1] : [1,0]) {
      const start = performance.now()
      run(j,false)
      if (i>=0) a[j].push(performance.now()-start)
    }
    console.log(n,Buffer.byteLength(p),a.map(arr=>{
      arr.sort((x,y)=>x-y)
      return [arr[24],arr[47]].map(v=>+v.toFixed(3))
    }))
  }
  // 仅处理本组单任务样本的三条历史。保留两条用户消息，再填末条回复。
  const hook = registerHooks({load(url,ctx,next){
    if (!url.endsWith('/agent-loop.ts?review')) return next(url,ctx)
    const src = readFileSync(new URL(url),'utf8')
    return {shortCircuit:true,format:'module-typescript',source:src.replace(
      'history = fitHistoryToBudget(fullHistory, historyBudget);',
      'history = trial(fullHistory, historyBudget);')+'\n'+trial.toString()}
  }})
  function trial(h,b) {
    const [first,edit,last] = h
    const tag = '…[省略部分回复，read_session_history 回查 #'+last.seq+']…'
    const room = b-estimateTokens(first.content)-estimateTokens(edit.content)-estimateTokens(tag)-4
    if (room < 32 || estimateTokens(last.content)<=room) return fitHistoryToBudget(h,b)
    const k = Math.floor(room/2)
    return [first,edit,{...last,content:last.content.slice(0,k)+tag+last.content.slice(-k)}]
  }
  const {AgentLoop: B} = await import('./src/runtime/agent-loop.ts?review')
  hook.deregister()
  for (const Loop of [AgentLoop,B]) {
    const usage = []
    const scores = {goal:0,edit:0,next:0,current:0,ok:0,marker:0}
    for (const size of [4096,8192,16384]) for (const n of [20000,40000]) {
      const s = session(), turnId='past', goal='修复导出逻辑。', edit='更正，仅改 CSV，禁止修改 PDF。'
      const tail='下一步核对空列。'
      db.append(s.id,'user','user_message',{turnId,content:goal})
      db.append(s.id,'user','turn_instruction',{turnId,content:edit})
      db.append(s.id,'assistant','assistant_message',{turnId,content:'核对中。'+'文'.repeat(n)+tail})
      const model = new MockLanguageModelV3({doStream:async()=>({stream:simulateReadableStream({chunks:[
        {type:'text-start',id:'a'},{type:'text-delta',id:'a',delta:'好'},{type:'text-end',id:'a'},
        {type:'finish',finishReason:{unified:'stop'},usage:{inputTokens:{total:10},outputTokens:{total:5}}}
      ]})})})
      const selection = {id:model.modelId,provider:{id:'m',name:'m',apiType:'openai-compatible',models:[model.modelId]}}
      const agent = new Loop(db,new Snapshots(db,home),{select:()=>selection,connect:()=>model,
        contextWindow:()=>size,utility:()=>selection,maxOutputTokens:()=>2048},()=>{})
      try {
        agent.start(s.id,{content:'继续核验'})
        await agent.waitForTurn(s.id)
        const out = model.doStreamCalls[0].prompt.filter(m=>m.role!=='system')
        const prompt = JSON.stringify(out)
        usage.push(estimateRequestFootprint({messages:out,systemTokens:0,toolTokens:0}).inputTokens)
        const marks = {goal,edit,next:tail,current:'继续核验',marker:'read_session_history'}
        for(const [k,v] of Object.entries(marks)) scores[k] += Number(prompt.includes(v))
        scores.ok += Number(db.events(s.id).at(-1)?.type==='turn_completed')
      } finally {await agent.close()}
    }
    console.log(Loop===B?'B':'A',scores,usage)
  }
  // 窗口边界样本。固定其他输入为 3906，单个工具 part 可用 190。

  const spec = {contextWindow:4096,budgetMode:'input'}
  const results = []
  for (const len of [450,600,700,780,850,900,1024,1200]) {
    const output = {type:'json',value:{ok:false,summary:'验证失败',output:{exitCode:7,stderr:'FAIL '+'x'.repeat(len)}}}
    const ids = {toolCallId:'test-call',toolName:'run_shell'}
    const cost = out => estimateRequestFootprint({...spec,systemTokens:3906,toolTokens:0,
      messages:[{role:'tool',content:[{type:'tool-result',...ids,output:out}]}]}).inputTokens
    const measure = early => {
      if (resolveSingleRequestBudget(spec,cost(output)).ok) return 'raw'
      for (const maxEvidenceChars of [1200,600,240,0]) {
        const v = project({...ids,output,historyLookup:true,maxEvidenceChars})
        if (!v || v.length+48>=JSON.stringify(output).length) {
          if (early) break
          continue
        }
        const c = cost({type:'text',value:v})
        if (c<cost(output) && resolveSingleRequestBudget(spec,c).ok) {
          assert.ok(v.includes('exitCode=7') && v.includes('FAIL') && v.includes('test-call'))
          return [maxEvidenceChars,c-3906]
        }
      }
      return null
    }
    results.push([len,cost(output)-3906,measure(true),measure(false)])
  }
  console.log('part',results)
  const s = session()
  db.append(s.id,'tool','tool_result',{turnId:'t',callId:'run',toolName:'run_shell',ok:true,output:'文'.repeat(9300)})
  const req = {toolCallId:'run',includeToolOutput:true}
  let page = lookup(db,s.id,req).entries[0]
  try {lookup(db,s.id,{...req,textOffset:page.nextTextOffset}); assert.fail()}
  catch(e){assert.equal(e.code,40001)}
  let text = page.text, pages=1
  while (page.nextTextOffset!==null) {
    page = lookup(db,s.id,{eventId:page.eventId,fromSeq:page.seq,toSeq:page.seq,
      includeToolOutput:true,textOffset:page.nextTextOffset}).entries[0]
    text+=page.text
    pages++
  }
  assert.equal(text,'ok=true\n'+'文'.repeat(9300))
  console.log('pages',pages,text.length)
  const v = '验收：\n  - PDF  按原样输出\n  - CSV  单独验证'
  const x = supplementSummaryText('待验收',[{role:'user',instruction:true,seq:2,content:v}])
  console.log('summary',x,x.includes(v))
  // 真实执行历史工具，检验其返回值被二次折叠后的引用。
  const z = session()
  for(let i=0;i<10;i++) db.append(z.id,'assistant','assistant_message',
    {turnId:'prior',content:'记录'+i+'文'.repeat(1900)})
  const refs = lookup(db,z.id,{limit:10}).entries.map(e=>({eventId:e.eventId,fromSeq:e.seq,toSeq:e.seq}))
  let calls = 0
  const mock = new MockLanguageModelV3({doStream:async()=>{
    const first = calls++ === 0
    const chunks = first ? [{type:'tool-call',toolName:'read_session_history',toolCallId:'my-lookup',
      input:JSON.stringify({limit:10})}] : [{type:'text-start',id:'b'},{type:'text-delta',id:'b',delta:'好'},
      {type:'text-end',id:'b'}]
    chunks.push({type:'finish',finishReason:{unified:first?'tool-calls':'stop'},
      usage:{inputTokens:{total:10},outputTokens:{total:5}}})
    return {stream:simulateReadableStream({chunks})}
  }})
  const sel = {id:mock.modelId,provider:{id:'m',name:'m',apiType:'openai-compatible',models:[mock.modelId]}}
  const a = new AgentLoop(db,new Snapshots(db,home),{select:()=>sel,connect:()=>mock,
    contextWindow:()=>8192,utility:()=>sel,maxOutputTokens:()=>2048},()=>{})
  try{
    await a.start(z.id,{content:'回查前面的十条记录'})
    await a.waitForTurn(z.id)
    const value=mock.doStreamCalls[1]?.prompt.find(x=>x.role==='tool')?.content[0].output.value
    console.log('ref',calls,typeof value,String(value).slice(-215))
    assert.ok(value.includes('read_session_history({"toolCallId":"my-lookup","includeToolOutput":true})'))
    console.log('hits',lookup(db,z.id,{toolCallId:'my-lookup',includeToolOutput:true}).entries.length,
      refs.filter((r,i)=>lookup(db,z.id,r).entries[0]?.text==='记录'+i+'文'.repeat(1900)).length)
  } finally {await a.close()}
} finally {db.close(); rmSync(home,{recursive:true,force:true})}
```

</details>
