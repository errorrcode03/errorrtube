param(
    [string]$Action = "all"
)

# Report whether the local errorrTube server is already healthy. The launcher
# uses this before the port-recovery check so a duplicate start opens the app
# instead of exiting with no visible result.
if ($Action -eq "health") {
    try {
        $resp = Invoke-RestMethod -Uri 'http://127.0.0.1:5000/api/health' -TimeoutSec 2 -ErrorAction Stop
        if ($resp.app -eq 'errorrTube' -or $resp.remoteAuthorization -eq 'cookie-v1') {
            Write-Host "errorrTube is already running and healthy."
            exit 0
        }
    } catch {}

    exit 1
}

# 1. Port 5000 check: only terminate if errorrTube or node server; reject foreign processes
if ($Action -eq "port" -or $Action -eq "all") {
    $conn = Get-NetTCPConnection -LocalPort 5000 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($conn -and $conn.OwningProcess -gt 0) {
        $pidToKill = $conn.OwningProcess
        $isErrorrTube = $false

        # Check if port 5000 responds to /api/health as errorrTube
        try {
            $resp = Invoke-RestMethod -Uri 'http://127.0.0.1:5000/api/health' -TimeoutSec 2 -ErrorAction Stop
            if ($resp.app -eq 'errorrTube' -or $resp.remoteAuthorization -eq 'cookie-v1') {
                $isErrorrTube = $true
            }
        } catch {}

        # Fallback process inspection if HTTP did not respond
        if (-not $isErrorrTube) {
            $proc = Get-Process -Id $pidToKill -ErrorAction SilentlyContinue
            if ($proc -and ($proc.ProcessName -eq 'node' -or $proc.Path -like '*node*')) {
                $isErrorrTube = $true
            }
        }

        if ($isErrorrTube) {
            Write-Host "Freeing port 5000 held by previous errorrTube server (PID $pidToKill)..." -ForegroundColor Yellow
            Stop-Process -Id $pidToKill -Force -ErrorAction SilentlyContinue
            Start-Sleep -Seconds 1

            # Clean up stale locks when freeing the port
            $lockFiles = @(
                (Join-Path $PSScriptRoot "..\server\data\server.lock"),
                (Join-Path $PSScriptRoot "..\server\data\telegram_poller.lock"),
                (Join-Path $PSScriptRoot "..\server\data\cloudflare_tunnel.lock"),
                (Join-Path $PSScriptRoot "..\server\server.lock"),
                (Join-Path $PSScriptRoot "..\server\telegram_poller.lock"),
                (Join-Path $PSScriptRoot "..\server\cloudflare_tunnel.lock")
            )
            foreach ($lf in $lockFiles) {
                if (Test-Path $lf) {
                    Remove-Item $lf -Force -ErrorAction SilentlyContinue
                }
            }
        } else {
            $proc = Get-Process -Id $pidToKill -ErrorAction SilentlyContinue
            Write-Host "PORT CONFLICT: Port 5000 is occupied by an external application '$($proc.ProcessName)' (PID $pidToKill)." -ForegroundColor Red
            Write-Host "Please close that application or change the port before running errorrTube." -ForegroundColor Red
            exit 2
        }
    }
}

# 2. Client build freshness check: compare dist timestamp against src and configs
if ($Action -eq "build" -or $Action -eq "all") {
    $distPath = Join-Path $PSScriptRoot "..\client\dist\index.html"
    if (-not (Test-Path $distPath)) {
        exit 1 # Dist does not exist, rebuild needed
    }

    $distMtime = (Get-Item $distPath).LastWriteTime
    $srcDir = Join-Path $PSScriptRoot "..\client\src"
    $clientDir = Join-Path $PSScriptRoot "..\client"

    $sources = @(Get-ChildItem -Path $srcDir -Recurse -File)
    $configs = @(Get-ChildItem -Path $clientDir -File | Where-Object { $_.Name -in @('index.html', 'package.json', 'vite.config.js') })

    foreach ($file in ($sources + $configs)) {
        if ($file.LastWriteTime -gt $distMtime) {
            exit 1 # Source is newer than dist, rebuild needed
        }
    }

    exit 0 # Dist is up to date
}
