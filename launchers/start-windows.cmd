@echo off
rem Start FastMediaSorter for Web on Windows: serves web\ locally and opens the browser.
cd /d "%~dp0"
where py >nul 2>nul && (py -3 serve.py & exit /b)
where python >nul 2>nul && (python serve.py & exit /b)
echo Python 3 is needed: install it from python.org, then run this file again.
pause
exit /b 2
