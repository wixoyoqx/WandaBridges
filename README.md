# Wanda Bridges — 飞书 & 微信机器人桥接套件

本仓库包含基于 Wanda 核心运行时（`~/.wanda/app/dist/core-runtime.js`）构建的两个独立 IM 桥接服务：

- **[feishu/](feishu/README.md)**（`wanda-feishu`）：飞书 / Lark 官方 WebSocket 长连接机器人，支持终端扫码一键建应用、自动配权限与事件回调、流式卡片回复、垂直左对齐交互选单、卡片按钮审批（含 Session Allow）与提问、图片/文件/引用图片双向收发，以及自动 Skill 沉淀（`auto-curator`）、`skill-curator` MCP、`/learn`、技能审批/一键回滚卡片和无头浏览器 MCP 接入指南。
- **[weixin/](weixin/README.md)**（`wanda-weixin`）：微信官方 iLink Bot 长轮询机器人（与 Hermes Agent / OpenClaw 相同的扫码协议），支持终端扫码一键连接与配对码验证、AES-128-ECB 加密 CDN 图片/视频/文件双向收发、微信语音转文字、实时「正在输入」状态、全套 Wanda 斜杠命令。

两个桥接默认与本机 Telegram Wanda **共用 `~/.wanda/workspace` 大脑**（`BOT.md`、`MEMORY.md`、`history/`、`.agents/skills/`、`shared/`），但拥有各自独立的状态目录（`~/.wanda/feishu/state/`、`~/.wanda/weixin/state/`）和独立的 `systemd --user` 服务，互不干扰。**即使本机不启用 Telegram Wanda，也可以单独使用飞书或微信桥接。**

---

## 一、环境与前置准备（Checklist）

在安装前，请先确认目标 Linux 服务器满足以下条件：

- **操作系统**：Linux（推荐支持 `systemd --user`；Docker / WSL 等无 systemd 环境可改用前台 `run` 命令配合进程守护）
- **基础工具**：`git`、`npm` 与 **Node.js `>= 24`**
  - `install.sh` 会自动按顺序检测 `PATH`、`~/.local/bin/node`、`nvm`、`fnm`、`volta` 中的 Node.js 24+，并锁定写入生成的 CLI 包装脚本（避免交互 shell 与后台服务用到不同 Node 版本）。
- **Wanda 核心运行时**：确认 `~/.wanda/app/dist/core-runtime.js`（或自定义 `$WANDA_HOME/app/dist/core-runtime.js`）已安装就绪。
  - 若使用 **飞书桥接**，还需较新的 Wanda 核心（`feishu/src/wanda-core.js` 会额外导入 `dist/bridge/skills/*`、`dist/bridge/session/prompts.js`，以及 `dist/core/ndjson.js` 或旧版 `dist/acp-proxy/framing.js`）。
- **后端 Agent CLI**：默认使用 `agy`，请提前安装并完成登录验证：
  ```bash
  agy --version
  ```
  如使用其他后端，可在安装后通过 `.env` 中的 `AGENT_BACKEND` 指定。
- **配置 `PATH` 与后台常驻（`linger`）**：
  ```bash
  # 将 ~/.local/bin 加入当前及后续 shell 的 PATH
  export PATH="$HOME/.local/bin:$PATH"
  grep -qxF 'export PATH="$HOME/.local/bin:$PATH"' ~/.bashrc 2>/dev/null || echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc

  # 开启用户 linger，避免退出 SSH 后 systemd --user 后台机器人被结束
  # root 用户可直接执行: loginctl enable-linger root
  sudo loginctl enable-linger "$USER"
  ```

---

## 二、一键安装（推荐）

复制下面这一行命令到服务器终端运行：

```bash
curl -fsSL https://raw.githubusercontent.com/wixoyoqx/WandaBridges/main/install.sh | bash
```

在交互终端中运行后，会弹出菜单让你选择要安装的渠道：

```text
请选择要安装的 Wanda 桥接渠道：
  [1] 飞书 + 微信（全部，默认）
  [2] 仅飞书 (wanda-feishu)
  [3] 仅微信 (wanda-weixin)
```

> 跳过菜单直接传参（适合自动化或非交互环境）：在命令末尾加上 `-s -- all`、`-s -- feishu` 或 `-s -- weixin`（未传参且无交互终端时默认安装全部 `all`）。

<details>
<summary>或从源码手动安装（适合开发者 / 先审计再运行）</summary>

```bash
git clone https://github.com/wixoyoqx/WandaBridges.git ~/.wanda/src/WandaBridges && ~/.wanda/src/WandaBridges/install.sh
```

> 如需跳过菜单直接指定单个渠道，可在末尾加上 `feishu` 或 `weixin`。

</details>

`install.sh` 会自动完成以下动作：

1. 若通过 `curl | bash` 远程运行，会自动将仓库克隆（或更新）到 `~/.wanda/src/WandaBridges`（支持通过 `WANDA_BRIDGES_REPO_DIR` 自定义源码路径）；
2. 将应用代码同步至 `~/.wanda/<channel>/app/`（支持通过环境变量 `WANDA_HOME` 自定义根目录）；
3. 首次安装时从 `.env.example` 初始化 `~/.wanda/<channel>/.env`（权限 `0600`），**绝不覆盖已有 `.env` 或 `state/`**；
4. 在 `~/.wanda/<channel>/app/` 内执行 `npm ci` 安装依赖；
5. 在 `~/.local/bin/` 生成 `wanda-feishu` / `wanda-weixin` **CLI 包装脚本**（锁定检测到的 Node.js `>= 24` 路径并透传安装时的 `WANDA_HOME`）；
6. 若未检测到 `core-runtime.js` 或 `~/.local/bin` 不在 `PATH` 中，会输出对应提示。

> **提示**：`.env.example` 默认不再硬编码后端 CLI 路径（如 `/root/.local/bin/agy`），会自动从 `PATH` 查找。如果你的 `agy` 不在默认 `PATH` 中，请在 `~/.wanda/<channel>/.env` 中取消注释并填写绝对路径：
> ```ini
> AGY_BINARY=/你的实际路径/agy
> ```

---

## 三、接入渠道（按需选择）

- **飞书 / Lark 机器人**：
  ```bash
  wanda-feishu qr
  wanda-feishu doctor
  ```
  详见 **[`feishu/README.md`](feishu/README.md)**（含扫码新建/更新权限、手动建应用正确顺序、群聊开启、自动技能沉淀与 MCP 接入指南）。

- **微信 iLink 机器人**：
  ```bash
  wanda-weixin qr
  wanda-weixin doctor
  ```
  详见 **[`weixin/README.md`](weixin/README.md)**（含扫码与配对数字校验、白名单管理、手动配置与 Token 过期刷新）。

---

## 四、常用运维命令

```bash
# 飞书
wanda-feishu doctor
wanda-feishu status | start | stop | restart
wanda-feishu logs -f
wanda-feishu run       # 前台运行（调试或无 systemd 环境）

# 微信
wanda-weixin doctor
wanda-weixin status | start | stop | restart
wanda-weixin logs -f
wanda-weixin run       # 前台运行（调试或无 systemd 环境）
```

---

## 五、升级与更新

再次运行同一条一键安装命令（脚本会自动在 `~/.wanda/src/WandaBridges` 执行 `git pull --ff-only` 并重新部署）：

```bash
curl -fsSL https://raw.githubusercontent.com/wixoyoqx/WandaBridges/main/install.sh | bash
```

更新后重启你启用的后台服务即可生效：

```bash
wanda-feishu restart
wanda-weixin restart
```

> 若你是在自定义本地仓库目录中安装的，也可以在该目录执行 `git pull && ./install.sh` 后重启对应服务。

- `install.sh` 会保留原有 `.env` 与 `state/`，仅刷新应用代码与 `.env.example`。若新版本引入了可选环境变量，可对照 `~/.wanda/<channel>/.env.example` 按需补充（未填写项均使用默认行为）。
- 若服务器上更换了 Node.js 安装路径或修改了 `PATH`，请重新执行安装命令、再运行 `wanda-<channel> install && wanda-<channel> restart` 以刷新 systemd 服务文件中的 `ExecStart` 和 `PATH`。

---

## 六、常见安装排障

| 现象 | 原因与处理 |
| --- | --- |
| `wanda-feishu: command not found` | `~/.local/bin` 未加入 `PATH`。执行 `export PATH="$HOME/.local/bin:$PATH"` 并写入 `~/.bashrc` 或 `~/.zshrc`。 |
| `install.sh` 提示未找到 Node.js `>= 24` | 先通过官网、`nvm`、`fnm` 或 `volta` 安装 Node.js 24+，再重新运行 `./install.sh`。 |
| `systemctl --user` 报 `Failed to connect to bus` | 常见于 `su` 切换用户或缺少 `XDG_RUNTIME_DIR`。建议直接用目标用户 SSH 登录；临时执行时可加 `export XDG_RUNTIME_DIR="/run/user/$(id -u)"`。 |
| 退出 SSH 后机器人离线 | 未开启 user linger。执行 `sudo loginctl enable-linger "$USER"`（root 用户直接 `loginctl enable-linger root`）后重启服务。 |
| Docker / WSL 等无 systemd 环境 | 跳过 `install` / `start`，直接使用 `wanda-feishu run` 或 `wanda-weixin run` 配合 `tmux`、`screen` 或 `supervisord` 托管。 |
| `doctor` 提示后端 CLI 检查失败 | 确认 `which agy` 正常且已完成登录；若 `agy` 不在默认 `PATH` 中，在 `~/.wanda/<channel>/.env` 中显式设置 `AGY_BINARY`。 |
| `doctor` 提示无法加载 Wanda 核心运行时 | 确认 `~/.wanda/app/dist/core-runtime.js`（或 `$WANDA_HOME/app/dist/core-runtime.js`）存在，且飞书所需核心模块完整。 |

---

## 七、运行单元测试

```bash
cd feishu && npm ci --no-audit --no-fund && npm test
cd ../weixin && npm ci --no-audit --no-fund && npm test
```

> 若已在仓库内安装过依赖（存在 `node_modules/`），可直接运行 `npm test`。

---

## 八、彻底卸载

`uninstall` 仅卸载 `systemd --user` 服务，不会删除配置与数据。如需彻底清理某个渠道（以下以 `feishu` 为例，微信替换为 `weixin`）：

```bash
# 1. 停止并卸载 systemd 用户服务
wanda-feishu uninstall

# 2. 移除 CLI 包装脚本与该渠道独立目录（保留 ~/.wanda/workspace 共享大脑）
rm -f "$HOME/.local/bin/wanda-feishu"
rm -rf "$HOME/.wanda/feishu"
```

如果两个渠道都已卸载且不再使用，也可顺手清理一键安装拉取的源码缓存：`rm -rf "$HOME/.wanda/src/WandaBridges"`。

如果之前为飞书注册过 Antigravity MCP（如 `skill-curator`、`browser`），可按需使用 `agy mcp remove <名称>` 移除。

---

## 九、安全说明

- 所有密钥凭证（`FEISHU_APP_SECRET`、`WEIXIN_BOT_TOKEN`、`TELEGRAM_BOT_TOKEN` 等）仅保存在本机 `~/.wanda/<channel>/.env`（权限 `0600`），且在传入底层 Agent 子进程前会被自动剥离。
- 本仓库 `.gitignore` 已强制忽略所有 `.env`、`state/` 与 `node_modules/` 目录，请勿将任何个人凭证或运行态文件提交到 Git。
