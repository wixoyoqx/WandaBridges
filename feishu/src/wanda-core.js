import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

export const WANDA_CORE_PATH = process.env.WANDA_CORE_PATH
  ? resolve(process.env.WANDA_CORE_PATH)
  : resolve(homedir(), ".wanda/app/dist/core-runtime.js");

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
