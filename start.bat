@echo off
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"

set "PORT=8777"
if defined PG_PORT set "PORT=%PG_PORT%"
set "URL=http://127.0.0.1:%PORT%"
set "HEALTH=%URL%/api/health"
set "OPEN_URL=http://localhost:%PORT%"

rem The server resolves the DB itself (shared Syncthing default, PG_DB_PATH,
rem PG_SHARED_DB_DIR, or PG_DB_LOCAL=1 for repo-local). Do not set PG_DB_PATH here.

rem Key ferry: if this machine has no key.local.js (or an old one without the
rem Supabase sync entries), import the complete one from the synced folder.
set "SHARED_KEY=C:\GLOBAL-AGENT-CONFIGS\model-proving-ground\key.local.js"
if exist "%SHARED_KEY%" (
  if not exist "key.local.js" (
    copy /y "%SHARED_KEY%" "key.local.js" >nul
    echo   Imported keys from the shared folder.
  ) else (
    findstr /C:"PG_SUPABASE_URL" "key.local.js" >nul 2>&1
    if errorlevel 1 (
      copy /y "%SHARED_KEY%" "key.local.js" >nul
      echo   Updated keys from the shared folder.
    )
  )
)

if not exist ".runs" mkdir ".runs"

echo.
echo   STONE LABS PROVING GROUND
echo   Local runner: %OPEN_URL%
if defined PG_DB_PATH echo   Results DB:  %PG_DB_PATH%
echo.

rem Already healthy? Just open the studio and exit. No terminal stays open.
curl.exe -fsS --max-time 2 "%HEALTH%" 2>nul | findstr /C:"\"ok\":true" >nul 2>&1
if not errorlevel 1 (
  echo   Already running in the background.
  echo   Opening %OPEN_URL%
  start "" "%OPEN_URL%"
  exit /b 0
)

rem Port held by a dead/unhealthy process: free that listener only (never kill all node).
for /f "tokens=5" %%P in ('netstat -ano ^| findstr /R /C:":%PORT% .*LISTENING"') do (
  if not "%%P"=="0" (
    echo   Freed PID %%P on port %PORT%
    taskkill /PID %%P /F >nul 2>&1
  )
)
ping -n 2 127.0.0.1 >nul

echo   Starting headless server (no terminal window)...
set "PG_NO_OPEN=1"
powershell -NoProfile -Command ^
  "$env:PG_NO_OPEN='1'; $p = Start-Process -FilePath 'node' -ArgumentList @('--experimental-sqlite','server.mjs') -WorkingDirectory (Get-Location).Path -WindowStyle Hidden -RedirectStandardOutput (Join-Path (Get-Location).Path '.runs\server.out.log') -RedirectStandardError (Join-Path (Get-Location).Path '.runs\server.err.log') -PassThru; if (-not $p) { exit 1 }; Set-Content -Path (Join-Path (Get-Location).Path '.runs\server.pid') -Value $p.Id; exit 0"
if errorlevel 1 (
  echo   Failed to launch node.
  pause
  exit /b 1
)

rem Wait up to ~20s for /api/health
set "READY=0"
for /L %%i in (1,1,20) do (
  curl.exe -fsS --max-time 1 "%HEALTH%" 2>nul | findstr /C:"\"ok\":true" >nul 2>&1
  if not errorlevel 1 (
    set "READY=1"
    goto :ready
  )
  rem Surface a DB lock failure quickly if the headless process exited.
  if exist ".runs\server.pid" (
    set /p SPID=<".runs\server.pid"
    tasklist /FI "PID eq !SPID!" 2>nul | findstr /I "node.exe" >nul 2>&1
    if errorlevel 1 (
      echo   Server exited during startup.
      if exist ".runs\server.err.log" type ".runs\server.err.log"
      if exist ".runs\server.out.log" type ".runs\server.out.log"
      pause
      exit /b 2
    )
  )
  ping -n 2 127.0.0.1 >nul
)

:ready
if "!READY!"=="1" (
  echo   Server is up headless.
  echo   Opening %OPEN_URL%
  echo   Logs: .runs\server.out.log / .runs\server.err.log
  if exist ".runs\server.pid" (
    set /p SPID=<".runs\server.pid"
    echo   PID:  !SPID!
  )
  echo   Stop later with:  npx --yes kill-port %PORT%
  start "" "%OPEN_URL%"
  exit /b 0
)

echo   Server did not become healthy in time.
echo   Check logs:
echo     .runs\server.out.log
echo     .runs\server.err.log
if exist ".runs\server.err.log" (
  echo.
  type ".runs\server.err.log"
)
if exist ".runs\server.out.log" (
  echo.
  type ".runs\server.out.log"
)
pause
exit /b 1
