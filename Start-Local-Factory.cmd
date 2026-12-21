@echo off
setlocal
cd /d "%~dp0"
if not exist "node_modules\express\" (
  echo Install the Mindmappr dependencies with npm install first.
  pause
  exit /b 1
)
set "BIND_ADDRESS=127.0.0.1"
set "PORT=3005"
set "MINDMAPPR_LOCAL_FACTORY=1"
echo Starting the password-free factory on this computer only.
echo If port 3005 is busy, stop the old Mindmappr process and try again.
echo Keep this window open. Press Ctrl+C to stop the factory.
node server.mjs
if errorlevel 1 pause
endlocal
