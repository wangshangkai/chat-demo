@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

set "INPUT=%~1"
if "%INPUT%"=="" set /p "INPUT=DeepSeek export ZIP path: "
if "%INPUT%"=="" (
  echo No file path entered.
  pause
  exit /b 1
)

python --version >nul 2>nul
if errorlevel 1 (
  py -3 "%~dp0export_first_sessions.py" "%INPUT%"
) else (
  python "%~dp0export_first_sessions.py" "%INPUT%"
)

if errorlevel 1 (
  pause
  exit /b 1
)

echo.
pause
