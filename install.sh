#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WANDA_HOME="${WANDA_HOME:-$HOME/.wanda}"
BIN_DIR="${HOME}/.local/bin"

usage() {
  echo "用法: $0 [all|feishu|weixin]"
}

install_channel() {
  local channel="$1"
  local src_dir="${REPO_DIR}/${channel}"
  local target_base="${WANDA_HOME}/${channel}"
  local target_app="${target_base}/app"

  if [ ! -d "${src_dir}" ]; then
    echo "错误：未找到渠道目录 ${src_dir}" >&2
    exit 1
  fi

  echo "==> 正在安装/更新 wanda-${channel} ..."
  mkdir -p "${target_base}" "${target_base}/state" "${target_app}/src" "${target_app}/test" "${BIN_DIR}"
  chmod 700 "${target_base}" "${target_base}/state"

  # 同步文档与示例配置（绝不覆盖已有 .env 或 state/）
  cp "${src_dir}/.env.example" "${target_base}/.env.example"
  cp "${src_dir}/README.md" "${target_base}/README.md"
  if [ ! -f "${target_base}/.env" ]; then
    cp "${src_dir}/.env.example" "${target_base}/.env"
    chmod 600 "${target_base}/.env"
    echo "    已初始化 ${target_base}/.env (chmod 600)"
  fi

  # 同步应用代码与清单
  cp "${src_dir}/package.json" "${target_app}/package.json"
  if [ -f "${src_dir}/package-lock.json" ]; then
    cp "${src_dir}/package-lock.json" "${target_app}/package-lock.json"
  fi
  rm -rf "${target_app}/src" "${target_app}/test"
  cp -R "${src_dir}/src" "${target_app}/src"
  cp -R "${src_dir}/test" "${target_app}/test"
  chmod +x "${target_app}/src/cli.js"

  # 安装依赖
  if [ -f "${target_app}/package-lock.json" ]; then
    (cd "${target_app}" && npm ci --no-audit --no-fund)
  else
    (cd "${target_app}" && npm install --no-audit --no-fund)
  fi

  # 创建 CLI 软链接
  ln -sf "${target_app}/src/cli.js" "${BIN_DIR}/wanda-${channel}"
  echo "✅ wanda-${channel} 已就绪（CLI: ${BIN_DIR}/wanda-${channel}）"
}

TARGET="${1:-all}"
case "${TARGET}" in
  all)
    install_channel feishu
    install_channel weixin
    ;;
  feishu|weixin)
    install_channel "${TARGET}"
    ;;
  -h|--help)
    usage
    exit 0
    ;;
  *)
    usage >&2
    exit 1
    ;;
esac

echo ""
echo "提示：若后台服务正在运行，请按需执行 wanda-feishu restart / wanda-weixin restart 使更新生效。"
