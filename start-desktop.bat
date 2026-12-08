@echo off
REM Runs the desktop program without building an .exe (needs Node.js 22.5+ and internet on the first run).
cd /d "%~dp0"
call npm install --no-audit --no-fund || (echo npm install failed & pause & exit /b 1)
call npm run desktop
