@echo off
chcp 65001 >nul
setlocal EnableExtensions
title InnerBridge 开发启动器
set "PROJECT_DIR=%~dp0"
cd /d "%PROJECT_DIR%"
if not defined ELECTRON_MIRROR set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"

echo [1/4] 检查 Node.js 与 npm 运行环境...
where node >nul 2>&1
if errorlevel 1 (
  echo 请先安装 Node.js v24.19.0（包含 npm）。
  pause
  exit /b 1
)

where npm >nul 2>&1
if errorlevel 1 (
  echo 未在 PATH 中找到 npm，请确认 Node.js v24.19.0 安装完整。
  pause
  exit /b 1
)

node scripts\check-runtime.js
if errorlevel 1 (
  pause
  exit /b 1
)

echo [2/4] 检查项目依赖...
set "NEED_INSTALL=0"
if not exist "node_modules\electron\package.json" set "NEED_INSTALL=1"
if not exist "node_modules\vite\package.json" set "NEED_INSTALL=1"
if not exist "node_modules\concurrently\package.json" set "NEED_INSTALL=1"
if not exist "node_modules\wait-on\package.json" set "NEED_INSTALL=1"
if not exist "node_modules\jszip\package.json" set "NEED_INSTALL=1"
if not exist "node_modules\qrcode\package.json" set "NEED_INSTALL=1"

if "%NEED_INSTALL%"=="1" (
  echo 检测到依赖缺失，正在执行 npm install...
  call npm install
  if errorlevel 1 (
    echo.
    echo 依赖安装失败，请检查网络与 npm 配置后重试。
    pause
    exit /b 1
  )
)

echo [3/4] 检查 Electron 二进制...
call npm run electron:ensure
if errorlevel 1 (
  echo.
  echo Electron 二进制准备失败，请检查网络或 ELECTRON_MIRROR 设置（当前：%ELECTRON_MIRROR%）。
  pause
  exit /b 1
)

echo [4/4] 启动 InnerBridge 开发模式（端口 6300）...
call npm run dev
set "EXIT_CODE=%errorlevel%"
if not "%EXIT_CODE%"=="0" (
  echo.
  echo InnerBridge 启动失败，退出码：%EXIT_CODE%
  pause
  exit /b %EXIT_CODE%
)
