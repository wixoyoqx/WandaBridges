import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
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
import { loadWeixinConfig, sanitizeWeixinChildEnv } from "./config.js";
import { STALE_TOKEN_ERRCODE, WeixinApi, loadSyncBuf, saveSyncBuf } from "./ilink-api.js";
import { WEIXIN_CHANNEL_INSTRUCTIONS, createWeixinBridge } from "./bridge.js";

const MAX_CONSECUTIVE_FAILURES = 3;
const RETRY_DELAY_MS = 2_000;
const BACKOFF_DELAY_MS = 30_000;
const STALE_TOKEN_COOLDOWN_MS = 60 * 60 * 1000;

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function runWeixinBot(hooks, launch) {
  if (Number(process.versions.node.split(".")[0]) < 24) {
    throw new Error("需要 Node.js >= 24");
  }

  const config = loadWeixinConfig(launch.env, launch.home);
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
  const childEnv = sanitizeWeixinChildEnv(launch.env);
  const client = createSessionClient(kind, config.core, routing, childEnv);
  const manager = new SessionManager(client, store, {
    ...config.core,
    channel: "weixin",
    channelInstructions: WEIXIN_CHANNEL_INSTRUCTIONS,
    uploadDirName: CORE_UPLOAD_DIR_NAME,
  });

  const api = new WeixinApi({
    baseUrl: config.weixin.baseUrl,
    cdnBaseUrl: config.weixin.cdnBaseUrl,
    token: config.weixin.botToken,
    routeTag: config.weixin.routeTag,
    enableTyping: config.weixin.enableTyping,
    contextTokensFile: config.weixin.contextTokensFile,
  });

  const pollStatus = {
    state: "starting",
    lastEventAt: null,
    lastInboundAt: null,
    lastError: null,
  };

  const wandaVersion = readWandaVersion();
  const bridge = createWeixinBridge({
    config,
    manager,
    api,
    getBackendInfo: () => ({
      wandaVersion,
      version: backendVersion,
      pid: manager.client.pid,
      connected: manager.client.connected ?? false,
    }),
    getPollStatus: () => ({ ...pollStatus }),
  });

  const pollAbort = new AbortController();
  let resolveRun;
  const runDone = new Promise((resolve) => {
    resolveRun = resolve;
  });

  let stopping;
  const shutdown = () => {
    stopping ??= (async () => {
      pollStatus.state = "stopping";
      pollAbort.abort();
      try {
        await api.notifyStop();
      } catch {
        // Ignore notifyStop errors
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
      log("weixin_stopped");
    })();
    return stopping;
  };

  hooks.shutdown(shutdown);
  if (hooks.stopping()) return;

  await client.ensureConnected();
  if (hooks.stopping() || stopping) return;

  await api.notifyStart();
  if (hooks.stopping() || stopping) return;

  log("weixin_started", {
    pid: client.pid,
    wandaVersion,
    backend: kind,
    accountId: config.weixin.accountId,
    baseUrl: config.weixin.baseUrl,
    workspace: config.core.defaultCwd,
    stateFile: config.core.stateFile,
    whitelistCount: config.weixin.allowedUserIds.size,
  });
  hooks.started();

  // Long-polling loop (getupdates)
  let syncBuf = loadSyncBuf(config.weixin.syncBufFile);
  let nextTimeoutMs = config.weixin.pollTimeoutMs;
  let consecutiveFailures = 0;
  pollStatus.state = "polling";

  const pollLoop = (async () => {
    while (!pollAbort.signal.aborted && !hooks.stopping()) {
      try {
        const resp = await api.getUpdates({
          getUpdatesBuf: syncBuf,
          timeoutMs: nextTimeoutMs,
          abortSignal: pollAbort.signal,
        });
        if (pollAbort.signal.aborted) break;

        if (resp?.longpolling_timeout_ms > 0) {
          nextTimeoutMs = resp.longpolling_timeout_ms;
        }

        const isApiError =
          (resp?.ret !== undefined && resp.ret !== 0) ||
          (resp?.errcode !== undefined && resp.errcode !== 0);

        if (isApiError) {
          const isStaleToken =
            resp.errcode === STALE_TOKEN_ERRCODE || resp.ret === STALE_TOKEN_ERRCODE;
          if (isStaleToken) {
            pollStatus.state = "token_expired";
            pollStatus.lastError = `errcode=${STALE_TOKEN_ERRCODE}`;
            log("weixin_token_expired", {
              accountId: config.weixin.accountId,
              hint: "Bot token 已失效，请运行 `wanda-weixin qr` 重新扫码登录",
            });
            consecutiveFailures = 0;
            await sleep(STALE_TOKEN_COOLDOWN_MS, pollAbort.signal);
            continue;
          }

          consecutiveFailures++;
          pollStatus.state = "retrying";
          pollStatus.lastError = `ret=${resp.ret} errcode=${resp.errcode} ${resp.errmsg || ""}`.trim();
          log("weixin_getupdates_api_error", {
            ret: resp.ret,
            errcode: resp.errcode,
            errmsg: resp.errmsg,
            consecutiveFailures,
          });
          if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            consecutiveFailures = 0;
            await sleep(BACKOFF_DELAY_MS, pollAbort.signal);
          } else {
            await sleep(RETRY_DELAY_MS, pollAbort.signal);
          }
          continue;
        }

        consecutiveFailures = 0;
        pollStatus.state = "polling";
        pollStatus.lastEventAt = Date.now();
        pollStatus.lastError = null;

        if (typeof resp?.get_updates_buf === "string" && resp.get_updates_buf !== "") {
          syncBuf = resp.get_updates_buf;
          saveSyncBuf(config.weixin.syncBufFile, syncBuf);
        }

        const msgs = Array.isArray(resp?.msgs) ? resp.msgs : [];
        for (const msg of msgs) {
          pollStatus.lastInboundAt = Date.now();
          bridge.handleIncomingMessage(msg);
        }
      } catch (error) {
        if (pollAbort.signal.aborted || hooks.stopping()) break;
        consecutiveFailures++;
        pollStatus.state = "retrying";
        pollStatus.lastError = error instanceof Error ? error.message : String(error);
        log("weixin_getupdates_error", {
          error: pollStatus.lastError,
          consecutiveFailures,
        });
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          consecutiveFailures = 0;
          await sleep(BACKOFF_DELAY_MS, pollAbort.signal);
        } else {
          await sleep(RETRY_DELAY_MS, pollAbort.signal);
        }
      }
    }
  })();

  await Promise.race([runDone, pollLoop]);
  await shutdown();
}

export async function main(launchContext) {
  const baseDir = process.cwd();
  const home = homedir();
  const launch = launchContext ?? {
    baseDir,
    home,
    env: normalizeLaunchEnv(process.env, baseDir, home),
  };
  const stateFile = expandPath(launch.env.STATE_FILE?.trim() || "~/.wanda/weixin/state/state.json", launch.home);
  const guard = new RestartGuard(stateFile);
  return runGuardedRuntime((hooks) => runWeixinBot(hooks, launch), guard, { stateFile });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      log("weixin_startup_failed", { error: error instanceof Error ? error.message : String(error) });
      process.exitCode = 1;
    });
}
