@echo off
setlocal

set "ENTRY=%~dp0scripts\start-windows-kit.ps1"
if not exist "%ENTRY%" (
  echo RemoteAssist starter script was not found.
  echo Extract the complete Windows kit before running this entry point.
  pause
  exit /b 1
)

powershell.exe -NoProfile -File "%ENTRY%" %*
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" (
  echo RemoteAssist starter ended with an error. The message above may help diagnose it.
  pause
)
exit /b %RESULT%
