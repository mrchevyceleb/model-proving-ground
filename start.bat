@echo off
rem V2 is the only active battery. All Windows entry points use this launcher.
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-studio.ps1"
if errorlevel 1 pause
