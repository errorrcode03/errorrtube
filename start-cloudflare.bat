@echo off
title errorrTube - Cloudflare Remote Access ^& Telegram Delivery
cd /d "%~dp0"

echo ==============================================================
echo             errorrTube Remote Access (Cloudflare)
echo       Generating Cloudflare link and sending to Telegram...
echo ==============================================================
echo.

node server/cloudflare-tunnel.js
pause
