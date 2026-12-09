param(
    [Parameter(Mandatory = $true)]
    [int]$ParentPid
)

# Process-scoped Windows power request. This does not change the power plan,
# timeout settings, registry, or lock-screen policy. The request is tied to
# this helper process/thread and is released when the helper exits.
$ErrorActionPreference = 'Stop'

$signature = @'
using System;
using System.Runtime.InteropServices;

public static class ErrorrTubePower {
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint SetThreadExecutionState(uint esFlags);

    public const uint ES_CONTINUOUS = 0x80000000;
    public const uint ES_SYSTEM_REQUIRED = 0x00000001;
    public const uint ES_DISPLAY_REQUIRED = 0x00000002;
}
'@

try {
    Add-Type -TypeDefinition $signature -ErrorAction Stop
} catch {
    exit 1
}

$flags = [ErrorrTubePower]::ES_CONTINUOUS -bor [ErrorrTubePower]::ES_SYSTEM_REQUIRED -bor [ErrorrTubePower]::ES_DISPLAY_REQUIRED
$previousState = [ErrorrTubePower]::SetThreadExecutionState($flags)
if ($previousState -eq 0) {
    $win32Error = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    [Console]::Error.WriteLine("SetThreadExecutionState failed with Windows error $win32Error.")
    exit 1
}

[Console]::Out.WriteLine('ERRORRTUBE_KEEP_AWAKE_ACTIVE')

try {
    while ($true) {
        $parent = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue
        if (-not $parent) { break }
        Start-Sleep -Seconds 2
    }
} finally {
    [void][ErrorrTubePower]::SetThreadExecutionState([ErrorrTubePower]::ES_CONTINUOUS)
}
