# Wanda Bridges — 飞书 & 微信机器人桥接套件

本仓库包含基于 Wanda 官方核心运行时（`~/.wanda/app/dist/core-runtime.js`）构建的两个独立 IM 桥接服务：

- **[feishu/](feishu/README.md)**（`wanda-feishu`）：飞书 / Lark 官方 WebSocket 长连接机器人，支持终端扫码一键建应用、自动配权限与事件回调、流式卡片回复、卡片按钮审批与提问、图片/文件双向收发，以及自动 Skill 沉淀（`auto-curator`）、`skill-curator` MCP、`/learn`、技能审批/一键回滚卡片和无头浏览器 MCP 接入指南。
- **[weixin/](weixin/README.md)**（`wanda-weixin`）：微信官方 iLink Bot 长轮询机器人（与 Hermes Agent / OpenClaw 相同的扫码协议），支持终端扫码一键连接与配对码验证、AES-128-ECB 加密 CDN 图片/视频/文件双向收发、微信语音转文字、实时「正在输入」状态、全套 Wanda 斜杠命令。

两个桥接与本机 Telegram Wanda **共用 `~/.wanda/workspace` 大脑**（`BOT.md`、`MEMORY.md`、`history/`、`.agents/skills/`、`shared/`），但拥有各自独立的状态目录（`~/.wanda/feishu/state/`、`~/.wanda/weixin/state/`）和独立的 systemd 用户服务，互不干扰。

---

## 环境要求

- Linux（支持 `systemd --user` 后台服务）
- Node.js `>= 24`
- 已在本机安装并配置好 Wanda 核心（`~/.wanda/app/dist/core-runtime.js`）

---

## 快速安装 / 更新

```bash
# 同时安装或更新飞书与微信桥接（不会覆盖已有的 .env 和 state/）
./install.sh

# 或仅安装/更新其中一个渠道
./install.sh feishu
./install.sh weixin
```

安装完成后，会自动创建 CLI 命令软链接到 `~/.local/bin/`：

- 飞书机器人：`wanda-feishu qr` -> 扫码新建/授权 -> 安装并启动 `wanda-feishu.service`
- 微信机器人：`wanda-weixin qr` -> 微信扫一扫连接 -> 安装并启动 `wanda-weixin.service`

---

## 常用运维命令

```bash
# 飞书
wanda-feishu doctor
wanda-feishu status | start | stop | restart
wanda-feishu logs -f

# 微信
wanda-weixin doctor
wanda-weixin status | start | stop | restart
wanda-weixin logs -f
```

---

## 运行单元测试

```bash
cd feishu && npm test
cd ../weixin && npm test
```

---

## 安全说明

- 所有密钥凭证（`FEISHU_APP_SECRET`、`WEIXIN_BOT_TOKEN`、`TELEGRAM_BOT_TOKEN` 等）仅保存在本机 `~/.wanda/<channel>/.env`（权限 `0600`），且在传入底层 Agent 子进程前会被自动剥离。
- 本仓库 `.gitignore` 已强制忽略所有 `.env` 与 `state/` 目录，请勿将任何个人凭证或运行态文件提交到 Git。
