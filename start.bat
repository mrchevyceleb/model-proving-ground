@echo off
setlocal
title Stone Labs Proving Ground
cd /d "%~dp0"
echo.
echo   STONE LABS PROVING GROUND
echo   Starting the local runner at http://localhost:8777 ...
echo.
node --experimental-sqlite server.mjs
if errorlevel 1 (
  echo.
  echo The benchmark server stopped with an error.
)
echo.
echo Press any key to close.
pause >nul
