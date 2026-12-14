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
if /i "%~1"=="--check-update" goto :update
if /i "%~1"=="--download-update" goto :download
set "task="
for %%A in (--diagnose --read-only --list-backups --backup --export-diagnostics --restore-latest --restore-previous --rollback-interrupted) do if /i "%~1"=="%%A" set "task=%%A"
if defined task goto :maintenance
if not "%~1"=="" goto :usage
echo Checking application files...
start "" /b /wait ".\runtime\electron.exe" ".\scripts\desktop-session.cjs"
if not "%errorlevel%"=="0" goto :failed
exit /b 0

:check
start "" /b /wait ".\runtime\electron.exe" ".\scripts\test-workbench.cjs" --with-profile
exit /b %errorlevel%

:update
start "" /b /wait ".\runtime\electron.exe" ".\scripts\release-update.cjs" --check-update
exit /b %errorlevel%

:download
start "" /b /wait ".\runtime\electron.exe" ".\scripts\release-update.cjs" --download-update
exit /b %errorlevel%

:maintenance
set "confirmed="
if /i "%~2"=="--confirm" set "confirmed=--confirm"
start "" /b /wait ".\runtime\electron.exe" ".\scripts\desktop-session.cjs" %task% %confirmed%
exit /b %errorlevel%

:usage
echo Start.cmd [--check-update / --download-update]
echo Start.cmd [--self-test / --diagnose / --read-only / --list-backups / --backup / --export-diagnostics]
echo Start.cmd [--restore-latest / --restore-previous / --rollback-interrupted] --confirm
exit /b 2

:failed
echo Unable to start Gemini Desktop Agent. Extract the entire ZIP to a new folder, then open Start.cmd.
if /i not "%~1"=="--self-test" pause
exit /b 1
