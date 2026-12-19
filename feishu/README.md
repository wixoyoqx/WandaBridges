# Wanda 飞书机器人接入指南

本桥接服务基于 Wanda 官方核心运行时 (`~/.wanda/app/dist/core-runtime.js`) 与飞书官方 Node SDK (`@larksuiteoapi/node-sdk`) 构建：

- **接入模式**：飞书开放平台 **WebSocket 长连接**（无需公网域名、HTTPS 证书或反向代理）
- **一键扫码建机器人**：基于飞书官方 `registerApp`（RFC 8628 Device Flow），终端直接生成二维码，手机飞书扫码即可自动创建机器人、批量预填所需权限与事件/回调、自动写入 `App ID`、`App Secret`、区域与本人 `open_id` 白名单
- **大脑共享**：与本机 Telegram Wanda 共用 `~/.wanda/workspace`（`BOT.md`、`MEMORY.md`、`history/`、`.agents/skills/`、`shared/`），同时使用独立状态目录 `~/.wanda/feishu/state/` 与独立 systemd 服务，互不干扰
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
5. 按提示一键安装/重启后台服务即可生效，打开飞书搜索机器人名称发消息测试。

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

若企业策略禁用扫码建应用，可使用传统手动模式：

1. 登录 [飞书开放平台](https://open.feishu.cn/app) -> **创建企业自建应用**。
2. 在「**凭证与基础信息**」页复制 **App ID**（`cli_` 开头）和 **App Secret**。
3. 在「**添加应用能力**」中开启 **机器人**。
4. 在「**权限管理**」中批量开通上述 7 项应用身份权限。
5. 在「**事件与回调**」->「**事件配置**」中选择 **使用 长连接 接收事件**，添加 `im.message.receive_v1`。
6. 在「**事件与回调**」->「**回调配置**」中选择 **使用 长连接 接收回调**，添加 `card.action.trigger`。
7. 在「**版本管理与发布**」中创建版本并发布。
8. 在服务器运行手动配置：
   ```bash
   wanda-feishu init --manual
   wanda-feishu doctor
   wanda-feishu start
   ```

---

## 三、常用运维命令

| 命令 | 说明 |
| --- | --- |
| `wanda-feishu qr` | 直接弹出二维码，扫码一键新建飞书机器人并自动配置权限与凭证 |
| `wanda-feishu init` | 交互式向导（支持扫码新建、扫码更新已有应用权限、手动输入） |
| `wanda-feishu doctor` | 检查 Node、Wanda 核心、后端 CLI、凭据与服务状态 |
| `wanda-feishu run` | 前台试跑并实时输出日志 |
| `wanda-feishu start` / `stop` / `restart` | 启动 / 停止 / 重启后台服务 |
| `wanda-feishu status` | 查看 systemd 服务状态 |
| `wanda-feishu logs -f` | 实时跟踪日志 |
| `wanda-feishu install` / `uninstall` | 重装 / 卸载 systemd 用户服务 |

---

## 四、飞书内可用斜杠命令

在飞书私聊中发送 `/help` 可随时查看全部命令，支持：
`/new`、`/cancel`、`/status`、`/model`、`/effort`、`/mode`、`/cwd`、`/sessions`、`/resume`、`/compact`、`/btw`、`/bg`、`/queue`、`/skills`、`/learn`、`/memory`、`/history`、`/send`、`/approve`、`/commands`、`/whoami`。

也支持直接发送图片、文件，以及引用历史消息进行追问。

---

## 五、自动 Skill 沉淀、交互卡片与 MCP 闭环

- **结构化技能 MCP（`skill-curator`）**：通过 `src/skill-curator-mcp.js` 暴露 `skill_list`、`skill_read`、`skill_search`、`skill_propose`、`skill_proposals`、`skill_history`，复用 Wanda 原生 `SkillProposalService`。支持在当前会话通过 `skill_read` 立即读取新技能，无需等待 `/new`。
- **后台自动沉淀引擎（`src/auto-curator.js`）**：每轮交互结束后按确定性规则（默认 ≥5 次工具调用、出现排障修复、或已用技能出现报错/纠偏）异步调用 `agy --mode plan --sandbox --no-server --output-format json -p ...` 进行严格 JSON 决策，支持两种模式（通过 `/skills auto` 动态切换并持久化到 `state/auto-skill-prefs.json`）：
  - `propose`（默认）：生成待审提案并发送飞书交互审批卡片；
  - `auto_md`：纯 `SKILL.md` 且无风险/缩减警告时自动落盘，并发送带「查看全文 / 一键回滚」按钮的通知卡；涉及脚本或风险警告时自动降级为审批卡。
- **飞书卡片 2.0 闭环**：支持 `/skills`（`list` / `proposals` / `show` / `approve` / `reject` / `history` / `rollback` / `audit` / `draft` / `use` / `auto`）与 `/learn <路径 | URL | 主题>`；提案卡可一键「批准并写入 / 拒绝」，批准后原地更新为「查看全文 / 撤销回滚」。
- **可选环境变量**（见 `.env.example`）：`FEISHU_AUTO_SKILL_ENABLED`、`FEISHU_AUTO_SKILL_MODE`（`propose|auto_md`）、`FEISHU_AUTO_SKILL_MIN_TOOLS`、`FEISHU_AUTO_SKILL_COOLDOWN_SEC`、`FEISHU_AUTO_SKILL_MODEL`、`FEISHU_AUTO_SKILL_TIMEOUT_SEC`。

### 注册 Antigravity MCP（可选）

```bash
# 1. 注册 skill-curator MCP
agy mcp add \
  --env DEFAULT_CWD="$HOME/.wanda/workspace" \
  --env ALLOWED_CWD_ROOTS="$HOME/.wanda/workspace" \
  --env STATE_FILE="$HOME/.wanda/feishu/state/state.json" \
  skill-curator -- /usr/bin/node "$HOME/.wanda/feishu/app/src/skill-curator-mcp.js"

# 2. 如需无头浏览器截图与网页交互，安装 @playwright/mcp + Chromium 后注册 browser MCP
mkdir -p "$HOME/.wanda/browser-mcp" "$HOME/.wanda/workspace/.wanda-browser"
(cd "$HOME/.wanda/browser-mcp" && npm init -y && npm install @playwright/mcp playwright && npx playwright install chromium && npx playwright install-deps chromium)
CHROME_BIN=$(find "$HOME/.cache/ms-playwright" -maxdepth 4 -type f -name chrome | head -n 1)
agy mcp add browser -- \
  "$HOME/.wanda/browser-mcp/node_modules/.bin/playwright-mcp" \
  --headless --no-sandbox \
  --executable-path "$CHROME_BIN" \
  --output-dir "$HOME/.wanda/workspace/.wanda-browser" \
  --viewport-size 1280x800
```

注册完成后执行 `wanda-feishu restart`，并在飞书内发送 `/new` 开启新会话加载 MCP。
