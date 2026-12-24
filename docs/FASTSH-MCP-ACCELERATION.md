# Windows fastsh MCP 可选终端加速

## 协议核对

实现于 2026-12-24 核对上游源码与发布信息：

- GitHub 最新发布：`QwinkleTee/fastsh` `v2.0.3`
- 标注对象：`10de7a8fac9cb2af805f4445e79790eec8f12851`；解引用后的提交：`ba28789c3605d7087f6aaf9346797e0a97bb319f`
- MCP 入口：`fastsh.exe mcp`；`--root` 或 `FASTSH_ROOT` 只限制可用工作目录，**不是操作系统沙箱**
- `https://fastsh.dev/mcp-server/` 是独立指南，因此协议身份和参数以该版本源码中的 MCP 定义为准

官方只暴露三个工具：

| 工具 | 关键参数 |
| --- | --- |
| `run` | `cmd`、`cwd`、`timeout_ms`、`compact`、`max_output_bytes` |
| `run_batch` | `cmds` 或 `jobs`、`cwd`、`timeout_ms`、`max_concurrency`、`max_output_bytes`、`compact`、`fail_fast`；job 支持 `id`、`cmd`、`cwd`、`timeout_ms`、`after`、`after_any`、`reserve_output_bytes` |
| `session` | `action`（`start/read/write/kill/list`）、`id`、`cmd`、`cwd`、`input`、`wait_ms`、`wait_for`、`timeout_ms`、`max_output_bytes` |

MCP 握手不提供可依赖的 fastsh 版本字段。CreaOne 不以服务名判断身份，而是要求 `run`、`run_batch`、`session` 三个工具同时存在，并且工具描述和不含未知字段的输入 schema 与官方实现匹配。
官方 v2.x 对可选参数同时接受省略与显式 `null`，调用参数解析遵循这一线协议行为。

## 实现边界

- 只复用 CreaOne MCP 管理中已经启用、连接正常的服务；不安装 fastsh、不内置二进制、不启动第二个服务。
- Windows 且配置可用时默认启用，可在 Agent 引擎设置关闭。非 Windows 不显示或注入 fastsh 能力。
- 内置 Agent 对静态确认的只读查询自动优先调用 `run`；`run_batch` 用于模型选择的独立查询集合；只有需要保持进程状态时使用 `session`。
- PowerShell 专用语法、动态展开、重定向、写入命令和未确认兼容的命令继续走原生终端。
- 仅当 fastsh 明确返回 `shell parse error`（命令尚未启动）时才安全回退一次。超时、断线或状态不明时不重放命令。
- 第三方 Agent 通过现有 CreaOne MCP Host Bridge 接收共享 fastsh 工具。共享只在已有的 MCP 注入能力、Master 权限和工作目录范围下生效，不写入第三方全局配置或私密凭据。
- 批量中的每条命令、每个 job 的 cwd 和依赖都会先解析并重新做统一风险分级；服务自身 `riskLevel` 只能作为下限，不能被 fastsh 降级。
- `run_batch` 保留官方逐项标题、逐项状态/耗时和批次汇总；失败与跳过数量同步进入工具轨迹，部分成功不会被误标为全部完成。
- Windows 路径先做词法归一化与范围检查，并在 Windows 实机上解析 cwd、Worktree 和项目根的真实路径，拒绝工作区内的 junction/symlink 外逃；同时拒绝 UNC、设备路径、盘符相对路径和无法验证的根相对路径。配置的 `--root`/`FASTSH_ROOT` 不覆盖实际工作目录时不执行。
- fastsh session 绑定到 CreaOne 会话、轮次、服务和工作目录。取消轮次、撤销 MCP 令牌、删除会话、工作区清理、断连或应用退出时清理；不属于当前轮次的 session 操作被拒绝。
- 工具轨迹记录 `fastsh`/原生终端、fastsh 报告耗时、命令数及安全回退原因，不预设加速倍数。

## 自动化与实机验证

自动化测试：

```sh
node --test test/fastsh-acceleration.test.mjs test/mcp-sharing.test.mjs
npm run typecheck
npm run lint
npm run build
```

真实 Windows fastsh 的协议、`run`/`run_batch`/`session` 和同数据 PowerShell 对比脚本：

```powershell
node scripts/verify-fastsh-windows.mjs --fastsh "C:\path\to\fastsh.exe" --iterations 3 --json .\fastsh-windows-report.json
```

脚本在临时目录生成相同搜索、JSON 和 Git 状态数据，分别记录：

- PowerShell 原生调用耗时与调用次数
- fastsh 单条 `run` 的耗时与调用次数
- fastsh `run_batch` 的总任务耗时、报告耗时和 MCP 调用次数
- `session(start)`、`session(read, wait_for="@exit")` 和清理

脚本只能在 Windows 上运行，且要求真实 `fastsh.exe`。CI 或 macOS 上模拟 MCP 的测试不等于 Windows 实机结果，也不等于 Claude Code、Codex 等真实 CLI 的端到端验收。
