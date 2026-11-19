@echo off
title errorrTube - Local Video Streaming Server
cd /d "%~dp0"

echo ==============================================================
echo                 errorrTube Streaming Server
echo   Permanent Website: https://errorrtube.in
echo   Stream anywhere on mobile or PC - no LAN or pairing needed!
echo ==============================================================
echo.

REM If an earlier launcher already started the app, bring it up instead of exiting silently.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start_check.ps1" -Action health
if not errorlevel 1 (
    echo Opening the already-running errorrTube app...
    start "" "http://localhost:5000"
    echo.
    echo The server is already running in another window or background process.
    pause
    exit /b 0
)

REM 1. Safe port check: verify errorrTube ownership before terminating; prevent killing external services
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start_check.ps1" -Action port
if errorlevel 2 (
    echo.
    echo Port conflict detected. Refusing to overwrite non-errorrTube process.
    pause
    exit /b 1
)

REM 2. Client build check: Rebuild client only when source files or configs are newer than dist
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start_check.ps1" -Action build
if errorlevel 1 (
    echo Source changes detected. Building web client UI...
    call npm --prefix client run build
    if errorlevel 1 (
        echo Client build failed; refusing to start with an invalid or stale bundle.
        pause
        exit /b 1
    )
) else (
    echo Web client is up to date. Skipping client build.
)

echo.
echo Starting streaming server on port 5000...
echo.
call npm --prefix server start

if errorlevel 1 (
    echo.
    echo Server stopped with error.
    pause
)
