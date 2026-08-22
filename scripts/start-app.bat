@echo off
rem 洁宝一键启动（Windows）：真正实现见 start-app.mjs（跨平台）
node "%~dp0start-app.mjs" %*
if errorlevel 1 pause
