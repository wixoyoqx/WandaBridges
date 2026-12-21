# Wanda 微信机器人接入指南

> **前置安装**：请先按仓库根目录 [`../README.md`](../README.md) 准备好环境（Node.js `>= 24`、Wanda 核心运行时、后端 CLI、`loginctl enable-linger` 及 `PATH`），然后执行以下命令一键安装 `wanda-weixin`（或在本地仓库目录运行 `./install.sh weixin`）：
>
> ```bash
> curl -fsSL https://raw.githubusercontent.com/wixoyoqx/WandaBridges/main/install.sh | bash -s -- weixin
> ```

本桥接服务基于 Wanda 核心运行时 (`~/.wanda/app/dist/core-runtime.js`) 与腾讯微信官方 **iLink Bot 协议**（与 Hermes Agent / OpenClaw 相同的个人微信扫码接入协议）构建：

- **接入模式**：微信官方 iLink **HTTPS 长轮询**（无需公网域名、HTTPS 证书或反向代理）
- **一键扫码连接**：终端直接生成二维码，手机微信扫一扫确认（如触发安全校验支持终端输入配对数字）即可自动写入 `WEIXIN_BOT_TOKEN`、`WEIXIN_ACCOUNT_ID`、`WEIXIN_BASE_URL` 与你的 `WEIXIN_ALLOWED_USER_IDS` 白名单
- **大脑共享**：默认与本机 Telegram / 飞书 Wanda 共用 `~/.wanda/workspace`（`BOT.md`、`MEMORY.md`、`history/`、`.agents/skills/`、`shared/`），同时使用完全独立的状态目录 `~/.wanda/weixin/state/` 与独立的 `wanda-weixin.service`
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
5. 按提示确认安装并启动后台服务 `wanda-weixin.service`，随后运行健康检查确认状态：
   ```bash
   wanda-weixin doctor
   ```
   随后即可直接在手机微信中与 Wanda 对话（如发送 `/status` 或「你好」）。

### 扫码常用可选参数

```bash
# 指定自定义 iLink 接口地址（默认 https://ilinkai.weixin.qq.com）
wanda-weixin qr --base-url https://ilinkai.weixin.qq.com

# 指定 bot_type（默认 3）
wanda-weixin qr --bot-type 3

# 绑定完成后不询问，直接重启（或不重启）后台服务
wanda-weixin qr --restart
wanda-weixin qr --no-restart
```

---

## 二、白名单管理与手动配置

- **交互修改私聊白名单**：
  ```bash
  wanda-weixin init --whitelist
  ```
  也可直接编辑 `~/.wanda/weixin/.env` 中的 `WEIXIN_ALLOWED_USER_IDS`（多个 `ilink_user_id` 用英文逗号分隔），修改后执行 `wanda-weixin restart`。
- **获取他人或本人 `ilink_user_id`**：若 `WEIXIN_ALLOWED_USER_IDS` 留空，机器人会默认拦截所有消息，并在用户首次发来私聊时自动回复其 `ilink_user_id` 提示，方便填入白名单。
- **手动填入凭证（备用方式）**：
  ```bash
  wanda-weixin init --manual
  wanda-weixin doctor
  wanda-weixin install && wanda-weixin start
  ```

> 后端 CLI 路径说明：`.env` 默认自动从 `PATH` 查找 `agy`。如不在默认 `PATH` 中，请在 `~/.wanda/weixin/.env` 中取消注释并填写 `AGY_BINARY` 的绝对路径。

### 每日定时重置会话（可选）

可在 `~/.wanda/weixin/.env` 中按固定钟点开启每日自动日切重置（留空或填 `off` 关闭），修改后执行 `wanda-weixin restart` 生效：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `WEIXIN_DAILY_RESET_TIME` | 空（关闭） | 每日定时重置会话的 24 小时制时间（如 `05:00`）；跨过该钟点后的下一条空闲消息自动开启新会话 |
| `WEIXIN_DAILY_RESET_TZ` | `Asia/Shanghai` | 每日定时重置使用的 IANA 时区名称 |
| `WEIXIN_DAILY_RESET_NOTIFY` | `true` | 触发每日自动重置时是否发送轻量提示消息（`false` 为静默重置） |

---

## 三、常用运维命令

| 命令 | 说明 |
| --- | --- |
| `wanda-weixin qr` | 弹出二维码，扫码一键连接或重新绑定微信机器人 |
| `wanda-weixin init` | 交互式配置向导（扫码连接 / 手动填 Token / 修改白名单） |
| `wanda-weixin doctor` | 检查 Node、Wanda 核心、后端 CLI、凭据、隔离状态与服务状态 |
| `wanda-weixin run` | 前台试跑并实时输出日志（无 systemd / Docker 环境也可配合 `tmux` 或 `supervisord` 使用） |
| `wanda-weixin start` / `stop` / `restart` | 启动 / 停止 / 重启后台服务 |
| `wanda-weixin status` | 查看 systemd 用户服务状态 |
| `wanda-weixin logs -f` | 实时跟踪日志 |
| `wanda-weixin install` / `uninstall` | 安装 / 卸载 systemd 用户服务 |

> 提示：如果后续日志提示 `weixin_token_expired`（`errcode=-14`），只需重新运行 `wanda-weixin qr` 扫码刷新 Token 并重启服务即可。

---

## 四、微信内可用斜杠命令与交互能力

在微信中发送 `/help` 可随时查看全部命令，支持：
`/new`、`/cancel`、`/status`、`/model`、`/effort`、`/mode`、`/cwd`、`/sessions`、`/resume`、`/compact`、`/btw`、`/bg`、`/queue`、`/memory`、`/history`、`/send`、`/approve`、`/answer`、`/commands`、`/whoami`。

- 当 Wanda 请求工具权限审批或提出选项问题时，可直接回复选项序号（如 `1` 或多选 `1,3`），也可使用 `/approve <序号>` 或 `/answer <序号|1,3|cancel>`。
- 也支持直接发送图片、文件、语音（自动读取微信转文字）以及引用历史消息进行追问。
