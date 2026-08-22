#!/usr/bin/env bash
# 一键启动薄包装：真正实现见 start-app.mjs（跨平台）
exec node "$(dirname "$0")/start-app.mjs" "$@"
