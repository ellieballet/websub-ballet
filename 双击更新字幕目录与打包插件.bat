@echo off
chcp 65001 >nul
cd /d "%~dp0"
python "%~dp0scripts\build_repo.py"
echo.
pause
