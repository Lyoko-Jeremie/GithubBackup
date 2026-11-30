@echo off
chcp 936 >nul
title GitHub 备份 - 解冻项目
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

if not "%~1"=="" (
  chcp 65001 >nul
  bun run src/index.ts unfreeze %*
  echo.
  pause
  exit /b 0
)

echo 解冻后，下次 sync 会重新追踪该仓库的更新。
echo.
set "TARGETS="
set /p "TARGETS=输入 owner/repo（多个用英文逗号分隔）："
if "%TARGETS%"=="" (
  echo 未输入，已取消。
  pause
  exit /b 1
)

chcp 65001 >nul
bun run src/index.ts unfreeze --only "%TARGETS%"
echo.
pause
