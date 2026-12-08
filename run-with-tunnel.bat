@echo off
rem Starts the server in one window and a temporary public tunnel in another.
start "AI Platform" cmd /k "npm start"
timeout /t 4 >nul
npm run tunnel
