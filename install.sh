#!/usr/bin/env bash
set -euo pipefail

DEFAULT_WANDA_HOME="${HOME}/.wanda"
WANDA_HOME="${WANDA_HOME:-$DEFAULT_WANDA_HOME}"
# 展开开头的 ~ 并去掉多余末尾斜杠
WANDA_HOME="${WANDA_HOME/#\~/$HOME}"
WANDA_HOME="${WANDA_HOME%/}"
[ -n "${WANDA_HOME}" ] || WANDA_HOME="${DEFAULT_WANDA_HOME}"
BIN_DIR="${HOME}/.local/bin"

REPO_URL="${WANDA_BRIDGES_REPO_URL:-https://github.com/wixoyoqx/WandaBridges.git}"
REPO_BRANCH="${WANDA_BRIDGES_BRANCH:-main}"
SRC_REPO_DIR="${WANDA_BRIDGES_REPO_DIR:-${WANDA_HOME}/src/WandaBridges}"

usage() {
  cat <<'EOF'
用法:
  ./install.sh [all|feishu|weixin]
  curl -fsSL https://raw.githubusercontent.com/wixoyoqx/WandaBridges/main/install.sh | bash
  curl -fsSL https://raw.githubusercontent.com/wixoyoqx/WandaBridges/main/install.sh | bash -s -- [all|feishu|weixin]

说明:
  不传参数且在交互终端中运行时，会弹出渠道选择菜单（默认安装全部）。
  非交互环境中未传参数时，默认安装全部渠道 (all)。
EOF
}

check_node24() {
  local cand="$1"
  [ -n "$cand" ] && [ -x "$cand" ] || return 1
  local major
  major="$("$cand" -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)"
  [ "${major:-0}" -ge 24 ]
}

resolve_node24() {
  local cand
  if command -v node >/dev/null 2>&1; then
    cand="$(command -v node)"
    if check_node24 "$cand"; then
      echo "$cand"
      return 0
    fi
  fi

  if check_node24 "${HOME}/.local/bin/node"; then
    echo "${HOME}/.local/bin/node"
    return 0
  fi

  local nvm_dir="${NVM_DIR:-$HOME/.nvm}"
  local sorted_cands=""
  local dir
  for dir in \
    "${nvm_dir}"/versions/node/v*/bin/node \
    "${HOME}"/.fnm/node-versions/*/installation/bin/node \
    "${HOME}"/.volta/tools/image/node/*/bin/node; do
    [ -x "$dir" ] || continue
    sorted_cands+="${dir}"$'\n'
  done

  if [ -n "$sorted_cands" ]; then
    while IFS= read -r cand; do
      [ -n "$cand" ] || continue
      if check_node24 "$cand"; then
        echo "$cand"
        return 0
      fi
    done < <(printf '%s' "$sorted_cands" | sort -Vr)
  fi

  return 1
}

prompt_target() {
  local nonint
  nonint="$(printf '%s' "${WANDA_NONINTERACTIVE:-}" | tr '[:upper:]' '[:lower:]')"
  local input_source=""

  if [ "$nonint" != "1" ] && [ "$nonint" != "true" ]; then
    if [ -t 0 ] && [ -t 1 ]; then
      input_source="stdin"
    elif [ -t 1 ] && ( : </dev/tty ) 2>/dev/null; then
      input_source="tty"
    fi
  fi

  if [ -z "$input_source" ]; then
    echo "未检测到交互终端，默认安装全部渠道 (all)；如需指定单个渠道请传参 feishu 或 weixin。"
    TARGET="all"
    return 0
  fi

  echo ""
  echo "请选择要安装的 Wanda 桥接渠道："
  echo "  [1] 飞书 + 微信（全部，默认）"
  echo "  [2] 仅飞书 (wanda-feishu)"
  echo "  [3] 仅微信 (wanda-weixin)"

  local choice=""
  while true; do
    printf "请输入选项 [1]: "
    if [ "$input_source" = "stdin" ]; then
      if ! IFS= read -r choice; then
        echo ""
        TARGET="all"
        return 0
      fi
    else
      if ! IFS= read -r choice </dev/tty; then
        echo ""
        TARGET="all"
        return 0
      fi
    fi

    # 去除首尾空白
    choice="${choice#"${choice%%[![:space:]]*}"}"
    choice="${choice%"${choice##*[![:space:]]}"}"

    case "$choice" in
      ""|1)
        TARGET="all"
        return 0
        ;;
      2)
        TARGET="feishu"
        return 0
        ;;
      3)
        TARGET="weixin"
        return 0
        ;;
      q|Q)
        echo "已取消安装。"
        exit 0
        ;;
      *)
        echo "无效选项，请输入 1、2、3 或 q 取消。"
        ;;
    esac
  done
}

ensure_repo_dir() {
  local script_source="${BASH_SOURCE[0]:-}"
  if [ -n "${script_source}" ] && [ -f "${script_source}" ]; then
    local candidate_dir
    candidate_dir="$(cd "$(dirname "${script_source}")" && pwd)"
    if [ -d "${candidate_dir}/feishu" ] && [ -d "${candidate_dir}/weixin" ]; then
      REPO_DIR="${candidate_dir}"
      return 0
    fi
  fi

  if ! command -v git >/dev/null 2>&1; then
    echo "错误：未找到 git，请先安装 git 后重试。" >&2
    exit 1
  fi

  if [ -d "${SRC_REPO_DIR}/.git" ]; then
    echo "==> 检测到已有源码目录 ${SRC_REPO_DIR}，正在拉取最新代码..."
    if ! git -C "${SRC_REPO_DIR}" pull --ff-only origin "${REPO_BRANCH}"; then
      echo "错误：拉取更新失败，请检查源码目录 ${SRC_REPO_DIR} 的 git 状态后重试。" >&2
      exit 1
    fi
  elif [ -e "${SRC_REPO_DIR}" ]; then
    echo "错误：${SRC_REPO_DIR} 已存在但不是 Git 仓库，请移走或通过 WANDA_BRIDGES_REPO_DIR 指定其他目录。" >&2
    exit 1
  else
    mkdir -p "$(dirname "${SRC_REPO_DIR}")"
    echo "==> 正在拉取 WandaBridges 源码到 ${SRC_REPO_DIR} ..."
    git clone --branch "${REPO_BRANCH}" --single-branch "${REPO_URL}" "${SRC_REPO_DIR}"
  fi

  REPO_DIR="${SRC_REPO_DIR}"
}

escape_double_quoted() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g; s/\$/\\$/g; s/`/\\`/g'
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

  echo "==> 正在安装/更新 wanda-${channel} (Node: ${NODE_BIN}) ..."
  mkdir -p "${target_base}" "${target_base}/state" "${target_app}/src" "${target_app}/test" "${BIN_DIR}"
  chmod 700 "${target_base}" "${target_base}/state"

  # 同步文档与示例配置（绝不覆盖已有 .env 或 state/）
  cp "${src_dir}/.env.example" "${target_base}/.env.example"
  cp "${src_dir}/README.md" "${target_base}/README.md"
  if [ ! -f "${target_base}/.env" ]; then
    cp "${src_dir}/.env.example" "${target_base}/.env"
    if [ "${WANDA_HOME}" != "${DEFAULT_WANDA_HOME}" ]; then
      NODE_WANDA_HOME="${WANDA_HOME}" NODE_ENV_FILE="${target_base}/.env" NODE_CHANNEL="${channel}" \
        "${NODE_BIN}" -e '
          const fs = require("fs");
          const wh = process.env.NODE_WANDA_HOME;
          const file = process.env.NODE_ENV_FILE;
          const ch = process.env.NODE_CHANNEL;
          const fmt = (v) => /[\s#"'\'']/.test(v) ? JSON.stringify(v) : v;
          let content = fs.readFileSync(file, "utf8");
          const upsert = (k, v) => {
            const line = `${k}=${fmt(v)}`;
            const re = new RegExp(`^${k}=.*$`, "m");
            content = re.test(content) ? content.replace(re, line) : `${content.replace(/\s*$/, "")}\n${line}\n`;
          };
          upsert("WANDA_HOME", wh);
          upsert("DEFAULT_CWD", `${wh}/workspace`);
          upsert("STATE_FILE", `${wh}/${ch}/state/state.json`);
          fs.writeFileSync(file, content, "utf8");
        '
    fi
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

  # 创建 CLI 入口包装脚本（锁定 Node.js >= 24 并透传安装时的 WANDA_HOME）
  local escaped_node escaped_wanda_home escaped_entry
  escaped_node="$(escape_double_quoted "${NODE_BIN}")"
  escaped_wanda_home="$(escape_double_quoted "${WANDA_HOME}")"
  escaped_entry="$(escape_double_quoted "${target_app}/src/cli.js")"
  rm -f "${BIN_DIR}/wanda-${channel}"
  cat > "${BIN_DIR}/wanda-${channel}" <<EOF
#!/usr/bin/env bash
set -euo pipefail
export WANDA_HOME="\${WANDA_HOME:-${escaped_wanda_home}}"
NODE_BIN="${escaped_node}"
if [ -z "\$NODE_BIN" ] || [ ! -x "\$NODE_BIN" ]; then
  NODE_BIN="\$(command -v node || true)"
fi
if [ -z "\$NODE_BIN" ] || [ ! -x "\$NODE_BIN" ]; then
  echo "[FAIL] Node.js >= 24 not found." >&2
  exit 1
fi
exec "\$NODE_BIN" "${escaped_entry}" "\$@"
EOF
  chmod +x "${BIN_DIR}/wanda-${channel}"
  echo "✅ wanda-${channel} 已就绪（CLI: ${BIN_DIR}/wanda-${channel}）"
}

main() {
  TARGET="${1:-}"
  case "${TARGET}" in
    ""|all|feishu|weixin)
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

  NODE_BIN="$(resolve_node24 || true)"
  if [ -z "${NODE_BIN}" ]; then
    echo "错误：未找到 Node.js >= 24。请先安装 Node.js 24+（已检测 PATH、~/.local/bin、nvm、fnm、volta）。" >&2
    exit 1
  fi

  NODE_DIR="$(dirname "${NODE_BIN}")"
  export PATH="${NODE_DIR}:${PATH}"

  if ! command -v npm >/dev/null 2>&1; then
    echo "错误：未找到 npm（已检查 ${NODE_DIR} 与 PATH）。请确认 Node.js 安装完整。" >&2
    exit 1
  fi

  if [ -z "${TARGET}" ]; then
    prompt_target
  fi

  ensure_repo_dir

  if [ ! -f "${WANDA_HOME}/app/dist/core-runtime.js" ]; then
    echo "[WARN] 未检测到 Wanda 核心运行时：${WANDA_HOME}/app/dist/core-runtime.js" >&2
    echo "       脚本仍会继续部署桥接文件，但启动服务前请先安装并初始化 Wanda 核心。" >&2
  fi

  case "${TARGET}" in
    all)
      install_channel feishu
      install_channel weixin
      ;;
    feishu|weixin)
      install_channel "${TARGET}"
      ;;
  esac

  echo ""
  case ":${PATH}:" in
    *":${BIN_DIR}:"*)
      ;;
    *)
      echo "提示：检测到 ${BIN_DIR} 不在当前 PATH 中，请先执行："
      echo "  export PATH=\"\$HOME/.local/bin:\$PATH\""
      echo "  （建议同时写入 ~/.bashrc 或 ~/.zshrc 以便长期生效）"
      echo ""
      ;;
  esac

  case "${TARGET}" in
    all)
      echo "提示：若后台服务正在运行，请按需执行 wanda-feishu restart / wanda-weixin restart 使更新生效。"
      ;;
    feishu|weixin)
      echo "提示：若后台服务正在运行，请执行 wanda-${TARGET} restart 使更新生效。"
      ;;
  esac
}

main "$@"
