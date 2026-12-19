import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const HOME = homedir();
const expandTilde = (p) => p.replace(/^~(?=\/|$)/, HOME);
const DEFAULT_WANDA_HOME = process.env.WANDA_HOME?.trim()
  ? resolve(expandTilde(process.env.WANDA_HOME.trim()))
  : resolve(HOME, ".wanda");

export const WANDA_CORE_PATH = process.env.WANDA_CORE_PATH?.trim()
  ? resolve(expandTilde(process.env.WANDA_CORE_PATH.trim()))
  : resolve(DEFAULT_WANDA_HOME, "app/dist/core-runtime.js");

const wandaCore = await import(pathToFileURL(WANDA_CORE_PATH).href);

export const {
  configuredApprovalMode,
  loadCoreRuntimeConfig,
  normalizeLaunchEnv,
  resolveRuntimeBotRouting,
  expandPath,
  canonicalPath,
  within,
  isSensitivePath,
  runGuardedRuntime,
  RestartGuard,
  acquireInstanceLock,
  instanceLockPath,
  InstanceLockError,
  log,
  registerSecret,
  redact,
  redactSecrets,
  readWandaVersion,
  DEFAULT_BACKEND,
  AGENT_BACKENDS,
  APPROVAL_MODES,
  isApprovalMode,
  backendCli,
  createSessionClient,
  singleCardOptions,
  StateStore,
  SessionManager,
  MEMORY_FLUSH_PROMPT,
  turnText,
  rawTurnText,
  encodeChatKey,
  parseChatKey,
  seedSkillManager,
  loadLongTermMemory,
  queryHistory,
  extractOutboundFiles,
  prepareOutboundFile,
  OutboundFileError,
  extractSkillProposalDirectives,
  CORE_UPLOAD_DIR_NAME,
  UiError,
  UiErrorCode,
  t,
  resolveLocale,
  formatUiError,
} = wandaCore;
