@echo off
setlocal
pushd "%~dp0" || exit /b 1
where node.exe >nul 2>&1 || goto missing
where npm.cmd >nul 2>&1 || goto missing
call npm.cmd run local
if errorlevel 1 goto failed
popd
exit /b 0
:missing
echo Please install Node.js 22.x ^(22.16 or later^) with npm.
:failed
popd
pause
exit /b 1
