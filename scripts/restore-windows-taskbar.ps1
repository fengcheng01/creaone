param(
  [Parameter(Mandatory = $true)]
  [int]$ProcessId
)

$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;

public static class CreaOneWindowRestore {
  [DllImport("user32.dll")]
  public static extern bool IsIconic(IntPtr window);

  [DllImport("user32.dll")]
  public static extern bool ShowWindowAsync(IntPtr window, int command);
}
'@

$deadline = [DateTime]::UtcNow.AddSeconds(10)
$handle = [IntPtr]::Zero
while ([DateTime]::UtcNow -lt $deadline) {
  $process = Get-Process -Id $ProcessId -ErrorAction Stop
  $process.Refresh()
  $handle = $process.MainWindowHandle
  if ($handle -ne [IntPtr]::Zero) { break }
  Start-Sleep -Milliseconds 100
}
if ($handle -eq [IntPtr]::Zero) {
  throw "未找到进程 $ProcessId 的主窗口"
}
if (-not [CreaOneWindowRestore]::IsIconic($handle)) {
  throw "窗口句柄 $handle 尚未进入系统最小化状态"
}
if (-not [CreaOneWindowRestore]::ShowWindowAsync($handle, 9)) {
  throw "调用系统恢复窗口失败：$handle"
}
