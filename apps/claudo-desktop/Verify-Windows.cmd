@echo off
setlocal
cd /d "%~dp0" || exit /b 1
if not exist "Code Workbench.exe" goto incomplete
if not exist "resources\app.asar" goto incomplete
if not exist "qa-windows-portable.mjs" goto incomplete
if not exist "test\windows-ssh-turn.test.mjs" goto incomplete
if not exist "test\windows-stdio-mcp.test.mjs" goto incomplete
set "ELECTRON_RUN_AS_NODE=1"
set "NODE_OPTIONS="
echo Running offline Windows SSH checks...
start "" /b /wait "%~dp0Code Workbench.exe" "%~dp0qa-windows-portable.mjs" > "Windows-SSH-Check.txt" 2>&1
set "RESULT=%ERRORLEVEL%"
type "Windows-SSH-Check.txt"
echo.
echo Report: Windows-SSH-Check.txt
pause
exit /b %RESULT%
:incomplete
echo Extract the complete verification ZIP into the unpacked application folder, beside Code Workbench.exe.
pause
exit /b 1
