@echo off
cd /d "%~dp0"
where npm >nul 2>nul
if errorlevel 1 (
  echo Install Node.js 22 LTS first, then run this file again.
  pause
  exit /b 1
)
if not exist node_modules (
  call npm install
  if errorlevel 1 (
    pause
    exit /b 1
  )
)
echo Open http://localhost:1420 in your browser.
echo This is a visual preview. Use START-DESKTOP.bat for real agents.
call npm run dev
pause
