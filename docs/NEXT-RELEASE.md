# 下一版本更新说明（未发布）

> 这是一份随 `codex/release-governance` 提交的未发布草案，不代表已有新的正式版本、标签或安装包。

## 系统要求

- Windows x64 支持范围不变。
- macOS 仅支持 15.0 及以上 Apple Silicon `arm64`，不再提供 Intel Mac 安装包。唯一 macOS 安装包声明并校验最低系统版本 15.0，原生 SQLite Reader 也只编译 ARM64。

## 更新

- 检查更新时识别当前 macOS 版本；不满足 15.0、系统版本低于要求或无法解析时显示明确提示，不提供安装入口。
- 新版客户端识别到 Intel Mac 时显示后续版本不再提供 Intel 安装包，不提供下载或安装入口。
- 新版客户端在退出旧进程前校验 DMG 的 `LSMinimumSystemVersion`，不兼容或元数据异常时拒绝替换，保留当前应用与数据。
- `latest.json` 签名算法和载荷格式保持兼容，只包含 `win32` 与 `darwin-arm64` 下载项，不写入 `darwin-x64` 或通用 `darwin`。Windows 与旧 macOS ARM64 客户端继续使用现有升级链路。
- 已经安装的旧 Intel 客户端可能仍会看到新版本号，但旧选择器找不到 `darwin-x64` 或通用 `darwin`，没有适用安装包，不能下载或进入自动安装。这些旧客户端没有新版兼容提示，当前流程无法回追修改；旧 Intel Mac 可保留原版本或迁移到 Apple Silicon。

## 发布治理

- 日常 CI 只执行与影响面匹配的检查；发版候选只在 Windows x64 与固定 `macos-15` ARM64 runner 上完成全量测试、打包、验收和哈希冻结。
- 正式发布只消费未过期、同 SHA、同一候选 run 的冻结产物，先创建并核验 Draft，再公开；标签不能绕过验收。
