@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0" || exit /b 1
set "ELECTRON_RUN_AS_NODE="
set "NODE_OPTIONS="
set "ELECTRON_OVERRIDE_DIST_PATH="
node.exe -e "const [major, minor] = process.versions.node.split('.').map(Number);process.exit(major === 24 && minor >= 14 && process.arch === 'x64' ? 0 : 1)" >nul 2>&1
if errorlevel 1 goto :node
echo [1/3] Installing the locked packages with pnpm 11.21.0...
call pnpm.cmd --version 2>nul | findstr.exe /X /C:"11.21.0" >nul
if errorlevel 1 goto :fetch
call pnpm.cmd install --frozen-lockfile
if errorlevel 1 goto :failed
goto :electron

:fetch
call npm.cmd exec --yes --package=pnpm@11.21.0 -- pnpm install --frozen-lockfile
if errorlevel 1 goto :failed

:electron
echo [2/3] Preparing Electron...
node.exe ".\node_modules\electron\install.js"
if errorlevel 1 goto :failed
echo [3/3] Building and checking the desktop app...
node.exe ".\scripts\ensure-desktop.cjs"
if errorlevel 1 goto :failed
node.exe ".\scripts\ensure-desktop.cjs" --check
if errorlevel 1 goto :failed
echo Ready. Double-click start-agent.bat to open Gemini Desktop Agent.
if /i not "%~1"=="--ci" pause
exit /b 0

:node
echo Source build requires Node.js 24 x64 ^(24.14 or newer in the 24.x series^) with npm.
echo For the Windows bundle, extract the whole ZIP and launch Start.cmd instead.
goto :stop
:failed
echo Setup failed. Check the error above. No desktop process was started.
:stop
if /i not "%~1"=="--ci" pause
exit /b 1
