@echo off
if exist "%~dp0PDFNoter.exe" (
    start "" "%~dp0PDFNoter.exe"
    exit /b
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1"
if errorlevel 1 pause
