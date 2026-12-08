@echo off
REM Builds the Windows .exe files (portable + installer) into the "dist" folder.
REM Requires: Node.js 22.5+ (https://nodejs.org) and an internet connection (first run downloads Electron).
setlocal
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. Get it from https://nodejs.org & pause & exit /b 1)
node -e "process.exit(+process.versions.node.split('.')[0]>=22?0:1)" || (echo Node.js 22 or newer is required. & pause & exit /b 1)
call npm install --no-audit --no-fund || (echo npm install failed & pause & exit /b 1)
call npm test || (echo Tests failed - fix them before building. & pause & exit /b 1)
call npm run desktop:build || (echo Build failed & pause & exit /b 1)
echo.
echo Done. Your .exe files are in: %~dp0dist
start "" "%~dp0dist"
pause
