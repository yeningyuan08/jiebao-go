#!/usr/bin/env bash
# 从官方源下载 KataGo 权重（不使用任何第三方镜像）：
#   1. 权威清单: https://katagotraining.org/networks/（KataGo 官方训练站）
#   2. 下载 CDN: https://media.katagotraining.org/uploaded/networks/models/kata1/
#   3. 备选: KataGo GitHub 官方 release 资产（需手动给出文件名）
set -euo pipefail

MODEL="${1:-b18c384nbt}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST_DIR="$ROOT/data/models"
mkdir -p "$DEST_DIR"

echo "== 从官方登记页查找最新 ${MODEL} 网络 =="
REGISTRY="https://katagotraining.org/networks/"
# href 形如 https://media.katagotraining.org/uploaded/networks/models/kata1/kata1-b18c384nbt-s...-d....bin.gz
LATEST="$(curl -sL --max-time 30 "$REGISTRY" | grep -oE "kata1-${MODEL}-s[0-9]+-d[0-9]+\.bin\.gz" | sort -u | awk -F'-s' '{split($2,a,"-"); print a[1], $0}' | sort -n | tail -1 | awk '{print $2}')"
if [ -z "$LATEST" ]; then
  echo "错误：官方登记页找不到 ${MODEL} 网络" >&2
  exit 1
fi
echo "官方最新: $LATEST"

DEST="$DEST_DIR/$LATEST"
if [ -f "$DEST" ] && gunzip -t "$DEST" 2>/dev/null; then
  echo "已存在且 gzip 校验通过，跳过下载: $DEST"
  exit 0
fi

URL="https://media.katagotraining.org/uploaded/networks/models/kata1/$LATEST"
echo "下载: $URL"
curl -L --retry 3 --retry-delay 5 -o "$DEST" "$URL"
gunzip -t "$DEST"
ls -lh "$DEST"
echo "完成: $DEST"
