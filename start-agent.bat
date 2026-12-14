@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0" || exit /b 1
set "ELECTRON_RUN_AS_NODE="
set "ELECTRON_RENDERER_URL="
set "GDA_MOCK_TRANSPORT="
set "GDA_SMOKE_TEST="
set "GDA_EXE=%~dp0node_modules\electron\dist\electron.exe"
set "GDA_NODE=node.exe"
if exist "%ProgramFiles%\nodejs\node.exe" set "GDA_NODE=%ProgramFiles%\nodejs\node.exe"
if not exist ".\node_modules\electron\install.js" goto :dependencies
if not exist "%GDA_EXE%" (
  "%GDA_NODE%" ".\node_modules\electron\install.js"
  if errorlevel 1 goto :failed
)
"%GDA_NODE%" ".\scripts\ensure-desktop.cjs"
if "%errorlevel%"=="2" exit /b 0
if errorlevel 1 goto :failed
"%GDA_NODE%" ".\scripts\desktop-session.cjs"
if errorlevel 1 goto :failed
exit /b 0

:dependencies
echo [Gemini Desktop Agent] 缺少依赖。请先运行 install-agent.cmd。
goto :stop
:failed
echo [Gemini Desktop Agent] 启动失败。请检查 Node.js 和项目依赖；不会启动不完整的版本。
:stop
pause
exit /b 1
