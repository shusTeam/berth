@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0guest.ps1" %*
exit /b %ERRORLEVEL%
