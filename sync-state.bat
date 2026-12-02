@echo off
chcp 936 >nul
title GitHub 备份 - 状态同步
setlocal

set "TOOL_DIR=%~dp0_tool"
if not exist "%TOOL_DIR%" (
  echo 未找到 _tool 目录，请把本脚本放在 GithubBackup 根目录下。
  pause
  exit /b 1
)
cd /d "%TOOL_DIR%"

where bun >nul 2>nul
if errorlevel 1 (
  if exist "%USERPROFILE%\.bun\bin\bun.exe" (
    set "PATH=%USERPROFILE%\.bun\bin;%PATH%"
  ) else (
    echo 未找到 bun，请先从 https://bun.sh 安装。
    pause
    exit /b 1
  )
)

chcp 65001 >nul
bun run src/index.ts sync-state %*
echo.
pause
