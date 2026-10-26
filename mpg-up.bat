@echo off
cd /d C:\DEV-PROJECTS\personal-projects\model-proving-ground
if not exist .runs mkdir .runs
start "mpg" /MIN "C:\Program Files\nodejs\node.exe" --experimental-sqlite server.mjs > .runs\boot.log 2>&1
