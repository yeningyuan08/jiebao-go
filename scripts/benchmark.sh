#!/usr/bin/env bash
# KataGo 性能验收：版本/后端 + benchmark visits/s（门槛 ≥1000）
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MODEL="${KATAGO_MODEL:-}"
if [ -z "$MODEL" ]; then
  MODEL="$(ls "$ROOT"/data/models/kata1-*.bin.gz 2>/dev/null | head -1 || true)"
fi
if [ -z "$MODEL" ] || [ ! -f "$MODEL" ]; then
  echo "未找到权重，请先运行 ./scripts/download-model.sh" >&2
  exit 1
fi
CONFIG="${KATAGO_CONFIG:-$ROOT/data/analysis.cfg}"
if [ ! -f "$CONFIG" ]; then
  CONFIG="$ROOT/scripts/analysis.cfg.example"
fi

echo "== 版本与后端 =="
katago version 2>&1 | head -8
echo
echo "== benchmark (visits/s，门槛 ≥1000) =="
katago benchmark -config "$CONFIG" -model "$MODEL"
