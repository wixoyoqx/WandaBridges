#!/usr/bin/env node
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_BACKEND,
  backendCli,
  canonicalPath,
  readWandaVersion,
} from "./wanda-core.js";
import {
  DEFAULT_WEIXIN_BASE_URL,
  DEFAULT_WEIXIN_BOT_TYPE,
  loadWeixinConfig,
  parseAllowedUserIds,
} from "./config.js";
import {
  formatLoginError,
  maskSecret,
  mergeAllowedUserIds,
  runQrOnboarding,
} from "./onboarding.js";

const HOME = homedir();
const DEFAULT_WANDA_HOME = resolve(HOME, ".wanda");
const expandTilde = (p) => p.replace(/^~(?=\/|$)/, HOME);
const WANDA_HOME = process.env.WANDA_HOME?.trim()
  ? resolve(expandTilde(process.env.WANDA_HOME.trim()))
  : DEFAULT_WANDA_HOME;
const WEIXIN_DIR = resolve(WANDA_HOME, "weixin");
const ENV_FILE = resolve(WEIXIN_DIR, ".env");
const ENV_EXAMPLE_FILE = resolve(WEIXIN_DIR, ".env.example");
const APP_DIR = resolve(WEIXIN_DIR, "app");
const ENTRY_FILE = resolve(APP_DIR, "src/index.js");
const SERVICE_NAME = "wanda-weixin.service";
const SERVICE_FILE = resolve(HOME, ".config/systemd/user", SERVICE_NAME);

export function parseEnvFile(file) {
  if (!existsSync(file)) return {};
  const out = {};
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function upsertEnvValue(content, key, value) {
  const escaped = /[\s#"']/.test(value) ? JSON.stringify(value) : value;
  const line = `${key}=${escaped}`;
  const re = new RegExp(`^${key}=.*$`, "m");
  if (re.test(content)) {
    return content.replace(re, line);
  }
  return `${content.replace(/\s*$/, "")}\n${line}\n`;
}

export function parseInitArgs(args = [], defaultMode = undefined) {
  const opts = {
    mode: defaultMode, // "qr" | "manual" | "whitelist" | undefined
    baseUrl: DEFAULT_WEIXIN_BASE_URL,
    botType: DEFAULT_WEIXIN_BOT_TYPE,
    restart: undefined, // true | false | undefined
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--qr" || arg === "--login") {
      opts.mode = "qr";
    } else if (arg === "--manual") {
      opts.mode = "manual";
    } else if (arg === "--whitelist") {
      opts.mode = "whitelist";
    } else if (arg === "--base-url") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) throw new Error("--base-url 需要传入有效的 URL");
      opts.baseUrl = next.trim();
      i++;
    } else if (arg.startsWith("--base-url=")) {
      opts.baseUrl = arg.slice("--base-url=".length).trim();
    } else if (arg === "--bot-type") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) throw new Error("--bot-type 需要传入参数");
      opts.botType = next.trim();
      i++;
    } else if (arg.startsWith("--bot-type=")) {
      opts.botType = arg.slice("--bot-type=".length).trim();
    } else if (arg === "--restart") {
      opts.restart = true;
    } else if (arg === "--no-restart") {
      opts.restart = false;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }

  return opts;
}

function readBaseEnvContent() {
  if (existsSync(ENV_FILE)) {
    return readFileSync(ENV_FILE, "utf8");
  }
  if (existsSync(ENV_EXAMPLE_FILE)) {
    return readFileSync(ENV_EXAMPLE_FILE, "utf8");
  }
  return "";
}

function saveEnvContent(content) {
  mkdirSync(WEIXIN_DIR, { recursive: true, mode: 0o700 });
  mkdirSync(resolve(WEIXIN_DIR, "state"), { recursive: true, mode: 0o700 });
  writeFileSync(ENV_FILE, content, { mode: 0o600 });
  chmodSync(ENV_FILE, 0o600);
}

function runSystemctl(args, inherit = true) {
  return spawnSync("systemctl", ["--user", ...args], {
    stdio: inherit ? "inherit" : "pipe",
    encoding: "utf8",
  });
}

function buildServicePath(nodeBin) {
  const parts = [
    dirname(nodeBin),
    resolve(HOME, ".local/bin"),
    ...(process.env.PATH || "/usr/local/bin:/usr/bin:/bin").split(":"),
  ];
  return [...new Set(parts.map((p) => p.trim()).filter(Boolean))].join(":");
}

function buildServiceUnit() {
  const nodeBin = process.execPath;
  const pathEnv = buildServicePath(nodeBin);
  const envLines = [`Environment="PATH=${pathEnv}"`];
  if (WANDA_HOME !== DEFAULT_WANDA_HOME) {
    envLines.push(`Environment="WANDA_HOME=${WANDA_HOME}"`);
  }
  return [
    "[Unit]",
    "Description=Wanda WeChat (Weixin) Bot Bridge",
    "After=network-online.target",
    "Wants=network-online.target",
    "StartLimitIntervalSec=300",
    "StartLimitBurst=3",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${APP_DIR}`,
    `ExecStart="${nodeBin}" "--env-file=${ENV_FILE}" "${ENTRY_FILE}"`,
    ...envLines,
    "Restart=on-failure",
    "RestartSec=10",
    "TimeoutStopSec=15",
    "StandardOutput=journal",
    "StandardError=journal",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

async function cmdDoctor() {
  let ok = true;
  const pass = (msg) => console.log(`[OK]   ${msg}`);
  const warn = (msg) => console.log(`[WARN] ${msg}`);
  const fail = (msg) => {
    ok = false;
    console.log(`[FAIL] ${msg}`);
  };

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (nodeMajor >= 24) pass(`Node.js ${process.versions.node}`);
  else fail(`需要 Node.js >= 24，当前为 ${process.versions.node}`);

  try {
    pass(`Wanda 核心运行时已就绪 (v${readWandaVersion()})`);
  } catch (e) {
    fail(`无法加载 Wanda 核心运行时: ${e instanceof Error ? e.message : String(e)}`);
  }

  if (!existsSync(ENV_FILE)) {
    fail(`缺少配置文件 ${ENV_FILE}（可运行 wanda-weixin qr 扫码绑定微信机器人）`);
    return 1;
  }
  const mode = statSync(ENV_FILE).mode & 0o777;
  if (mode === 0o600) pass(`配置文件权限安全 (0600): ${ENV_FILE}`);
  else warn(`建议将 ${ENV_FILE} 权限设为 600 (当前 0${mode.toString(8)})`);

  const fileEnv = parseEnvFile(ENV_FILE);
  const mergedEnv = { ...process.env, ...fileEnv };

  let cfg;
  try {
    cfg = loadWeixinConfig(mergedEnv, HOME, { readOnly: true, allowMissingCredentials: true });
    pass(`Wanda 核心配置有效 (workspace=${cfg.core.defaultCwd}, state=${cfg.core.stateFile})`);
  } catch (e) {
    fail(`配置解析失败: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }

  const tgState = canonicalPath(resolve(WANDA_HOME, "state/state.json"));
  const fsState = canonicalPath(resolve(WANDA_HOME, "feishu/state/state.json"));
  const wxState = canonicalPath(cfg.core.stateFile);
  if (wxState === tgState || wxState === fsState) {
    fail(`STATE_FILE 与其他渠道冲突 (${wxState})，请使用独立路径 ~/.wanda/weixin/state/state.json`);
  } else {
    pass(`状态文件与 Telegram / 飞书 Wanda 完全隔离 (${wxState})`);
  }

  const kind = cfg.core.agentBackend ?? DEFAULT_BACKEND;
  try {
    const cli = backendCli[kind];
    const ver = await cli.checkVersion(cli.binary(cfg.core));
    pass(`后端 CLI 可用: ${kind} (${ver})`);
  } catch (e) {
    fail(`后端 CLI 检查失败 (${kind}): ${e instanceof Error ? e.message : String(e)}`);
  }

  try {
    loadWeixinConfig(mergedEnv, HOME, { readOnly: true });
    pass(`微信机器人凭证已配置 (account=${cfg.weixin.accountId}, baseUrl=${cfg.weixin.baseUrl})`);
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }

  if (cfg.weixin.allowedUserIds.size > 0) {
    pass(`已配置私聊白名单 (${cfg.weixin.allowedUserIds.size} 个 ilink_user_id)`);
  } else {
    warn("WEIXIN_ALLOWED_USER_IDS 为空：机器人启动后将拦截所有对话，并在你首次发消息时回复你的 ilink_user_id 提示");
  }

  if (existsSync(SERVICE_FILE)) {
    const st = runSystemctl(["is-active", SERVICE_NAME], false);
    const active = (st.stdout || "").trim() || "inactive";
    pass(`systemd 用户服务已安装 (${SERVICE_NAME}: ${active})`);
  } else {
    warn("尚未安装 systemd 用户服务，可运行 wanda-weixin install");
  }

  return ok ? 0 : 1;
}

async function maybeApplyServiceAfterInit(restartOpt) {
  const serviceInstalled = existsSync(SERVICE_FILE);

  let shouldApply = restartOpt;
  if (shouldApply === undefined && stdin.isTTY && stdout.isTTY) {
    const rl = createInterface({ input: stdin, output: stdout });
    try {
      const promptText = serviceInstalled
        ? "\n是否立即重启 wanda-weixin 后台服务使配置生效？[Y/n]: "
        : "\n是否立即安装并启动 wanda-weixin 后台服务？[Y/n]: ";
      const answer = (await rl.question(promptText)).trim().toLowerCase();
      shouldApply = answer === "" || answer === "y" || answer === "yes";
    } finally {
      rl.close();
    }
  }

  if (!shouldApply) {
    const nextCmd = serviceInstalled
      ? "wanda-weixin doctor && wanda-weixin restart"
      : "wanda-weixin doctor && wanda-weixin install && wanda-weixin start";
    console.log(`\n下一步可运行：${nextCmd}`);
    return;
  }

  if (!serviceInstalled) {
    cmdInstall();
  }
  const action = serviceInstalled ? "restart" : "start";
  console.log(`正在执行 systemctl --user ${action} ${SERVICE_NAME} ...`);
  const res = runSystemctl([action, SERVICE_NAME]);
  if (res.status === 0) {
    console.log(`✅ 后台服务已${serviceInstalled ? "重启" : "启动"}！现在可以在手机微信中给机器人发消息测试（例如发送 /status 或「你好」）。`);
  } else {
    console.error(`⚠️ 服务${serviceInstalled ? "重启" : "启动"}失败，请运行 wanda-weixin doctor 与 wanda-weixin logs 排查。`);
  }
}

async function runManualInit(opts) {
  const existing = readBaseEnvContent();
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    console.log(`\n正在手动配置 Wanda 微信机器人 (${ENV_FILE})`);
    const accountId = (await rl.question("请输入微信机器人 Account ID (ilink_bot_id): ")).trim();
    const botToken = (await rl.question("请输入微信 Bot Token (bot_token): ")).trim();
    const baseUrlInput = (await rl.question(`请输入 iLink API 地址 (默认 ${opts.baseUrl}): `)).trim();
    const userIds = (await rl.question("请输入允许访问的微信 ilink_user_id (逗号分隔，可先留空稍后获取): ")).trim();

    if (userIds) {
      parseAllowedUserIds(userIds);
    }

    let next = existing;
    if (accountId) next = upsertEnvValue(next, "WEIXIN_ACCOUNT_ID", accountId);
    if (botToken) next = upsertEnvValue(next, "WEIXIN_BOT_TOKEN", botToken);
    if (baseUrlInput) next = upsertEnvValue(next, "WEIXIN_BASE_URL", baseUrlInput.replace(/\/+$/, ""));
    if (userIds) next = upsertEnvValue(next, "WEIXIN_ALLOWED_USER_IDS", userIds);
    saveEnvContent(next);
    console.log(`✅ 已保存配置到 ${ENV_FILE} (chmod 600)。`);
  } finally {
    rl.close();
  }

  await maybeApplyServiceAfterInit(opts.restart);
  return 0;
}

async function runWhitelistInit(opts) {
  const existingEnv = parseEnvFile(ENV_FILE);
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    console.log(`\n管理微信私聊白名单 (${ENV_FILE})`);
    console.log(`当前白名单: ${existingEnv.WEIXIN_ALLOWED_USER_IDS || "(空)"}`);
    const raw = (await rl.question("请输入新的 WEIXIN_ALLOWED_USER_IDS（逗号分隔，回车保持不变）: ")).trim();
    if (!raw) {
      console.log("未做修改。");
      return 0;
    }
    parseAllowedUserIds(raw);
    const next = upsertEnvValue(readBaseEnvContent(), "WEIXIN_ALLOWED_USER_IDS", raw);
    saveEnvContent(next);
    console.log("✅ 已更新白名单。");
  } finally {
    rl.close();
  }

  await maybeApplyServiceAfterInit(opts.restart);
  return 0;
}

async function runQrInitFlow(opts) {
  const existingEnv = parseEnvFile(ENV_FILE);
  const localTokenList = existingEnv.WEIXIN_BOT_TOKEN?.trim() ? [existingEnv.WEIXIN_BOT_TOKEN.trim()] : [];

  console.log("");
  console.log("🚀 正在通过微信官方 iLink Bot 协议生成扫码连接二维码...");
  console.log("   - 无需公网域名 / Webhook（基于 HTTPS 长轮询）");
  console.log("   - 扫码确认后自动保存 Bot Token、账号 ID、接口地址与本人私聊白名单");
  console.log("   - 与本机 Telegram / 飞书 Wanda 共享 ~/.wanda/workspace 大脑，会话状态独立隔离");

  const ac = new AbortController();
  const onSigInt = () => ac.abort();
  process.once("SIGINT", onSigInt);

  try {
    const result = await runQrOnboarding({
      baseUrl: opts.baseUrl,
      botType: opts.botType,
      localTokenList,
      routeTag: existingEnv.WEIXIN_ROUTE_TAG?.trim() || undefined,
      signal: ac.signal,
      onQrRendered({ url, qrText, refreshIndex, maxRefreshes }) {
        console.log("");
        if (refreshIndex > 1) {
          console.log(`🔄 二维码已刷新 (${refreshIndex}/${maxRefreshes})，请重新扫描：`);
        }
        if (qrText) {
          console.log(qrText);
        }
        console.log("📱 请打开手机「微信」-> 右上角「+」->「扫一扫」，扫描上方二维码并在手机端点击确认：");
        console.log("🔗 若终端二维码不易识别，也可在浏览器打开此链接扫码：");
        console.log(`   ${url}`);
        console.log("");
        console.log("⏳ 正在等待你在手机微信端确认连接（按 Ctrl+C 可随时取消）...");
      },
      onStatus(info) {
        switch (info.status) {
          case "scaned":
            console.log("📲 已扫码！请在手机微信中点击「确认连接」...");
            break;
          case "redirect":
            console.log(`🌐 已切换至微信指定接入节点 (${info.redirectHost}) 继续等待...`);
            break;
          case "verify_code_accepted":
            console.log("✅ 验证码已通过，正在完成绑定...");
            break;
          case "verify_code_blocked":
            console.log("⛔ 验证码多次输入错误，正在重新生成二维码...");
            break;
          case "expired":
            console.log(`⏳ 二维码已过期，正在自动刷新 (${info.refreshIndex}/${info.maxRefreshes})...`);
            break;
          case "binded_redirect":
            console.log("✅ 当前微信机器人已绑定到本机，现有凭证仍然有效！");
            break;
          default:
            break;
        }
      },
      async promptVerifyCode({ isRetry }) {
        if (!stdin.isTTY || !stdout.isTTY) {
          throw new Error("需要输入手机微信显示的配对数字，请在交互式终端中运行 `wanda-weixin qr`。");
        }
        const rl = createInterface({ input: stdin, output: stdout });
        try {
          const prompt = isRetry
            ? "❌ 输入的数字不匹配，请重新输入手机微信上显示的数字: "
            : "🔢 请输入手机微信上显示的配对数字以继续连接: ";
          return (await rl.question(prompt)).trim();
        } finally {
          rl.close();
        }
      },
    });

    if (result.alreadyConnected) {
      await maybeApplyServiceAfterInit(opts.restart);
      return 0;
    }

    let next = readBaseEnvContent();
    next = upsertEnvValue(next, "WEIXIN_BOT_TOKEN", result.botToken);
    next = upsertEnvValue(next, "WEIXIN_ACCOUNT_ID", result.accountId);
    next = upsertEnvValue(next, "WEIXIN_BASE_URL", result.baseUrl);

    let mergedUserIds = existingEnv.WEIXIN_ALLOWED_USER_IDS || "";
    let autoAddedUserId = false;
    if (result.userId) {
      const before = mergedUserIds;
      mergedUserIds = mergeAllowedUserIds(existingEnv.WEIXIN_ALLOWED_USER_IDS, result.userId);
      if (mergedUserIds) {
        next = upsertEnvValue(next, "WEIXIN_ALLOWED_USER_IDS", mergedUserIds);
        autoAddedUserId = mergedUserIds !== before;
      }
    }

    saveEnvContent(next);

    console.log("");
    console.log("🎉 微信机器人连接成功！已自动写入配置文件：");
    console.log(`   - 配置文件:     ${ENV_FILE} (chmod 600)`);
    console.log(`   - Account ID:   ${result.accountId}`);
    console.log(`   - Bot Token:    ${maskSecret(result.botToken)} (已安全保存)`);
    console.log(`   - API 地址:     ${result.baseUrl}`);
    if (result.userId) {
      console.log(
        `   - 私聊白名单:   ${result.userId}${autoAddedUserId ? " (已自动加入 WEIXIN_ALLOWED_USER_IDS)" : " (已在白名单中)"}`,
      );
    } else {
      console.log("   - 私聊白名单:   未返回 ilink_user_id；首次给机器人发消息时它会自动回复你的 ID 提示");
    }

    await maybeApplyServiceAfterInit(opts.restart);
    return 0;
  } catch (error) {
    console.error(`\n❌ ${formatLoginError(error)}`);
    return 1;
  } finally {
    process.removeListener("SIGINT", onSigInt);
  }
}

async function cmdInit(args = [], defaultMode = undefined) {
  let opts;
  try {
    opts = parseInitArgs(args, defaultMode);
  } catch (error) {
    console.error(`参数错误：${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  if (!opts.mode) {
    if (!stdin.isTTY || !stdout.isTTY) {
      opts.mode = "qr";
    } else {
      const existing = parseEnvFile(ENV_FILE);
      console.log(`\nWanda 微信机器人配置向导 (${ENV_FILE})`);
      if (existing.WEIXIN_ACCOUNT_ID) {
        console.log(`当前已绑定账号: ${existing.WEIXIN_ACCOUNT_ID} (${existing.WEIXIN_BASE_URL || DEFAULT_WEIXIN_BASE_URL})`);
      }
      console.log("");
      console.log("请选择配置方式：");
      console.log("  [1] 微信扫码一键连接（推荐：像 Hermes Agent 一样，扫码自动获取 Bot Token 与白名单）");
      console.log("  [2] 手动填写 Bot Token / Account ID（备用方式）");
      console.log("  [3] 修改私聊白名单 WEIXIN_ALLOWED_USER_IDS");

      const rl = createInterface({ input: stdin, output: stdout });
      let choice;
      try {
        choice = (await rl.question("\n请输入选项 [1]: ")).trim();
      } finally {
        rl.close();
      }

      if (choice === "" || choice === "1") {
        opts.mode = "qr";
      } else if (choice === "2") {
        opts.mode = "manual";
      } else if (choice === "3") {
        opts.mode = "whitelist";
      } else {
        console.error(`无效选项: ${choice}`);
        return 1;
      }
    }
  }

  if (opts.mode === "manual") {
    return runManualInit(opts);
  }
  if (opts.mode === "whitelist") {
    return runWhitelistInit(opts);
  }
  return runQrInitFlow(opts);
}

function cmdInstall() {
  mkdirSync(dirname(SERVICE_FILE), { recursive: true });
  writeFileSync(SERVICE_FILE, buildServiceUnit(), "utf8");
  runSystemctl(["daemon-reload"]);
  runSystemctl(["enable", SERVICE_NAME]);
  console.log(`已安装并启用 systemd 用户服务：${SERVICE_FILE}`);
  return 0;
}

function cmdUninstall() {
  runSystemctl(["disable", "--now", SERVICE_NAME], false);
  if (existsSync(SERVICE_FILE)) {
    spawnSync("rm", ["-f", SERVICE_FILE]);
  }
  runSystemctl(["daemon-reload"]);
  console.log(`已卸载 systemd 用户服务：${SERVICE_NAME}`);
  return 0;
}

function cmdRun() {
  if (!existsSync(ENV_FILE)) {
    console.error(`缺少配置文件：${ENV_FILE}（可运行 wanda-weixin qr 扫码配置）`);
    return 1;
  }
  const res = spawnSync(process.execPath, [`--env-file=${ENV_FILE}`, ENTRY_FILE], {
    cwd: APP_DIR,
    stdio: "inherit",
  });
  return res.status ?? 1;
}

function cmdLogs(extraArgs) {
  const args = ["--user", "-u", SERVICE_NAME, "--no-pager", ...(extraArgs.length ? extraArgs : ["-n", "50"])];
  const res = spawnSync("journalctl", args, { stdio: "inherit" });
  return res.status ?? 0;
}

function printHelp() {
  console.log(`wanda-weixin — Wanda 微信机器人管理工具

用法:
  wanda-weixin qr [选项]       弹出终端二维码，微信扫码一键连接并自动写入凭证与白名单
  wanda-weixin init [选项]     交互式配置向导（扫码连接 / 手动填 Token / 修改白名单）
  wanda-weixin doctor          检查配置、后端 CLI、状态隔离与服务健康状态
  wanda-weixin run             前台试跑（便于首次调试查看实时日志）
  wanda-weixin install         安装并启用 systemd 用户后台服务
  wanda-weixin uninstall       卸载 systemd 用户后台服务
  wanda-weixin start|stop|restart|status   管理后台服务
  wanda-weixin logs [-n 50|-f] 查看服务日志

qr / init 可选参数:
  --qr                         直接进入微信扫码连接流程
  --manual                     手动输入 Account ID / Bot Token / 白名单
  --whitelist                  交互修改私聊白名单 WEIXIN_ALLOWED_USER_IDS
  --base-url <url>             指定 iLink 接口地址（默认 https://ilinkai.weixin.qq.com）
  --bot-type <type>            指定 bot_type（默认 3）
  --restart / --no-restart     配置完成后自动重启或不重启后台服务
`);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isMainModule()) {
  const [, , subcommand = "help", ...rest] = process.argv;

  switch (subcommand) {
    case "doctor":
      process.exitCode = await cmdDoctor();
      break;
    case "qr":
    case "login":
      process.exitCode = await cmdInit(rest, "qr");
      break;
    case "init":
      process.exitCode = await cmdInit(rest);
      break;
    case "run":
      process.exitCode = cmdRun();
      break;
    case "install":
      process.exitCode = cmdInstall();
      break;
    case "uninstall":
      process.exitCode = cmdUninstall();
      break;
    case "start":
    case "stop":
    case "restart":
    case "status":
      process.exitCode = runSystemctl([subcommand, SERVICE_NAME]).status ?? 0;
      break;
    case "logs":
      process.exitCode = cmdLogs(rest);
      break;
    default:
      printHelp();
      process.exitCode = subcommand === "help" || subcommand === "--help" || subcommand === "-h" ? 0 : 1;
  }
}
