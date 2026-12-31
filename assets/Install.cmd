@echo off
setlocal
title My Cloud Drive
set "NAME=My Cloud Drive"
set "FROM=%~dp0app"
set "TO=%LOCALAPPDATA%\Programs\%NAME%"
if not exist "%FROM%\%NAME%.exe" (
  echo Please extract the zip file first: right-click it, choose "Extract All",
  echo then open Install in the new folder.
  goto failed
)
echo Installing My Cloud Drive for this Windows account...
if exist "%TO%.new" rmdir /s /q "%TO%.new"
robocopy "%FROM%" "%TO%.new" /E /R:2 /W:1 /NFL /NDL /NJH /NJS /NP >nul
if errorlevel 8 (
  echo The files could not be copied. Is the disk full?
  goto failed
)
if not exist "%TO%\%NAME%.exe" goto place
rem An older version is there: ask it to close, and wait until it did.
start "" "%TO%\%NAME%.exe" --quit
if exist "%TO%.old" rmdir /s /q "%TO%.old"
set /a TRIES=0
:wait
ping -n 2 127.0.0.1 >nul
ren "%TO%" "%NAME%.old" 2>nul && goto place
set /a TRIES+=1
if %TRIES% lss 60 goto wait
echo My Cloud Drive is still open. Right-click its icon next to the clock, choose Quit, and try again.
goto failed
:place
ren "%TO%.new" "%NAME%" || goto failed
if exist "%TO%.old" rmdir /s /q "%TO%.old"
if defined MCD_TEST goto done
powershell -NoProfile -NonInteractive -Command "$to = Join-Path $env:LOCALAPPDATA 'Programs\My Cloud Drive'; $w = New-Object -ComObject WScript.Shell; foreach ($d in [Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop')) { $l = $w.CreateShortcut((Join-Path $d 'My Cloud Drive.lnk')); $l.TargetPath = Join-Path $to 'My Cloud Drive.exe'; $l.WorkingDirectory = $to; $l.IconLocation = Join-Path $to 'resources\app\assets\icon.ico'; $l.Save() }"
reg query "HKLM\SOFTWARE\WOW6432Node\WinFsp" /v InstallDir >nul 2>nul && goto open
if not exist "%~dp0winfsp.msi" goto open
echo.
echo The drive letter needs the free tool WinFsp. Windows will now ask for your permission to install it.
msiexec /i "%~dp0winfsp.msi" /qb
:open
explorer.exe "%TO%\%NAME%.exe"
:done
echo.
echo Done. My Cloud Drive has an icon on the desktop.
if not defined MCD_TEST pause
exit /b 0
:failed
echo.
echo Nothing was changed.
if not defined MCD_TEST pause
exit /b 1
