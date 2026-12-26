@echo off
setlocal EnableExtensions DisableDelayedExpansion
if exist "%SystemRoot%\System32\chcp.com" "%SystemRoot%\System32\chcp.com" 65001 >nul
set "NOVEL_HOME=%~dp0.local\desktop"
set "NODE_OPTIONS="
set "NODE_PATH="
if /i "%~1"=="--help" goto help
if /i "%~1"=="-h" goto help
if exist "%NOVEL_HOME%\program\Start.cmd" goto packaged
if not exist "%~dp0package.json" goto missing
if not exist "%~dp0dist\cli\portable.js" goto missing
if not exist "%~dp0web\dist\index.html" goto missing
for %%I in (node.exe) do set "NOVEL_NODE=%%~$PATH:I"
if not defined NOVEL_NODE goto missing
"%NOVEL_NODE%" "%~dp0dist\cli\portable.js" --data-dir "%NOVEL_HOME%\data" %*
set "NOVEL_EXIT=%ERRORLEVEL%"
if not "%NOVEL_EXIT%"=="0" pause
exit /b %NOVEL_EXIT%

:help
echo NovelCreater.cmd [--port PORT] [--no-open] [--copilot-client-id CLIENT_ID]
echo Data directory: "%NOVEL_HOME%\data"
echo Press Enter in this window to stop the app.
exit /b 0

:missing
echo Extract the complete app to .local\desktop\program or build from the project root.
echo Source mode needs Node.js 26.10.0 on PATH, project dependencies, npm run build and npm run build:web.
pause
exit /b 1

:packaged
"%NOVEL_HOME%\program\Start.cmd" --data-dir "%NOVEL_HOME%\data" %*
