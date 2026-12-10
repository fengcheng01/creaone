# CreaOne

**CreaOne（v1.0.0）** 是一款面向 **Windows + macOS** 双端的本地优先多 Agent 桌面工作台，聚焦**编码实现、问题排查、需求评审与日常办公文档/数据处理**四大复合场景，兼顾本地安全边界与团队一键分发能力。

---

## 核心能力一览

- **三栏复合场景工作台**
  - 集成「编码 / 排查 / 评审 / 办公」四大场景，支持暖瓷浅色与深邃石墨暗色双主题。
  - 左侧支持按空间分组折叠历史会话、按时间视图切换、组内快捷新建以及基于 SQLite FTS5 的全文检索。
  - 主对话区支持 `/` 斜杠命令（选择 Skill、触发 `/compact` 手动压缩等）、输入框快捷切换模型，底部遥测栏实时展示生成速度（tok/s）、缓存命中率与上下文占用水位。
- **编码安全闭环**
  - 工作区路径边界严格校验（禁止路径穿越与链接逃逸），高风险写入与命令执行接入 L1 / L2 / L3 三级权限审批闸门。
  - 写前自动生成基于 SHA-256 的轻量化文件快照与 Unified Diff，支持单文件或整轮一键撤销与 `40901` 外部修改冲突提醒；内置跨平台 UTF-8 Shell（超时清理完整进程树）。
- **纯 Node.js 办公与需求评审引擎**
  - 内置 `exceljs`、`papaparse`、`mammoth`、`docx`、`unpdf`，零 Python 依赖即可读取 Excel / CSV / Word 与分页 PDF。
  - 右侧上下文面板支持交互式表格筛选/排序与 SVG 图表预览、分组需求评审清单勾选与追加，并可一键导出 `.xlsx` / `.docx` 报告（项目目录下同步保存二进制快照）。
- **MCP、插件热安装与团队配置包**
  - 内置 `@modelcontextprotocol/sdk` 标准客户端，支持 `stdio`（凭据参数/输出自动脱敏）、`Streamable HTTP` 与 `SSE` 传输。
  - 支持扫描本机与项目 Skill、`.zip` 插件包热安装/重载/卸载（含 Zip Slip 路径校验与单插件故障隔离），以及团队配置包（JSON / 内网订阅 URL）按 ID 增量合并，绝不覆盖本地已保存的加密 API Key。
- **多模型、Magpie 本地路由与钥匙串加密**
  - 基于 Vercel AI SDK（`ai`）接入 OpenAI / Anthropic / 兼容中转接口，支持模型发现、连通性测试与本地 Magpie 路由同步；凭据通过 Electron `safeStorage` 钥匙串加密落盘。
- **同进程只读 Subagent 与自动换窗摘要**
  - 支持主 Agent 通过 `spawn_subagent` 并行委派独立只读调研/复核任务，联动父会话中止；当上下文达到 `75%` 阈值且满足历史轮次条件时由辅助模型自动压缩换窗。
- **Electron 内置双会话工作浏览器与人工接管**
  - 基于 `session.fromPartition()` 实现「持久化工作区（`persist:creaone-work`，开启 `enableCookieEncryption` 保留登录态并支持一键清除）」与「隔离临时区（关闭即销毁，不读工作区 Cookie）」。
  - 通过 CDP 暴露受控语义动作（禁止任意脚本注入），校验一次性 `observationId`（过期返回 `stale_observation`）；遇到登录、2FA 或验证码时触发人工接管置顶窗口，完成操作后一键交还给 Agent。
- **Win / Mac 双端打包与轻量更新检查**
  - 基于 `electron-builder` 输出 Windows `.exe`（NSIS）及 Apple 芯片和 Intel 芯片各自的 macOS `.dmg`。支持启动时自动检查或手动检查 GitHub Releases / 团队内网静态 `latest.json` 清单，并在左下角提示更新。

---

## 技术栈与目录结构

- **前端渲染层**：React 19 + TypeScript + Vite（`renderer/`）
- **桌面宿主与运行时**：Electron + Node.js（ESM）+ 原生 `http` / SSE + `node:sqlite`（WAL + FTS5）+ Vercel AI SDK

```text
creaone/
├── electron/               # Electron 主进程、preload 桥接、钥匙串、双会话工作浏览器宿主与 CDP 封装
├── src/
│   ├── platform/           # 数据目录定位、路径边界校验、跨平台子进程清理
│   ├── runtime/            # 本地 HTTP/SSE Runtime、AgentLoop、权限闸门、Subagent、浏览器管理与更新检查
│   ├── shared/             # 前后端共享契约类型、Zod Schema 与结构化错误定义
│   ├── storage/            # SQLite 建表迁移（WAL/FTS5）与写入快照存储
│   └── tools/              # 文件工具、Shell 工具、纯 Node 办公读写导出、MCP 管理、插件加载与浏览器工具
├── renderer/               # 独立 Vite + React 桌面前端工程与前端单元测试（renderer/test/）
├── assets/builtin/plugins/ # 内置插件打包目录占位与出厂扩展资源
├── build/                  # 应用双端打包图标资源（icon.png / icon.ico）
├── scripts/                # 图标生成、发布清单（latest.json）、冒烟验证、实窗浏览器与打包资源校验脚本
├── test/                   # 后端单元测试与本地假模型/内存浏览器桩集成测试
├── docs/                   # 架构设计（DESIGN.md）、路线图（ROADMAP.md）与同事快速上手指南（QUICKSTART.md）
├── .github/workflows/      # GitHub Actions 双端自动构建与 Release 工作流（release.yml）
├── electron-builder.yml    # Windows NSIS / macOS DMG 打包与 Electron Fuses 配置
└── package.json            # 工程构建、测试、校验与打包脚本入口
```

---

## 本地运行与构建

运行环境要求：**Node.js `^24.14.0`**。

1. 安装根目录与前端依赖：

```bash
npm ci
npm ci --prefix renderer
```

2. 构建主进程与前端静态产物并启动桌面工作台：

```bash
npm run build
npm start
```

内置和外部 Worker 共用编排器的超时配置。启动应用前可设置 `CREAONE_WORKER_TIMEOUT_MS`（总时限，默认 45 分钟）和 `CREAONE_WORKER_IDLE_TIMEOUT_MS`（空闲时限，默认 10 分钟）。两个变量均接受以毫秒为单位的正整数。

---

## 校验与测试命令

```bash
# ESLint 静态检查
npm run lint

# 后端与前端 TypeScript 类型检查
npm run typecheck
npm --prefix renderer run typecheck

# 后端单测与前端纯函数单测
npm test
node --test "renderer/test/*.test.mjs"

# 隔离数据目录下的全链路冒烟测试
npm run verify:smoke

# Electron 实窗双会话工作浏览器、CDP 截图与人工接管验证
npm run verify:browser-host
```

推送到 `main` 或提交以 `main` 为目标的 PR 后，[CI 工作流](./.github/workflows/ci.yml)会在 Windows 和 macOS 上运行 ESLint、类型检查、前后端单测、构建和冒烟测试。Windows CI 还会运行 Electron 实窗验证。

---

## 打包与 GitHub Actions 发布

### 本地打包

```bash
# 生成应用图标并构建 unpacked 目录用于本地校验
npm run generate:icons
npm run dist:dir

# 按目标平台分别打包
npm run dist:win   # 输出 Windows NSIS 安装包：CreaOne-<version>-win-x64.exe
npm run dist:mac   # 同时构建 Apple 芯片和 Intel 芯片的两个 DMG
npm run dist:mac:arm64   # 仅构建 Apple 芯片 DMG
npm run dist:mac:x64     # 仅构建 Intel 芯片 DMG
```

Apple 芯片 Mac 下载 `CreaOne-<版本>-mac-arm64.dmg`，Intel 芯片 Mac 下载 `CreaOne-<版本>-mac-x64.dmg`。

### GitHub Actions 自动发布

仓库工作流 [`.github/workflows/release.yml`](./.github/workflows/release.yml) 支持两种触发方式：

- **手动触发（`workflow_dispatch`）**：在 `windows-latest` 与 `macos-latest` 并行运行前后端检查、打包并上传 `.exe` 与 `.dmg` 构建产物（Artifacts）。
- **标签发布（推送 `v*` 标签，例如 `v1.0.0`）** 要求标签版本与 `package.json` 的 `version` 一致。双端构建完成后，`scripts/release-manifest.mjs` 生成含下载 URL 与 SHA-256 校验值的 `latest.json`。工作流自动创建 GitHub Release 并上传 Windows EXE、两个 macOS DMG 和更新清单。

---

## 相关文档

- 同事安装与使用指引：[快速上手指南（docs/QUICKSTART.md）](./docs/QUICKSTART.md)
- 系统架构与模块说明：[架构设计（docs/DESIGN.md）](./docs/DESIGN.md)
- 分阶段里程碑规划：[开发路线图（docs/ROADMAP.md）](./docs/ROADMAP.md)
