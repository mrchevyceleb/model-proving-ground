@echo off
title Model Proving Ground
cd /d "%~dp0"
echo Starting Model Proving Ground...
node --experimental-sqlite server.mjs
echo.
echo Server stopped. Press any key to close.
pause >nul
