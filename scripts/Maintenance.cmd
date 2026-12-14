@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0" || exit /b 1
set "choose=%SystemRoot%\System32\choice.exe"
if not exist "Start.cmd" goto :missing
if not exist "app\runtime\electron.exe" goto :missing
if not exist "app\scripts\maintenance.txt" goto :missing
if not exist "app\scripts\recovery.txt" goto :missing
if not exist "%choose%" goto :missing
:menu
echo.
type "app\scripts\maintenance.txt"
"%choose%" /C 12345RCDQ /N /M "Select [1-5/R/C/D/Q]: "
if errorlevel 255 exit /b 2
if errorlevel 9 exit /b 0
if errorlevel 8 goto :download
if errorlevel 7 goto :update
if errorlevel 6 goto :recovery
if errorlevel 5 goto :list
if errorlevel 4 goto :export
if errorlevel 3 goto :backup
if errorlevel 2 goto :read
if errorlevel 1 goto :check
exit /b 2

:check
call ".\Start.cmd" --self-test
goto :result
:read
call ".\Start.cmd" --read-only
goto :result
:backup
call ".\Start.cmd" --backup
goto :result
:export
echo %%APPDATA%%\GeminiDesktopAgent\agent-data\diagnostics
call ".\Start.cmd" --export-diagnostics
goto :result
:list
call ".\Start.cmd" --list-backups
goto :result
:update
call ".\Start.cmd" --check-update
goto :result
:download
call ".\Start.cmd" --download-update
goto :result

:recovery
echo.
type "app\scripts\recovery.txt"
"%choose%" /C 123Q /N /M "Recovery [1/2/3/Q]: "
if errorlevel 255 exit /b 2
if errorlevel 4 goto :menu
if errorlevel 3 goto :undo
if errorlevel 2 goto :previous
if errorlevel 1 goto :latest
exit /b 2
:latest
set "action=--restore-latest"
goto :preview
:previous
set "action=--restore-previous"
:preview
call ".\Start.cmd" --list-backups
if errorlevel 1 goto :problem
goto :confirm
:undo
set "action=--rollback-interrupted"
:confirm
"%choose%" /C NY /N /M "Confirm %action%? [N=Cancel / Y=Confirm]: "
if errorlevel 3 exit /b 2
if errorlevel 2 goto :proceed
echo Cancelled.
goto :menu
:proceed
call ".\Start.cmd" %action% --confirm
:result
if errorlevel 1 goto :problem
echo Done.
goto :menu
:problem
echo Action failed. See the status above.
goto :menu
:missing
echo Missing files. Extract the complete distribution to a new folder.
pause
exit /b 1
