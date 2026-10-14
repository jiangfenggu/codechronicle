@echo off
setlocal
REM Optional Windows wrapper for the legacy repository workflow.
REM Set GITPULL_NODE to override the Node executable; otherwise use PATH.
chcp 65001 >nul 2>&1
cd /d "%~dp0"
if not defined GITPULL_NODE set "GITPULL_NODE=node"
if not exist "%~dp0dist\main.js" (
  echo [ERROR] Run npm run build before starting this command.
  exit /b 2
)
"%GITPULL_NODE%" "%~dp0dist\main.js" %*
set "GITPULL_EXIT=%ERRORLEVEL%"
endlocal & exit /b %GITPULL_EXIT%
