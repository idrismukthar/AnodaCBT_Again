@echo off
:: This line ensures the script always runs relative to its actual location
cd /d "%~dp0"
title TTL CBT V2 - MASTER CONTROL
color 0B
cls

echo ===================================================
echo           TTL CBT SYSTEM - INITIALIZING
echo ===================================================
echo.

:: 1. PREVIEW AND CONFIRM STUDENT IMPORT
echo [STEP 1/2] Reviewing student workbooks...
echo The importer will preview changes, create a verified backup, and ask for confirmation.
node importer.js

if %errorlevel% neq 0 (
    echo.
    echo !!!!!!!!! IMPORT CANCELLED OR FAILED !!!!!!!!!
    echo No server was started because the student import did not complete.
    pause
    exit /b 1
)

echo Student import completed.
echo.

:: 2. GET SYSTEM IP ADDRESS
for /f "tokens=2 delims=:" %%a in ('ipconfig ^| find "IPv4" ^| find "192."') do set IP=%%a
if "%IP%"=="" (set IP=localhost) else (set IP=%IP: =%)

:: 3. START THE SERVER
echo [STEP 2/2] Launching Exam Server...
echo ---------------------------------------------------
echo 👨‍🎓 STUDENT LOGIN:  http://%IP%:3000
echo 👨‍🏫 ADMIN PORTAL:   http://%IP%:3000/admin
echo ---------------------------------------------------
node server.js
pause