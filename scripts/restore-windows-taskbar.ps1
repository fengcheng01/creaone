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
  throw "Main window not found for process $ProcessId"
}
if (-not [CreaOneWindowRestore]::IsIconic($handle)) {
  throw "Window handle $handle has not entered the minimized state"
}
if (-not [CreaOneWindowRestore]::ShowWindowAsync($handle, 9)) {
  throw "ShowWindowAsync failed to restore window handle $handle"
}
