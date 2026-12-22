@echo off
cd /d "%~dp0"
where python >nul 2>nul
if errorlevel 1 (
  echo Install Python 3.10 or newer, then run this launcher again.
  pause
  exit /b 1
)
python capture-service\mock_inference_server.py
pause
