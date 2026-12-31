@echo off
title BiliSong
cd /d "%~dp0"
set "OPEN_BROWSER=1"
set "DATA_DIR=%~dp0data"
"%~dp0node\node.exe" "%~dp0app\server.js"
echo.
pause
