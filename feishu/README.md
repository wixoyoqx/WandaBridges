# Wanda 飞书机器人接入指南

> **前置安装**：请先按仓库根目录 [`../README.md`](../README.md) 准备好环境（Node.js `>= 24`、Wanda 核心运行时、后端 CLI、`loginctl enable-linger` 及 `PATH`），然后执行以下命令一键安装 `wanda-feishu`（或在本地仓库目录运行 `./install.sh feishu`）：
>
> ```bash
> curl -fsSL https://raw.githubusercontent.com/wixoyoqx/WandaBridges/main/install.sh | bash -s -- feishu
> ```

本桥接服务基于 Wanda 核心运行时 (`~/.wanda/app/dist/core-runtime.js`) 与飞书官方 Node SDK (`@larksuiteoapi/node-sdk`) 构建：

- **接入模式**：飞书开放平台 **WebSocket 长连接**（无需公网域名、HTTPS 证书或反向代理）
- **一键扫码建机器人**：基于飞书官方 `registerApp`（RFC 8628 Device Flow），终端直接生成二维码，手机飞书扫码即可自动创建机器人、批量预填所需权限与事件/回调、自动写入 `App ID`、`App Secret`、区域与本人 `open_id` 白名单
- **大脑共享**：默认与本机 Telegram / 微信 Wanda 共用 `~/.wanda/workspace`（`BOT.md`、`MEMORY.md`、`history/`、`.agents/skills/`、`shared/`），同时使用独立状态目录 `~/.wanda/feishu/state/` 与独立 `systemd --user` 服务，互不干扰
- **安全边界**：默认仅允许私聊 + `open_id` 白名单；飞书凭证自动脱敏且不会注入底层 Agent 子进程

---

## 一、快速接入：扫码一键新建飞书机器人（推荐）

只需一条命令，无需手动打开飞书开放平台后台复制各种 Key：

```bash
wanda-feishu qr
```

（或运行交互式向导 `wanda-feishu init`，默认第一项即为扫码一键新建。）

### 扫码流程

1. 终端自动生成高对比度二维码（同时附带备用直达链接）。
2. 打开手机 **飞书 / Lark App** -> 右上角 `+` -> **扫一扫**，扫描终端二维码。
3. 在手机确认页点击 **立即创建 / 确认授权**（可按需修改机器人名称与头像）。
4. 授权完成后，CLI 会自动完成以下配置并写入 `~/.wanda/feishu/.env`（`chmod 600`）：
   - 自动创建企业自建应用并开启 **机器人能力** 与 **WebSocket 长连接**
   - 自动开通 Wanda 所需的最小应用身份权限（共 7 项）：
     - `im:message` — 获取与发送单聊、群组消息
     - `im:message.p2p_msg:readonly` — 读取用户发给机器人的单聊消息
     - `im:message.group_at_msg:readonly` — 接收群聊中 @ 机器人消息（可选开启群聊时使用）
     - `im:message:send_as_bot` — 以应用的身份发消息
     - `im:message:update` — 更新已发送的卡片消息（用于流式输出与审批状态刷新）
     - `im:resource` — 获取与上传图片或文件资源（用于收发图片与文件）
     - `im:message.reactions:write_only` — 在收到消息时添加/移除「处理中」表情回复
   - 自动预填事件订阅 **`im.message.receive_v1`** 与卡片回调 **`card.action.trigger`**
   - 自动写入 `FEISHU_APP_ID`、`FEISHU_APP_SECRET`、`FEISHU_DOMAIN`（自动识别 `feishu` / `lark`）以及你的 **`FEISHU_ALLOWED_OPEN_IDS`**
5. 按提示一键安装/重启后台服务即可生效，随后运行以下检查确认各项状态正常：
   ```bash
   wanda-feishu doctor
   ```
   打开飞书搜索机器人名称发消息测试（如 `/status` 或「你好」）。

### 扫码常用进阶选项

```bash
# 自定义机器人预设名称
wanda-feishu qr --name "我的Wanda"

# 为已有飞书应用扫码补齐缺失的权限与事件回调（省略 App ID 时自动使用当前 .env）
wanda-feishu init --update
wanda-feishu init --update cli_xxxxxxxxxxxxxxxx

# 指定海外版 Lark（国内版扫码时识别到海外租户也会自动切换）
wanda-feishu qr --domain lark

# 保留飞书官方 PersonalAgent 默认模板权限并叠加 Wanda 权限
wanda-feishu qr --preset

# 配置完成后不询问，直接重启（或不重启）后台服务
wanda-feishu qr --restart
wanda-feishu qr --no-restart
```

> 提示：如果所在企业开启了自建应用发布审核，扫码后飞书会提示需管理员审批；请等待或联系管理员在「飞书管理后台 -> 工作台 -> 应用审核」通过后即可使用。

---

## 二、备用方式：手动在飞书开放平台配置

若企业策略禁用扫码建应用，可使用手动模式。**注意第 5、6 步顺序：飞书开放平台保存「长连接」事件/回调配置时会校验客户端是否在线，必须先在服务器启动机器人建立连接，再去后台保存配置。**

1. 登录 [飞书开放平台](https://open.feishu.cn/app) -> **创建企业自建应用**。
2. 在「**凭证与基础信息**」页复制 **App ID**（`cli_` 开头）和 **App Secret**。
3. 在「**添加应用能力**」中开启 **机器人**。
4. 在「**权限管理**」中批量开通第一节列出的 **7 项应用身份权限**。
5. 先在服务器写入凭证并启动机器人（`open_id` 可先留空，稍后发消息获取）：
   ```bash
   wanda-feishu init --manual
   wanda-feishu doctor
   wanda-feishu install && wanda-feishu start
   # 无 systemd 环境改为前台试跑：wanda-feishu run
   ```
   确认日志中出现 `feishu_ws_ready`（可通过 `wanda-feishu logs -n 20` 查看），说明 WebSocket 长连接已建立。
6. 回到飞书开放平台：
   - 在「**事件与回调**」->「**事件配置**」中选择 **使用 长连接 接收事件**，添加 `im.message.receive_v1` 并保存；
   - 在「**事件与回调**」->「**回调配置**」中选择 **使用 长连接 接收回调**，添加 `card.action.trigger` 并保存。
7. 在「**版本管理与发布**」中创建版本并发布（如企业需审批，等待管理员通过）。
8. 若第 5 步留空了 `FEISHU_ALLOWED_OPEN_IDS`，在飞书私聊中给机器人发送任意消息，机器人会自动回复你的 `open_id`；将其填入 `~/.wanda/feishu/.env` 的 `FEISHU_ALLOWED_OPEN_IDS` 后执行 `wanda-feishu restart` 生效。

---

## 三、常用配置说明（`~/.wanda/feishu/.env`）

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `FEISHU_ALLOWED_OPEN_IDS` | 空 | 允许对话的飞书 `open_id` 白名单（逗号分隔）；留空时默认拦截所有消息并回复本人 `open_id` |
| `FEISHU_ALLOW_GROUP` | `false` | 设为 `true` 后允许在群聊中 `@机器人` 触发对话（仍受白名单校验） |
| `FEISHU_DOMAIN` | `feishu` | 国内版填 `feishu`，海外版 Lark 填 `lark` |
| `AGENT_BACKEND` | `agy` | 底层 Agent 后端名称 |
| `AGY_BINARY` | 自动查 `PATH` | 后端 CLI 绝对路径；不在默认 `PATH` 中时取消注释并填写（如 `~/.local/bin/agy`） |
| `FEISHU_AUTO_SKILL_ENABLED` | `true` | 是否启用后台自动技能沉淀（`auto-curator`） |
| `FEISHU_AUTO_SKILL_MODE` | `propose` | `propose`（弹审批卡片）或 `auto_md`（纯 `SKILL.md` 无警告自动落盘并附回滚卡）；可通过 `/skills auto` 动态切换 |
| `FEISHU_AUTO_SKILL_MIN_TOOLS` | `5` | 触发自动沉淀评估的最小工具调用次数 |
| `FEISHU_AUTO_SKILL_COOLDOWN_SEC` | `180` | 同一会话两次自动评估的冷却时间（秒） |
| `FEISHU_AUTO_SKILL_MODEL` | `gemini-4-hydrogen-medium` | `auto-curator` 调用 `agy` 时使用的模型 |
| `FEISHU_AUTO_SKILL_TIMEOUT_SEC` | `90` | 自动评估超时时间（秒） |
| `FEISHU_DAILY_RESET_TIME` | 空（关闭） | 每日定时重置会话的 24 小时制时间（如 `05:00`），留空或填 `off` 关闭；跨过该钟点后的下一条空闲消息自动开启新会话 |
| `FEISHU_DAILY_RESET_TZ` | `Asia/Shanghai` | 每日定时重置使用的 IANA 时区名称 |
| `FEISHU_DAILY_RESET_NOTIFY` | `true` | 触发每日自动重置时是否发送轻量提示消息（`false` 为静默重置） |

修改 `.env` 后需执行 `wanda-feishu restart` 生效；`/skills auto` 切换会持久化到 `state/auto-skill-prefs.json`，无需改 `.env`。

---

## 四、常用运维命令

| 命令 | 说明 |
| --- | --- |
| `wanda-feishu qr` | 直接弹出二维码，扫码一键新建飞书机器人并自动配置权限与凭证 |
| `wanda-feishu init` | 交互式向导（支持扫码新建、扫码更新已有应用权限、手动输入） |
| `wanda-feishu doctor` | 检查 Node、Wanda 核心、后端 CLI、凭据、隔离状态与服务状态 |
| `wanda-feishu run` | 前台试跑并实时输出日志（无 systemd / Docker 环境也可配合 `tmux` 或 `supervisord` 使用） |
| `wanda-feishu start` / `stop` / `restart` | 启动 / 停止 / 重启后台服务 |
| `wanda-feishu status` | 查看 systemd 用户服务状态 |
| `wanda-feishu logs -f` | 实时跟踪日志 |
| `wanda-feishu install` / `uninstall` | 重装 / 卸载 systemd 用户服务 |

---

## 五、飞书内可用斜杠命令与交互能力

在飞书私聊中发送 `/help` 可随时查看全部命令：
`/new`、`/cancel`、`/status`、`/model`、`/effort`、`/mode`、`/cwd`、`/sessions`、`/resume`、`/compact`、`/btw`、`/bg`、`/queue`、`/skills`、`/learn`、`/memory`、`/history`、`/send`、`/approve`、`/commands`、`/whoami`。

交互亮点：
- **流式卡片回复与竖排配置选单**：`/model`、`/effort`、`/mode` 提供垂直左对齐按钮选单卡片，点击即切换。
- **权限审批卡片**：支持单次允许 / 拒绝，以及 **Session Allow** 本会话自动放行（也可发送 `/approve <序号 | session | reset>` 控制）。
- **富媒体与引用追问**：支持直接发送图片、文件，引用历史消息追问时会自动下载被引用消息（含帖子、卡片、合并转发）中的图片一并传给模型。
- **技能闭环**：`/skills`（`list` / `proposals` / `show` / `approve` / `reject` / `history` / `rollback` / `audit` / `draft` / `use` / `auto`）与 `/learn <路径 | URL | 主题>`。

---

## 六、自动 Skill 沉淀与 Antigravity MCP 接入（可选增强，使用 `agy` 推荐开启）

不注册下方 MCP 也可以正常收发消息和聊天，但飞书桥接的系统提示词默认会引导模型使用 `skill-curator` 和 `browser` 两个 MCP；如果你使用 `agy` 后端并希望完整体验对应能力，建议按需注册：

- **`skill-curator` MCP**（`src/skill-curator-mcp.js`）：暴露 `skill_list`、`skill_read`、`skill_search`、`skill_propose`、`skill_proposals`、`skill_history`，复用 Wanda 原生 `SkillProposalService`。支持在当前会话用 `skill_read` 立即读取新技能，无需等待 `/new`，并通过 `[[skill-proposal: <id>]]` 在飞书渲染一键审批 / 撤销回滚卡片。
- **`browser` MCP**（`@playwright/mcp`）：提供无头 Chromium 网页浏览、表单交互与截图能力（截图保存到 `.wanda-browser/` 并回传飞书）。
- **后台自动沉淀引擎（`src/auto-curator.js`）**：每轮交互结束后按规则（默认 ≥5 次工具调用、出现排障修复、或已用技能报错/纠偏）异步调用 `agy --mode plan --sandbox --no-server --output-format json -p ...` 决策是否提炼技能。
  > **说明**：`auto-curator` 仅支持 `agy` 后端，默认模型为 `gemini-4-hydrogen-medium`。如果使用的是其他后端，或当前账号不可用该模型，可在 `.env` 中修改 `FEISHU_AUTO_SKILL_MODEL`，或设置 `FEISHU_AUTO_SKILL_ENABLED=false`（也可在飞书发送 `/skills auto off` 立即关闭）。

### 注册 MCP 命令

```bash
# 确认使用 Node.js >= 24 的实际路径（不要写死 /usr/bin/node）
NODE_BIN="$(command -v node)"
echo "Using NODE_BIN=$NODE_BIN ($("$NODE_BIN" -v))"
WANDA_HOME="${WANDA_HOME:-$HOME/.wanda}"

# 1. 注册 skill-curator MCP
agy mcp add \
  --env DEFAULT_CWD="$WANDA_HOME/workspace" \
  --env ALLOWED_CWD_ROOTS="$WANDA_HOME/workspace" \
  --env STATE_FILE="$WANDA_HOME/feishu/state/state.json" \
  skill-curator -- "$NODE_BIN" "$WANDA_HOME/feishu/app/src/skill-curator-mcp.js"

# 2. 如需无头浏览器截图与网页交互，安装 @playwright/mcp + Chromium 后注册 browser MCP
# 注意：非 root 用户执行 install-deps 时需在命令前加 sudo
mkdir -p "$WANDA_HOME/browser-mcp" "$WANDA_HOME/workspace/.wanda-browser"
(
  cd "$WANDA_HOME/browser-mcp" &&
  npm init -y &&
  npm install @playwright/mcp playwright &&
  npx playwright install chromium &&
  if [ "$(id -u)" -eq 0 ]; then npx playwright install-deps chromium; else sudo npx playwright install-deps chromium; fi
)
CHROME_BIN="$(find "$HOME/.cache/ms-playwright" -maxdepth 4 -type f -name chrome 2>/dev/null | head -n 1 || true)"
if [ -z "$CHROME_BIN" ]; then
  echo "错误：未在 $HOME/.cache/ms-playwright 找到 Chromium 可执行文件，请检查上方安装输出。" >&2
else
  agy mcp add browser -- \
    "$WANDA_HOME/browser-mcp/node_modules/.bin/playwright-mcp" \
    --headless --no-sandbox \
    --executable-path "$CHROME_BIN" \
    --output-dir "$WANDA_HOME/workspace/.wanda-browser" \
    --viewport-size 1280x800
fi
```

注册完成后执行 `wanda-feishu restart`，并在飞书内发送 `/new` 开启新会话加载 MCP。
