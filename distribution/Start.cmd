@echo off
setlocal EnableExtensions DisableDelayedExpansion
if exist "%SystemRoot%\System32\chcp.com" "%SystemRoot%\System32\chcp.com" 65001 >nul
set "NODE_OPTIONS="
set "NODE_PATH="
if not exist "%~dp0runtime\node.exe" goto missing_runtime
if not exist "%~dp0app\dist\cli\portable.js" goto missing_app
"%~dp0runtime\node.exe" "%~dp0app\dist\cli\portable.js" %*
set "NOVEL_START_EXIT=%ERRORLEVEL%"
if not "%NOVEL_START_EXIT%"=="0" pause
exit /b %NOVEL_START_EXIT%
:missing_runtime
echo NovelCreater: packaged runtime is missing. Extract the complete ZIP before starting.
pause
exit /b 1
:missing_app
echo NovelCreater: application files are missing. Extract the complete ZIP before starting.
pause
exit /b 1
