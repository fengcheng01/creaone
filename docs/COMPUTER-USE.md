# 电脑操作（Computer Use）

内置的桌面操作能力：在普通 Agent 对话里按需提供 `desktop_*` 工具，由内置 Agent 与全部外部 Agent 共用同一个 `DesktopControlManager`。语义优先（结构化读取、状态断言、受控微批），默认关闭，未启用时不启动 helper、不采集画面、不增加模型请求。

## 结构

| 层 | 位置 | 职责 |
| --- | --- | --- |
| 纯契约 | `common/computer-use.ts` | 协议版本、限制、角色、能力、错误码与固定文案 |
| 共享契约 | `src/shared/contract.ts` | `desktop_*` 入参 schema、`DesktopHostBridge`、设置视图与流事件 |
| 集成层 | `src/integrations/computer-use/` | Manager（授权、租约、回执、停机屏障）、观察、直读、帧句柄、视觉定位、原生驱动、helper 清单核验 |
| 工具层 | `src/tools/desktop-tools.ts` | 内置 Agent 与外部 Agent 共用的工具定义 |
| 入口 | `src/runtime/agent-loop.ts`、`src/runtime/session-host-tools.ts`、`src/runtime/orchestrator-mcp.ts` | 内置 Agent 注册；外部 Master 经编排 MCP 调用同一 Manager |
| 路由 | `src/runtime/routes/computer-use-routes.ts` | 设置、停止、清除授权、自检、人工接管交还、会话状态 |
| 宿主桥 | `electron/desktop-host.ts` | 核验清单后按需启动 helper；核验失败不影响应用启动 |
| 原生 helper | `native/desktop-helper/` | macOS（Swift / AX）、Windows（Rust / UI Automation），stdio 按行 JSON-RPC |

线协议版本 `COMPUTER_USE_PROTOCOL_VERSION = 1`，helper 版本 `COMPUTER_USE_HELPER_VERSION = 0.1.0`，二者都写入安装包内的 `manifest.json`，宿主启动 helper 前核验版本、协议、平台、架构与可执行文件的 SHA256。

## 安全边界

- 首次绑定、扩大范围与有后果的动作都走 `PermissionGate` 强确认（`requireApproval`、`guardrail: force_confirm`、`allowSession: false`），完整访问模式不放行桌面授权；授权只对当前这一轮对话有效。
- 桌面在同一时刻只有一个租约；停机必须得到 helper 的 `session/stop` 确认（`released: true, inFlight: 0`），否则进入隔离，直到用户确认。
- 回执 `unknown` 的动作不会自动重放：必须重新观察并显式 `retry: true`，仍无法确认时请求人工接管。
- 语义模式零采集：只有显式的 `desktop_screenshot` 才捕获已授权的目标窗口或其局部；画面只进入紧随其后的那次模型请求，不写入工具事件或会话历史。
- helper 拿到的是最小环境变量，不含任何模型凭据或运行时令牌；方法白名单之外的一律拒绝；密码框的值在源头不回传。
- 只支持后台语义操作（`background`）：两个平台的 helper 都不注入键鼠，`drive` 模式如实上报为不支持。

## 配置与阶段

设置项保存在 `computer_use_config_v1`（默认全部关闭）：`enabled`、`stage`（`m1` / `m2` / `m3`）、`visionModel`、`sessionImageProjection`、`externalImageProjection`、`visionServiceAllowed`。`m1` 开放语义观察、直读、断言、单步动作与人工接管；`m2` 开放差量观察与低风险微批；`m3` 开放按需截图与视觉定位，后两者还需要单独授权图像去向。

## 验证

```bash
node --test test/computer-use-*.test.mjs        # 单元、驱动、Manager、宿主桥、运行时闭环与打包
npm run build:main                                # 一并构建当前平台的 helper 与清单
npm run verify:computer-use-assets                # 核验构建产物内的 helper（真实进程握手）
npm run verify:computer-use-mac                   # macOS 实机语义闭环（需辅助功能与屏幕录制权限）
```

CI 映射见 `scripts/ci-plan.mjs`：电脑操作各层源码变更会运行专项测试，并按保守口径触发现有全部稳定性目标。

### 当前验证状态（2026-12-26）

| 项目 | 状态 |
| --- | --- |
| 契约、观察、直读、驱动、Manager、宿主桥、运行时闭环（内置 Agent 与外部 Agent）的离线测试 | 通过（模拟桌面与真实子进程协议） |
| macOS helper | 编译通过（arm64，目标 macOS 15.0）；真实进程的握手、权限、白名单与停止释放通过 |
| macOS 实机语义闭环 | **未验证**：执行验收的自动化进程环境拿到的辅助功能树是降级的（窗口被替换为应用元素），脚本以退出码 3 如实结束 |
| Windows helper | `cargo check --target x86_64-pc-windows-msvc` 通过；**未链接、未运行**，真实 Windows 桌面未验证 |
| 打包后的权限归属（签名后的 CreaOne.app）与安装包内 helper | 未验证 |
| 真实 Agent 兼容矩阵（Codex、Claude Code、Pi、OpenCode、OMP、DSH、MiMo）与图像投影 | 未验证 |

### 待决事项

- 是否新增 `desktop-helper` 稳定性目标（会改变发版稳定性目标的组成，需同步治理测试与本文档之外的发版文档）。
- 是否在发版链启用 `CREAONE_REQUIRE_DESKTOP_HELPER=1`，把 helper 构建列为强制门禁。
- Windows 窗口捕获与真实键鼠（`drive`）尚未实现，对应能力在握手上如实上报为不支持。

## 上游引用

实现时参考了上游项目 Freefall（MIT License, Copyright (c) 2026 Freefall contributors，提交 `a85dec96ac00fbbd59b36a1f308a3b57c9a1c16a`）的边界划分，未复制其源代码；引用同时记录在 helper 清单的 `upstream` 字段。
