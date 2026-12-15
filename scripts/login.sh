#!/usr/bin/env bash
# 在宿主机执行 AiWork 官方 CLI 设备码交互登录助手。
# 仅桥接层正式镜像不含官方 CLI，登录必须在宿主机执行，容器只读挂载宿主机状态目录。
# 适用场景：单账号交互初始化登录。多账号环境可在对应状态目录分别登录，或通过网关管理界面/挂载只读凭据目录管理。
# 用法:
#   ./scripts/login.sh [login 参数...]
set -euo pipefail
cd "$(dirname "$0")/.."

CLI_BIN="${AIWORK_CLI_BIN:-aiworkcn}"
if ! command -v "$CLI_BIN" >/dev/null 2>&1; then
  echo "错误：宿主机未找到官方 CLI（$CLI_BIN）。" >&2
  echo "请先在宿主机安装 AiWork 官方 CLI；仅桥接层容器内不包含 CLI，不要在容器内安装。" >&2
  exit 1
fi

STATE_DIR="${AGENTIX_STATE_DIR:-${AGENTIX_HOST_STATE_DIR:-}}"
if [ -z "$STATE_DIR" ] && [ -f .env ]; then
  STATE_DIR="$(grep -E '^AGENTIX_HOST_STATE_DIR=' .env | head -1 | cut -d= -f2- | tr -d '\r' || true)"
fi
# 去掉成对引号并展开 ~/（.env 不是 shell，不会自动做这些）。
case "$STATE_DIR" in
  \"*\") _state_len=${#STATE_DIR}; STATE_DIR="${STATE_DIR:1:_state_len-2}" ;;
  \'*\') _state_len=${#STATE_DIR}; STATE_DIR="${STATE_DIR:1:_state_len-2}" ;;
esac
case "$STATE_DIR" in
  "~") STATE_DIR="$HOME" ;;
  "~/"*) STATE_DIR="$HOME/${STATE_DIR:2}" ;;
esac
if [ -z "$STATE_DIR" ]; then
  if [ -d "$HOME/.local/share/agentix" ]; then
    STATE_DIR="$HOME/.local/share/agentix"
  elif [ -d "$HOME/.agentix" ]; then
    STATE_DIR="$HOME/.agentix"
  fi
fi

echo ">>> 即将在宿主机启动登录流程（不在容器内执行）"
echo ">>> 终端会打印一个网址 + 设备码，用浏览器打开网址输入设备码即可"
echo
if [ -n "$STATE_DIR" ]; then
  echo ">>> 使用状态目录：$STATE_DIR"
  export AGENTIX_STATE_DIR="$STATE_DIR"
fi
"$CLI_BIN" login "$@"
echo
echo ">>> 登录完成，检查状态："
"$CLI_BIN" auth status --json
