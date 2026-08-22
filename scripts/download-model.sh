#!/usr/bin/env bash
# 模型下载薄包装：真正实现见 download-model.mjs（跨平台，Node ≥ 20）
# 用法与原先一致：./scripts/download-model.sh [模型名] [--list]
exec node "$(dirname "$0")/download-model.mjs" "$@"
