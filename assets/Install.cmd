@echo off
setlocal
set "NAME=T-PocketDrive"
rem The app's name before version 1.1. An installed copy is replaced.
set "BEFORE=My Cloud Drive"
title %NAME%
set "FROM=%~dp0app"
set "ROOT=%LOCALAPPDATA%\Programs"
if not exist "%FROM%\%NAME%.exe" (
  echo Please extract the zip file first: right-click it, choose "Extract All",
  echo then open Install in the new folder.
  goto failed
)
echo Installing %NAME% for this Windows account...
if exist "%ROOT%\%NAME%.new" rmdir /s /q "%ROOT%\%NAME%.new"
robocopy "%FROM%" "%ROOT%\%NAME%.new" /E /R:2 /W:1 /NFL /NDL /NJH /NJS /NP >nul
if errorlevel 8 (
  echo The files could not be copied. Is the disk full?
  goto failed
)
call :close "%BEFORE%" || goto failed
call :close "%NAME%" || goto restore
ren "%ROOT%\%NAME%.new" "%NAME%" || goto restore
if exist "%ROOT%\%BEFORE%.old" rmdir /s /q "%ROOT%\%BEFORE%.old"
if exist "%ROOT%\%NAME%.old" rmdir /s /q "%ROOT%\%NAME%.old"
if defined MCD_TEST goto done
powershell -NoProfile -NonInteractive -Command "$to = Join-Path $env:ROOT $env:NAME; $w = New-Object -ComObject WScript.Shell; foreach ($d in [Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop')) { $l = $w.CreateShortcut((Join-Path $d ($env:NAME + '.lnk'))); $l.TargetPath = Join-Path $to ($env:NAME + '.exe'); $l.WorkingDirectory = $to; $l.IconLocation = Join-Path $to 'resources\app\assets\icon.ico'; $l.Save(); $b = Join-Path $d ($env:BEFORE + '.lnk'); if (Test-Path $b) { Remove-Item $b } }"
reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v "%BEFORE%" /f >nul 2>nul
reg query "HKLM\SOFTWARE\WOW6432Node\WinFsp" /v InstallDir >nul 2>nul && goto open
if not exist "%~dp0winfsp.msi" goto open
echo.
echo The drive letter needs the free tool WinFsp. Windows will now ask for your permission to install it.
msiexec /i "%~dp0winfsp.msi" /qb
:open
explorer.exe "%ROOT%\%NAME%\%NAME%.exe"
:done
echo.
echo Done. %NAME% has an icon on the desktop.
if not defined MCD_TEST pause
exit /b 0

rem Asks an installed copy to close, waits until it did, and moves it out of the way.
:close
if not exist "%ROOT%\%~1\%~1.exe" exit /b 0
start "" "%ROOT%\%~1\%~1.exe" --quit
if exist "%ROOT%\%~1.old" rmdir /s /q "%ROOT%\%~1.old"
set /a TRIES=0
:wait
ping -n 2 127.0.0.1 >nul
ren "%ROOT%\%~1" "%~1.old" 2>nul && exit /b 0
set /a TRIES+=1
if %TRIES% lss 60 goto wait
echo %~1 is still open. Right-click its icon next to the clock, choose Quit, and try again.
exit /b 1

:restore
if exist "%ROOT%\%BEFORE%.old" ren "%ROOT%\%BEFORE%.old" "%BEFORE%"
if exist "%ROOT%\%NAME%.old" if not exist "%ROOT%\%NAME%" ren "%ROOT%\%NAME%.old" "%NAME%"
:failed
echo.
echo Nothing was changed.
if not defined MCD_TEST pause
exit /b 1
