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
import { loadFeishuConfig } from "./config.js";
import {
  WANDA_FEISHU_CALLBACKS,
  WANDA_FEISHU_EVENTS,
  WANDA_FEISHU_SCOPES,
  formatRegistrationError,
  maskSecret,
  mergeAllowedOpenIds,
  runQrOnboarding,
} from "./onboarding.js";

const HOME = homedir();
const DEFAULT_WANDA_HOME = resolve(HOME, ".wanda");
const expandTilde = (p) => p.replace(/^~(?=\/|$)/, HOME);
const WANDA_HOME = process.env.WANDA_HOME?.trim()
  ? resolve(expandTilde(process.env.WANDA_HOME.trim()))
  : DEFAULT_WANDA_HOME;
const FEISHU_DIR = resolve(WANDA_HOME, "feishu");
const ENV_FILE = resolve(FEISHU_DIR, ".env");
const ENV_EXAMPLE_FILE = resolve(FEISHU_DIR, ".env.example");
const APP_DIR = resolve(FEISHU_DIR, "app");
const ENTRY_FILE = resolve(APP_DIR, "src/index.js");
const SERVICE_NAME = "wanda-feishu.service";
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
    mode: defaultMode, // "qr" | "update" | "manual" | undefined (interactive menu)
    appId: undefined,
    domain: "feishu",
    name: undefined,
    desc: undefined,
    includeDefaultPreset: false,
    restart: undefined, // true | false | undefined (ask in TTY)
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--qr" || arg === "--create") {
      opts.mode = "qr";
    } else if (arg === "--manual") {
      opts.mode = "manual";
    } else if (arg === "--update") {
      opts.mode = "update";
      const next = args[i + 1];
      if (next && !next.startsWith("-")) {
        opts.appId = next.trim();
        i++;
      }
    } else if (arg.startsWith("--update=")) {
      opts.mode = "update";
      opts.appId = arg.slice("--update=".length).trim() || undefined;
    } else if (arg === "--app-id") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) throw new Error("--app-id 需要传入飞书 App ID");
      opts.appId = next.trim();
      i++;
    } else if (arg.startsWith("--app-id=")) {
      opts.appId = arg.slice("--app-id=".length).trim();
    } else if (arg === "--domain") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) throw new Error("--domain 需要传入 feishu 或 lark");
      opts.domain = next.trim().toLowerCase();
      i++;
    } else if (arg.startsWith("--domain=")) {
      opts.domain = arg.slice("--domain=".length).trim().toLowerCase();
    } else if (arg === "--name") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) throw new Error("--name 需要传入机器人名称");
      opts.name = next.trim();
      i++;
    } else if (arg.startsWith("--name=")) {
      opts.name = arg.slice("--name=".length).trim();
    } else if (arg === "--desc") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) throw new Error("--desc 需要传入机器人描述");
      opts.desc = next.trim();
      i++;
    } else if (arg.startsWith("--desc=")) {
      opts.desc = arg.slice("--desc=".length).trim();
    } else if (arg === "--preset") {
      opts.includeDefaultPreset = true;
    } else if (arg === "--restart") {
      opts.restart = true;
    } else if (arg === "--no-restart") {
      opts.restart = false;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }

  if (opts.domain !== "feishu" && opts.domain !== "lark") {
    throw new Error(`无效的 --domain 参数: ${opts.domain}（仅支持 feishu 或 lark）`);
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
  mkdirSync(FEISHU_DIR, { recursive: true, mode: 0o700 });
  mkdirSync(resolve(FEISHU_DIR, "state"), { recursive: true, mode: 0o700 });
  writeFileSync(ENV_FILE, content, { mode: 0o600 });
  chmodSync(ENV_FILE, 0o600);
}

function runSystemctl(args, inherit = true) {
  const res = spawnSync("systemctl", ["--user", ...args], {
    stdio: inherit ? "inherit" : "pipe",
    encoding: "utf8",
  });
  return res;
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
    "Description=Wanda Feishu Bot Bridge",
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
    fail(`缺少配置文件 ${ENV_FILE}（可运行 wanda-feishu qr 一键扫码创建机器人）`);
    return 1;
  }
  const mode = statSync(ENV_FILE).mode & 0o777;
  if (mode === 0o600) pass(`配置文件权限安全 (0600): ${ENV_FILE}`);
  else warn(`建议将 ${ENV_FILE} 权限设为 600 (当前 0${mode.toString(8)})`);

  const fileEnv = parseEnvFile(ENV_FILE);
  const mergedEnv = { ...process.env, ...fileEnv };

  let cfg;
  try {
    cfg = loadFeishuConfig(mergedEnv, HOME, { readOnly: true, allowMissingCredentials: true });
    pass(`Wanda 核心配置有效 (workspace=${cfg.core.defaultCwd}, state=${cfg.core.stateFile})`);
  } catch (e) {
    fail(`配置解析失败: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }

  const tgState = canonicalPath(resolve(WANDA_HOME, "state/state.json"));
  const fsState = canonicalPath(cfg.core.stateFile);
  if (fsState === tgState) {
    fail(`STATE_FILE 与 Telegram Wanda 冲突 (${fsState})，请使用独立路径如 ~/.wanda/feishu/state/state.json`);
  } else {
    pass(`状态文件与 Telegram Wanda 独立隔离 (${fsState})`);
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
    loadFeishuConfig(mergedEnv, HOME, { readOnly: true });
    pass(`飞书应用凭证格式有效 (${cfg.feishu.appId}, domain=${cfg.feishu.domain})`);
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }

  if (cfg.feishu.allowedOpenIds.size > 0) {
    pass(`已配置私聊白名单 (${cfg.feishu.allowedOpenIds.size} 个 open_id)`);
  } else {
    warn("FEISHU_ALLOWED_OPEN_IDS 为空：机器人启动后将拒绝所有对话，并在你首次发消息时返回你的 open_id 提示");
  }

  if (existsSync(SERVICE_FILE)) {
    const st = runSystemctl(["is-active", SERVICE_NAME], false);
    const active = (st.stdout || "").trim() || "inactive";
    pass(`systemd 用户服务已安装 (${SERVICE_NAME}: ${active})`);
  } else {
    warn(`尚未安装 systemd 用户服务，可运行 wanda-feishu install`);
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
        ? "\n是否立即重启 wanda-feishu 后台服务使配置生效？[Y/n]: "
        : "\n是否立即安装并启动 wanda-feishu 后台服务？[Y/n]: ";
      const answer = (await rl.question(promptText)).trim().toLowerCase();
      shouldApply = answer === "" || answer === "y" || answer === "yes";
    } finally {
      rl.close();
    }
  }

  if (!shouldApply) {
    const nextCmd = serviceInstalled
      ? "wanda-feishu doctor && wanda-feishu restart"
      : "wanda-feishu doctor && wanda-feishu install && wanda-feishu start";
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
    console.log(`✅ 后台服务已${serviceInstalled ? "重启" : "启动"}！现在可以在飞书中搜索你的机器人发送消息测试（例如发送 /status 或「你好」）。`);
  } else {
    console.error(`⚠️ 服务${serviceInstalled ? "重启" : "启动"}失败，请运行 wanda-feishu doctor 与 wanda-feishu logs 排查。`);
  }
}

async function runManualInit(opts) {
  const existing = readBaseEnvContent();
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    console.log(`\n正在手动配置 Wanda 飞书机器人 (${ENV_FILE})`);
    const appId = (await rl.question("请输入飞书 App ID (例如 cli_xxxxxxxxxxxxxxxx): ")).trim();
    const appSecret = (await rl.question("请输入飞书 App Secret: ")).trim();
    const domainInput = (await rl.question(`请输入飞书域名 [feishu/lark] (默认 ${opts.domain}): `)).trim().toLowerCase();
    const openIds = (await rl.question("请输入允许访问的飞书 open_id (逗号分隔，可先留空稍后获取): ")).trim();

    let next = existing;
    if (appId) next = upsertEnvValue(next, "FEISHU_APP_ID", appId);
    if (appSecret) next = upsertEnvValue(next, "FEISHU_APP_SECRET", appSecret);
    if (domainInput === "feishu" || domainInput === "lark") {
      next = upsertEnvValue(next, "FEISHU_DOMAIN", domainInput);
    }
    if (openIds) next = upsertEnvValue(next, "FEISHU_ALLOWED_OPEN_IDS", openIds);
    saveEnvContent(next);
    console.log(`✅ 已保存配置到 ${ENV_FILE} (chmod 600)。`);
  } finally {
    rl.close();
  }

  await maybeApplyServiceAfterInit(opts.restart);
  return 0;
}

async function runQrInitFlow(opts) {
  const existingEnv = parseEnvFile(ENV_FILE);
  const isUpdate = opts.mode === "update";

  let targetAppId = opts.appId;
  if (isUpdate && !targetAppId) {
    targetAppId = existingEnv.FEISHU_APP_ID;
    if (!targetAppId && stdin.isTTY && stdout.isTTY) {
      const rl = createInterface({ input: stdin, output: stdout });
      try {
        targetAppId = (await rl.question("请输入要更新权限的飞书 App ID (cli_xxxxxxxxxxxxxxxx): ")).trim();
      } finally {
        rl.close();
      }
    }
    if (!targetAppId) {
      console.error("错误：更新模式需要已有 App ID，请传入 --update cli_xxxxxxxxxxxxxxxx 或先在 .env 中配置 FEISHU_APP_ID。");
      return 1;
    }
  }

  console.log("");
  console.log(isUpdate
    ? `🔄 正在生成飞书扫码授权二维码（更新已有应用 ${targetAppId} 的权限与配置）...`
    : "🚀 正在生成飞书一键创建机器人二维码...");
  console.log("   将自动预填以下 Wanda 所需配置：");
  console.log(`   - 应用权限 (${WANDA_FEISHU_SCOPES.length} 项): ${WANDA_FEISHU_SCOPES.join(", ")}`);
  console.log(`   - 事件订阅: ${WANDA_FEISHU_EVENTS.join(", ")} (WebSocket 长连接)`);
  console.log(`   - 回调配置: ${WANDA_FEISHU_CALLBACKS.join(", ")} (卡片按钮交互)`);

  const ac = new AbortController();
  const onSigInt = () => {
    ac.abort();
  };
  process.once("SIGINT", onSigInt);

  let printedWaiting = false;
  try {
    const result = await runQrOnboarding({
      mode: isUpdate ? "update" : "create",
      appId: targetAppId,
      domain: opts.domain,
      name: opts.name,
      desc: opts.desc,
      includeDefaultPreset: opts.includeDefaultPreset,
      signal: ac.signal,
      onQrRendered({ url, expireIn, qrText }) {
        const mins = Math.max(1, Math.round((expireIn || 600) / 60));
        console.log("");
        if (qrText) {
          console.log(qrText);
        }
        console.log("📱 请打开手机「飞书 / Lark App」-> 右上角「+」->「扫一扫」，扫描上方二维码并点击确认：");
        console.log(`🔗 备用直达链接（约 ${mins} 分钟内有效）：`);
        console.log(`   ${url}`);
        console.log("");
        console.log("⏳ 正在等待你在手机端确认授权（按 Ctrl+C 可随时取消）...");
        printedWaiting = true;
      },
      onStatus({ status }) {
        if (status === "domain_switched") {
          console.log("🌐 检测到海外版 Lark 租户，已自动切换至 Lark 授权域继续等待...");
        } else if (status === "slow_down" && printedWaiting) {
          // Quietly obey RFC 8628 backoff without spamming terminal
        }
      },
    });

    let next = readBaseEnvContent();
    next = upsertEnvValue(next, "FEISHU_APP_ID", result.appId);
    next = upsertEnvValue(next, "FEISHU_APP_SECRET", result.appSecret);
    next = upsertEnvValue(next, "FEISHU_DOMAIN", result.domain);

    let mergedOpenIds = existingEnv.FEISHU_ALLOWED_OPEN_IDS || "";
    let autoAddedOpenId = false;
    if (result.openId) {
      const before = mergedOpenIds;
      mergedOpenIds = mergeAllowedOpenIds(existingEnv.FEISHU_ALLOWED_OPEN_IDS, result.openId);
      if (mergedOpenIds) {
        next = upsertEnvValue(next, "FEISHU_ALLOWED_OPEN_IDS", mergedOpenIds);
        autoAddedOpenId = mergedOpenIds !== before;
      }
    }

    saveEnvContent(next);

    console.log("");
    console.log("🎉 飞书机器人授权配置成功！已自动写入配置文件：");
    console.log(`   - 配置文件:     ${ENV_FILE} (chmod 600)`);
    console.log(`   - App ID:       ${result.appId}`);
    console.log(`   - App Secret:   ${maskSecret(result.appSecret)} (已安全保存)`);
    console.log(`   - 租户区域:     ${result.domain}`);
    if (result.openId) {
      console.log(`   - 私聊白名单:   ${result.openId}${autoAddedOpenId ? " (已自动加入 FEISHU_ALLOWED_OPEN_IDS)" : " (已在白名单中)"}`);
    } else {
      console.log("   - 私聊白名单:   未返回 open_id；首次给机器人发消息时它会自动回复你的 open_id 提示");
    }
    console.log("");
    console.log("💡 提示：如企业开启了自建应用审核，请等待或联系飞书管理员审批通过后再私聊机器人。");

    await maybeApplyServiceAfterInit(opts.restart);
    return 0;
  } catch (error) {
    console.error(`\n❌ ${formatRegistrationError(error)}`);
    if (error?.code !== "abort" && error?.code !== "access_denied") {
      console.error("💡 若所在企业限制扫码创建应用，可使用备用手动模式：wanda-feishu init --manual");
    }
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

  // Interactive mode selector when no explicit mode flag was given
  if (!opts.mode) {
    if (!stdin.isTTY || !stdout.isTTY) {
      opts.mode = "qr";
    } else {
      const existing = parseEnvFile(ENV_FILE);
      console.log(`\nWanda 飞书机器人配置向导 (${ENV_FILE})`);
      if (existing.FEISHU_APP_ID) {
        console.log(`当前已配置 App ID: ${existing.FEISHU_APP_ID} (domain=${existing.FEISHU_DOMAIN || "feishu"})`);
      }
      console.log("");
      console.log("请选择飞书对接方式：");
      console.log("  [1] 扫码一键新建飞书机器人（推荐：像 Hermes 一样，扫码自动建应用、配权限、写凭证与白名单）");
      console.log("  [2] 扫码更新已有飞书应用权限（为已有 App ID 补齐 Wanda 所需权限与事件回调）");
      console.log("  [3] 手动输入 App ID / App Secret / open_id（备用方式）");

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
        opts.mode = "update";
      } else if (choice === "3") {
        opts.mode = "manual";
      } else {
        console.error(`无效选项: ${choice}`);
        return 1;
      }
    }
  }

  if (opts.mode === "manual") {
    return runManualInit(opts);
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
    console.error(`缺少配置文件：${ENV_FILE}（可运行 wanda-feishu qr 一键扫码配置）`);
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
  console.log(`wanda-feishu — Wanda 飞书机器人管理工具

用法:
  wanda-feishu qr [选项]       直接弹出二维码，扫码一键新建飞书机器人并自动配置权限与凭证
  wanda-feishu init [选项]     交互式配置向导（默认扫码新建，也支持扫码更新权限或手动输入）
  wanda-feishu doctor          检查配置、后端 CLI 与服务健康状态
  wanda-feishu run             前台试跑（便于首次调试查看日志）
  wanda-feishu install         安装并启用 systemd 用户后台服务
  wanda-feishu uninstall       卸载 systemd 用户后台服务
  wanda-feishu start|stop|restart|status   管理后台服务
  wanda-feishu logs [-n 50|-f] 查看服务日志

qr / init 可选参数:
  --qr                         跳过菜单，直接扫码一键新建飞书机器人
  --update [cli_xxx]           扫码为已有应用补齐所需权限与事件回调（省略 ID 时使用当前 .env）
  --manual                     使用传统手动输入方式填写 App ID / App Secret / open_id
  --domain <feishu|lark>       指定飞书国内版 (feishu) 或海外版 (lark)，默认 feishu
  --name <名称>                新建机器人预设名称（默认 Wanda）
  --desc <描述>                新建机器人预设描述（默认 Wanda AI Assistant）
  --preset                     保留飞书默认模板权限并叠加 Wanda 权限（默认仅申请最小必需权限）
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
