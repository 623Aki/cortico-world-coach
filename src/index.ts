/** Package entry: the default export is the `WorldDefinition`. */
import { COACH } from './definition.ts';

export default COACH;

export { COACH };
export {
  AUTO_ACCEPT_DELAY_MAX,
  COACH_ID,
  coachDefaults,
  POLL_SECONDS_MAX,
  POLL_SECONDS_MIN,
  type CoachConfigSection,
} from './config.ts';
export { CoachWorld, ADVICE_EVENT, AUGMENT_EVENT, MOMENT_EVENT, PHASE_EVENT, READY_CHECK_ACCEPT_PATH } from './world.ts';
export { coachToolDecls } from './tools.ts';
export {
  defaultLogPath,
  deriveKey,
  logStatus,
  parseEvent,
  parseLogLine,
  rosterOf,
  type IcreateEvent,
  type RosterPlayer,
} from './icreate.ts';
export { MayhemTracker, emptySnapshot, logTime, type MayhemSnapshot, type MayhemTransition } from './mayhem.ts';
export { AugmentSource, parseKiwiTable, parseRankTable, type AugmentCatalog, type AugmentInfo } from './sources/augments.ts';
export {
  ARAMHEX_LICENSE,
  AramhexSource,
  parseHeroAugments,
  parseHeroStats,
  parseLatest,
  type AramhexCatalog,
  type AramhexDataset,
  type HeroAugmentStat,
  type HeroStat,
} from './sources/aramhex.ts';
export { adviceLines, routeOf, shouldAnnounce, type AdviceInput, type AdviceRoute } from './advice.ts';
export {
  aramPool,
  inMatchStrengthLines,
  poolLines as championPoolLines,
  rankPool,
  riftStructureLines,
  sampleText,
  type ChampionPool,
  type PoolEntry,
  type RankedPoolEntry,
} from './recommend.ts';
export { augmentLines, pickedLine, rosterLines, splitSides } from './augment-view.ts';
export {
  CHAMP_SELECT_PATH,
  champSelectLines,
  parseChampSelect,
  type ChampSelectFacts,
  type ChampSelectPlayer,
} from './champselect.ts';
export {
  CHAMPION_SUMMARY_PATH,
  fetchChampionBook,
  parseChampionSummary,
  roleLabel,
  type ChampionBook,
  type ChampionInfo,
} from './champions.ts';
export { clock, percent, slotLabel } from './format.ts';
export {
  buildLcdFacts,
  dragonTypeLabel,
  LCD_PATHS,
  LCD_PORT,
  LcdClient,
  LIVE_EVENT_TYPES,
  liveLines,
  parseActivePlayer,
  parseEvents,
  parseGameStats,
  parsePlayers,
  type ActiveFacts,
  type LcdFacts,
  type LcdResult,
  type LiveEvent,
  type LivePlayer,
} from './lcd.ts';
export {
  credentialsFromCommandLine,
  credentialsFromLockfiles,
  CLIENT_PROCESS_SCRIPT,
  lcuGet,
  lcuPost,
  LcuError,
  parseClientCommandLine,
  parseLockfile,
  resolveCredentials,
  type ClientCredentials,
  type CredentialResult,
} from './lcu.ts';
export {
  kindLabel,
  modeLabel,
  MODE_LINE_LABELS,
  MODE_LINE_NONE_NOTE,
  modeLineDetail,
  modeLineLabel,
  modeLineOf,
  parseGameVersion,
  phaseLabel,
  positionLabel,
  queueKindOf,
  queueLabel,
  queueLine,
  QUEUE_KIND_LABELS,
  readSession,
  type ModeLine,
  type QueueKind,
  type SessionFacts,
  type SessionSnapshot,
} from './modes.ts';
export { fetchQueueCatalog, parseQueues, type QueueCatalog, type QueueInfo, type QueueSource } from './queues.ts';
export {
  ALL_RANKS,
  DATA_URL,
  METATFT_BASE,
  MetatftSource,
  MIN_GAMES,
  parseComps,
  placesToStat,
  ranksFrom,
  setNumberFrom,
  splitIds,
  statsUrl,
  TFT_QUEUE,
  TIERS_URL,
  type MetatftCatalog,
  type MetatftQuery,
  type TftCompStat,
} from './sources/metatft.ts';
export {
  CDRAGON_TFT_PREFIX,
  assertAllowedUrl,
  allowedHosts,
  ALLOWED_HOSTS,
  RAW_REPO_PREFIX,
  type AllowedHost,
} from './sources/allowlist.ts';
export { parseTftStatic, TFT_STATIC_URL, TftStaticSource, type TftStaticBook, type TftUnit } from './sources/tft-static.ts';
export { parseTftRank, rankText, tftCompLines, tftQueueText, traitText, unitText } from './tft.ts';
export {
  parseShopOdds,
  poolLines,
  poolResult,
  poolSizeOf,
  SET18_POOL,
  type PoolInput,
  type PoolResult,
  type ShopOdds,
  type TftPoolConfig,
} from './tft-pool.ts';
export {
  aceMoment,
  aramLiveMoments,
  benchNote,
  budgetFor,
  candidateNote,
  choiceText,
  CHATTY_SILENCE_FACTOR,
  enteredText,
  expiredCandidate,
  gamesLabel,
  KIND_COOLDOWN_MS,
  KIND_WEIGHTS,
  latencyText,
  levelAllows,
  levelForLine,
  lookBackLine,
  matchClock,
  momentBody,
  momentId,
  objectSide,
  parseVoicePack,
  RIFT_QUIET_SEC,
  riftLiveMoments,
  sortByPriority,
  speechOf,
  spokenQueue,
  streakAt,
  turretTier,
  VERBATIM_KINDS,
  VOICE_BUDGETS,
  VOICE_LEVELS,
  VOICE_LEVEL_LABELS,
  VOICE_PROFILES,
  VOICE_PROFILE_LABELS,
  VoiceGate,
  type CandidateView,
  type Moment,
  type MomentKind,
  type RiftLiveContext,
  type SpeechTier,
  type VoiceLevel,
  type VoiceLevels,
  type VoiceProfileId,
} from './voice/index.ts';
