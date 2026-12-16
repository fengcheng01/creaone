; 应用内更新以 /S --updated 静默运行。electron-builder 的默认 --force-run
; 依赖开始菜单快捷方式和安装器收尾流程，部分 Windows 安装环境不会重新拉起应用。
; 更新完成文件写入后直接启动安装目录中的新版本，首次安装仍由完成页决定是否运行。
!include "LogicLib.nsh"

!macro customInstall
  ${if} ${isUpdated}
    HideWindow
    ${StdUtils.ExecShellAsUser} $0 "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "open" "--updated"
  ${endif}
!macroend
