@echo off
setlocal
rem Full Windows build: installer EXE + portable ZIP (requires Inno Setup 6).
rem Primary portable-only release (no admin, no commercial signing, no Inno):
rem   powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\build-release.ps1" -Ref HEAD -OfflineCacheDir <cache> -SkipInstaller -OutDir <release-out>
rem EXE-only (-SkipPortableZip) is only for code-signing-enabled environments.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\build-desktop.ps1" %*
exit /b %errorlevel%
