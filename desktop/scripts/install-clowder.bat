@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
set "SCRIPT_DIR=%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%install-clowder.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" goto :failed
echo.
echo Clowder AI installed successfully.
echo You can start it from the Desktop or Start Menu shortcut.
echo.
exit /b 0
:failed
echo.
echo [ERROR] Clowder AI installation failed (exit code %EXIT_CODE%).
echo If PowerShell was blocked by policy, use this manual fallback:
echo 请右键解压同目录的 ClowderAI-*.zip 到 D:\ClowderAI（或 C:\ClowderAI），再双击目录内的 start.bat 即可直接运行
echo.
echo Press any key to close...
pause >nul
exit /b %EXIT_CODE%
