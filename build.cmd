@echo off
rem Wrapper so build.ps1 runs from cmd, Explorer or Git Bash without changing
rem the PowerShell execution policy. Arguments are passed through, e.g.
rem   build.cmd -Clean -Test
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0build.ps1" %*
exit /b %ERRORLEVEL%
