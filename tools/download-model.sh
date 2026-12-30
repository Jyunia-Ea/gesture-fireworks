#!/usr/bin/env bash
# ============================================================================
#  下载 MediaPipe 手部关键点模型到 ./models/hand_landmarker.task
#  项目已经自带该文件；只有当它被删除、或你想换成别的精度版本时才需要跑这个脚本。
#
#  用法：  bash tools/download-model.sh [URL]
#  默认：  float16 版（7.5 MB，官方推荐，精度与速度平衡）
# ============================================================================
set -euo pipefail

URL="${1:-https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task}"
DIR="$(cd "$(dirname "$0")/.." && pwd)/models"

mkdir -p "$DIR"
echo "→ 下载 $URL"
curl -fL --progress-bar "$URL" -o "$DIR/hand_landmarker.task"
echo "✓ 已保存到 models/hand_landmarker.task（$(du -h "$DIR/hand_landmarker.task" | cut -f1)）"
echo
echo "可选的其他版本（把 URL 换成下面的即可）："
echo "  float16/1 : hand_landmarker/float16/1/hand_landmarker.task"
echo "  full      : hand_landmarker/hand_landmarker/1/hand_landmarker.task"
