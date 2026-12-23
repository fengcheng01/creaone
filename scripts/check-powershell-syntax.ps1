param(
    [Parameter(Mandatory = $true)]
    [string]$Manifest
)

$ErrorActionPreference = 'Stop'
$items = Get-Content -LiteralPath $Manifest -Raw -Encoding UTF8 | ConvertFrom-Json
$failed = $false

foreach ($item in $items) {
    $tokens = $null
    $errors = $null
    [System.Management.Automation.Language.Parser]::ParseInput(
        [string]$item.content,
        [ref]$tokens,
        [ref]$errors
    ) | Out-Null

    foreach ($parseError in @($errors)) {
        $failed = $true
        Write-Host ("PowerShell 5.1 parse error: {0}:{1}: {2}" -f $item.source, $parseError.Extent.StartLineNumber, $parseError.Message)
    }
}

if ($failed) {
    throw 'PowerShell 5.1 syntax validation failed'
}
