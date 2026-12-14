@echo off
setlocal
cd /d "%~dp0app" || goto :failed
set "NODE_PATH="
set "NODE_OPTIONS="
set "ELECTRON_RUN_AS_NODE=1"
set "ELECTRON_RENDERER_URL="
set "GDA_MOCK_TRANSPORT="
set "GDA_SMOKE_TEST="
set "GDA_USER_DATA_DIR="
set "GDA_DEFAULT_WORKSPACE="
if not exist "runtime\electron.exe" goto :failed
if /i "%~1"=="--self-test" goto :check
echo Checking application files...
start "" /b /wait ".\runtime\electron.exe" ".\scripts\desktop-session.cjs"
if not "%errorlevel%"=="0" goto :failed
exit /b 0

:check
start "" /b /wait ".\runtime\electron.exe" ".\scripts\test-workbench.cjs"
exit /b %errorlevel%

:failed
echo Unable to start Gemini Desktop Agent. Extract the entire ZIP to a new folder, then open Start.cmd.
if /i not "%~1"=="--self-test" pause
exit /b 1
