@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

set /p "LINK=DeepSeek share link: "
if "%LINK%"=="" (
  echo No link entered.
  pause
  exit /b 1
)

python --version >nul 2>nul
if errorlevel 1 (
  py -3 "%~dp0import_share.py" "%LINK%"
) else (
  python "%~dp0import_share.py" "%LINK%"
)

if errorlevel 1 (
  pause
  exit /b 1
)

echo.
pause
