#!/bin/bash
# 洁宝一键启动：依赖检查 → 生产构建 → 本地服务 → 打开浏览器（可安装为 PWA 应用）
set -euo pipefail
cd "$(dirname "$0")/.."

# 依赖检查
command -v katago >/dev/null 2>&1 || { echo "❌ 未找到 katago：请先运行 brew install katago"; exit 1; }
[ -d node_modules ] || { echo "安装依赖…"; npm install; }
if ! ls data/models/*.bin.gz >/dev/null 2>&1; then
  echo "❌ 缺少模型权重：请先运行 ./scripts/download-model.sh"
  exit 1
fi

# 构建并启动服务（后台）
echo "构建中…"
npm run build
npm run start -w @jiebao/server &
SERVER_PID=$!
trap 'kill "$SERVER_PID" 2>/dev/null || true' EXIT INT TERM

# 等服务就绪后打开浏览器
READY=0
for _ in $(seq 1 60); do
  if curl -sf http://127.0.0.1:3001/api/health >/dev/null 2>&1; then READY=1; break; fi
  sleep 1
done
[ "$READY" = "1" ] || { echo "❌ 服务启动超时，请检查日志"; exit 1; }

open http://127.0.0.1:3001
echo "✅ 洁宝已启动：http://127.0.0.1:3001"
echo "   想安装成独立应用：浏览器地址栏右侧「安装」按钮（Chrome/Edge/Safari 均支持）"
echo "   停止服务：Ctrl+C"
wait "$SERVER_PID"
