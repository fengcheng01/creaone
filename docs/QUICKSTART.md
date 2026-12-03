# CreaOne 同事快速上手

## 下载与安装

从团队指定的 GitHub Releases 或内网镜像下载对应平台的安装包。首次打开前，请确认发布来源，并核对发布页 `latest.json` 中的 SHA-256 值。公司设备如果由 IT 管理，请按公司的软件安装流程操作。[CreaOne Releases](https://github.com/fengcheng01/creaone/releases)

### Windows（x64）

下载 `CreaOne-<版本>-win-x64.exe`，运行安装器并选择安装位置。如果 Windows Defender SmartScreen 显示「Windows 已保护你的电脑」，在确认文件来源后执行两步：[Microsoft SmartScreen 说明](https://learn.microsoft.com/windows/apps/package-and-deploy/smartscreen-reputation)

1. 选择「更多信息」，查看安装器名称。
2. 选择「仍要运行」，按向导完成安装。

### macOS（Apple 芯片和 Intel）

Apple 芯片 Mac 下载 `CreaOne-<版本>-mac-arm64.dmg`，Intel 芯片 Mac 下载 `CreaOne-<版本>-mac-x64.dmg`。打开映像后将 CreaOne 拖入「应用程序」。如果首次启动被 Gatekeeper 拦截，在确认来源后按以下步骤操作。[Apple Gatekeeper 说明](https://support.apple.com/en-us/102445)

1. 尝试打开 CreaOne，关闭拦截提示后进入「系统设置 → 隐私与安全性」。
2. 在「安全性」中找到 CreaOne，选择「仍要打开」，并按提示确认。

## 开始工作

1. 打开「设置 → 模型与安全」，配置团队提供的模型服务地址、凭据和默认模型。若团队使用本机 Magpie，可在设置页同步模型。
2. 选择个人工作区，或添加一个项目目录，创建会话后描述任务和期望结果。Agent 请求修改或执行操作时，核对审批内容再决定是否允许。
3. 在「设置 → 插件与技能」启用需要的插件。使用工作浏览器时，在右侧「工作浏览器」选择持久化工作区或隔离临时区，输入 HTTP 或 HTTPS 地址并打开。如需登录或验证，使用弹出的工作浏览器手动完成，然后在工作台点击「交还给 Agent」。

持久化工作区会在设备上保留站点会话。共享设备用完后，可在工作浏览器面板中清除工作区登录态。这会关闭当前的持久化网页并清除该工作区全部站点数据。隔离临时区按会话分开，关闭临时窗口或删除会话时清理。

## 检查更新

在「设置 → 版本与更新」查看当前版本并点「立即检查更新」。默认使用 GitHub Releases 的 `latest.json`，团队有内网镜像时可修改更新清单地址，也可关闭启动时自动检查。新版本提示会打开相应平台的下载链接，请下载安装后手动更新。
