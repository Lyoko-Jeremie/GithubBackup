@echo off
chcp 936 >nul
title GitHub 备份 - 控制台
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

echo 正在启动本地控制台，浏览器会自动打开。
echo 关闭本窗口（或按 Ctrl+C）即停止服务，已完成的备份不受影响。
echo.
chcp 65001 >nul
bun run src/server.ts %*
echo.
pause
