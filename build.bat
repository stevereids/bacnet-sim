@echo off
setlocal
cd /d "%~dp0"
title BACnet simulator - build
echo ==== BACnet/IP simulator: build standalone executable ====
where node >nul 2>nul
if errorlevel 1 goto :nonode
node build.js
if errorlevel 1 goto :fail
echo.
echo Build finished. Your program is:  %~dp0dist\bacnet-sim.exe
echo Copy the whole dist folder (or just bacnet-sim.exe) to any Windows PC.
pause
exit /b 0

:nonode
echo.
echo [ERROR] Node.js was not found on this PC.
echo Install Node.js 22 LTS from https://nodejs.org  (accept the defaults), then open a NEW window and run build.bat again.
goto :fail

:fail
echo.
echo Build FAILED - see the messages above.
pause
exit /b 1
