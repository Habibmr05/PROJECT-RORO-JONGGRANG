@echo off
title Rewind Stories Photobooth Server
cd /d "%~dp0"

echo Membersihkan proses server lama...
taskkill /F /IM node.exe >nul 2>&1

echo Menyalakan server Rewind Stories...
start "" cmd /c "timeout /t 2 /nobreak >nul && start http://localhost:3000"
node server.js
pause