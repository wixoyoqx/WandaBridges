# Wanda 微信机器人接入指南

本桥接服务基于 Wanda 官方核心运行时 (`~/.wanda/app/dist/core-runtime.js`) 与腾讯微信官方 **iLink Bot 协议**（与 Hermes Agent / OpenClaw 相同的个人微信扫码接入协议）构建：

- **接入模式**：微信官方 iLink **HTTPS 长轮询**（无需公网域名、HTTPS 证书或反向代理）
- **一键扫码连接**：终端直接生成二维码，手机微信扫一扫确认（如触发安全校验支持终端输入配对数字）即可自动写入 `WEIXIN_BOT_TOKEN`、`WEIXIN_ACCOUNT_ID`、`WEIXIN_BASE_URL` 与你的 `WEIXIN_ALLOWED_USER_IDS` 白名单
- **大脑共享**：与本机 Telegram / 飞书 Wanda 共用 `~/.wanda/workspace`（`BOT.md`、`MEMORY.md`、`history/`、`.agents/skills/`、`shared/`），同时使用完全独立的状态目录 `~/.wanda/weixin/state/` 与独立的 `wanda-weixin.service`
- **完整能力**：支持文字、微信语音转文字、引用回复、AES-128-ECB 加密图片/文件收发、实时「正在输入」提示、权限审批与提问交互、以及全部 Wanda 斜杠命令
- **安全边界**：默认仅允许白名单内的微信用户对话；所有微信/飞书/Telegram 密钥自动脱敏且不会注入底层 Agent 子进程

---

## 一、快速接入：微信扫码一键连接（推荐）

在服务器终端执行：

```bash
wanda-weixin qr
```

（或运行交互式向导 `wanda-weixin init`，默认第 1 项即为微信扫码连接。）

### 扫码步骤

1. 终端自动输出高对比度二维码（同时附带备用直达链接）。
2. 打开手机 **微信** -> 右上角 `+` -> **扫一扫**，扫描终端二维码。
3. 在手机微信端点击 **确认连接**（如果微信端弹出配对数字校验，按终端提示输入手机上显示的数字回车即可）。
4. 绑定成功后，CLI 自动将凭证与本人 `ilink_user_id` 写入 `~/.wanda/weixin/.env`（权限 `0600`）。
5. 按提示确认安装并启动后台服务 `wanda-weixin.service`，随后即可直接在微信中与 Wanda 对话。

---

## 二、常用运维命令

| 命令 | 说明 |
| --- | --- |
| `wanda-weixin qr` | 弹出二维码，扫码一键连接或重新绑定微信机器人 |
| `wanda-weixin init` | 交互式配置向导（扫码连接 / 手动填 Token / 修改白名单） |
| `wanda-weixin doctor` | 检查 Node、Wanda 核心、后端 CLI、凭据、隔离状态与服务状态 |
| `wanda-weixin run` | 前台试跑并实时输出日志 |
| `wanda-weixin start` / `stop` / `restart` | 启动 / 停止 / 重启后台服务 |
| `wanda-weixin status` | 查看 systemd 用户服务状态 |
| `wanda-weixin logs -f` | 实时跟踪日志 |
| `wanda-weixin install` / `uninstall` | 安装 / 卸载 systemd 用户服务 |

> 提示：如果后续日志提示 `weixin_token_expired`（`errcode=-14`），只需重新运行 `wanda-weixin qr` 扫码刷新 Token 并重启服务即可。

---

## 三、微信内可用斜杠命令

在微信中发送 `/help` 可随时查看全部命令，支持：
`/new`、`/cancel`、`/status`、`/model`、`/effort`、`/mode`、`/cwd`、`/sessions`、`/resume`、`/compact`、`/btw`、`/bg`、`/queue`、`/memory`、`/history`、`/send`、`/approve`、`/answer`、`/commands`、`/whoami`。

- 当 Wanda 请求工具权限审批或提出选项问题时，可直接回复选项序号（如 `1` 或多选 `1,3`），也可使用 `/approve <序号>` 或 `/answer <序号|cancel>`。
- 也支持直接发送图片、文件、语音（自动读取微信转文字）以及引用历史消息进行追问。
