; 应用内更新以 --updated 可见运行：跳过安装选项页，直接显示安装进度页，不再后台静默安装。
; 更新沿用原有安装范围，不重复询问「为谁安装」。
; electron-builder 的默认 --force-run 依赖开始菜单快捷方式和安装器收尾流程，部分 Windows
; 安装环境不会重新拉起应用。更新完成文件写入后直接启动安装目录中的新版本并退出安装器，
; 首次安装仍由完成页决定是否运行。
!include "LogicLib.nsh"

!macro customInstallMode
  ${if} ${isUpdated}
    ${if} $hasPerMachineInstallation == "1"
      StrCpy $isForceMachineInstall "1"
    ${else}
      StrCpy $isForceCurrentInstall "1"
    ${endif}
  ${endif}
!macroend

!macro customInstall
  ${if} ${isUpdated}
    HideWindow
    ${StdUtils.ExecShellAsUser} $0 "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "open" "--updated"
    !insertmacro quitSuccess
  ${endif}
!macroend
