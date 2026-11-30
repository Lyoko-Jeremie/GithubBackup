@echo off
chcp 936 >nul
title GitHub 备份 - 冻结项目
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
  bun run src/index.ts freeze %*
  echo.
  pause
  exit /b 0
)

echo 冻结后 sync 不再访问该仓库（连 GitHub API 都不调用），
echo 已下载的备份内容保留，verify 校验照常进行。
echo 只能冻结已备份完成的项；项目列表见 list.bat 或 ui.bat。
echo.
set "TARGETS="
set /p "TARGETS=输入 owner/repo（多个用英文逗号分隔）："
if "%TARGETS%"=="" (
  echo 未输入，已取消。
  pause
  exit /b 1
)
set "REASON="
set /p "REASON=备注（可留空，直接回车跳过）："

if "%REASON%"=="" (
  chcp 65001 >nul
  bun run src/index.ts freeze --only "%TARGETS%"
) else (
  chcp 65001 >nul
  bun run src/index.ts freeze --only "%TARGETS%" --reason "%REASON%"
)
echo.
pause
