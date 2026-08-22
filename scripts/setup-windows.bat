@echo off
rem 洁宝 Windows 一键安装：KataGo 引擎 + 模型权重 + npm 依赖
rem 真正实现见 setup-windows.mjs
node "%~dp0setup-windows.mjs" %*
if errorlevel 1 pause
