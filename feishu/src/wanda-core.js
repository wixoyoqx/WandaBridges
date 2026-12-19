import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";

const HOME = homedir();
const expandTilde = (p) => p.replace(/^~(?=\/|$)/, HOME);
const DEFAULT_WANDA_HOME = process.env.WANDA_HOME?.trim()
  ? resolve(expandTilde(process.env.WANDA_HOME.trim()))
  : resolve(HOME, ".wanda");

export const WANDA_CORE_PATH = process.env.WANDA_CORE_PATH?.trim()
  ? resolve(expandTilde(process.env.WANDA_CORE_PATH.trim()))
  : resolve(DEFAULT_WANDA_HOME, "app/dist/core-runtime.js");

const WANDA_DIST_DIR = dirname(WANDA_CORE_PATH);
const importDist = (rel) => import(pathToFileURL(resolve(WANDA_DIST_DIR, rel)).href);

const importDistFirst = async (...rels) => {
  let lastErr;
  for (const rel of rels) {
    try {
      return await importDist(rel);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
};

const [
  wandaCore,
  skillsStore,
  skillsMod,
  skillsFormat,
  skillsAudit,
  sessionPrompts,
  acpFraming,
] = await Promise.all([
  import(pathToFileURL(WANDA_CORE_PATH).href),
  importDist("bridge/skills/store.js"),
  importDist("bridge/skills/skills.js"),
  importDist("bridge/skills/format.js"),
  importDist("bridge/skills/audit.js"),
  importDist("bridge/session/prompts.js"),
  importDistFirst("core/ndjson.js", "acp-proxy/framing.js"),
]);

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

export const {
  SkillProposalService,
  MAX_SKILL_PROPOSALS_PER_TURN,
  scanSkillRegressionWarnings,
} = skillsStore;

export const {
  listBotSkills,
  readBotSkill,
  readBotSkillSource,
  readSupportingFile,
  enumerateSkillSupportingFiles,
  skillDescription,
  scanSkillScriptWarnings,
  isValidSkillSupportingPath,
  parseSkillFrontmatter,
  SKILL_NAME_PATTERN,
  SKILL_FILENAME,
} = skillsMod;

export const {
  changeId,
  summary: skillChangeSummary,
  details: skillChangeDetails,
  buildSkillDiff,
} = skillsFormat;

export const {
  auditBotSkills,
  formatSkillAuditReport,
} = skillsAudit;

export const {
  cleanSkillFocus,
  skillDraftPrompt,
  skillUsePrompt,
} = sessionPrompts;

export const {
  ndjsonFrames,
  writeSerial,
} = acpFraming;
