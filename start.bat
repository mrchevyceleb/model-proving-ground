@echo off
setlocal
title Model Proving Ground - Benchmark Studio
cd /d "%~dp0"
echo.
echo   MODEL PROVING GROUND - BENCHMARK STUDIO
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
