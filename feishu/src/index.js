import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import * as lark from "@larksuiteoapi/node-sdk";
import {
  CORE_UPLOAD_DIR_NAME,
  DEFAULT_BACKEND,
  RestartGuard,
  SessionManager,
  StateStore,
  backendCli,
  createSessionClient,
  expandPath,
  log,
  normalizeLaunchEnv,
  readWandaVersion,
  registerSecret,
  resolveRuntimeBotRouting,
  runGuardedRuntime,
  seedSkillManager,
} from "./wanda-core.js";
import { loadFeishuConfig, sanitizeFeishuChildEnv } from "./config.js";
import { FeishuApi } from "./feishu-api.js";
import { FEISHU_CHANNEL_INSTRUCTIONS, createFeishuBridge } from "./bridge.js";

function larkDomain(domain) {
  return domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu;
}

export async function runFeishuBot(hooks, launch) {
  if (Number(process.versions.node.split(".")[0]) < 24) {
    throw new Error("需要 Node.js >= 24");
  }

  const config = loadFeishuConfig(launch.env, launch.home);
  const routing = resolveRuntimeBotRouting(config.core, launch);
  registerSecret(launch.env.GEMINI_API_KEY);

  const kind = config.core.agentBackend ?? DEFAULT_BACKEND;
  const cli = backendCli[kind];
  const backendVersion = await cli.checkVersion(cli.binary(config.core));
  if (hooks.stopping()) return;

  seedSkillManager({
    defaultCwd: config.core.defaultCwd,
    allowedRoots: config.core.allowedCwdRoots,
    stateFile: config.core.stateFile,
    autoSeedSkillManager: config.core.autoSeedSkillManager,
  });

  const store = new StateStore(config.core.stateFile);
  const childEnv = sanitizeFeishuChildEnv(launch.env);
  const client = createSessionClient(kind, config.core, routing, childEnv);
  const manager = new SessionManager(client, store, {
    ...config.core,
    channel: "feishu",
    channelInstructions: FEISHU_CHANNEL_INSTRUCTIONS,
    uploadDirName: CORE_UPLOAD_DIR_NAME,
  });

  const sdkDomain = larkDomain(config.feishu.domain);
  const larkClient = new lark.Client({
    appId: config.feishu.appId,
    appSecret: config.feishu.appSecret,
    domain: sdkDomain,
    loggerLevel: lark.LoggerLevel.warn,
  });
  const api = new FeishuApi(larkClient, {
    enableReactions: config.feishu.enableReactions,
  });

  let wsClient;
  let resolveRun;
  let rejectRun;
  const runDone = new Promise((resolve, reject) => {
    resolveRun = resolve;
    rejectRun = reject;
  });

  const wandaVersion = readWandaVersion();
  const bridge = createFeishuBridge({
    config,
    manager,
    api,
    childEnv,
    getBackendInfo: () => ({
      wandaVersion,
      version: backendVersion,
      pid: manager.client.pid,
      connected: manager.client.connected ?? false,
    }),
    getWsStatus: () => wsClient?.getConnectionStatus?.() ?? { state: "idle" },
  });

  wsClient = new lark.WSClient({
    appId: config.feishu.appId,
    appSecret: config.feishu.appSecret,
    domain: sdkDomain,
    loggerLevel: lark.LoggerLevel.info,
    handshakeTimeoutMs: 15000,
    onReady: () => {
      log("feishu_ws_ready", { domain: config.feishu.domain });
    },
    onReconnecting: () => {
      log("feishu_ws_reconnecting");
    },
    onReconnected: () => {
      log("feishu_ws_reconnected");
    },
    onError: (error) => {
      log("feishu_ws_fatal_error", { error: error instanceof Error ? error.message : String(error) });
      rejectRun(error instanceof Error ? error : new Error(String(error)));
    },
  });

  const eventDispatcher = new lark.EventDispatcher({}).register({
    "im.message.receive_v1": (data) => {
      bridge.handleMessageEvent(data);
    },
    "card.action.trigger": async (data) => {
      return bridge.handleCardAction(data);
    },
  });

  let stopping;
  const shutdown = () => {
    stopping ??= (async () => {
      try {
        wsClient?.close({ force: true });
      } catch {
        // Ignore close errors
      }
      try {
        bridge.dispose();
      } finally {
        try {
          await manager.dispose();
        } finally {
          resolveRun();
        }
      }
      log("feishu_stopped");
    })();
    return stopping;
  };

  hooks.shutdown(shutdown);
  if (hooks.stopping()) return;

  await client.ensureConnected();
  if (hooks.stopping() || stopping) return;

  await wsClient.start({ eventDispatcher });
  if (hooks.stopping() || stopping) return;

  log("feishu_started", {
    pid: client.pid,
    wandaVersion,
    backend: kind,
    workspace: config.core.defaultCwd,
    stateFile: config.core.stateFile,
    whitelistCount: config.feishu.allowedOpenIds.size,
  });
  hooks.started();

  await runDone;
}

export async function main(launchContext) {
  const baseDir = process.cwd();
  const home = homedir();
  const launch = launchContext ?? {
    baseDir,
    home,
    env: normalizeLaunchEnv(process.env, baseDir, home),
  };
  const stateFile = expandPath(launch.env.STATE_FILE?.trim() || "~/.wanda/feishu/state/state.json", launch.home);
  const guard = new RestartGuard(stateFile);
  return runGuardedRuntime((hooks) => runFeishuBot(hooks, launch), guard, { stateFile });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      log("feishu_startup_failed", { error: error instanceof Error ? error.message : String(error) });
      process.exitCode = 1;
    });
}
