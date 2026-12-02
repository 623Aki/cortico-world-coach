/**
 * The World itself: one poller reading the client's gameflow, the tools over the snapshot it keeps,
 * and the two side channels that only open while they are needed (the icreate log in a Mayhem game,
 * the Live Client Data API in any match).
 *
 * The poll loop never throws outward. A client that is closed, restarting or answering slowly becomes
 * an error in the health report, not a failed World.
 *
 * The queue catalogue and the game version are read once per client launch, not per tick: both only
 * change when the client restarts, and the catalogue is a few hundred kilobytes.
 */
import { appendFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { WorldContext } from 'cortico/world.ts';
import { adviceEventText, adviceKey, adviceLines, adviceStages, pickProgress, shouldAnnounce, type AdviceInput, type AdviceStage } from './advice.ts';
import { augmentLines, isAnvilCandidate, pickedLine, rosterLines } from './augment-view.ts';
import { CHAMP_SELECT_PATH, parseChampSelect, SUBSET_PATH, type ChampSelectFacts } from './champselect.ts';
import { fetchChampionBook, type ChampionBook } from './champions.ts';
import { COACH_ID, AUTO_ACCEPT_DELAY_MAX, POLL_SECONDS_MAX, POLL_SECONDS_MIN, type CoachConfigSection } from './config.ts';
import { judgeGameState, justEnded, type GameState } from './gamestate.ts';
import { presenceLine, readRunningProcesses, type RunningProcesses } from './game.ts';
import { MatchHistory, filterNote, historyLines, importanceOf, type HistoryKind } from './history.ts';
import { defaultLogPath, deriveKey, logStatus } from './icreate.ts';
import { KnowledgeFile, packSourceLine, searchKnowledge } from './knowledge.ts';
import { LcdClient, liveLines, type LcdFacts, type LiveEvent } from './lcd.ts';
import { isDuplicate, ledgerLine, ledgerProblem, parseLedger, summarize, type LedgerEntry } from './ledger.ts';
import { acedTeam, actorLabel, normalizeName, type RosterEntry } from './live-roster.ts';
import { resolveCredentials, lcuGet, lcuPost, LcuError, type ClientCredentials, type CredentialResult } from './lcu.ts';
import { MayhemTracker, logTime } from './mayhem.ts';
import {
  BACKOFF_SECONDS_MAX,
  BACKOFF_SECONDS_MIN,
  IDLE_POLL_SECONDS_MAX,
  IDLE_POLL_SECONDS_MIN,
  clampActiveSeconds,
  clampBackoffSeconds,
  clampIdleSeconds,
  planPoll,
  type PollPlan,
} from './polling.ts';
import { aramPool, inMatchStrengthLines, riftStructureLines } from './recommend.ts';
import {
  gameLine,
  impliedGameMode,
  kindLabel,
  modeLineDetail,
  modeLineOf,
  parseGameVersion,
  phaseLabel,
  queueKindOf,
  queueLabel,
  readSession,
  stateLines,
  type GameflowSession,
  type QueueKind,
  type SessionSnapshot,
} from './modes.ts';
import { fetchQueueCatalog, type QueueInfo, type QueueCatalog } from './queues.ts';
import {
  durationText,
  gameEndOf,
  outcomeBrief,
  outcomeLabel,
  parseResultSummary,
  resultLines,
  type MatchResult,
  type ResultSummary,
} from './result.ts';
import { cleanName, cleanText, cleanToken, errorText } from './sanitize.ts';
import { AramhexSource, type AramhexCatalog } from './sources/aramhex.ts';
import { AugmentSource, type AugmentCatalog } from './sources/augments.ts';
import { ALL_RANKS, MetatftSource, TFT_QUEUE, ranksFrom } from './sources/metatft.ts';
import { RiftRankSource, laneOf, type RiftRankCatalog } from './sources/rift-rank.ts';
import { TftStaticSource } from './sources/tft-static.ts';
import { parseTftRank, tftCompLines, unitAlias } from './tft.ts';
import {
  judgeTftState,
  parseTftPresence,
  tftLine,
  TFT_PRESENCE_PATH,
  type TftPresence,
  type TftState,
} from './tftclient.ts';
import { judgeTftFromLog, TftLogWatcher, type TftLogFacts } from './tftlog.ts';
import {
  compareText,
  matchComp,
  readTftEog,
  tftResultLines,
  type TftEogMe,
  type TftEogSummary,
} from './tfteog.ts';
import { parseShopOdds, poolLines, poolResult, SET18_POOL } from './tft-pool.ts';
import { advance, transientLines, type TransientState } from './transient.ts';
import { coachToolDecls } from './tools.ts';
import {
  aceMoment,
  aramLiveMoments,
  benchNote,
  builtinRules,
  candidateNote,
  choiceText,
  enteredText,
  expiredCandidate,
  isPackFileName,
  isVoiceLevel,
  isVoiceLevelOrEmpty,
  isVoiceProfileId,
  latencyText,
  levelForLine,
  lookBackLine,
  matchClock,
  momentBody,
  momentId,
  objectSide,
  parseVoicePack,
  readVoiceLevel,
  readVoiceLevelOrEmpty,
  readVoiceProfile,
  renderHint,
  riftLiveMoments,
  ruleFor,
  sortByPriority,
  speechOf,
  spokenQueue,
  TFT_CHOICE_DEBOUNCE_MS,
  tftMoments,
  turretTier,
  VOICE_PACK_FILE,
  VOICE_PROFILE_LABELS,
  VOICE_PROFILE_NOTES,
  VOICE_PROFILES,
  type CandidateView,
  type Moment,
  type RuleTable,
  type TftVoicePrev,
  type VoiceLevel,
  type VoiceLevels,
  type VoiceProfileId,
  VoiceGate,
  VOICE_LEVEL_LABELS,
  VOICE_LEVEL_SHORT,
  VOICE_BUDGETS,
  VOICE_LEVELS,
  voiceSummary,
} from './voice/index.ts';

const SESSION_PATH = '/lol-gameflow/v1/session';
const PATCH_PATH = '/lol-patch/v1/game-version';
const SUMMONER_PATH = '/lol-summoner/v1/current-summoner';
const TFT_RANK_PATH = '/lol-ranked/v1/current-ranked-stats';

/**
 * 结算阶段才会答 200；局内答 404。用它作为「这一局真的打完了」的佐证，
 * 只在阶段已经进入结算时读一次，不挂在每一拍上。
 */
const END_OF_GAME_PATH = '/lol-end-of-game/v1/state';
/**
 * 结算面板：唯一稳定给出胜负的 LCU 端点（`teams[].win`）。
 * `/lol-end-of-game/v1/state` 只证明「打完了」，里面没有战绩字段。
 */
const EOG_STATS_PATH = '/lol-end-of-game/v1/eog-stats-block';

/**
 * The only write request this World makes, and only when `autoAccept` is on: press "accept" on the
 * ready check. No body, loopback only, existing credentials. Nothing else in this package writes.
 */
export const READY_CHECK_ACCEPT_PATH = '/lol-matchmaking/v1/ready-check/accept';

/**
 * 确认进行中的**事实**来源。`phase === 'ReadyCheck'` 是 LoL 客户端的捷径，但云顶独立版
 * （国服 `TFTTencentClient.exe`）实测恒报 `phase = None`：它的排队与确认不写 LoL 的 gameflow。
 * 所以除了 phase，还要直接问这个端点——它存在就说明「正在等一个人点」。Phase 只是省掉一半请求的
 * 快路径，不是唯一判据。
 */
export const READY_CHECK_STATE_PATH = '/lol-matchmaking/v1/ready-check';

/** How long to wait before trying the catalogue again after it failed (the client may still be booting). */
const FACTS_RETRY_MS = 60_000;

/**
 * How long to wait before looking for the client again after that failed. Reading the process command
 * line costs a PowerShell launch, so a closed client must not cost one every poll.
 */
const CREDENTIAL_RETRY_MS = 10_000;

/**
 * How often the icreate log is tailed while a Mayhem game is on. The three cards are on screen for
 * only 5–6 seconds before the person picks, so this cannot ride on the 2-second gameflow poll.
 */
const MAYHEM_POLL_MS = 400;

/** How much of the log to re-read when joining a game already in progress, to pick up the live round. */
const MAYHEM_REWIND_BYTES = 256 * 1024;

/** An offering older than this is no longer "on screen", and is not reported as one. */
const CANDIDATE_TTL_MS = 60_000;

/** Same three augments re-offered within this window is the client repeating itself, not a new round. */
const AUGMENT_REPEAT_MS = 8000;

/**
 * 进选人后最多等这么久，就去推一次「客户端还没发英雄」的建议。
 * 不设上限的话，客户端一直不给（或这一档本来就没有备选）就永远静默；
 * 设了上限，到点先说一句，之后英雄发下来再补推一次（两次的键不同）。
 */
const ADVICE_WAIT_MS = 25_000;

/**
 * 选人会话缓存的有效期。载入 + 进局通常十几秒；超过十分钟还没被用掉的缓存一定是上一局的残留，
 * 宁可不出这一条，也不拿上一局的阵容套到这一局头上。
 */
const FINAL_SELECT_TTL_MS = 10 * 60_000;

/**
 * 局内播报的读法（`SH4` + `SR3` + `AR5`）：局内每拍读 `eventdata`；`playerlist` 按线分别读。
 *
 * 为什么不是一个固定端点预算：两条线对名单的依赖不同。
 *   - 峡谷：名单只用于「谁拿的龙 / 谁推的塔」的归因，英雄与阵营一局不变 → **一局探一次**；
 *   - 乱斗：团灭只能从「五个人同时躺着」看出来（`V8` 实测海克斯不给 `Ace` 事件），
 *     而「躺着」每拍都在变 → 每拍读一次。
 * 事件端点连续 3 次读不到就退避 30 秒，两轮仍读不到就这一局关掉（`AR9`）。
 */
const LIVE_VOICE_FAIL_LIMIT = 3;
const LIVE_VOICE_BACKOFF_MS = 30_000;
const LIVE_VOICE_ROUNDS_MAX = 2;
/** 第一拍把历史吃掉，只留最后 20 秒：重连 / 半场接入不该把半局重播一遍。 */
const LIVE_VOICE_REWIND_SEC = 20;
/** 峡谷的名单一局只探一次；没读到就每 30 秒再试，读到了就不再问。 */
const LIVE_VOICE_ROSTER_RETRY_MS = 30_000;

/**
 * How often the operating system is asked whether the client and the match process are up. It
 * answers even with no client credentials, so the page can say "game running, client not answering"
 * instead of only "unreachable".
 */
/**
 * 进程表的重查间隔（`SR8`）。原来是 5 秒：一局里每 5 秒 spawn 一次 `tasklist` 整表枚举，
 * 这个节奏本身就是「进程扫描」的形状。20 秒对三个灯与 `coach_health` 完全够用，且不碰任何语义。
 */
const PRESENCE_MS = 20_000;

/** The name this World shows in the rail and on its own page. */
export const COACH_LABEL = '英雄联盟-场边助手';

/** Pushed when the client's stage changes, once per change. */
export const PHASE_EVENT = 'coach.phase';

/** Pushed when a new set of three augments appears, once per offering. */
export const AUGMENT_EVENT = 'coach.augment';

/** Pushed once per game, when champion select opens and the queue has an advice bucket. */
export const ADVICE_EVENT = 'coach.advice';

/**
 * Pushed once when the client leaves the match: `InProgress` → 结算前 / 结算 / 空闲。
 * 这是「这一局结束了」的明确信号——在此之前只能靠 phase 文案自己推断。
 */
export const GAMEOVER_EVENT = 'coach.gameover';

/**
 * 赛后一页（`SH7` / `SR6`）：一局打完推一次，正文就是四段（结果 / 我 / 双方 / 一句）。
 *
 * 与 `coach.gameover` 分开：后者只说「这一局结束了」以及胜负，是状态变化；这一条是**复盘**，
 * 数据来自结算面板，晚一两秒才有。没有面板时仍推，但会写明只有胜负与时长。
 */
export const RESULT_EVENT = 'coach.result';

/**
 * 主动开口的唯一出口（`SH4`）。`coach.phase` / `coach.augment` / `coach.gameover` 是**状态变化**，
 * 这一个才是「比赛里发生了什么」：正文是可以直接说出口的成句，`meta` 里带同一份事实供改写。
 *
 * 不新增 read 工具来装播报：播报是「它主动说」，不是「你去查」。多一个工具只会让模型在局内反复调用。
 */
export const MOMENT_EVENT = 'coach.moment';

/**
 * 包内的环境提示词模板（§13.3 / `SH10`）。`promptDocs` 的 `path` 指向它；部署目录下的
 * `worlds/coach/ENV_PROMPT.md` 由框架优先读取，WebUI 的覆盖也写在那份上。
 */
const ENV_PROMPT_PATH = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));

/**
 * The accept delay, clamped once for both the config page and the poll loop: a value typed into the
 * page and a value hand-edited into config.json must land on the same number.
 */
export function clampAcceptDelay(raw: unknown): number {
  const value = Number(raw);
  const seconds = Number.isFinite(value) ? Math.round(value) : 0;
  return Math.min(AUTO_ACCEPT_DELAY_MAX, Math.max(0, seconds));
}

/**
 * 读取间隔的同一道夹子。页面上的数字框与手改的 `config.json` 都会走这里：0 秒会把客户端问烦，
 * 999 秒会让人以为插件坏了，两者都落回 1–30。夹子的本体在 `polling.ts`（两档共用一套口径）。
 */
export function clampPollSeconds(raw: unknown): number {
  return clampActiveSeconds(raw);
}

/** 页面上的三条线名。句子在服务端拼好，页面不自己拼「峡谷/上路」这类近义词。 */
const VOICE_LINE_LABELS: Record<'rift' | 'aram' | 'tft', string> = {
  rift: '峡谷',
  aram: '大乱斗',
  tft: '云顶',
};

/** 运行日志里的配色，与 `ui.log` 的 `WebUiLogTone` 同一套词（页面直接透传）。 */
type RunLogTone = 'plain' | 'dim' | 'warn' | 'bad';

/** 闸门给出的挡下原因码 → 日志里的一句话。码本身留在 `gate.ts`，这里只翻给看日志的人。 */
const GATE_REASON_LABELS: Record<string, string> = {
  'other-line': '不是这条线的闸门',
  level: '当前档位不播这一类',
  'line-detail': '这个子档不播三选一',
  duplicate: '这条已经说过',
  cap: '这一局的条数用完了',
  'milestone-once': '同一个里程碑只播一次',
  cooldown: '同类还在冷却',
  silence: '还在最小静默窗口里',
};

interface RunLogLine {
  seq: number;
  at: string;
  tone: RunLogTone;
  text: string;
}

/** 服务端最多留这么多行；页面一次拿最近 `RUN_LOG_PAGE` 行。 */
const RUN_LOG_MAX = 200;
const RUN_LOG_PAGE = 100;

/**
 * The side effects this World has, injectable so the poll loop can be exercised without a client:
 * one read of the client's API, one lookup of how to reach it, the two public tables, the in-match
 * API, and the champion board.
 */
export interface CoachDeps {
  get?(credentials: ClientCredentials, path: string, timeoutMs?: number): Promise<unknown>;
  /** The only write channel; used by the auto-accept path and by nothing else. */
  post?(credentials: ClientCredentials, path: string, timeoutMs?: number): Promise<unknown>;
  credentials?(): Promise<CredentialResult>;
  augments?: AugmentSource;
  aramhex?: AramhexSource;
  /** 峡谷分路榜（101）；测试替换它就不联网。 */
  riftRank?: RiftRankSource;
  metatft?: MetatftSource;
  tftStatic?: TftStaticSource;
  lcd?: LcdClient;
  /** What the operating system says is running; tests replace it so no `tasklist` is spawned. */
  presence?(): Promise<RunningProcesses>;
  /**
   * TFT 日志读一次 → 事实。测试必须替换：默认实现会去读本机日志，
   * 于是「presence 说什么」那几条用例会被机器上真在打的云顶顶掉。
   */
  tftLog?(): TftLogFacts | null;
  /**
   * 云顶局末统计读一次（`%LOCALAPPDATA%\TFT\Saved\Logs\TFTEoGStats.json`）。测试替换它，
   * 免得读到本机上上一局的残留；`mtimeMs` 用来判断这份文件是不是这一局的。
   */
  tftEog?(me?: TftEogMe): { summary: TftEogSummary | null; mtimeMs: number; reason: string };
  /** 账本文件。测试指向临时目录，不写进真实部署数据目录。 */
  ledgerFile?: string;
  /** 知识包。测试用它指向准备好的临时文件。 */
  knowledgeFile?: KnowledgeFile;
}

export class CoachWorld implements World {
  readonly id = COACH_ID;

  private host: WorldHost | null = null;
  /** 下一拍的定时器。**不是** `setInterval`：退避要改间隔，链条每拍自己排下一拍。 */
  private timer: ReturnType<typeof setTimeout> | null = null;
  private mayhemTimer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  /** 连续「客户端在跑但读不到」的次数；一次读通就归零。退避按它算，见 `polling.ts`。 */
  private errorStreak = 0;
  /** 下一拍为什么是这个间隔。`coach_health` 与设置页原样印出来，便于对账。 */
  private pollPlan: PollPlan | null = null;

  private creds: ClientCredentials | null = null;
  private credentialTried: string[] = [];
  private credsRetryAt = 0;
  private catalog: QueueCatalog | null = null;
  private patch = '';
  private factsRetryAt = 0;

  private mayhem: MayhemTracker | null = null;
  private mayhemNote = '还没到对局，未开始监听';
  /**
   * 三选一的推送节流。客户端会把同一组候选反复重推（实测一局里 18:54:14 / 26 / 27 / 31 连推四次），
   * 状态机按「候选变了」判断，重推本来就该再报一次；但对收事件的人是同一件事，8 秒内只报一次。
   */
  private offered: { key: string; at: number } | null = null;
  private readonly augments: AugmentSource | null;
  private readonly aramhex: AramhexSource | null;
  private readonly riftRank: RiftRankSource | null;
  private readonly metatft: MetatftSource | null;
  private readonly tftStatic: TftStaticSource | null;
  private aramhexCache: AramhexCatalog | null = null;
  /** 峡谷榜按「路 + 版本」缓存，同一局里工具与事件共用一份。 */
  private riftRankCache: { lane: string; patch: string; catalog: RiftRankCatalog } | null = null;

  private champions: ChampionBook | null = null;
  private championNote = '英雄表还没读';
  private championRetryAt = 0;
  private champSelect: ChampSelectFacts | null = null;
  private champSelectNote = '不在选人阶段';
  /** 进选人的时刻：给「客户端一直不发英雄」设上限，到点先推一次，之后英雄出现再补一次。 */
  private champSelectSince = 0;
  /**
   * 离开选人时留下的最后一版会话。
   *
   * `/lol-champ-select/v1/session` 进了载入就读不到了，而阵容分析要等双方都锁完才能说——
   * 那一拍正好是选人结束之后。所以只能在这里存一份，载入阶段拿出来用一次。
   */
  private finalSelect: ChampSelectFacts | null = null;
  private finalSelectGame: number | null = null;
  private finalSelectAt = 0;
  /** 已经推过阵容分析的那一局（`adviceKey`）。换局时清掉。 */
  private lineupKey = '';
  /** 这一局已经推过哪些阶段（键是 `gameId:阶段`）。候选与可用各一条，互不吞掉。 */
  private advisedStages = new Set<string>();

  /**
   * 说话层（`SH4`）：一局一个闸门。`gameId` 变了才换；`Reconnect` 阶段判出来的仍然是「局内」，
   * 所以重连不会重建闸门，也就不会重播（设计文档 §3.7 的第三条硬规则）。
   */
  private voice: VoiceGate | null = null;
  /** 这一局说过的 Moment。三处出口（事件 / coach_live 回看 / 页面时间轴）共用同一份措辞。 */
  private moments: Moment[] = [];
  /** 保底口吻的规则表缓存（`SH11`）；键是 `口吻:包名`，换口吻立即失效。 */
  private voiceRulesCache: { key: string; rules: RuleTable; note: string } | null = null;

  /**
   * 自己的 PUUID 与显示名：云顶局末的 `players[]` 没有「本地玩家」标记（实测 2026-11-30），
   * 只能拿它去对上自己那一行。取到一次就一直用；取不到是空串，不重试到天荒地老。
   */
  private selfPuuid = '';
  private selfName = '';

  /**
   * 页面下方那块「运行日志」（`SH12`）。只留最近 200 行，靠 `seq` 让页面增量追加：
   * 页面每 2 秒拉一次状态，用序号判断哪些是新的，不重复打印。
   *
   * 记的是**这一类事**：进程与客户端上下线、对局状态切换、每一次播报（含被闸门挡下的原因）、
   * 云顶日志/局末的读取结论、设置写回、错误。不记轮询心跳——那会把日志刷成噪声。
   */
  private runLog: RunLogLine[] = [];
  private runLogSeq = 0;
  /** 上一次记过的状态指纹：只在变化时写一行，避免每拍重复。 */
  private logFingerprints = new Map<string, string>();
  /** 已知的这一局编号，用来识别「换局了没有」。客户端不给编号时为 null，靠进场重建兜底。 */
  private spokenGameId: number | null = null;
  /**
   * 进局那一句先攒着：`GameStart` 是载入，设计文档 §4.3 把载入列为唯一明令禁止开口的窗口。
   * 闸门在载入时就建好（这一局从此开始），但话要等 `InProgress` / `Reconnect` 才说。
   */
  private pendingEnter: Moment | null = null;

  // ── 本局流水（`SH13`）与账本（`SH14`）─────────────────────────────────────
  /**
   * 这一局看到过什么。与 `moments` 分开：`moments` 是「说出口的」，这一份是「发生过的」——
   * 被闸门挡下的、没资格成句的（双杀、第一条兵线）也记，因为人回头问的是「刚才那波怎么了」，
   * 而不是「你刚才说了什么」。
   */
  private readonly history = new MatchHistory();
  /** 连上 / 掉线的切换计数，只用来给流水造一个不重复的键。 */
  private linkSeq = 0;
  /** 阶段变化的单调计数：流水有界 200 条，`size` 满了之后不再增长，不能拿它当去重键。 */
  private phaseSeq = 0;
  private linkState: 'unknown' | 'up' | 'down' = 'unknown';
  /** 本局见过的强化（海克斯才有）：名字 + 出现时刻，给 `coach_transient`。 */
  private augmentsSeen: Array<{ name: string; at: string }> = [];

  /** 盘上有几条摘要 / 几条坏行；`ledgerNote` 说明上一次读写的结果。 */
  private ledgerNote = '还没读过账本';
  private ledgerBad = 0;
  private ledgerNoId = 0;
  private ledgerCount = 0;
  /** 这一局已经入过账没有：`coach.result` 与「回到大厅」两条路都可能走到，只允许记一条。 */
  private ledgerWritten = false;

  /** 本局内存态的基线（`coach_transient`）：上一拍的值与它们各自最后变化的对局钟秒数。 */
  private transient: TransientState | null = null;
  private transientNote = '';

  /** 本地知识包（可选）。读不到就是「没部署」，不影响其他工具。 */
  private readonly knowledgeFile: KnowledgeFile;
  private knowledgeNote = '还没读过知识包';

  /**
   * 三选一的端到端表现（`AR3`）：延迟与「过期没推」的说明都写进 `coach_health`。
   * 验收表要求「端到端 ≤1.5 秒」是一个可数的数，不能只靠实机感觉。
   */
  private choiceNote = '';

  /**
   * 局内播报（`SR3` / `AR5`）：峡谷与乱斗共用这一条通道，每拍读 `eventdata`；
   * 名单按线决定频率（见 `LIVE_VOICE_ROSTER_RETRY_MS` 的注释）。
   * 一局的游标与退避状态都在换局时清空（`startVoice`）。
   */
  private liveVoiceSeen = new Set<string>();
  private liveVoiceNote = '还没读过局内事件';
  private liveVoiceFails = 0;
  private liveVoiceRounds = 0;
  private liveVoiceResumeAt = 0;
  private liveVoiceDead = false;
  /** 名单：召唤师名 → 英雄 / 阵营 / 是否在等复活。归因与团灭都读它，`summonerName` 不进输出。 */
  private liveVoiceRoster: RosterEntry[] = [];
  /** 上一次探名单的时刻：峡谷一局只探一次，失败才按退避重试。 */
  private liveVoiceRosterAt = 0;
  /** 我方阵营（`ORDER` / `CHAOS`）。离开局内也留着——结算面板按队伍判胜负要用。 */
  private liveVoiceLocalTeam = '';
  /** 自己的召唤师名：只在内存里比对，绝不进输出。 */
  private liveVoiceMeName = '';
  /** 上一拍的团灭状态：只在「刚被团灭」那一下说一句，不每拍重复。 */
  private liveVoiceAce: 'ours' | 'theirs' | null = null;
  /** 第一拍先把已有事件标成已读（`LIVE_VOICE_REWIND_SEC`），重连不重播。 */
  private liveVoiceBaseline = false;
  /**
   * 这一局的胜负（`R4.1`）。`GameEnd.Result` 只有局内最后几拍拿得到，2999 一关就没了，
   * 所以读到就冻在这里，直到下一局开始（`startVoice`）。
   */
  private matchResult: MatchResult | null = null;
  /** 胜负这条是怎么来的 / 为什么没拿到，写进 health。 */
  private resultNote = '这一局还没读到胜负';
  /**
   * 赛后一页（`SH7` / `SR6`）。结算面板读一次就冻在这里：结算阶段过去后 2999 与面板都会消失，
   * 而 `coach_result` 要在回到大厅后仍答得出来。下一局开始时由 `startVoice` 清空。
   */
  private resultSummary: ResultSummary | null = null;
  /** 结算面板的原始应答：面板没读到时为 null，读到了就留着给 `coach_result` 重算。 */
  private eogBlock: unknown = null;
  /** 结算面板试过几次：一直不应答就停手，不把结算阶段变成每拍一次请求。 */
  private eogAttempts = 0;
  private eogReadAt = 0;
  /** `coach.result` 一局只推一次。 */
  private resultPushed = false;
  /**
   * 赛后一页属于哪条线（`SR6` / `TF6`）。`coach_result` 只答最近一次真的完赛的那一页：
   * 光看 `resultSummary` / `matchResult` 会把上一局峡谷的页答成这一局云顶的页。
   */
  private resultLine: 'rift' | 'aram' | 'tft' | null = null;
  /** 这一局不做复盘的原因（重开 / 自定义 / 训练模式）；空串表示正常复盘。 */
  private reviewSkip = '';
  /** 赛前的临时闸门（选人阶段那一句用）。进局或离开选人后作废，不影响局内的一局一闸门。 */
  private preGameVoice = false;

  /** 上一拍判出来的对局状态，用来识别「刚从局内出来」。 */
  private gameState: GameState | null = null;
  /** 结算接口是否答了：局内 404，结算阶段 200，是「真的打完了」的佐证。 */
  private endOfGameOpen = false;
  private endOfGameNote = '还没到结算';
  /** 局内那一局的编号与队列。结算阶段 `queue` 可能还在，但空闲后会清空，所以自己留一份。 */
  private lastInGame: {
    gameId: number | null;
    queueKind: QueueKind;
    queueId: number | null;
    gameMode: string;
    patch: string;
  } | null = null;

  /**
   * 云顶独立版的状态。它不写 LoL 的 gameflow，但会把自己的状态机写进 UE 日志
   * （`%LOCALAPPDATA%\TFT\Saved\Logs\TFT.log`）——那一份是主通道，读法与判定口径在 `tftlog.ts`。
   * 在线状态只作为日志缺失时的退路（实测进局内后它仍是 outOfGame，不可靠）。
   */
  private tftPresence: TftPresence | null = null;
  private tftState: TftState | null = null;
  private tftFacts: TftLogFacts | null = null;
  private tftFactsAt = 0;
  /** 云顶日志的增量游标（`TF1`）：记 offset，只读新增字节，不再每 2 秒整读一份 2 MB 的日志。 */
  private readonly tftWatcher = new TftLogWatcher();

  /**
   * 云顶线的说话层（`TF3`–`TF5` / `TF8`）。与 LoL 那一个闸门分开：云顶的对局不写 gameflow，
   * `startVoice` 那条路根本不会走到它。闸门在**会话开始时**建（确认框要能说），**进局时重建**
   * （赛前那两句不占这一局的静默窗口），离开局内时丢掉。
   */
  private tftVoice: VoiceGate | null = null;
  /** 上一拍的状态。云顶的每一条播报都是「和上一拍比变了什么」，没有它就分不清「刚发生」与「一直在」。 */
  private tftPrev: TftVoicePrev | null = null;
  /** 这一局是否已经报过第一次选秀（`TF3`：一局只报第一次）。 */
  private tftDraftSaid = false;
  /** 上一次强化窗口的墙钟时刻，用于窗口去抖（一个窗口里日志会连写几行）。 */
  private tftChoiceAtMs: number | null = null;
  /** 这一局开始的墙钟时刻：判断局末统计是不是这一局的（`mtime` 早于它就是上一局的残留）。 */
  private tftGameStartedAt = 0;
  private tftMomentNote = '还没进云顶对局';
  /** 离开局内时抓到的队列（`queueName` 在回到大厅后仍可能在，但不该依赖它）。 */
  private tftLastGame: { queueId: number | null; queueName: string } | null = null;
  /** 云顶局末一页（`TF6`）。一局只抓一次，`coach.result` 与 `coach_result` 读同一份。 */
  private tftResult: TftEogSummary | null = null;
  private tftResultPushed = false;
  private tftResultNote = '这一局还没打完';

  private readonly lcd: LcdClient;
  private liveNote = '还没取过局内数据';

  private snapshot: SessionSnapshot | null = null;
  private lastOk: Date | null = null;
  private error: string | null = null;
  private lastPhase = '';
  private presence: RunningProcesses | null = null;
  private presenceAt = 0;

  private readonly get: NonNullable<CoachDeps['get']>;
  private readonly post: NonNullable<CoachDeps['post']>;
  private readonly resolve: NonNullable<CoachDeps['credentials']>;
  private readonly readPresence: NonNullable<CoachDeps['presence']>;
  private readonly readTftLog: NonNullable<CoachDeps['tftLog']>;
  private readonly readTftEog: NonNullable<CoachDeps['tftEog']>;
  private readonly ledgerFile: string;

  /** Auto-accept: at most one scheduled timer per ready check, and one attempt per check. */
  private acceptTimer: ReturnType<typeof setTimeout> | null = null;
  private acceptState: 'idle' | 'scheduled' | 'sent' | 'failed' = 'idle';
  private acceptNote = '';

  constructor(private readonly ctx: WorldContext<CoachConfigSection>, deps: CoachDeps = {}) {
    this.get = deps.get ?? ((credentials, path, timeoutMs) => lcuGet<unknown>(credentials, path, timeoutMs));
    this.post =
      deps.post ?? ((credentials, path, timeoutMs) => lcuPost<unknown>(credentials, path, timeoutMs ?? 2000));
    this.resolve = deps.credentials ?? (() => resolveCredentials(this.ctx.cfg.lockfile));
    this.readPresence = deps.presence ?? (() => readRunningProcesses());
    this.readTftLog = deps.tftLog ?? (() => this.tftWatcher.poll());
    this.readTftEog = deps.tftEog ?? ((me) => readTftEog(undefined, me));
    // 账本落在部署数据目录；`dataDir` 为空（测试 / 老部署）时退回部署目录。
    const baseDir = this.ctx.dataDir || this.ctx.botDir || '';
    this.ledgerFile = deps.ledgerFile ?? (baseDir ? join(baseDir, 'coach-ledger.jsonl') : 'coach-ledger.jsonl');
    this.knowledgeFile = deps.knowledgeFile ?? new KnowledgeFile(baseDir);
    const online = this.ctx.cfg.onlineTables !== false;
    this.augments = deps.augments ?? (online ? new AugmentSource() : null);
    this.aramhex = deps.aramhex ?? (online ? new AramhexSource() : null);
    this.riftRank = deps.riftRank ?? (online ? new RiftRankSource() : null);
    this.metatft = deps.metatft ?? (online ? new MetatftSource() : null);
    this.tftStatic = deps.tftStatic ?? (online ? new TftStaticSource() : null);
    this.lcd = deps.lcd ?? new LcdClient();
  }

  /**
   * 环境提示词的变量（设计文档 §13.3 / `SH10`）。
   *
   * 只放**变动不频繁**的值：档位与口吻来自设置，不是每一拍都在变的状态。实时状态（当前模式、
   * 局内第几分钟）不进这里——那会让每次请求的 system 段都不一样，缓冲与可读性都吃亏；
   * 那些事实本来就随事件与工具回执到模型眼前。
   *
   * **不提供人格文本**：扩展读不到 persona，也不该假装读得到（§13.7）。
   */
  envPromptVars(): Record<string, string> {
    const cfg = this.ctx.cfg;
    const levels: VoiceLevels = {
      level: readVoiceLevel(cfg.voiceLevel),
      rift: readVoiceLevelOrEmpty(cfg.voiceRift),
      aram: readVoiceLevelOrEmpty(cfg.voiceAram),
      tft: readVoiceLevelOrEmpty(cfg.voiceTft),
    };
    return {
      botName: this.ctx.botName || 'Coo',
      voiceProfile: VOICE_PROFILE_LABELS[readVoiceProfile(cfg.voiceProfile)],
      riftLevel: VOICE_LEVEL_SHORT[levelForLine(levels, 'rift')],
      aramLevel: VOICE_LEVEL_SHORT[levelForLine(levels, 'aram')],
      tftLevel: VOICE_LEVEL_SHORT[levelForLine(levels, 'tft')],
    };
  }

  tools(): ToolDef[] {
    return coachToolDecls().map((decl) => ({
      ...decl,
      handler: async (args) => {
        if (decl.name === 'coach_state') return this.stateText();
        if (decl.name === 'coach_augments') return this.augmentsText();
        if (decl.name === 'coach_advice') {
          const champion = typeof args.champion === 'string' ? args.champion : undefined;
          return this.adviceText(champion);
        }
        if (decl.name === 'coach_live') return this.liveText();
        if (decl.name === 'coach_result') return this.resultText();
        if (decl.name === 'coach_events') return this.eventsText(args);
        if (decl.name === 'coach_ledger_read') return this.ledgerReadText(args);
        if (decl.name === 'coach_transient') return this.transientText();
        if (decl.name === 'coach_knowledge') return this.knowledgeText(args);
        if (decl.name === 'coach_tft_comps') return this.tftCompsText(args);
        if (decl.name === 'coach_tft_pool') return this.tftPoolText(args);
        return this.healthText();
      },
    }));
  }

  /**
   * The World's own page: two lamps — the client and the match process — and one panel that answers
   * with the same facts the tools do. It reads them again on every request, so an open page follows
   * the game without waiting for the next poll.
   */
  webUi(): WorldWebUiDecl {
    const lolUp = this.presence?.lol ?? false;
    const tftUp = this.presence?.tft ?? false;
    const gameUp = this.presence?.game ?? false;
    return {
      label: COACH_LABEL,
      lamps: [
        {
          label: '客户端',
          state: this.snapshot ? 'online' : lolUp ? 'loading' : 'offline',
          hint: this.snapshot ? '英雄联盟客户端在应答' : lolUp ? '进程在，接口还没应答' : '英雄联盟客户端没开',
        },
        {
          label: 'TFT',
          state: tftUp ? 'online' : 'offline',
          // 实测（2026-11 国服）：TFT 独立客户端连的是同一个 LCU 端口，但大厅阶段
          // `/lol-gameflow/v1/session` 直接 404，队列、对局都不经过 LoL 的 gameflow。
          // 在不在局内只能读账号的在线状态，所以 hint 直接用那份判定的结论。
          hint: tftUp
            ? (this.tftState ? tftLine(this.tftState) : 'TFT 独立客户端在跑（不走 LoL 的 gameflow）')
            : 'TFT 客户端没开',
        },
        {
          label: '对局',
          state: gameUp ? 'online' : 'offline',
          hint: gameUp ? '对局进程在跑' : '没有对局进程',
        },
      ],
      panels: [
        {
          id: 'status',
          title: '对局状态',
          description: '客户端与对局进程是否在跑、当前模式与队列、海克斯三选一的三个候选与双方英雄。',
        },
        {
          id: 'config',
          title: '设置',
          description: '自动接受对局、合规模式与两处数据来源开关；改完立即写入本机配置。',
        },
      ],
      invoke: async (panel, method, args) => {
        if (panel === 'status' && method === 'status') return this.statusSnapshot();
        if (panel === 'config' && method === 'read') return this.configSnapshot();
        if (panel === 'config' && method === 'save') return this.applyConfig(args[0]);
        throw new Error(`未知面板方法：${panel}.${method}`);
      },
      /**
       * 环境提示词（§13.3）：事件正文怎么读、哪些事实不许改、红线与长度。
       *
       * 这是本扩展唯一能写进 system 段的东西——人格由 persona 决定，扩展读不到人格文本，
       * 能做的是把「边界」送到它旁边，并把措辞留在参考行里（§13.7）。
       * 变量只有档位与口吻：实时状态不进 system（见 `envPromptVars`）。
       */
      promptDocs: [
        {
          key: 'worlds.coach.envPrompt',
          title: '场边助手 · 环境提示词',
          description: '事件正文的读法（事实行 / 参考行 / 照说档）、事实不变量、红线与按线长度。可在「提示词」页覆盖。',
          path: ENV_PROMPT_PATH,
          role: 'envPrompt',
          vars: [
            { name: 'botName', description: '这个 bot 的名字；没设置时是 Coo。' },
            { name: 'voiceProfile', description: '当前保底口吻的名字（教练 / 一起打的人 / 同桌的解说 / 自定义话术包）。' },
            { name: 'riftLevel', description: '峡谷这一局实际生效的播报档位。' },
            { name: 'aramLevel', description: '大乱斗这一局实际生效的播报档位。' },
            { name: 'tftLevel', description: '云顶这一局实际生效的播报档位。' },
          ],
        },
      ],
    };
  }

  /**
   * The settings panel's contents.
   *
   * Two kinds of keys end up here: the ones a person tunes **for themselves** (播报档位、按线覆盖、
   * 读取频率) and the ones that are plain switches. Everything the form writes goes through
   * `persist()`, so `config.json` and this page cannot disagree.
   *
   * Three keys stay in the file on purpose — `lockfile` / `mayhemLog` (安装路径，自动探测通常就对)
   * and `tftShopOdds` (一整张概率表)。写进表单只会让人以为非填不可；页面底部会写明这一点。
   */
  private configSnapshot(): Record<string, unknown> {
    const cfg = this.ctx.cfg;
    const levels: VoiceLevels = {
      level: readVoiceLevel(cfg.voiceLevel),
      rift: readVoiceLevelOrEmpty(cfg.voiceRift),
      aram: readVoiceLevelOrEmpty(cfg.voiceAram),
      tft: readVoiceLevelOrEmpty(cfg.voiceTft),
    };
    return {
      autoAccept: cfg.autoAccept === true,
      autoAcceptDelaySeconds: clampAcceptDelay(cfg.autoAcceptDelaySeconds),
      autoAcceptDelayMax: AUTO_ACCEPT_DELAY_MAX,
      hideAugmentWinRates: cfg.hideAugmentWinRates === true,
      mayhem: cfg.mayhem !== false,
      onlineTables: cfg.onlineTables !== false,
      voiceLevel: levels.level,
      voiceRift: levels.rift,
      voiceAram: levels.aram,
      voiceTft: levels.tft,
      /** 四个档位的值与文案都从 `gate.ts` 取：改文案只改一处，页面不另抄一份。 */
      voiceLevelOptions: VOICE_LEVELS.map((value) => ({ value, label: VOICE_LEVEL_LABELS[value] })),
      /** 按线覆盖多一颗「跟随总档位」（空串）。 */
      voiceLineOptions: [{ value: '', label: '跟随总档位' }, ...VOICE_LEVELS.map((value) => ({ value, label: VOICE_LEVEL_LABELS[value] }))],
      /**
       * 三条线**此刻实际**生效的档位。覆盖与总档位的关系由 `levelForLine` 算完再给页面，
       * 页面不做这个推理——否则页面上会出现第二套口径。
       */
      voiceEffective: (['rift', 'aram', 'tft'] as const)
        .map((line) => `${VOICE_LINE_LABELS[line]} ${VOICE_LEVEL_SHORT[levelForLine(levels, line)]}`)
        .join('｜'),
      /** 保底口吻（`SH11`）：选项与说明都从 `voice/profiles` 取，页面不另抄一份。 */
      voiceProfile: readVoiceProfile(cfg.voiceProfile),
      voiceProfileOptions: VOICE_PROFILES.map((value) => ({ value, label: VOICE_PROFILE_LABELS[value] })),
      /**
       * 口吻那一行说明：默认是这套口吻的定位；`custom` 读包失败时换成失败原因，
       * 页面照原样印出来——「读不到」必须看得见，不能显示成「已生效」。
       */
      voiceProfileNote: (() => {
        const id = readVoiceProfile(cfg.voiceProfile);
        const note = this.voiceRules().note;
        return note ? `${VOICE_PROFILE_NOTES[id]}（${note}）` : VOICE_PROFILE_NOTES[id];
      })(),
      voicePack: this.packFileName(),
      pollSeconds: this.pollSecondsNow(),
      pollSecondsMin: POLL_SECONDS_MIN,
      pollSecondsMax: POLL_SECONDS_MAX,
      idlePollSeconds: clampIdleSeconds(cfg.idlePollSeconds),
      idlePollSecondsMin: IDLE_POLL_SECONDS_MIN,
      idlePollSecondsMax: IDLE_POLL_SECONDS_MAX,
      backoffMaxSeconds: clampBackoffSeconds(cfg.backoffMaxSeconds),
      backoffMaxSecondsMin: BACKOFF_SECONDS_MIN,
      backoffMaxSecondsMax: BACKOFF_SECONDS_MAX,
      /** 现在用的是哪一档、为什么。两档与退避的推理只在服务端做，页面不另算一遍。 */
      pollLine: (this.pollPlan ?? this.pollPlanNow()).why,
      acceptLine: this.acceptHealthLine(),
      /** 上一次保存被丢掉的键（见 `applyConfig`）。页面据此说「这条没写进去」，而不是照样报「已保存」。 */
      dropped: [] as string[],
    };
  }

  /**
   * Write the panel's switches. Every field is validated here rather than trusted from the page:
   * a wrong type is dropped, numbers land on the same clamps the config file allows, and an empty
   * patch writes nothing.
   *
   * A rejected key is **named** in the answer (`dropped`) instead of being dropped silently: a pasted
   * rule table over the length limit would otherwise look saved while the page kept showing the old one.
   */
  private applyConfig(patch: unknown): Record<string, unknown> {
    const input = (patch ?? {}) as Record<string, unknown>;
    const next: Partial<CoachConfigSection> = {};
    const dropped: string[] = [];
    const put = (key: keyof CoachConfigSection, value: unknown): void => {
      (next as Record<string, unknown>)[key] = value;
    };
    /** 出现即校验：没给就跳过，给了但不对就记一笔（页面要能说出是哪个键）。 */
    const flag = (key: 'autoAccept' | 'hideAugmentWinRates' | 'mayhem' | 'onlineTables'): void => {
      const value = input[key];
      if (value === undefined) return;
      if (typeof value === 'boolean') put(key, value);
      else dropped.push(key);
    };
    const level = (key: 'voiceLevel' | 'voiceRift' | 'voiceAram' | 'voiceTft'): void => {
      const value = input[key];
      if (value === undefined) return;
      const ok = key === 'voiceLevel' ? isVoiceLevel(value) : isVoiceLevelOrEmpty(value);
      if (ok) put(key, value);
      else dropped.push(key);
    };
    const seconds = (key: 'autoAcceptDelaySeconds' | 'pollSeconds' | 'idlePollSeconds' | 'backoffMaxSeconds'): void => {
      const value = input[key];
      if (value === undefined) return;
      if (typeof value === 'number' && Number.isFinite(value)) {
        if (key === 'pollSeconds') put(key, clampPollSeconds(value));
        else if (key === 'idlePollSeconds') put(key, clampIdleSeconds(value));
        else if (key === 'backoffMaxSeconds') put(key, clampBackoffSeconds(value));
        else put(key, clampAcceptDelay(value));
      } else dropped.push(key);
    };
    /** 口吻只认四个枚举值；话术包只认文件名（拒绝路径分隔符，读取不越出部署目录）。 */
    const profile = (): void => {
      const value = input.voiceProfile;
      if (value === undefined) return;
      if (isVoiceProfileId(value)) put('voiceProfile', value);
      else dropped.push('voiceProfile');
    };
    const pack = (): void => {
      const value = input.voicePack;
      if (value === undefined) return;
      // 与读取侧（`packFileName`）同一条判据：`.` / `..` 在这里也拒绝，不能保存成功再悄悄换名。
      if (isPackFileName(value)) put('voicePack', value.trim());
      else dropped.push('voicePack');
    };

    flag('autoAccept');
    flag('hideAugmentWinRates');
    flag('mayhem');
    flag('onlineTables');
    level('voiceLevel');
    level('voiceRift');
    level('voiceAram');
    level('voiceTft');
    profile();
    pack();
    seconds('autoAcceptDelaySeconds');
    seconds('pollSeconds');
    seconds('idlePollSeconds');
    seconds('backoffMaxSeconds');

    if (Object.keys(next).length > 0) {
      this.ctx.persist(next);
      this.note(`设置写回：${Object.keys(next).join('、')}`, 'dim');
      // Turning the switch off has to cancel a timer that is already waiting, not wait for the next poll.
      void this.syncAutoAccept();
      // 「改完立即生效」对读取节奏也要成立：配置变了、节奏没变等于没改。三个键都影响下一拍。
      if (
        (next.pollSeconds !== undefined || next.idlePollSeconds !== undefined || next.backoffMaxSeconds !== undefined) &&
        this.host
      ) {
        this.armPoll();
      }
      // 档位不重排：闸门按局建（重连也不重建），这一局沿用开局时的档位，下一局按新的走。
    }
    if (dropped.length > 0) this.note(`设置被拒：${dropped.join('、')}`, 'warn');
    return { ...this.configSnapshot(), dropped };
  }

  /** What the page shows, in one answer: processes, the client's state, and the current offering. */
  private async statusSnapshot(): Promise<Record<string, unknown>> {
    await this.refreshPresence();
    const facts = this.snapshot;
    const queue = facts ? this.queueInfo(facts) : null;
    const state = this.gameState ?? judgeGameState(facts?.phase ?? 'None');
    const now = new Date();
    return {
      // `at` stays a UTC instant for anything that parses it; the page prints `atLabel`, because the
      // browser's own timezone is not necessarily this World's (`ctx.timezone`, read from the config).
      at: now.toISOString(),
      atLabel: this.clockLabel(now),
      presence: {
        client: this.presence?.client ?? false,
        lol: this.presence?.lol ?? false,
        tft: this.presence?.tft ?? false,
        game: this.presence?.game ?? false,
        error: this.presence?.error ?? null,
        line: presenceLine(this.presence),
      },
      client: {
        answering: facts !== null,
        phase: facts?.phase ?? '',
        phaseLabel: facts ? phaseLabel(facts.phase) : '',
        mode: facts?.gameMode ?? '',
        // 空闲大厅里客户端给的是 `queue: {}`，队列号是 null。直接拼字符串会印出「队列 null」，
        // 读起来像读到了编号，其实是客户端没说——按全局约定，缺就明说。
        queue: queue
          ? `${queue.name}（${facts?.queueId ?? '队列号没给'}）`
          : facts
            ? (facts.queueId !== null ? `队列 ${facts.queueId}` : '队列号没给')
            : '',
        queueKind: facts?.queueKind ?? 'other',
        patch: this.patch,
        line: facts ? gameLine(facts, queue) : '',
      },
      error: this.error,
      /** 这一局还在不在：局内 / 已结束·结算中 / 不在对局。页面与巡检脚本都读这一项。 */
      gameState: {
        kind: state.kind,
        label: state.label,
        why: state.why,
        endOfGame: this.endOfGameOpen,
        note: this.endOfGameNote,
        lastGameId: this.lastInGame?.gameId ?? null,
        /** 上一局（或这一局）的胜负。`unknown` 时 `resultNote` 会说清卡在哪一条来源。 */
        result: this.matchResult?.outcome ?? 'unknown',
        /** `赢了（26:14）`：页面的那一行前面已经有「上一局」，所以不用 `outcomeLabel` 的「这一局…」。 */
        resultLabel: this.matchResult ? outcomeBrief(this.matchResult) : '',
        resultSource: this.matchResult?.source ?? '',
        resultNote: this.resultNote,
      },
      /**
       * 云顶独立版：LoL 的 gameflow 看不到它的对局。这一项的主来源是 TFT 自己的 UE 日志
       * （`tftlog.ts`），日志缺失时才退回在线状态——`why` 里会写明依据是哪一份。
       * `kind`：absent / lobby / matchmaking / ingame。
       */
      tft: {
        kind: this.tftState?.kind ?? 'absent',
        label: this.tftState?.label ?? '没在跑',
        why: this.tftState?.why ?? 'TFT 客户端没运行',
        queueKind: this.tftState?.queueKind ?? null,
        line: tftLine(this.tftState ?? judgeTftState({ presence: null, clientUp: false, lolInGame: false })),
        /** 队列号与客户端自己写的模式名：日志里有就用日志的，没有就是在线状态那份残留。 */
        queueId: this.tftState?.queueId ?? this.tftPresence?.queueId ?? null,
        queueName: this.tftState?.queueName ?? '',
        phase: this.tftState?.phase ?? '',
        /** 待确认框在等（日志里看到 AFK Check 之后还没接受）。 */
        afkCheck: this.tftFacts?.afkCheck ?? false,
        /** 最近一次强化候选数量；0 = 这一轮没给，null = 这个模式/这局还没出现过。 */
        choiceCount: this.tftFacts?.choiceCount ?? null,
        /** 日志最后一行的时间；null = 日志没读到。 */
        logAt: this.tftFacts?.at ?? null,
        gameStatus: this.tftPresence?.gameStatus ?? '',
        /** 云顶线这一局说了几条、为什么安静；空串表示还没判过。 */
        voiceNote: this.tftMomentNote,
        resultNote: this.tftResultPushed ? this.tftResultNote : '',
      },
      /**
       * 「这一局」时间轴（`SH4` 的第三处出口）：最近说过几条的**事实行**。它不是「Coo 当时说的
       * 原话」——模型可以按人格改写；页面因此只当事实清单来读（§13.5）。
       */
      moments: this.moments.slice(-8).map((moment) => ({
        id: moment.id,
        at: moment.at,
        kind: moment.kind,
        speech: speechOf(moment),
        text: moment.text,
      })),
      /**
       * 运行日志（`SH12`）：页面下方那块滚动区。页面按 `seq` 增量追加，重进页面时拿最近
       * `RUN_LOG_PAGE` 行做底，不靠页面自己攒历史。
       */
      log: this.runLog.slice(-RUN_LOG_PAGE),
      logSeq: this.runLogSeq,
      mayhem: {
        listening: this.mayhem !== null,
        note: this.mayhemNote,
        lines: await this.offeringLines(),
      },
      readAt: this.lastOk ? this.lastOk.toISOString() : null,
    };
  }

  /** The three candidates as display lines, or one line saying why there are none. */
  private async offeringLines(): Promise<string[]> {
    const tracker = this.mayhem;
    if (!tracker) return [this.mayhemNote];
    const snap = tracker.snapshot();
    const catalog = await this.loadCatalog();
    const aramhex = await this.loadAramhex();
    const championId = this.championIdOf(snap.me?.heroName ?? '');
    if (snap.candidates.length > 0 && tracker.fresh(Date.now(), CANDIDATE_TTL_MS)) {
      return augmentLines({
        candidates: snap.candidates,
        catalog,
        aramhex,
        championId,
        heroName: snap.me?.heroName ?? '',
        roster: snap.players,
        clientPatch: this.snapshot?.patch ?? '',
        hideWinRates: this.ctx.cfg.hideAugmentWinRates === true,
      });
    }
    if (snap.chosen) {
      return [
        pickedLine(snap.chosen.index, snap.chosen.name, catalog, aramhex, championId, snap.me?.heroName ?? ''),
        ...rosterLines(snap.players),
      ];
    }
    return [`现在没有待选的三张。${this.mayhemNote}`, ...rosterLines(snap.players)];
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.note(
      `World 启动：口吻 ${VOICE_PROFILE_LABELS[readVoiceProfile(this.ctx.cfg.voiceProfile)]}，播报档位 ${
        VOICE_LEVEL_SHORT[this.voiceLevelOf('rift')]
      } / ${VOICE_LEVEL_SHORT[this.voiceLevelOf('aram')]} / ${VOICE_LEVEL_SHORT[this.voiceLevelOf('tft')]}（峡谷 / 大乱斗 / 云顶）`,
      'dim',
    );
    await this.tick();
    this.armPoll();
    // The three cards are only on screen for a few seconds, so the log is tailed faster than the gameflow.
    this.mayhemTimer = setInterval(() => void this.pollMayhem(), MAYHEM_POLL_MS);
  }

  /**
   * 按当前节奏排下一拍。设置页改了频率、或者这一拍换了档 / 进了退避，都重排一次，不必重启 World。
   *
   * 用 `setTimeout` 链而不是 `setInterval`：退避要的正是「每拍间隔不同」，`setInterval` 的间隔
   * 一旦定下就改不了，只能先清后建，反而更容易漏拍。
   */
  private armPoll(): void {
    if (this.timer) clearTimeout(this.timer);
    this.pollPlan = this.pollPlanNow();
    this.timer = setTimeout(() => void this.pollOnce(), this.pollPlan.delayMs);
  }

  /** 一拍：读完再排下一拍。`stop()` 把 `host` 清掉之后不再自己续命。 */
  private async pollOnce(): Promise<void> {
    this.timer = null;
    try {
      await this.tick();
    } catch (err) {
      // 读不到客户端由 `tick` 自己写进 `fail`；能走到这里的是没预料到的异常。
      // 拍子绝不能因为一次异常就停掉——那会让整个 World 静音到重启。
      this.noteOnce('poll-crash', `轮询异常：${errorText(err)}`, 'bad');
    }
    if (this.host) this.armPoll();
  }

  /** 下一拍该用哪一档、隔多久：阶段 + 有没有凭据 + 连错几次，三样都由 `polling.ts` 算。 */
  private pollPlanNow(): PollPlan {
    return planPoll({
      // 读失败的这一拍 `snapshot` 会被清空，档位就退化成「待机」了——局内掉线会因此变成
      // 15 秒才问一次，正好是最不该慢的时候。所以退回上一次读到的阶段。
      phase: this.snapshot?.phase ?? this.lastPhase,
      clientReady: this.creds !== null,
      errorStreak: this.errorStreak,
      tiers: {
        activeSeconds: this.pollSecondsNow(),
        idleSeconds: clampIdleSeconds(this.ctx.cfg.idlePollSeconds),
        backoffMaxSeconds: clampBackoffSeconds(this.ctx.cfg.backoffMaxSeconds),
      },
    });
  }

  /**
   * 这一拍算不算失败。
   *
   * 「找不到凭据」不算：那是「客户端没开」的常态，一晚上不开也正常，而且找凭据本身已有自己的
   * 重试间隔（`CREDENTIAL_RETRY_MS`）在挡着。算成失败的话退避会一路涨到上限，人刚打开客户端
   * 却要多等一分钟。只有「凭据在手、问了却没答」才计入连错。
   */
  private markPollOutcome(ok: boolean): void {
    if (ok) {
      this.errorStreak = 0;
      return;
    }
    this.errorStreak = this.creds !== null ? Math.min(this.errorStreak + 1, 8) : 0;
  }

  /** 实际在用的对局档间隔：配置里的值先夹到 1–30，和页面上那个数字框同一口径。 */
  private pollSecondsNow(): number {
    return clampActiveSeconds(this.ctx.cfg.pollSeconds);
  }

  /**
   * 本局字段：换局或实例停止时都该回到「还没开始这一局」。
   *
   * `startVoice` 有自己的顺序（新的一局仍要保留连接历史、且闸门要带上新的一局的线），
   * 所以它不调这里；这里保证的是「实例可复用」时没有任何上一局的残留。
   */
  private resetSession(): void {
    this.offered = null;
    this.voice = null;
    this.moments = [];
    this.spokenGameId = null;
    this.pendingEnter = null;
    this.preGameVoice = false;
    this.matchResult = null;
    this.resultNote = '这一局还没读到胜负';
    this.resultSummary = null;
    this.eogBlock = null;
    this.eogAttempts = 0;
    this.eogReadAt = 0;
    this.resultPushed = false;
    this.resultLine = null;
    this.reviewSkip = '';
    this.lineupKey = '';
    this.advisedStages.clear();
    this.choiceNote = '';
    this.resetLiveVoice('还没读过局内事件');
    this.history.reset();
    this.phaseSeq = 0;
    this.linkState = 'unknown';
    this.linkSeq = 0;
    this.transient = null;
    this.transientNote = '';
    this.augmentsSeen = [];
    this.ledgerWritten = false;
    this.tftVoice = null;
    this.tftPrev = null;
    this.tftDraftSaid = false;
    this.tftChoiceAtMs = null;
    this.tftGameStartedAt = 0;
    this.tftMomentNote = '还没进云顶对局';
    this.tftLastGame = null;
    this.tftResult = null;
    this.tftResultPushed = false;
    this.tftResultNote = '这一局还没打完';
    this.gameState = null;
    this.lastInGame = null;
    this.endOfGameOpen = false;
    this.endOfGameNote = '还没到结算';
    this.champSelectSince = 0;
    this.runLog = [];
    this.runLogSeq = 0;
    this.logFingerprints.clear();
  }

  /** 连接字段：客户端换了、或实例停止。与「这一局」无关的缓存都在这一组。 */
  private resetClient(): void {
    this.creds = null;
    this.credentialTried = [];
    this.credsRetryAt = 0;
    this.catalog = null;
    this.patch = '';
    this.factsRetryAt = 0;
    this.champions = null;
    this.championNote = '英雄表还没读';
    this.championRetryAt = 0;
    this.champSelect = null;
    this.champSelectNote = '不在选人阶段';
    this.finalSelect = null;
    this.finalSelectGame = null;
    this.finalSelectAt = 0;
    this.aramhexCache = null;
    this.riftRankCache = null;
    this.voiceRulesCache = null;
    this.knowledgeNote = '还没读过知识包';
    this.mayhem = null;
    this.mayhemNote = '还没到对局，未开始监听';
    this.liveNote = '还没取过局内数据';
    this.liveVoiceLocalTeam = '';
    this.liveVoiceMeName = '';
    this.selfPuuid = '';
    this.selfName = '';
    this.snapshot = null;
    this.lastOk = null;
    this.error = null;
    this.lastPhase = '';
    this.presence = null;
    this.presenceAt = 0;
    this.errorStreak = 0;
    this.pollPlan = null;
    this.tftPresence = null;
    this.tftState = null;
    this.tftFacts = null;
    this.tftFactsAt = 0;
    this.tftWatcher.reset();
  }

  async stop(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    if (this.mayhemTimer) clearInterval(this.mayhemTimer);
    if (this.acceptTimer !== null) clearTimeout(this.acceptTimer);
    this.timer = null;
    this.mayhemTimer = null;
    this.acceptTimer = null;
    this.acceptState = 'idle';
    this.errorStreak = 0;
    this.pollPlan = null;
    // 本局字段与连接字段分两组清：新增一个字段时只要想清楚它属于哪一组，就不会再漏在 `stop()` 外面。
    this.resetSession();
    this.resetClient();
    this.host = null;
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    /** 这一拍有没有读到 gameflow。中途 `fail()` 早退就留在 `false`，交给退避。 */
    let ok = false;
    try {
      // Before the credentials: a match process with no client answering is worth reporting.
      await this.refreshPresence();
      this.noteOnce('presence', this.presence ? presenceLine(this.presence) : '没有进程在跑', 'dim');
      // The client gets a new port every launch, so a credentials set that stops answering means it restarted.
      if (!this.creds || !(await this.stillThere(this.creds))) {
        if (!this.creds && Date.now() < this.credsRetryAt) {
          this.fail(this.credentialsProblem());
          return;
        }
        const result = await this.resolve();
        this.credentialTried = result.tried;
        const next = result.credentials;
        // A different client means a different catalogue and a different version.
        if (next && (!this.creds || next.pid !== this.creds.pid || next.port !== this.creds.port)) {
          this.catalog = null;
          this.patch = '';
          this.factsRetryAt = 0;
          this.champions = null;
          this.championRetryAt = 0;
        }
        this.creds = next;
        this.credsRetryAt = next ? 0 : Date.now() + CREDENTIAL_RETRY_MS;
      }
      if (!this.creds) {
        this.fail(this.credentialsProblem());
        return;
      }
      await this.ensureClientFacts();
      let session: GameflowSession;
      try {
        session = (await this.get(this.creds, SESSION_PATH)) as GameflowSession;
      } catch (err) {
        // 空闲大厅时国服对 /lol-gameflow/v1/session 回 404，因为此刻没有活跃对局。这不是错误，
        // 是「还没进队列」的正常形态；其余状态码（含超时、连不上）仍按错误报，不冒充空闲。
        if (err instanceof LcuError && err.statusCode === 404) {
          session = { phase: 'None' };
        } else {
          // `err.message` 是外部文本：折行、删隐形与控制字符、截断，再进 `fail` 与流水。
          this.fail(errorText(err));
          return;
        }
      }
      const wasIn = this.snapshot !== null;
      const facts = readSession(session);
      const queueInfo: QueueInfo | null = this.catalog?.get(facts?.queueId ?? null) ?? null;
      this.snapshot = facts
        ? {
            ...facts,
            // 云顶对局客户端不给 gameMode（实测 1210），用队列目录里那条自己的 gameMode 补。
            gameMode: facts.gameMode || impliedGameMode(queueInfo),
            queueKind: queueKindOf(facts.queueId, queueInfo),
            patch: this.patch,
          }
        : null;
      this.lastOk = new Date();
      this.error = null;
      ok = true;
      this.noteOnce('error', '');
      // 从「读不到」回到「读得到」：流水里补一条，人看时间轴才知道中间断过。
      if (this.linkState === 'down') this.noteLink('up', '客户端恢复应答');
      await this.syncAutoAccept();
      await this.announcePhase(wasIn);
      await this.syncGameState();
      await this.flushEnter();
      await this.syncTft();
      await this.syncChampSelect();
      await this.announceAdvice();
      await this.announceLineup();
      await this.syncMayhem();
      await this.syncLiveVoice();
    } finally {
      this.ticking = false;
      // 下一拍用哪一档、要不要退避，全看这一次的结果。
      this.markPollOutcome(ok);
    }
  }

  /**
   * Ask the operating system what is running, at most once per {@link PRESENCE_MS}. Never throws:
   * a failed check is a sentence in the report, not a broken poller.
   */
  private async refreshPresence(): Promise<void> {
    if (this.presence && Date.now() - this.presenceAt < PRESENCE_MS) return;
    this.presence = await this.readPresence();
    this.presenceAt = Date.now();
  }

  /** The catalogue and the version, once per client, retried on a timer when the client was not ready. */
  private async ensureClientFacts(): Promise<void> {
    if (!this.creds) return;
    if (this.patch && this.catalog) return;
    if (Date.now() < this.factsRetryAt) return;
    if (!this.patch) this.patch = parseGameVersion(await this.tryGet(PATCH_PATH));
    if (!this.catalog) {
      try {
        this.catalog = await fetchQueueCatalog(this.creds, { get: this.get });
      } catch {
        // Naming the queue is a nicety: a client that will not list its queues still reports its session.
        this.catalog = null;
      }
    }
    this.factsRetryAt = this.patch && this.catalog ? 0 : Date.now() + FACTS_RETRY_MS;
  }

  private async tryGet(path: string): Promise<unknown> {
    if (!this.creds) return null;
    try {
      return await this.get(this.creds, path);
    } catch {
      return null;
    }
  }

  /** Whether the client we hold credentials for is still the one listening on its port. */
  private async stillThere(credentials: ClientCredentials): Promise<boolean> {
    try {
      await this.get(credentials, '/lol-gameflow/v1/gameflow-phase', 800);
      return true;
    } catch {
      return false;
    }
  }

  /** What was tried when no credentials could be had, so the person knows whether to open the client. */
  private credentialsProblem(): string {
    const tried = this.credentialTried.length > 0 ? `（${this.credentialTried.join('；')}）` : '';
    return `找不到客户端的凭据：lockfile 与进程命令行都没读到${tried}。客户端没开，或以管理员权限启动（读不到别的进程的命令行）。`;
  }

  private fail(message: string): void {
    this.error = message;
    this.noteOnce('error', `读不到客户端：${message}`, 'bad');
    // 掉线只进流水（`SH13`）：这类变化每次启动都会遇到，不单独投递事件。
    this.noteLink('down', `读不到客户端：${message}`);
    this.snapshot = null;
    this.lastPhase = '';
    // 读不到客户端时，「这一局还在不在」是新的一无所知，不是「结束了」——不留旧状态，
    // 免得客户端重启后把一次掉线当成一局打完推出去。
    this.gameState = null;
    // 客户端掉线时不再执行任何待发的接受——用一个已经过期的凭据去点，只会失败。
    this.resetAccept('');
  }

  /** One event per stage change, and only once the client has answered at least twice. */
  private async announcePhase(wasIn: boolean): Promise<void> {
    const facts = this.snapshot;
    const host = this.host;
    if (!facts || !host) return;
    if (!wasIn) {
      this.lastPhase = facts.phase;
      return;
    }
    if (facts.phase === this.lastPhase) return;
    this.lastPhase = facts.phase;
    // 阶段变化进流水（`SH13`）：事后问「怎么从这个模式到这个模式的」时，只有这一份记得住。
    this.phaseSeq += 1;
    this.history.add({
      key: `phase:${facts.phase}:${this.phaseSeq}`,
      kind: 'phase',
      at: this.clockLabel(new Date()),
      label: `阶段变为「${phaseLabel(facts.phase)}」`,
      importance: 1,
      eventType: 'phase',
    });
    const version = facts.patch ? `，版本 ${facts.patch}` : '';
    const text = `客户端阶段变为「${phaseLabel(facts.phase)}」：${gameLine(facts, this.queueInfo(facts))}${version}。`;
    try {
      await host.pushEvent({
        type: PHASE_EVENT,
        source: this.id,
        senderKey: PHASE_EVENT,
        ts: new Date().toISOString(),
        text,
        meta: {
          phase: facts.phase,
          gameMode: facts.gameMode,
          queueId: facts.queueId,
          queueKind: facts.queueKind,
          patch: facts.patch,
          gameId: facts.gameId,
        },
      });
    } catch {
      // A closed host drops the event; the next stage change is still announced.
    }
  }

  /** What the catalogue knows about the queue in this snapshot, or null when it did not list it. */
  private queueInfo(facts: SessionSnapshot) {
    return this.catalog?.get(facts.queueId) ?? null;
  }

  // ── 对局还在不在：三态判定在 gamestate.ts，这里只负责推一次「结束」与找佐证 ──────

  /**
   * 阶段一变就判一次。局内记下这一局的编号与队列（空闲后 `queue` 会被清空，结算阶段仍要能说清
   * 刚打完哪一局）；进入结算时读一次 `/lol-end-of-game/v1/state` 作为佐证。
   *
   * 已在 2026-11-26 实测：国服海克斯走 InProgress → PreEndOfGame → EndOfGame → None，
   * 不经过 WaitingForStats；局内 gameData.gameTime 是缺的，不能拿它当判据。
   */
  private async syncGameState(): Promise<void> {
    const facts = this.snapshot;
    const next = judgeGameState(facts?.phase ?? 'None');
    const previous = this.gameState;
    this.gameState = next;
    if (previous?.kind !== next.kind) {
      this.note(
        `对局状态：${previous?.label ?? '未知'} → ${next.label}（${next.why}）`,
        next.kind === 'in-game' ? 'plain' : 'dim',
      );
    }

    if (next.kind === 'in-game' && facts) {
      this.lastInGame = {
        gameId: facts.gameId,
        queueKind: facts.queueKind,
        queueId: facts.queueId,
        gameMode: facts.gameMode,
        patch: facts.patch,
      };
      this.endOfGameOpen = false;
      this.endOfGameNote = '对局还在打，结算接口此刻不答';
      // 每一次「从局外进来」都算新的一局：`Reconnect` 判出来仍是局内，所以重连不会走到这儿，
      // 也就不会重建闸门、不会重播。客户端不给 `gameId` 时也照样按进场分界，否则第二局的
      // 「进了」会被上一局的已播集挡掉。
      if (previous?.kind !== 'in-game') await this.startVoice(facts);
    }

    if (next.kind === 'settling') {
      if (!this.endOfGameOpen) {
        const state = await this.tryGet(END_OF_GAME_PATH);
        this.endOfGameOpen = state !== null;
        this.endOfGameNote = this.endOfGameOpen
          ? '结算接口已应答，确认这一局打完了'
          : '客户端已进入结算阶段，结算接口还没应答';
      }
      // 局内没读到 `GameEnd`（最后一拍没赶上，或 2999 先关了）时，结算面板补上胜负；
      // 同时把这一份面板留成赛后一页（`SH7`）。面板比 state 晚一点可读，所以允许几次重试。
      await this.captureResult();
    }

    if (next.kind === 'idle') {
      this.endOfGameOpen = false;
      this.endOfGameNote = '不在结算里';
    }

    if (justEnded(previous, next)) await this.announceGameOver(previous, next);
  }

  /**
   * 结算面板 → 赛后一页（`SH7` / `SR6`）。
   *
   * 为什么允许重试：`state` 答 200 时 `eog-stats-block` 偶尔还没生成，第一拍读到 404 是常态。
   * 但也不能把结算阶段变成每拍一次请求：最多试 5 次、每次间隔 2 秒，之后就用已有数据成页，
   * 并在正文里说明面板没读到。面板一旦读到就冻住，不再读第二份。
   */
  private async captureResult(): Promise<void> {
    if (this.resultSummary?.panel) return;
    if (this.eogAttempts >= 5) return;
    if (this.eogReadAt !== 0 && Date.now() - this.eogReadAt < 2000) return;
    this.eogReadAt = Date.now();
    this.eogAttempts += 1;

    const raw = await this.tryGet(EOG_STATS_PATH);
    this.eogBlock = raw;
    const summary = parseResultSummary(raw, this.liveVoiceMeName, this.matchResult);
    this.resultSummary = summary;

    if (summary.panel) {
      // 面板是权威：局内没读到、或读到的是 unknown，就用面板补上。局内已经读到的不覆盖——
      // `GameEnd` 与面板同时给且不一致时，前者是这一局最后一拍的原值。
      if (summary.result.outcome !== 'unknown' && (!this.matchResult || this.matchResult.outcome === 'unknown')) {
        this.matchResult = summary.result;
        this.resultNote = `结算面板读到（${summary.result.raw || '原值没给'}）`;
      }
      return;
    }
    if (raw === null) {
      if (!this.matchResult) this.resultNote = '结算面板没应答，局内也没读到 GameEnd：这一局的胜负取不到';
    } else if (!this.matchResult) {
      this.resultNote = '结算面板答了，但没找到自己那一队：胜负取不到';
    }
  }

  /**
   * 这一局最值得记住的一条 `highlight`（设计文档 §3.6 的第四段）。
   *
   * 只取 `highlight`：`note` 是事实播报，`encourage` 是情绪，都不适合当「这一局的记忆点」。
   * 一条都没有就不写——不做「本局发挥一般」这类空话。
   */
  private highlightText(): string | null {
    let best: Moment | null = null;
    for (const moment of this.moments) {
      if (moment.kind !== 'highlight') continue;
      if (!best || moment.weight > best.weight) best = moment;
    }
    return best ? best.text : null;
  }

  /** 赛后一页的正文：四段，缺的段由 `resultLines` 自己说明缺什么。 */
  private resultPage(): { summary: ResultSummary; lines: string[] } {
    const summary = this.resultSummary ?? parseResultSummary(this.eogBlock, this.liveVoiceMeName, this.matchResult);
    const lines = resultLines(summary, this.highlightText());
    if (!summary.panel) lines.push(`说明：${summary.note}。`);
    return { summary, lines };
  }

  /** `coach_result` 的回答：一局打完后的四段；没打完就说清楚现在没有。 */
  private resultText(): string {
    // 先看「最近一次真的完赛的是哪条线」。云顶不写 gameflow，光看下面那三个 LoL 字段会把
    // 上一局峡谷的页答成这一局云顶的页（`SR6` / `TF6` 串台）。
    if (this.resultLine === 'tft') {
      return this.tftResultPushed
        ? this.tftResultText()
        : '云顶这一局还没打完（或刚启动）：没有可复盘的局末统计。对局结束后再问。';
    }
    if (this.reviewSkip) return `${this.reviewSkip}。`;
    if (this.resultSummary || this.matchResult) return this.resultPage().lines.join('\n');
    if (this.tftResultPushed) return this.tftResultText();
    return '这一局还没打完（或刚启动）：没有可复盘的结算面板。对局结束后再问，或看 coach_state 的对局状态。';
  }

  /** `coach_health` 里「赛后一页」那一行的状态：跟着 `resultLine` 走，不拿 LoL 的页冒充云顶。 */
  private resultPageNote(): string {
    if (this.resultLine === 'tft') {
      if (!this.tftResultPushed) return '云顶这一局还没打完';
      return this.tftResult ? '已生成（云顶局末统计）' : `没读到局末统计（${this.tftResultNote}）`;
    }
    if (this.reviewSkip) return this.reviewSkip;
    if (this.resultSummary) {
      return this.resultSummary.panel ? '已生成（结算面板）' : '结算面板没读到，只有胜负与时长';
    }
    return '这一局还没打完';
  }

  /**
   * 这一局要不要做复盘（`SR7`）：重开、自定义、训练模式照常给「对局结束」，但不给战绩总结。
   *
   * 重开按面板 / 局内给出的时长判（<5 分钟）；自定义与训练模式按队列与 `gameMode` 判。判不出来时
   * 不拦——宁可给一份说明「面板没读到」的页，也不凭猜测把一局正常对局吞掉。
   */
  private reviewSkipReason(queueKind: QueueKind, gameMode: string): string | null {
    if (gameMode === 'PRACTICETOOL' || gameMode.startsWith('TUTORIAL')) return '训练模式，不做复盘';
    if (queueKind === 'other') return '自定义或未识别的队列，不做复盘';
    const duration = this.resultSummary?.result.durationSec ?? this.matchResult?.durationSec ?? null;
    if (duration !== null && duration > 0 && duration < 300) return `重开（${durationText(duration)}），不做复盘`;
    return null;
  }

  /**
   * 推 `coach.result`，一局一次。与 `coach.gameover` 同一拍发出，但正文是复盘而不是状态。
   * 面板还没读到也推：那一刻 `coach_result` 的答案与事件正文是同一份，不会各说一套。
   * 重开 / 自定义 / 训练模式不推，只把原因留给 `coach_result` 与 `coach_health`。
   */
  private async announceResult(queueKind: QueueKind, gameId: number | null, gameMode: string): Promise<void> {
    const host = this.host;
    if (!host || this.resultPushed) return;
    this.resultPushed = true;
    this.resultLine = queueKind === 'aram' ? 'aram' : 'rift';
    const skip = this.reviewSkipReason(queueKind, gameMode);
    if (skip) {
      this.reviewSkip = skip;
      this.resultSummary = null;
      this.eogBlock = null;
      return;
    }
    const { summary, lines } = this.resultPage();
    this.resultSummary = summary;
    // 账本入账（`SH14`）：与赛后一页同一份数据，判重先于写。写失败只记一句，不影响赛后一页。
    this.appendLedger({
      gameId,
      at: new Date().toISOString(),
      patch: cleanToken(this.patch),
      queueKind,
      gameMode: cleanName(gameMode),
      champion: cleanName(summary.me?.champion || this.selfChampionName()),
      outcome: summary.result.outcome,
      durationSec: summary.result.durationSec,
      kills: summary.me?.kills ?? null,
      deaths: summary.me?.deaths ?? null,
      assists: summary.me?.assists ?? null,
      cs: summary.me?.cs ?? null,
      gold: summary.me?.gold ?? null,
      damage: summary.me?.damageToChampions ?? null,
    });
    try {
      await host.pushEvent({
        type: RESULT_EVENT,
        source: this.id,
        senderKey: RESULT_EVENT,
        ts: new Date().toISOString(),
        text: lines.join('\n'),
        meta: {
          gameId,
          queueKind,
          outcome: summary.result.outcome,
          resultSource: summary.result.source,
          durationSec: summary.result.durationSec,
          panel: summary.panel,
          damageSharePct: summary.damage.damageSharePct,
          damagePerGold: summary.damage.damagePerGold,
        },
      });
    } catch {
      // 宿主关了就把这条丢掉；`coach_result` 仍答得出来。
    }
  }

  // ── 说话层：一次「可以开口」的事实，一个闸门，三处出口 ──────────────────────

  /**
   * 进对局：这一局的闸门与已播集在这里重置，进局那句先攒着（`pendingEnter`）。
   *
   * 线由 `modeLineOf` 定，不由工具选项定——「人正在玩什么」才是节拍与句长的依据。
   * `none` 档也说话：一句「这个模式我没有数据」比整局沉默更像在场。
   *
   * 载入（`GameStart`）不开口（设计文档 §4.3）：闸门与游标现在建，话等 `InProgress` 再说。
   */
  private async startVoice(facts: SessionSnapshot): Promise<void> {
    const line = modeLineOf(facts.queueKind);
    this.voice = new VoiceGate(line, { detail: modeLineDetail(facts.queueKind), level: this.voiceLevelOf(line) });
    this.preGameVoice = false;
    this.moments = [];
    this.spokenGameId = facts.gameId;
    // 新的一局：三选一的表现记录、局内事件的游标与退避、上一局的胜负与赛后一页全部从头算。
    this.choiceNote = '';
    this.matchResult = null;
    this.resultNote = '这一局还没读到胜负';
    this.resultSummary = null;
    this.eogBlock = null;
    this.eogAttempts = 0;
    this.eogReadAt = 0;
    this.resultPushed = false;
    // 新的一局先没有「最近一页」；哪条线真的完赛了，由推页那一步重新标上。
    this.resultLine = null;
    this.reviewSkip = '';
    this.lineupKey = '';
    this.resetLiveVoice('还没读过局内事件');
    // 流水与内存态都是「本局」的：换局清空；账本的入账标记也一起复位。
    this.history.reset();
    this.phaseSeq = 0;
    this.transient = null;
    this.transientNote = '';
    this.augmentsSeen = [];
    this.ledgerWritten = false;
    this.history.add({
      key: `enter:${facts.gameId ?? 'noid'}`,
      kind: 'phase',
      at: this.clockLabel(new Date()),
      label: `进入对局（${kindLabel(facts.queueKind)}）`,
      importance: 2,
      eventType: 'phase',
    });

    const queue = spokenQueue(queueLabel(facts.queueId, facts.queueName, this.queueInfo(facts)), kindLabel(facts.queueKind));
    this.pendingEnter = {
      id: momentId({ at: '00:00', kind: 'milestone', subject: `enter:${facts.gameId ?? 'noid'}` }),
      line,
      kind: 'milestone',
      weight: 1,
      side: 'none',
      text: enteredText(line, queue),
      facts: { milestone: 'enter', gameId: facts.gameId, queueKind: facts.queueKind, queueId: facts.queueId },
      at: '00:00',
    };
  }

  /**
   * 载入结束才说进局那一句。`GameStart` 是载入（`gamestate.ts` 的标签就写着「载入中」），
   * 这一句在那时说是打扰；`Reconnect` 沿用同一局，`startVoice` 不会重建，也就不会重播。
   */
  private async flushEnter(): Promise<void> {
    const moment = this.pendingEnter;
    if (!moment) return;
    const facts = this.snapshot;
    if (!facts) return;
    if (facts.phase === 'GameStart') return;
    this.pendingEnter = null;
    await this.speak(moment);
  }

  /** 这一局这一条线实际生效的档位（`voice.<line>` 覆盖 `voice.level`）。 */
  private voiceLevelOf(line: Moment['line']): VoiceLevel {
    // 配置是手改的 JSON：认不出的档位按 `normal` 走，而不是当成 `off` 把这一局说哑。
    return levelForLine(
      {
        level: readVoiceLevel(this.ctx.cfg.voiceLevel),
        rift: readVoiceLevelOrEmpty(this.ctx.cfg.voiceRift),
        aram: readVoiceLevelOrEmpty(this.ctx.cfg.voiceAram),
        tft: readVoiceLevelOrEmpty(this.ctx.cfg.voiceTft),
      },
      line,
    );
  }

  /**
   * 说出一个 Moment。闸门在这里、也只在这里：`coach.moment` 事件与 `coach_live` 的回看
   * 读的是同一份 `this.moments`，所以「同一条事实在三处一致」是结构保证，不是约定。
   *
   * 「一致」指的是**事实**，不是措辞：正文可能带着参考行（`fact` 档），Coo 还可以按人格说成
   * 另一个样子。回看因此只报事实与条数，不复述它当时说的原话（§13.5）。
   *
   * 被闸门挡下的一律不记账、不入事件流——那是设计的一部分，不是失败（§2.1「沉默是设计的一部分」）。
   *
   * `gate` 只有云顶线会传：它的闸门不挂在 gameflow 上（见 `tftVoice` 的注释）。默认是这一局的
   * 主闸门，所以 LoL 那两条线的调用点一个字都不用改。
   */
  private async speak(moment: Moment, gate: VoiceGate | null = this.voice): Promise<boolean> {
    const host = this.host;
    if (!gate || !host) return false;
    const verdict = gate.admit(moment, Date.now());
    if (!verdict.ok) {
      // 挡下不是失败，但「为什么没说」正是排查时最缺的一条：记成 dim，别让它顶掉说过的话。
      this.note(
        `没说：${moment.line}/${moment.kind} ${headLineOf(moment.text)}（${GATE_REASON_LABELS[verdict.reason] ?? verdict.reason}）`,
        'dim',
      );
      return false;
    }
    const said = this.withHint(moment);
    this.moments.push(said);
    this.note(`播报 ${said.line}/${said.kind}：${headLineOf(said.text)}`, 'plain');
    // 一局上限远小于这个数；留一块是为了「回看」能在结算阶段仍说出最近几条。
    if (this.moments.length > 40) this.moments.splice(0, this.moments.length - 40);
    try {
      await host.pushEvent({
        type: MOMENT_EVENT,
        source: this.id,
        senderKey: MOMENT_EVENT,
        ts: new Date().toISOString(),
        text: momentBody(said),
        meta: {
          momentId: said.id,
          line: said.line,
          kind: said.kind,
          weight: said.weight,
          side: said.side,
          at: said.at,
          ask: said.ask ?? '',
          /** `verbatim` / `fact` / `ledger`：正文第二种读法由它决定（§13.2）。 */
          speech: speechOf(said),
          facts: said.facts,
        },
      });
    } catch {
      // 宿主关掉了就丢掉这条；闸门已经记账，重连时不会为了补这一条而重播整局。
    }
    return true;
  }

  /**
   * 给 `fact` 档的 Moment 补一行参考措辞。`verbatim` / `ledger` 原样返回——照说档上多给一句
   * 建议，等于在 5–6 秒的窗口里递过去两句话。
   */
  private withHint(moment: Moment): Moment {
    if (speechOf(moment) !== 'fact') return moment;
    const template = ruleFor(this.voiceRules().rules, moment.line, moment.kind, moment.side);
    const hint = renderHint(moment.text, template);
    return hint ? { ...moment, hint } : moment;
  }

  /**
   * 当前口吻的规则表（`SH11`）。`custom` 读部署目录里的话术包；读不到、或格式不对，就回退
   * 教练口吻，并把原因留给设置页（`configSnapshot().voiceProfileNote`）——不静默。
   *
   * 缓存键带口吻与包名，`custom` 还带文件的 mtime + 大小：换口吻、或改了包内容都立即生效，
   * 不必重开 World。
   */
  private voiceRules(): { rules: RuleTable; note: string } {
    const profile = readVoiceProfile(this.ctx.cfg.voiceProfile);
    const pack = this.packFileName();
    const key = `${profile}:${pack}`;
    const cached = this.voiceRulesCache;

    if (profile !== 'custom') {
      if (cached && cached.key === key) return cached;
      const hit = { key, rules: builtinRules(profile), note: '' };
      this.voiceRulesCache = hit;
      return hit;
    }

    let rules: RuleTable = {};
    let note = '';
    let stamp = key;
    try {
      const file = join(this.ctx.botDir, pack);
      const stat = statSync(file);
      stamp = `${key}:${stat.mtimeMs}:${stat.size}`;
      if (cached && cached.key === stamp) return cached;
      const parsed = parseVoicePack(readFileSync(file, 'utf8'));
      if (parsed.ok) {
        rules = parsed.rules;
        note =
          parsed.dropped.length > 0
            ? `话术包有 ${parsed.dropped.length} 条没被采用：${parsed.dropped.slice(0, 3).join('、')}`
            : '';
      } else {
        note = `${parsed.note}，已回退教练口吻`;
      }
    } catch {
      note = `读不到 ${pack}，已回退教练口吻`;
    }
    const hit = { key: stamp, rules, note };
    this.voiceRulesCache = hit;
    return hit;
  }

  /** 话术包只认文件名：配置里塞了路径分隔符、`.` 或 `..` 就当没写（读取不越出部署目录）。 */
  private packFileName(): string {
    const raw = this.ctx.cfg.voicePack;
    return isPackFileName(raw) ? raw.trim() : VOICE_PACK_FILE;
  }

  // ── 局内播报（`SR3` / `AR5`）：峡谷与乱斗共用一条通道，每拍只读 eventdata ──────

  /**
   * 换局或离开局内时把游标与退避清干净。`note` 留给界面说「现在为什么不说」。
   *
   * 阵营与自己的名字**不清**：离开局内之后结算面板还要靠它们判胜负；下一局的第一次名单读取
   * 会把它们覆盖成新的一局。胜负（`matchResult`）也不在这里清——`coach.gameover` 就在离开局内
   * 这一拍推，清早了那句话就只剩「对局结束」。它由 `startVoice` 在下一局开始时清。
   */
  private resetLiveVoice(note: string): void {
    this.liveVoiceSeen.clear();
    this.liveVoiceNote = note;
    this.liveVoiceFails = 0;
    this.liveVoiceRounds = 0;
    this.liveVoiceResumeAt = 0;
    this.liveVoiceDead = false;
    this.liveVoiceRoster = [];
    this.liveVoiceRosterAt = 0;
    this.liveVoiceAce = null;
    this.liveVoiceBaseline = false;
  }

  /**
   * 局内的一拍：读事件（与按线决定的名单）、把没说过的事件说成一句、读不到就退避。
   *
   * 为什么可以每拍读：这一条是设计文档 §3.3 明确开的口子——局内且不是云顶时，2 秒只读
   * `eventdata`。名单的读法按线不同（见常量注释）：峡谷一局探一次，乱斗每拍都探。
   * 四个端点一起读会把一局变成几千次全量拉取，所以这里绝不再读 `allgamedata` / `activeplayer`。
   */
  private async syncLiveVoice(): Promise<void> {
    const facts = this.snapshot;
    const state = this.gameState ?? judgeGameState(facts?.phase ?? 'None');
    const line = facts ? modeLineOf(facts.queueKind) : 'none';
    const listening = state.kind === 'in-game' && facts !== null && (line === 'rift' || line === 'aram');
    if (!listening) {
      if (this.liveVoiceSeen.size > 0 || this.liveVoiceRoster.length > 0) this.resetLiveVoice('不在局内');
      return;
    }
    if (this.liveVoiceDead) return;
    if (Date.now() < this.liveVoiceResumeAt) return;

    // 名单：乱斗每拍（团灭靠「五个人同时躺着」这个现场事实），峡谷一局一次（只用于归因）。
    const probeRoster =
      line === 'aram' ||
      (this.liveVoiceRoster.length === 0 && Date.now() - this.liveVoiceRosterAt >= LIVE_VOICE_ROSTER_RETRY_MS);
    const [rosterResult, eventsResult] = await Promise.all([
      probeRoster ? this.lcd.readRoster() : Promise.resolve(null),
      this.lcd.readEvents(),
    ]);
    if (probeRoster) this.liveVoiceRosterAt = Date.now();

    // 名单读不到不拖累事件：归因退到「未识别」，团灭退回 `Ace` 事件那条兜底路。
    if (rosterResult?.ok) {
      this.liveVoiceRoster = rosterResult.roster;
      if (rosterResult.localTeam) this.liveVoiceLocalTeam = rosterResult.localTeam;
      if (rosterResult.meName) this.liveVoiceMeName = rosterResult.meName;
    }

    if (!eventsResult.ok) {
      this.liveVoiceFails += 1;
      if (this.liveVoiceFails < LIVE_VOICE_FAIL_LIMIT) {
        this.liveVoiceNote = `读不到（连续 ${this.liveVoiceFails} 次）：${eventsResult.reason}`;
        return;
      }
      this.liveVoiceFails = 0;
      this.liveVoiceRounds += 1;
      if (this.liveVoiceRounds >= LIVE_VOICE_ROUNDS_MAX) {
        this.liveVoiceDead = true;
        this.liveVoiceNote =
          line === 'rift'
            ? `这一局 eventdata 一直不应答（V7 待验证）：峡谷局内播报这一局关掉，赛前与 coach_live 照常。${eventsResult.reason}`
            : `这一局 eventdata 一直不应答（V8 待验证）：乱斗局内播报这一局关掉，赛前与三选一照常。${eventsResult.reason}`;
        return;
      }
      this.liveVoiceResumeAt = Date.now() + LIVE_VOICE_BACKOFF_MS;
      this.liveVoiceNote = `连续 ${LIVE_VOICE_FAIL_LIMIT} 次读不到，退避 30 秒：${eventsResult.reason}`;
      return;
    }

    this.liveVoiceFails = 0;
    this.liveVoiceRounds = 0;

    const events = eventsResult.events;
    const clockSec = events.length > 0 ? events[events.length - 1].at : 0;

    // 胜负先抓：`GameEnd` 一出现就冻住。它出现得越晚越容易漏（进程一退 2999 就关），
    // 所以每一拍都在看，而不是等到离开局内。峡谷与乱斗都走这一条，结果不再绑在乱斗通道上。
    const ended = gameEndOf(events);
    if (ended && ended.outcome !== 'unknown' && this.matchResult?.source !== 'eog') {
      this.matchResult = ended;
      this.resultNote = `局内 GameEnd 读到（${ended.raw || '原值没给'}）`;
    }

    if (!this.liveVoiceBaseline) {
      // 第一拍：把已有的历史标成已读，只留最后 20 秒。重连 / 半场接入不该重播半局。
      const lastAt = events.reduce((max, event) => Math.max(max, event.at), 0);
      for (const event of events) {
        if (event.at < lastAt - LIVE_VOICE_REWIND_SEC) this.liveVoiceSeen.add(event.key);
      }
      this.liveVoiceBaseline = true;
    }

    // 团灭先说（乱斗）：它是这一拍最该被听见的事实，句子里不带召唤师名。
    // 峡谷不读名单判团灭——那边有 `Ace.AcingTeam` 事件，事件比「五个人躺着」更准。
    if (line === 'aram' && !this.matchResult) {
      const aced = acedTeam(this.liveVoiceRoster, this.liveVoiceLocalTeam);
      if (aced && aced !== this.liveVoiceAce) {
        this.liveVoiceAce = aced;
        await this.speak(aceMoment(aced, matchClock(clockSec)));
      } else if (!aced) {
        this.liveVoiceAce = null;
      }
    }

    const fresh = events.filter((event) => !this.liveVoiceSeen.has(event.key));
    for (const event of fresh) this.liveVoiceSeen.add(event.key);
    // 流水先记：能不能说、说不说是闸门的事，记不记是另一回事（`SH13`）。
    for (const event of fresh) {
      this.history.add({
        key: event.key,
        kind: 'event',
        at: matchClock(event.at),
        label: this.historyLabel(event),
        importance: importanceOf(event),
        eventType: event.type,
      });
    }
    const ctx = {
      localTeam: this.liveVoiceLocalTeam,
      meName: this.liveVoiceMeName,
      roster: this.liveVoiceRoster,
      all: events,
    };
    const moments = line === 'rift' ? riftLiveMoments(fresh, ctx) : aramLiveMoments(fresh, ctx);
    // 只有已发生的事件会变成一句话：不做任何按局内时钟的「几点刷新」推算，也不报资源出生点。
    // 同一拍内按优先级出场：`choice > result > highlight > note > encourage > milestone`。
    // 先排序再过闸门，否则一条 `note` 可能先占掉这一拍的静默窗口。
    for (const moment of sortByPriority(moments)) {
      const said = await this.speak(moment);
      // 说出口的那一条在流水里标一下：人回头看时要知道「这件事它说过没有」。
      if (said && moment.id.startsWith('evt:')) this.history.markSaid(moment.id.slice(4));
    }

    const roster =
      this.liveVoiceRoster.length > 0 ? `名单 ${this.liveVoiceRoster.length} 人` : '名单没读到（归因退到未识别）';
    const endpoints = line === 'aram' ? 'eventdata + playerlist' : 'eventdata';
    this.liveVoiceNote = `在听（${line === 'rift' ? '峡谷' : '乱斗'}，每拍读 ${endpoints}）：${roster}，已读 ${this.liveVoiceSeen.size} 条事件${
      moments.length > 0 ? `，这一拍说了 ${moments.length} 条` : ''
    }`;
  }

  // ── 云顶独立版：它不写 gameflow，只能读账号的在线状态 ────────────────────────

  /**
   * 云顶在不在局内。三件事按顺序：
   *   1. TFT 进程不在 → 「没在跑」，不读任何东西；
   *   2. LoL 自己判在局内 → presence 的 inGame 是那一局的，不算到云顶头上（省掉这次请求）；
   *   3. 其余情况读 `/lol-chat/v1/me`，交给 `judgeTftState` 判。
   *
   * 每 2 秒一次 GET，只在 TFT 进程在时发生；读失败不影响其它任何一拍（判定会写「读不到」）。
   */
  private async syncTft(): Promise<void> {
    const tftUp = this.presence?.tft ?? false;
    if (!tftUp) {
      // 进程没了也算这一局结束：统计文件与日志都还在盘上，先把局末一页抓住，再清状态。
      // 顺序反了的话，`coach_result` 就只剩一句「还没打完」。
      if (this.tftPrev?.kind === 'ingame') await this.finishTftGame('TFT 客户端退出了');
      this.resetTftVoice();
      this.tftPresence = null;
      this.tftFacts = null;
      this.tftState = judgeTftState({ presence: null, clientUp: false, lolInGame: false });
      this.noteOnce('tft', '');
      return;
    }
    const lolInGame = this.gameState?.kind === 'in-game';

    // 主通道：TFT 自己的日志。它每拍都在追加，2 秒读一次末尾 512 KB 足够（实测一分钟几十 KB）。
    if (Date.now() - this.tftFactsAt >= 2000) {
      this.tftFacts = this.readTftLog();
      this.tftFactsAt = Date.now();
    }
    if (this.tftFacts) {
      this.tftPresence = null;
      this.tftState = judgeTftFromLog(this.tftFacts, { clientUp: true, lolInGame });
      await this.syncTftVoice();
      return;
    }

    // 退路：日志读不到（老版本、非国服、日志没开）时才看在线状态。
    // 实测这不是好信号——云顶进局内后它仍是 outOfGame——所以只能当兜底，且要说清依据。
    let presence: TftPresence | null = null;
    if (!lolInGame && this.creds) {
      try {
        presence = parseTftPresence(await this.get(this.creds, TFT_PRESENCE_PATH));
      } catch {
        // 客户端还没登录完时这个端点也会失败；判定里会说「读不到」，不冒充大厅。
        presence = null;
      }
    }
    this.tftPresence = presence;
    this.tftState = judgeTftState({ presence, clientUp: true, lolInGame });
    if (this.tftState.kind !== 'absent') {
      this.tftState = { ...this.tftState, why: `${this.tftState.why}（TFT 日志没读到，退到在线状态）` };
    }
    await this.syncTftVoice();
  }

  /** 换会话（进程退出 / 回到大厅）时把这一局的口径清干净。局末一页不进这里——它要留给 `coach_result`。 */
  private resetTftVoice(): void {
    this.tftVoice = null;
    this.tftPrev = null;
    this.tftDraftSaid = false;
    this.tftChoiceAtMs = null;
    this.tftGameStartedAt = 0;
    this.tftMomentNote = '还没进云顶对局';
  }

  /**
   * 云顶的每一拍：进局 / 确认框 / 选秀 / 强化窗口（`TF3`–`TF5`），以及离开局内时的那一页（`TF6`）。
   *
   * 闸门的生命周期和 LoL 那两条线不同：云顶的对局不写 gameflow，`startVoice` 永远不会被它触发，
   * 所以这里自己建——**会话开始时建**（确认框在排队阶段就要能说），**进局时重建**（赛前那两句不占
   * 这一局的静默窗口），离开局内时丢掉。重建的时机只看状态，不看 `gameId`：日志里根本没有它。
   */
  private async syncTftVoice(): Promise<void> {
    const state = this.tftState;
    if (!state) return;
    const facts = this.tftFacts;
    const prev = this.tftPrev;
    // 只记「状态变了」：`why` 里带着局内阶段（planning↔combat 一局翻几十次），带进来就等于把日志
    // 刷成节拍器。阶段要看有 `coach_state`。
    this.noteOnce(
      'tft',
      `云顶：${state.label}｜${state.why.replace(/，阶段 .*$/, '')}`,
      state.kind === 'ingame' ? 'plain' : 'dim',
    );

    // 离开局内：这一局到此为止。先抓页再改状态，抓页要用的是这一局的队列与开局时刻。
    if (prev?.kind === 'ingame' && state.kind !== 'ingame') {
      await this.finishTftGame('日志回不去 InGame 了');
      this.tftVoice = null;
    }

    const entering = state.kind === 'ingame' && prev?.kind !== 'ingame';
    if (entering) {
      this.tftVoice = new VoiceGate('tft', { level: this.voiceLevelOf('tft') });
      this.moments = [];
      this.tftDraftSaid = false;
      this.tftChoiceAtMs = null;
      this.tftGameStartedAt = Date.now();
      this.tftLastGame = { queueId: state.queueId, queueName: state.queueName };
      this.tftResult = null;
      this.tftResultPushed = false;
      this.tftResultNote = '这一局还没打完';
    }
    if (!this.tftVoice && state.kind !== 'absent') {
      this.tftVoice = new VoiceGate('tft', { level: this.voiceLevelOf('tft') });
    }

    const queue = spokenQueue(state.queueName, '云顶');
    const level = this.voiceLevelOf('tft');
    const moments = tftMoments({
      facts,
      state,
      previous: prev,
      queue,
      clock: facts?.at ? this.tftClock(facts.at) : null,
      draftSaid: this.tftDraftSaid,
      lastChoiceAt: this.tftChoiceAtMs,
      // 问句只在 `normal` / `chatty` 档：安静档只留三选一与赛果，一局一个问号都不该有。
      allowAsk: level !== 'quiet' && level !== 'off',
      now: Date.now(),
    });

    for (const moment of sortByPriority(moments)) {
      const said = await this.speak(moment, this.tftVoice);
      if (!said) continue;
      if (moment.id === 'tft:draft') this.tftDraftSaid = true;
      if (moment.kind === 'choice') this.tftChoiceAtMs = Date.now();
    }
    // 选秀这一局只报第一次：即使这一条被档位挡掉了，也不再在下一段 draft 里重试。
    if (facts?.phase === 'draft') this.tftDraftSaid = true;

    this.tftPrev = {
      kind: state.kind,
      afkCheck: facts?.afkCheck ?? false,
      phase: facts?.phase ?? '',
      choiceAt: facts?.choiceAt ?? null,
    };

    const budget = this.tftVoice ? `${this.tftVoice.count}/${VOICE_BUDGETS.tft.cap}` : '—';
    this.tftMomentNote =
      state.kind === 'absent'
        ? '云顶客户端没在跑'
        : `${state.label}（${state.why}）；这一局播报 ${budget} 条${
            facts ? '' : '；日志没读到，只按在线状态判'
          }${
            facts && facts.choiceCount === 0
              ? '；客户端日志里 ChoiceCount=0，局内不给强化候选，所以不报窗口'
              : ''
          }`;
  }

  /** 日志时间是 UTC，`at` 要的是这台机器上的墙钟 `HH:MM`——同一个坑在页面上已经踩过一次。 */
  private tftClock(iso: string): string | null {
    const when = new Date(iso);
    if (Number.isNaN(when.getTime())) return null;
    const hhmmss = this.clockLabel(when);
    return hhmmss.slice(0, 5);
  }

  /**
   * 自己的 PUUID / 名字，用来在局末统计的 `players[]` 里认出自己那一行。
   *
   * 只在需要时取一次：读不到（客户端没开、凭据过期）就返回空对象，解析层会说「分不清哪一行
   * 是你」，而不是把八个人里的某一个当成自己。
   */
  private async selfId(): Promise<TftEogMe> {
    if (this.selfPuuid || this.selfName) return { puuid: this.selfPuuid, name: this.selfName };
    if (!this.creds) return {};
    try {
      const me = (await this.get(this.creds, SUMMONER_PATH)) as { puuid?: string; displayName?: string } | null;
      this.selfPuuid = typeof me?.puuid === 'string' ? me.puuid : '';
      this.selfName = typeof me?.displayName === 'string' ? me.displayName : '';
    } catch {
      // 取不到就是取不到：下一局再试，不在这里重试。
      return {};
    }
    return { puuid: this.selfPuuid, name: this.selfName };
  }

  /**
   * 一局云顶的局末：读 `TFTEoGStats.json` → 一页（`TF6`），推一次 `coach.result`。
   *
   * 三条判断：
   *   1. `mtime` 早于开局时刻 = 上一局的残留（独立版不一定每次重写），按「没读到」处理；
   *   2. 名次只在文件给了的时候给（`V13` 未核对），绝不用血量或棋子数反推；
   *   3. 没有统计也推一条：`coach.result` 与 `coach_result` 说的是同一件事，不会一处有一处没有。
   */
  private async finishTftGame(reason: string): Promise<void> {
    if (this.tftResultPushed) return;
    this.tftResultPushed = true;
    // 这一页是云顶的：`coach_result` 按这条线答，不能落回上一局峡谷冻结的那份结算面板。
    this.resultLine = 'tft';
    const read = this.readTftEog(await this.selfId());
    const stale =
      read.mtimeMs > 0 && this.tftGameStartedAt > 0 && read.mtimeMs + 60_000 < this.tftGameStartedAt;
    this.tftResult = stale ? null : read.summary;
    this.tftResultNote = stale ? '局末统计文件比这一局还旧，这一局的没读到' : read.reason;
    this.note(
      `云顶一局结束（${reason}）：${this.tftResult ? `局末统计 ${this.tftResultNote}` : this.tftResultNote}`,
      this.tftResult ? 'plain' : 'warn',
    );
    const host = this.host;
    if (!host) return;
    // 局末那页要把 `DA_` id 换成名字：静态资料没加载过时靠客户端自带的英雄表兜底，
    // 所以先把它读进来（本地 JSON，不联网；读不到就是 null，退到「资料表未收录」）。
    await this.ensureChampions();
    const text = this.tftResultText();
    try {
      await host.pushEvent({
        type: RESULT_EVENT,
        source: this.id,
        senderKey: RESULT_EVENT,
        ts: new Date().toISOString(),
        text,
        meta: {
          line: 'tft',
          queueId: this.tftLastGame?.queueId ?? null,
          queueName: this.tftLastGame?.queueName ?? '',
          placement: this.tftResult?.placement ?? null,
          durationSec: this.tftResult?.durationSec ?? null,
          pieces: this.tftResult?.pieces.length ?? 0,
          augments: this.tftResult?.augments ?? [],
          source: this.tftResult ? 'tfteog' : 'none',
          note: `${this.tftResultNote}（${reason}）`,
        },
      });
    } catch {
      // 宿主关掉了就丢掉；`coach_result` 仍然答得出同一份。
    }
  }

  /** 云顶的局末一页。名次只给文件里的，对照只用**已经取到过**的赛前榜（结算时不再拉一次 24MB）。 */
  private tftResultText(): string {
    if (!this.tftResult) {
      const queue = this.tftLastGame ? spokenQueue(this.tftLastGame.queueName, '云顶') : '队列客户端没给';
      return `结果：这一局没读到局末统计（${queue}）。\n说明：${this.tftResultNote}。`;
    }
    const book = this.tftStatic?.cached() ?? null;
    const catalog = this.metatft?.peek() ?? null;
    const match = catalog ? matchComp(this.tftResult.pieces, catalog.comps) : null;
    const compare = match
      ? compareText(match)
      : catalog
        ? '这一局的棋子没对上赛前榜里的任何一套（重合不足 4 个）。'
        : '这一局没查过阵容榜，没法和赛前对照（赛前开一次 coach_tft_comps 就有）。';
    const lines = tftResultLines({
      summary: this.tftResult,
      queue: this.tftLastGame ? spokenQueue(this.tftLastGame.queueName, '云顶') : '',
      // 静态资料（24MB）只在开过阵容榜时才有；没开过就用客户端自带的英雄表换名字，
      // 否则一整页都是 `DA_18_Lillia（资料表未收录）`，有数据也读不懂。两条都认不出才说未收录。
      nameOf: (apiName) => book?.unit(apiName)?.name ?? this.champions?.byAlias(unitAlias(apiName))?.name ?? null,
      compare,
      highlight: this.highlightText(),
    });
    // 缺字段时才补一句说明：完整的一份页不需要在结尾再念一遍「读到了」。
    if (!this.tftResult.note.startsWith('局末统计读到了')) lines.push(`说明：${this.tftResult.note}。`);
    return lines.join('\n');
  }

  /** 一次「对局结束」，只在这一局打完时推。文本带编号与队列，结算阶段也说得清是哪一局。 */
  private async announceGameOver(previous: GameState | null, next: GameState): Promise<void> {
    const host = this.host;
    if (!host) return;
    const facts = this.snapshot;
    const last = this.lastInGame;
    const gameId = facts?.gameId ?? last?.gameId ?? null;
    const queueId = facts?.queueId ?? last?.queueId ?? null;
    const queueKind = facts?.queueKind ?? last?.queueKind ?? 'other';
    const queue = facts ? this.queueInfo(facts) : null;
    const name = facts ? gameLine(facts, queue) : kindLabel(queueKind);
    const idText = gameId === null ? '客户端没给这一局的编号' : `编号 ${gameId}`;
    // 胜负是这一句里最该先说的：只报「结束了」等于没说。取不到就明说取不到。
    const result = this.matchResult;
    const spent = result ? durationText(result.durationSec) : '';
    const verdict = result
      ? `${outcomeLabel(result.outcome)}${spent ? `（${spent}）` : ''}`
      : outcomeLabel('unknown');
    const text = `对局结束：${name}（${idText}）｜${verdict}。现在在「${next.label}」。${this.endOfGameNote}。`;
    try {
      await host.pushEvent({
        type: GAMEOVER_EVENT,
        source: this.id,
        senderKey: GAMEOVER_EVENT,
        ts: new Date().toISOString(),
        text,
        meta: {
          phase: facts?.phase ?? '',
          fromPhase: previous?.label ?? '',
          gameState: next.kind,
          gameId,
          queueId,
          queueKind,
          /** 这一局的胜负：`win` / `loss` / `unknown`。`resultSource` 说明它从哪来（`lcd` 局内 / `eog` 结算面板）。 */
          result: result?.outcome ?? 'unknown',
          resultSource: result?.source ?? 'none',
          durationSec: result?.durationSec ?? null,
          endOfGame: this.endOfGameOpen,
          patch: facts?.patch ?? last?.patch ?? this.patch,
        },
      });
    } catch {
      // A closed host drops the event; coach_state still answers with the same judgement.
    }
    // 复盘紧跟其后：`coach.gameover` 说「结束了、胜负如何」，`coach.result` 说「这一局打了什么」。
    await this.announceResult(queueKind, gameId, facts?.gameMode ?? last?.gameMode ?? '');
  }

  // ── 选人阶段：只在这一个阶段读会话，离开就清空 ────────────────────────

  /** 英雄表一次读完就一直用；客户端换了才重读。 */
  private async ensureChampions(): Promise<void> {
    if (this.champions || !this.creds) return;
    if (Date.now() < this.championRetryAt) return;
    try {
      this.champions = await fetchChampionBook(this.creds, { get: this.get });
      this.championNote = `${this.champions.size} 个英雄`;
    } catch (err) {
      this.championNote = `英雄表没取到：${err instanceof Error ? err.message : String(err)}`;
      this.championRetryAt = Date.now() + FACTS_RETRY_MS;
    }
  }

  private async syncChampSelect(): Promise<void> {
    const facts = this.snapshot;
    if (facts?.phase !== 'ChampSelect' || !this.creds) {
      // 离开选人：会话马上就没了，先留一份给载入阶段的阵容分析。`myTurn` 要清掉——
      // 「轮到我」只在选人阶段成立，留着会让载入后的赛前建议按「挑选谁」的视角说话。
      if (this.champSelect && this.champSelect.self.length > 0) {
        this.finalSelect = { ...this.champSelect, myTurn: false };
        this.finalSelectGame = facts?.gameId ?? null;
        this.finalSelectAt = Date.now();
      }
      this.champSelect = null;
      this.champSelectNote = '不在选人阶段';
      this.champSelectSince = 0;
      return;
    }
    if (this.champSelectSince === 0) {
      // 新的一轮选人：上一次的最终阵容不再代表这一局。
      this.champSelectSince = Date.now();
      this.finalSelect = null;
      this.finalSelectGame = null;
    }
    await this.ensureChampions();
    try {
      // 两个端点一起读：新版大乱斗（没有重掷了）的候选只在子集端点里，
      // 旧版才写在会话的 `benchChampions`。少读一个，选人阶段就只能说「客户端没给」。
      const [session, subset] = await Promise.all([
        this.get(this.creds, CHAMP_SELECT_PATH),
        this.tryGet(SUBSET_PATH),
      ]);
      this.champSelect = parseChampSelect(session, this.champions, subset);
      // 两个来源分开计数：只剩「候选 5 个」而没有「可用」，就是客户端还没发 bench，不是这里丢了。
      const counts: string[] = [];
      if (this.champSelect && this.champSelect.subset.length > 0) counts.push(`候选 ${this.champSelect.subset.length} 个`);
      if (this.champSelect && this.champSelect.bench.length > 0) counts.push(`可用 ${this.champSelect.bench.length} 个`);
      const extra = counts.length > 0 ? `；${counts.join('，')}` : '';
      this.champSelectNote = this.champSelect ? `${this.champSelect.note}${extra}` : '选人会话客户端没给';
    } catch (err) {
      this.champSelect = null;
      this.champSelectNote = `选人会话读不到：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  // ── 赛前建议：候选一次、可用一次，换英雄不重复刷 ──────────────────────

  private async announceAdvice(): Promise<void> {
    const facts = this.snapshot;
    const host = this.host;
    if (!facts || !host) return;
    if (!shouldAnnounce(facts)) {
      // 离开选人阶段就忘掉这一局推过，下一局重新算一次。
      this.advisedStages.clear();
      // 选人结束却没进局（取消队列 / 选人没锁）：赛前那个临时闸门一起丢掉，
      // 否则下一次排进的第一个 25 秒静默会被上一轮的播报吃掉。
      if (this.preGameVoice) {
        this.voice = null;
        this.moments = [];
        this.preGameVoice = false;
      }
      return;
    }
    // 取数分两次到：系统候选（subset）先来，挑完之后「可用」（benchChampions）才出现。
    // 峡谷按 BP 的两个时点各给一次：进 BP 给榜与名单，轮到我这一手按现有阵容再给一次。
    // 键里带阶段名（`pick` 再带双方已锁人数），所以先到的不会把后到的吞掉，也不会一拍一刷。
    const stages = adviceStages(facts, this.champSelect);
    const waited = this.champSelectSince > 0 && Date.now() - this.champSelectSince >= ADVICE_WAIT_MS;
    const keyOf = (stage: AdviceStage): string =>
      stage === 'pick'
        ? `${adviceKey(facts)}:pick:${this.champSelect ? pickProgress(this.champSelect) : ''}`
        : `${adviceKey(facts)}:${stage}`;
    let stage = stages.find((item) => !this.advisedStages.has(keyOf(item))) ?? null;
    // 等满兜底时间还没名单：先说一句「客户端还没发」，之后名单到了仍会补推（阶段不同，键也不同）。
    if (!stage && waited && stages.length === 0 && !this.advisedStages.has(keyOf('open'))) stage = 'open';
    if (!stage) return;
    this.advisedStages.add(keyOf(stage));
    const input = await this.adviceInput();
    try {
      await host.pushEvent({
        type: ADVICE_EVENT,
        source: this.id,
        senderKey: ADVICE_EVENT,
        ts: new Date().toISOString(),
        text: adviceEventText(input, stage),
        meta: {
          phase: facts.phase,
          queueKind: facts.queueKind,
          gameId: facts.gameId,
          stage,
          championId: input.championId ?? null,
          candidateCount: input.champSelect?.subset.length ?? 0,
          benchCount: input.champSelect?.bench.length ?? 0,
          aramhex: input.aramhex?.dataset?.patch ?? '',
        },
      });
    } catch {
      // A closed host drops the event; coach_advice still answers on demand.
    }

    // 明细是给人「查」的，播报是给人「听」的：候选与可用各压成一行（`AR1` / `AR2` 的 note 档）。
    // 两件事分开说，因为人的动作不同——候选是「点哪一个」，可用是「换不换」。
    await this.speakAramAdvice(stage, input);
  }

  /**
   * 阵容分析：BP 结束到载入完成之间推一次（`R2.5`）。
   *
   * 为什么不在 BP 中间说：那时双方都还没锁完，分析只能是「己方还没选人」。为什么需要缓存：
   * 载入阶段 `/lol-champ-select/v1/session` 已经没了，只能拿离开选人时留下的那一份。
   *
   * 只在峡谷推：大乱斗没有 BP，赛前给的是英雄推荐；赛后两边同一页。
   * 一句话都不说也不算失败——面板读不到时 `coach_advice` 仍答得出，事件少一条而已。
   */
  private async announceLineup(): Promise<void> {
    const facts = this.snapshot;
    const host = this.host;
    const select = this.finalSelect;
    if (!facts || !host || !select) return;
    if (modeLineOf(facts.queueKind) !== 'rift') return;
    if (facts.phase !== 'GameStart' && facts.phase !== 'InProgress' && facts.phase !== 'Reconnect') return;
    const key = adviceKey(facts);
    if (this.lineupKey === key) return;
    // 上一局留下的缓存不能当这一局用：有编号就比编号，没编号再看它是不是十分钟内的。
    if (this.finalSelectGame !== null && facts.gameId !== null && this.finalSelectGame !== facts.gameId) return;
    if (Date.now() - this.finalSelectAt > FINAL_SELECT_TTL_MS) return;
    this.lineupKey = key;

    const text = [`阵容分析（${kindLabel(facts.queueKind)}，BP 已结束）`, ...riftStructureLines(select)].join('\n');
    try {
      await host.pushEvent({
        type: ADVICE_EVENT,
        source: this.id,
        senderKey: ADVICE_EVENT,
        ts: new Date().toISOString(),
        text,
        meta: {
          phase: facts.phase,
          queueKind: facts.queueKind,
          gameId: facts.gameId,
          stage: 'lineup',
          selfLocked: select.self.filter((player) => player.championId !== null).length,
          enemyLocked: select.enemy.filter((player) => player.championId !== null).length,
        },
      });
    } catch {
      // A closed host drops this one; `coach_advice` still answers with the same lines.
    }
  }

  /**
   * 乱斗赛前的两条短句。只在乱斗线、只在选人阶段、只在客户端真的把名单发下来时说；
   * 榜上没收录就不出声（`AR2` 的「没收录写榜上没收录」由明细负责，播报不重复一遍）。
   */
  private async speakAramAdvice(stage: string, input: AdviceInput): Promise<void> {
    const facts = this.snapshot;
    if (!facts || modeLineOf(facts.queueKind) !== 'aram') return;
    if (stage !== 'candidates' && stage !== 'bench') return;
    const select = input.champSelect;
    if (!select?.isAram) return;
    const pool = aramPool(select);
    const aramhex = input.aramhex ?? null;
    const text = stage === 'candidates' ? candidateNote(pool, aramhex) : benchNote(pool, aramhex);
    if (!text) return;
    // 选人阶段在「进局」之前，一局的闸门还没建。这里按乱斗线先建一个：赛前的两条短句与局内的
    // 播报用同一套冷却与上限。进局时 `startVoice` 会换一个新的——选人说的话算赛前，进局重开一局。
    // 档位也要照办：`off` 的人不该在赛前先被说两句，否则「关掉」只是关掉了局内。
    if (!this.voice) {
      this.voice = new VoiceGate('aram', { detail: modeLineDetail(facts.queueKind), level: this.voiceLevelOf('aram') });
      this.preGameVoice = true;
    }
    await this.speak({
      id: momentId({ at: '00:00', kind: 'note', subject: `aram-advice:${stage}:${adviceKey(facts)}` }),
      line: 'aram',
      kind: 'note',
      weight: 2,
      side: 'none',
      text,
      facts: { stage, candidates: pool.picks.length, bench: pool.bench.length, hero: pool.mine?.name ?? '' },
      at: '00:00',
    });
  }

  private async adviceInput(champion?: string): Promise<AdviceInput> {
    const facts = this.snapshot;
    if (!facts) throw new Error('还没读到客户端状态');
    if (this.champSelect) await this.ensureChampions();
    const heroName = this.mayhem?.snapshot().me?.heroName ?? '';
    const fromSelect = this.champSelect?.myChampion?.championId ?? null;
    const rift = facts.queueKind === 'ranked-solo' || facts.queueKind === 'ranked-flex' || facts.queueKind === 'normal';
    return {
      facts,
      catalog: await this.loadCatalog(),
      aramhex: await this.loadAramhex(),
      riftRank: rift ? await this.loadRiftRank() : null,
      championId: fromSelect ?? this.championIdOf(heroName),
      champion,
      // 载入阶段会话已经关了，但阵容分析要的就是那一份：`finalSelect` 在这里顶上，
      // 否则 `coach_advice` 会在载入时说「不在选人阶段」，与刚推出去的那条事件自相矛盾。
      champSelect: this.champSelect ?? (facts.phase === 'GameStart' ? this.finalSelect : null),
      book: this.champions,
      candidates: this.mayhem?.snapshot().candidates ?? [],
      hideWinRates: this.ctx.cfg.hideAugmentWinRates === true,
    };
  }

  private async adviceText(champion?: string): Promise<string> {
    if (!this.snapshot) {
      return this.error
        ? `读不到客户端的状态，所以也给不了赛前建议：${this.error}`
        : '还没读到客户端的状态：客户端可能没开。';
    }
    return adviceLines(await this.adviceInput(champion)).join('\n');
  }

  // ── 自动接受：唯一的写请求，只在 ReadyCheck 阶段、且开关打开时发一次 ──────

  /**
   * 开关关着就什么都不做；开着就每轮确认只调度一次。
   *
   * 判定复用已有的 2 秒 gameflow 轮询，不新增 WebSocket：确认窗口通常有十几秒，2 秒的粒度够用，
   * 而多一条长连接就多一处需要维护的失败面。
   *
   * 判据是「客户端此刻确实在等人点」——`phase === 'ReadyCheck'` 只是其中一条快路径。云顶独立版
   * 不写 gameflow（实测 `phase = None`），只看 phase 会让自动接受在 TFT 上永远不动作，所以还要
   * 直接读 ready-check 端点。
   */
  private async syncAutoAccept(): Promise<void> {
    const facts = this.snapshot;
    if (this.ctx.cfg.autoAccept !== true) {
      this.resetAccept(facts?.phase === 'ReadyCheck' ? '开关关着，没有点' : '');
      return;
    }
    const waiting = facts?.phase === 'ReadyCheck' || (await this.readyCheckWaiting());
    if (!waiting) {
      this.resetAccept('不在确认阶段');
      return;
    }
    // 同一轮只动作一次：已排上、已点过、或上次失败（不自动重试，失败原因留在 coach_health）。
    if (this.acceptTimer !== null || this.acceptState === 'sent' || this.acceptState === 'failed') return;
    const seconds = this.acceptDelay();
    if (seconds === 0) {
      void this.sendAccept();
      return;
    }
    this.acceptState = 'scheduled';
    this.acceptNote = `${seconds} 秒后点接受`;
    this.acceptTimer = setTimeout(() => {
      this.acceptTimer = null;
      void this.sendAccept();
    }, seconds * 1000);
  }

  /**
   * 客户端现在有没有一个待处理的确认。`state = InProgress` 且 `playerResponse = None` 才是
   * 「轮到我点」；已点过（Accepted）或已被拒（Declined）都不该再点一次。
   *
   * 端点不存在（LoL 空闲时 404，TFT 大厅时也 404）就当没有——这不是错误，是本轮没有确认。
   */
  private async readyCheckWaiting(): Promise<boolean> {
    const creds = this.creds;
    if (!creds) return false;
    try {
      const state = (await this.get(creds, READY_CHECK_STATE_PATH)) as
        | { state?: unknown; playerResponse?: unknown }
        | null;
      if (!state || typeof state !== 'object') return false;
      if (state.state !== 'InProgress') return false;
      const response = typeof state.playerResponse === 'string' ? state.playerResponse : 'None';
      return response === 'None';
    } catch {
      // 404 / 超时都表示这一拍没有确认可点；真正的「点失败」由 sendAccept 单独报。
      return false;
    }
  }

  /** 配置里的延迟，夹在 0–10 秒；非数字按 0 处理（立即点，但不是「不点」）。 */
  private acceptDelay(): number {
    return clampAcceptDelay(this.ctx.cfg.autoAcceptDelaySeconds);
  }

  /** 清掉待执行的那一次。`note` 只在阶段真的在确认时保留，其余情况清空，免得旧状态挂在面板上。 */
  private resetAccept(note: string): void {
    if (this.acceptTimer !== null) {
      clearTimeout(this.acceptTimer);
      this.acceptTimer = null;
    }
    this.acceptState = 'idle';
    this.acceptNote = note;
  }

  private async sendAccept(): Promise<void> {
    const creds = this.creds;
    if (!creds) {
      this.acceptState = 'failed';
      this.acceptNote = '没有客户端凭据，没点接受';
      return;
    }
    try {
      await this.post(creds, READY_CHECK_ACCEPT_PATH, 2000);
      this.acceptState = 'sent';
      this.acceptNote = `已在 ${this.localTime(new Date())} 点过接受`;
    } catch (err) {
      this.acceptState = 'failed';
      this.acceptNote = `点接受失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  private acceptHealthLine(): string {
    if (this.ctx.cfg.autoAccept !== true) return '自动接受：关着（worlds.coach.autoAccept = false）';
    const note = this.acceptNote ? `，${this.acceptNote}` : '';
    return `自动接受：开，延迟 ${this.acceptDelay()} 秒${note}`;
  }

  // ── 云顶阵容：只做赛前静态榜单，不读棋盘、不追踪对手 ──────────────────

  /**
   * `coach_tft_comps`。队列决定取哪份榜（排位 1100 / 普通 1090），段位优先用客户端给的；
   * 客户端读不到段位时才用「全部段位」，并在正文后说明。
   */
  private async tftCompsText(args: Record<string, unknown>): Promise<string> {
    const facts = this.snapshot;
    // 云顶独立版的对局不写 LoL 的 gameflow：这时 `snapshot` 要么是空的，要么是 phase `None`。
    // 队列只从 TFT 自己的日志里拿（`TF2`）——不认这一条，独立版下的赛前阵容就是死路一条。
    const logged = this.tftState && this.tftState.kind !== 'absent' ? this.tftState : null;
    const fromSnapshot = facts?.queueKind ?? 'other';
    const kind: QueueKind | null = fromSnapshot.startsWith('tft-') ? fromSnapshot : (logged?.queueKind ?? null);
    if (!kind || !kind.startsWith('tft-')) {
      if (!facts) {
        return this.error
          ? `读不到客户端的状态，所以给不了云顶阵容：${this.error}`
          : '还没读到客户端的状态：客户端可能没开。';
      }
      return `现在不是云顶队列（${kindLabel(fromSnapshot)}）：coach_tft_comps 只在云顶给阵容。`;
    }
    if (!this.metatft) {
      return '外部资料被关掉了（worlds.coach.onlineTables = false），没有阵容榜可给。';
    }
    const days = Math.min(30, Math.max(1, Math.round(Number(args.days) || 3)));
    const asked = typeof args.rank === 'string' ? args.rank.trim().toUpperCase() : '';
    const fromClient = await this.tftTier();
    const ranks = asked ? ranksFrom(asked) : fromClient ? ranksFrom(fromClient) : ALL_RANKS;
    // 队列号同样按「谁给的就信谁」：LoL 的 gameflow 里有就用它，否则用日志里那一行。
    const liveQueueId = facts?.queueId ?? logged?.queueId ?? null;
    const queueId = liveQueueId === TFT_QUEUE.normal ? TFT_QUEUE.normal : TFT_QUEUE.ranked;
    const catalog = await this.metatft.load({ queueId, days, ranks });
    const book = await this.tftBook(catalog.setNumber);
    const lines = tftCompLines({ catalog, book, queueKind: kind, days, ranks });
    // 恭喜发财 / 双人作战这类没有独立榜单，只能用排位榜当参考——但必须说破，不能让人以为
    // 这就是他那个队列的数据。
    if (kind === 'tft-other') {
      const name =
        (facts ? this.queueInfo(facts)?.name : '') ||
        logged?.queueName ||
        (liveQueueId !== null ? `队列 ${liveQueueId}` : '这一条队列');
      lines.unshift(`当前是「${name}」：这条队列没有独立榜单，下面用排位榜作参考。`);
    }
    if (!asked && !fromClient) lines.push('段位：客户端没给云顶段位，按全部段位统计。');
    if (!fromSnapshot.startsWith('tft-') && logged) {
      lines.push(`队列来源：TFT 日志（LobbyState=${logged.kind === 'ingame' ? 'InGame' : '不在局内'}），不是 LoL 的 gameflow。`);
    }
    return lines.join('\n');
  }

  /** 云顶段位：客户端给就读，读不到返回 null——不拿别的段位凑。 */
  private async tftTier(): Promise<string | null> {
    if (!this.creds) return null;
    const parsed = parseTftRank(await this.tryGet(TFT_RANK_PATH));
    return parsed ? parsed.tier.toUpperCase() : null;
  }

  /** 静态资料 24MB，只在真的要看阵容 / 牌库时取；连 Set 都不知道就先不取。 */
  private async tftBook(setNumber: number | null) {
    if (!this.tftStatic || setNumber === null) return null;
    return this.tftStatic.load(setNumber);
  }

  /** `coach_tft_pool`：只算自己可见 + 手动输入的对手，没有概率表就只给张数。 */
  private async tftPoolText(args: Record<string, unknown>): Promise<string> {
    const name = typeof args.champion === 'string' ? args.champion.trim() : '';
    if (!name) return '需要一个英雄名：中文名（如「卡西奥佩娅」）或 apiName（如 DA_18_Cassiopeia）。';
    if (!this.tftStatic) {
      return '外部资料被关掉了（worlds.coach.onlineTables = false），没有资料表就认不出英雄。';
    }
    const book = await this.tftStatic.load(SET18_POOL.setNumber);
    if (!book) return `云顶资料表没取到，认不出这个英雄：${this.tftStatic.status}`;
    const unit = book.findUnit(name);
    if (!unit) return `资料表里没有「${name}」这个弈子（Set ${book.setNumber ?? '?'}）。`;

    const count = (value: unknown): number => {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? Math.max(0, Math.round(parsed)) : 0;
    };
    const owned = count(args.owned);
    const opponents = count(args.opponents);
    const levelRaw = Number(args.level);
    const level = Number.isFinite(levelRaw) && levelRaw > 0 ? Math.round(levelRaw) : null;
    const result = poolResult({ unit, owned, opponents, level }, SET18_POOL, parseShopOdds(this.ctx.cfg.tftShopOdds ?? ''));
    return poolLines({ book, config: SET18_POOL, unit, result, owned, opponents, level, slots: 5 }).join('\n');
  }

  // ── 海克斯三选一：只在海克斯对局里跟本机日志 ──────────────────────────

  /**
   * 进了海克斯对局才开始跟日志；离开时按阶段分两种处理：
   *   - 结算前 / 结算：**保留** tracker。这时候正有人想问「刚才那轮选了啥」，
   *     一打完就丢掉的话，`coach_augments` 只会回「没在对局里」；
   *   - 回到大厅（空闲）：清掉，下一局重建（net id 每局重排，旧名单不能跨局用）。
   */
  private async syncMayhem(): Promise<void> {
    const facts = this.snapshot;
    const state = this.gameState ?? judgeGameState(facts?.phase ?? 'None');
    const playing = state.kind === 'in-game' && facts?.queueKind === 'mayhem';
    if (!playing) {
      if (this.mayhem) {
        if (state.kind === 'idle') {
          this.mayhem = null;
          this.mayhemNote = '已回到大厅，停止监听';
        } else {
          this.mayhemNote = `对局已结束（${state.label}），保留最后一轮结果，不再跟日志`;
        }
      }
      return;
    }
    if (this.mayhem) return;
    if (this.ctx.cfg.mayhem === false) {
      this.mayhemNote = '配置里关掉了（worlds.coach.mayhem = false）';
      return;
    }
    await this.startMayhem();
  }

  private async startMayhem(): Promise<void> {
    const path = this.ctx.cfg.mayhemLog || defaultLogPath();
    const status = logStatus(path);
    if (!status.exists) {
      this.mayhemNote = `国服 icreate 日志不在：${path}`;
      return;
    }
    if (!this.creds) {
      this.mayhemNote = '没有客户端凭据，取不到 PUUID，日志解不开';
      return;
    }
    let puuid: string;
    try {
      const me = (await this.get(this.creds, SUMMONER_PATH)) as { puuid?: string } | null;
      if (!me?.puuid) throw new Error('客户端没给 PUUID');
      puuid = me.puuid;
    } catch (err) {
      this.mayhemNote = `取不到 PUUID：${err instanceof Error ? err.message : String(err)}`;
      return;
    }

    // 从略早的地方回读，这样在世界刚启动、人已经在局内时也能拿到当前这一轮。
    const from = Math.max(0, status.size - MAYHEM_REWIND_BYTES);
    const tracker = new MayhemTracker({ path, key: deriveKey(puuid), from });
    tracker.poll(); // 把回读到的历史吃掉，不拿几分钟前的旧轮次去打扰人
    this.mayhem = tracker;
    this.mayhemNote = `在听 ${path}`;

    // 后台预热：英雄表用来把日志里的英雄名换成数值 id；2.4MB 的英雄 × 强化矩阵在第一次三选一之前
    // 就该取完，所以这里只发不等——事件推送绝不因为一次下载而延后。
    void this.ensureChampions();
    void this.loadAramhex();
    this.aramhex?.warm();

    if (tracker.fresh(Date.now(), CANDIDATE_TTL_MS)) {
      const snap = tracker.snapshot();
      await this.announceOffering(snap.candidates, snap.offeredAt);
    }
  }

  private async pollMayhem(): Promise<void> {
    const tracker = this.mayhem;
    if (!tracker) return;
    // 结算阶段 tracker 还在（为了回答「刚才选了啥」），但日志不会再有新内容，别每 400ms 白读一次。
    if (this.gameState && this.gameState.kind !== 'in-game') return;
    for (const transition of tracker.poll()) {
      if (transition.kind === 'offered') await this.announceOffering(transition.names, transition.at);
    }
  }

  private async announceOffering(names: string[], at: string): Promise<void> {
    const host = this.host;
    if (!host || names.length === 0) return;
    const key = names.join('|');
    const now = Date.now();

    // `AR3` 第三条：窗口只有 5–6 秒，60 秒前的候选推出去是马后炮。只进回看（`coach_augments`
    // 仍答得出这一轮是什么），不占一次播报、也不推明细事件。
    if (expiredCandidate(logTime(at), now, CANDIDATE_TTL_MS)) {
      this.choiceNote = `候选是 ${at.slice(11, 19)} 出现的，已超过 ${CANDIDATE_TTL_MS / 1000} 秒，只进回看不推事件`;
      return;
    }

    if (this.offered && this.offered.key === key && now - this.offered.at < AUGMENT_REPEAT_MS) return;
    this.offered = { key, at: now };
    this.note(`三选一：${names.join(' / ')}（${at.slice(11, 19)}）`, 'plain');
    // 本局见过的强化（`SH15`）：三选一窗口只有 5–6 秒，过后 `coach_augments` 只答最新一轮，
    // 这一份把整局见过的都留下来。
    for (const name of names) {
      const clean = cleanName(name);
      if (!clean || this.augmentsSeen.some((item) => item.name === clean)) continue;
      this.augmentsSeen.push({ name: clean, at: at.slice(11, 19) });
    }
    const catalog = await this.loadCatalog();
    const snap = this.mayhem?.snapshot() ?? null;
    const heroName = snap?.me?.heroName ?? '';
    const championId = this.championIdOf(heroName);
    // 事件不等网络：矩阵还没预热好就先用全局口径，不让三张卡在屏幕上等一次下载。
    const aramhex = this.aramhexCache;
    const body = [
      `${at.slice(11, 19)}`,
      ...augmentLines({
        candidates: names,
        catalog,
        aramhex,
        championId,
        heroName,
        roster: snap?.players ?? [],
        clientPatch: this.snapshot?.patch ?? '',
        hideWinRates: this.ctx.cfg.hideAugmentWinRates === true,
      }),
    ].join('\n');
    try {
      await host.pushEvent({
        type: AUGMENT_EVENT,
        source: this.id,
        senderKey: AUGMENT_EVENT,
        ts: new Date().toISOString(),
        text: body,
        meta: {
          queueKind: 'mayhem',
          candidates: names,
          offeredAt: at,
          hero: heroName,
          championId,
          dataNote: catalog?.note ?? '没取资料',
          aramhex: aramhex?.dataset?.patch ?? '',
        },
      });
    } catch {
      // A closed host drops the event; the tool still answers with the current offering.
    }

    // 同一组三张还说一句人话（`SH4` 的 `choice` 档）。为什么另说一句而不是把事件正文改短：
    // `coach.augment` 是给人**查**的明细（三张牌 + 双方名单 + 出处），`coach.moment` 是给人**听**的
    // 一行——三选一只有 5–6 秒，明细适合回看，一行才抢得到窗口。
    const momentAt = at.slice(11, 19) || '--:--';
    // `AR10`：三张全是锻造器时 `choiceText` 返回空串——这一轮没有可推荐的东西，整条不说。
    // 后期每次买锻造器都会走这条路，硬说一句「都差不多」比沉默吵得多。
    const spoken = choiceText(this.candidateViews(names, catalog, aramhex, championId), {
      hideWinRates: this.ctx.cfg.hideAugmentWinRates === true,
    });
    if (!spoken) {
      this.choiceNote = '这一轮三张都是锻造器：不推荐、不播报（回看里仍然查得到）';
      return;
    }
    await this.speak({
      id: momentId({ eventId: null, at: momentAt, kind: 'choice', subject: `augment:${key}` }),
      line: this.voice?.line ?? 'aram',
      kind: 'choice',
      weight: 3,
      side: 'none',
      text: spoken,
      facts: { milestone: 'augment-choice', candidates: names, offeredAt: at, hero: heroName, championId },
      at: momentAt,
    });

    // 端到端：日志时刻 → 这一句落地。窗口只有 5–6 秒，这个数决定「说了还有没有用」。
    this.choiceNote = latencyText(Math.max(0, Date.now() - logTime(at)));
  }

  /** 三张候选折成展示口径。位号保持 0-based，展示走 `slotLabel`（+1 只发生在一处）。 */
  private candidateViews(
    names: readonly string[],
    catalog: AugmentCatalog | null,
    aramhex: AramhexCatalog | null,
    championId: number | null,
  ): CandidateView[] {
    return names.map((name, slot) => {
      const info = catalog?.get(name) ?? null;
      const heroWin =
        aramhex && championId !== null && info?.id !== undefined && info.id !== null
          ? aramhex.heroAugment(championId, info.id)
          : null;
      const tier =
        info?.level === 'prismatic' ? '棱彩' : info?.level === 'gold' ? '金' : info?.level === 'silver' ? '银' : '';
      return {
        slot,
        name: info?.nameCn || name,
        tier,
        heroWin: heroWin?.win ?? null,
        heroGames: heroWin?.games ?? null,
        lowSample: heroWin?.lowSample === true,
        globalWin: info?.win ?? null,
        // `AR10`：锻造器不是一道题。标记在这里，`choiceText` 会把它从排序里剔掉。
        anvil: isAnvilCandidate(name, info),
      };
    });
  }

  private async loadCatalog(): Promise<AugmentCatalog | null> {
    if (!this.augments) return null;
    try {
      return await this.augments.load();
    } catch {
      return null;
    }
  }

  private async loadAramhex(): Promise<AramhexCatalog | null> {
    if (!this.aramhex) return null;
    try {
      this.aramhexCache = await this.aramhex.load();
      return this.aramhexCache;
    } catch {
      return this.aramhexCache;
    }
  }

  /**
   * 峡谷分路榜。分路取「我这一格的 `assignedPosition`」，读不到就退回全位置榜（`ALL`），
   * 不按队友的位置猜；版本用客户端版本，上游没出这一版时由 source 自己退版并写进 note。
   *
   * 只在选人阶段取：大厅与局内都不需要，少一次出网。缓存按「路 + 版本」判，同一局只拉一次。
   */
  private async loadRiftRank(): Promise<RiftRankCatalog | null> {
    if (!this.riftRank) return null;
    const facts = this.snapshot;
    if (!facts) return null;
    const lane = laneOf(this.champSelect?.self.find((player) => player.isLocal)?.position ?? null);
    const patch = facts.patch || this.patch;
    if (this.riftRankCache && this.riftRankCache.lane === lane && this.riftRankCache.patch === patch) {
      return this.riftRankCache.catalog;
    }
    try {
      const catalog = await this.riftRank.load(lane, patch);
      this.riftRankCache = { lane, patch, catalog };
      return catalog;
    } catch {
      return this.riftRankCache?.catalog ?? null;
    }
  }

  /** 日志里给的是英雄 api 名，数据榜按数值 id 索引；英雄表没取到就不猜。 */
  private championIdOf(heroName: string): number | null {
    if (!heroName) return null;
    return this.champions?.byAlias(heroName)?.id ?? null;
  }

  /** `coach_augments` 的回答：现在可选的三张，或已选的那一张，或明说没有。 */
  private async augmentsText(): Promise<string> {
    if (this.ctx.cfg.mayhem === false) {
      return '这台机器上海克斯三选一的读取被关掉了（worlds.coach.mayhem = false）。';
    }
    const tracker = this.mayhem;
    if (!tracker) return `现在没有在读三选一：${this.mayhemNote}`;

    const snap = tracker.snapshot();
    if (snap.candidates.length > 0) {
      if (!tracker.fresh(Date.now(), CANDIDATE_TTL_MS)) {
        return `候选是 ${snap.offeredAt.slice(11, 19)} 出现的，已经超过 ${CANDIDATE_TTL_MS / 1000} 秒没更新，不再当作现在可选。`;
      }
      // 工具可以等：英雄表与矩阵没准备好时最多等 3 秒，等不到就按全局口径回答。
      await this.ensureChampions();
      if (this.aramhex && this.champions) await this.aramhex.ready(3000);
      const catalog = await this.loadCatalog();
      const aramhex = await this.loadAramhex();
      return augmentLines({
        candidates: snap.candidates,
        catalog,
        aramhex,
        championId: this.championIdOf(snap.me?.heroName ?? ''),
        heroName: snap.me?.heroName ?? '',
        roster: snap.players,
        clientPatch: this.snapshot?.patch ?? '',
        hideWinRates: this.ctx.cfg.hideAugmentWinRates === true,
      }).join('\n');
    }
    if (snap.chosen) {
      const catalog = await this.loadCatalog();
      const aramhex = await this.loadAramhex();
      return [
        `这一轮已经选过了（${snap.chosen.at.slice(11, 19)}）。现在没有待选的三张。`,
        pickedLine(
          snap.chosen.index,
          snap.chosen.name,
          catalog,
          aramhex,
          this.championIdOf(snap.me?.heroName ?? ''),
          snap.me?.heroName ?? '',
          this.ctx.cfg.hideAugmentWinRates === true,
        ),
        ...rosterLines(snap.players),
      ].join('\n');
    }
    return [`现在没有待选的三张。${this.mayhemNote}`, ...rosterLines(snap.players)].join('\n');
  }

  // ── 局内数据：只在工具被调用时读，不新增高频事件 ──────────────────────

  private async liveText(): Promise<string> {
    // 云顶的 2999 只给单人视角的等级/金币，十人 KDA 与装备价值那套在云顶没有意义。
    // 与其端上一盘错口径的数字，不如说清楚该用哪个工具——不猜，也不冒充。
    // 独立版的这一局不在 `snapshot` 里（gameflow 恒 None），所以还要看 `tftState`。
    if (this.tftState?.kind === 'ingame' || this.snapshot?.queueKind.startsWith('tft-')) {
      const lines = [
        '云顶对局不给峡谷口径的局内数据（十人 KDA / 装备价值在云顶没有意义）。',
        '阵容与强度用 coach_tft_comps，牌库里还剩几张用 coach_tft_pool。',
        // 它看不到棋盘这件事要在每一处出口都说一遍，而不是只在进局那句里说一次。
        '这一局我也看不到你的棋盘、商店、血量与名次：能给的只有阶段、选秀、强化窗口与局末统计。',
      ];
      const spoken = this.spokenTail();
      if (spoken) lines.push(spoken);
      return lines.join('\n');
    }
    const result = await this.lcd.read();
    if (!result.ok) {
      this.liveNote = result.reason;
      const tail = this.spokenTail();
      return [`局内数据取不到：${result.reason}`, ...(tail ? [tail] : [])].join('\n');
    }
    this.liveNote = `可取（读取 ${result.facts.readAt.slice(11, 19)}）`;
    const lines = liveLines(result.facts, this.ctx.timezone, await this.liveStrength(result.facts));
    const spoken = this.spokenTail();
    if (spoken) lines.push(spoken);
    return lines.join('\n');
  }

  /**
   * 说话层的第二处出口：错过推送的人回看。报的是**事实与条数**（同一个 `moments` 数组、
   * 同一个 `lookBackLine`），不是 Coo 当时说的原话——它可能按人格改写（§13.5）。
   */
  private spokenTail(): string {
    return lookBackLine(this.moments);
  }

  /**
   * R2.3 的局内强度：只在大乱斗 / 海克斯这两档给，其余模式没有可信榜单就不评价。
   * 这里只摆名次，不给「打谁、怎么打」的方案——对位判断留给模型。
   */
  private async liveStrength(facts: LcdFacts): Promise<string[]> {
    const kind = this.snapshot?.queueKind;
    if (kind !== 'aram' && kind !== 'mayhem') return [];
    await this.ensureChampions();
    return inMatchStrengthLines(facts.self, facts.enemy, await this.loadAramhex(), this.champions);
  }

  /**
   * 云顶那几行明细：队列、局内阶段、确认框。日志给了才说，没给就不编。
   * 两个分支（有 gameflow / 没有 gameflow）都要打这一份，所以单独抽出来。
   */
  private tftDetailLines(): string[] {
    const tft = this.tftState;
    const lines: string[] = [];
    if (!tft) return lines;
    if (tft.queueId !== null) {
      const name = tft.queueName || (tft.queueKind ? kindLabel(tft.queueKind) : '');
      lines.push(`云顶队列：${name ? `${name}（${tft.queueId}）` : `队列 ${tft.queueId}`}`);
    }
    if (tft.kind === 'ingame') {
      const phase =
        tft.phase === 'planning' ? '准备阶段' : tft.phase === 'combat' ? '战斗阶段' : tft.phase === 'draft' ? '选秀阶段' : '未给';
      lines.push(`云顶局内：阶段 ${phase}；不给峡谷口径的局内数据，阵容用 coach_tft_comps、牌库用 coach_tft_pool。`);
    }
    if (this.tftFacts?.afkCheck) {
      lines.push('云顶确认框在等：客户端弹了 AFK Check，程序还没有替它点接受的办法。');
    }
    // 云顶播报与局末一页：它坏了要在这里看得见，否则人会把「不说」读成「不想说」。
    if (tft.kind !== 'absent') lines.push(`云顶播报：${this.tftMomentNote}`);
    if (this.tftResultPushed) lines.push(`云顶局末：${this.tftResultNote}`);
    return lines;
  }

  // ── 本局流水（`SH13`）：记住发生过什么，供 `coach_events` 回看 ────────────────

  /**
   * 一条事件在流水里怎么写。先归因，再给一句事实：
   * 「三杀」这种没有主语的写法在时间轴上等于没说，而 `actorLabel` 保证不会出现召唤师名。
   */
  private historyLabel(event: LiveEvent): string {
    const roster = this.liveVoiceRoster;
    const team = this.liveVoiceLocalTeam;
    const me = this.liveVoiceMeName;
    const who = (name?: string): string => (name ? actorLabel(roster, name, team, me) : '');
    switch (event.type) {
      case 'ChampionKill': {
        const killer = who(event.detail?.killer);
        const victim = who(event.detail?.victim);
        if (killer && victim) return `${killer} 击杀 ${victim}`;
        return '击杀（客户端没给双方名字）';
      }
      case 'TurretKilled': {
        const turret = event.detail?.turret ?? '';
        const side = objectSide(turret, team);
        const tier = turretTier(turret, { highGround: true });
        if (side === 'ours') return `己方推掉${tier}`;
        if (side === 'theirs') return `对面推掉${tier}`;
        return `${tier}掉了`;
      }
      case 'InhibKilled': {
        const side = objectSide(event.detail?.inhib ?? '', team);
        if (side === 'ours') return '己方推掉一座兵营';
        if (side === 'theirs') return '对面推掉一座兵营';
        return '一座兵营掉了';
      }
      default:
        return event.label;
    }
  }

  /**
   * `coach_events`：回看这一局的流水。
   *
   * 与 `coach_live` 的分工：那个回答「现在是什么样」，这个回答「刚才发生过什么」。两个都只给事实，
   * 都不给「所以现在该做什么」。
   */
  private eventsText(args: Record<string, unknown>): string {
    const raw = typeof args.kind === 'string' ? args.kind : 'all';
    const kind: HistoryKind | 'all' = raw === 'event' || raw === 'phase' || raw === 'link' ? raw : 'all';
    const minRaw = Number(args.importance);
    const min = Number.isFinite(minRaw) ? Math.max(1, Math.min(3, Math.round(minRaw))) : 1;
    const limitRaw = Number(args.limit);
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(60, Math.round(limitRaw))) : 20;

    const gameId = this.snapshot?.gameId ?? this.lastInGame?.gameId ?? null;
    const id = gameId === null ? '编号客户端没给' : `编号 ${gameId}`;
    const lines = [`本局流水（${id}，已记 ${this.history.size} 条；筛选：${filterNote(kind, min)}，最近 ${limit} 条）`];
    if (this.history.size === 0) {
      lines.push('这一局还没有流水：局内事件开打之后才有，阶段变化与连接变化也记在这里。');
      return lines.join('\n');
    }
    const entries = this.history.query({ kind, minImportance: min, limit });
    if (entries.length === 0) {
      lines.push('这个筛选下没有条目——把 importance 降到 1，或把 kind 换成 all。');
      return lines.join('\n');
    }
    lines.push(...historyLines(entries));
    lines.push('口径：局内事件用对局钟，阶段与连接变化用墙钟；「已播报」表示这一条当时说出口了。');
    return lines.join('\n');
  }

  // ── 账本（`SH14`）：跨局摘要，只读工具 + 自动入账 ─────────────────────────

  /** 读盘上那份 JSONL。文件不存在是正常形态（第一局打完才建），坏行只计数，不抛错。 */
  private loadLedger(): { entries: LedgerEntry[]; bad: number; noId: number } {
    try {
      const parsed = parseLedger(readFileSync(this.ledgerFile, 'utf8'));
      this.ledgerCount = parsed.entries.length;
      this.ledgerBad = parsed.bad;
      this.ledgerNoId = parsed.noId;
      this.ledgerNote =
        parsed.bad > 0
          ? `读到 ${parsed.entries.length} 条，其中 ${parsed.bad} 行读不出`
          : `读到 ${parsed.entries.length} 条`;
      return parsed;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.ledgerCount = 0;
        this.ledgerBad = 0;
        this.ledgerNoId = 0;
        this.ledgerNote = '还没有账本文件（第一局打完后自动建）';
        return { entries: [], bad: 0, noId: 0 };
      }
      this.ledgerNote = `账本读不出：${errorText(err)}`;
      return { entries: [], bad: 0, noId: 0 };
    }
  }

  /**
   * 入账一条。判重先于写：同一局在两条路上都可能走到（`coach.result` 与回到大厅），
   * 进程重启后真号还可能丢——`isDuplicate` 按内容兜住。
   */
  private appendLedger(entry: LedgerEntry): void {
    if (this.ledgerWritten) return;
    const current = this.loadLedger();
    if (isDuplicate(current.entries, entry)) {
      this.ledgerNote = '这一局已经在账本里，没有重复记';
      this.ledgerWritten = true;
      return;
    }
    try {
      mkdirSync(dirname(this.ledgerFile), { recursive: true });
      appendFileSync(this.ledgerFile, `${ledgerLine(entry)}\n`, 'utf8');
      this.ledgerCount = current.entries.length + 1;
      this.ledgerNote = `已入账（共 ${this.ledgerCount} 条）`;
      this.ledgerWritten = true;
      const outcome = entry.outcome === 'win' ? '胜' : entry.outcome === 'loss' ? '负' : '胜负没给';
      this.note(`账本 +1：${entry.champion || '英雄没给'} / ${outcome}`, 'dim');
    } catch (err) {
      this.ledgerNote = ledgerProblem(err);
      this.note(this.ledgerNote, 'warn');
    }
  }

  /** `coach_ledger_read`：只读。写入口径由「自动入账」占着，工具不给写（`SH14`）。 */
  private ledgerReadText(args: Record<string, unknown>): string {
    const limitRaw = Number(args.limit);
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(50, Math.round(limitRaw))) : 5;
    const loaded = this.loadLedger();
    return summarize(loaded.entries, {
      limit,
      timezone: this.ctx.timezone,
      bad: loaded.bad,
      noId: loaded.noId,
    }).join('\n');
  }

  /** 自己这一局玩的是谁：名单里按名字对，对不上就是空串（不拿第一个人的英雄凑）。 */
  private selfChampionName(): string {
    const me = this.liveVoiceMeName;
    if (!me) return '';
    const key = normalizeName(me);
    return this.liveVoiceRoster.find((entry) => normalizeName(entry.summonerName) === key)?.championName ?? '';
  }

  // ── 本局内存态（`SH15`）：数据有多旧，而不是局面怎么样 ──────────────────────

  /**
   * `coach_transient`：按需读一次局内数据，报「这份数据多久没变」。
   *
   * 为什么按需读：这一条要多读 `allgamedata` 与 `playerlist`，挂在每拍上会把请求数翻倍。
   * 人问才读，一次两个请求，代价可控。
   *
   * 口径：只报数据新旧，**不推断人在做什么**（数据没刷新 ≠ 人不在线上），也不给任何刷新间隔。
   */
  private async transientText(): Promise<string> {
    // 云顶没有峡谷口径的局内数据，也就没有「数据陈旧度」这一层：与其端上一份错的，不如说清用哪个工具。
    if (this.tftState?.kind === 'ingame' || this.snapshot?.queueKind.startsWith('tft-')) {
      return '云顶对局没有峡谷口径的局内数据，这一层（数据陈旧度 / 资源间隔 / 复活）在云顶不适用。阵容用 coach_tft_comps，牌库用 coach_tft_pool。';
    }
    const [live, roster] = await Promise.all([this.lcd.read(), this.lcd.readRoster()]);
    if (!live.ok) {
      return `本局内存态取不到：${live.reason}。不在对局时 2999 不会应答，这是正常形态。`;
    }
    const facts = live.facts;
    const me = roster.ok ? roster.roster.find((entry) => entry.summonerName && entry.summonerName === roster.meName) ?? null : null;
    // 我方总击杀只在五人名单齐的时候算：读回三个人相加，会把「少读了一半」说成「杀得少」。
    const teamKills =
      facts.self.length >= 5 && facts.self.every((player) => player.kills !== null)
        ? facts.self.reduce((sum, player) => sum + (player.kills ?? 0), 0)
        : null;

    this.transient = advance(this.transient, {
      gameTime: facts.gameTime,
      gold: facts.me?.gold ?? null,
      level: facts.me?.level ?? null,
      teamKills,
    });
    this.transientNote = roster.ok ? '' : `名单没读到：${roster.reason}（复活状态这一项不给）`;

    return transientLines({
      state: this.transient,
      readAt: facts.readAt.slice(11, 19),
      events: facts.events,
      selfDead: me ? me.isDead : null,
      respawnSec: me?.respawnSec ?? null,
      augments: this.augmentsSeen,
      note: this.transientNote,
    }).join('\n');
  }

  // ── 本地知识包（`SH16`）：英雄克制与强化机制，查不到就说查不到 ────────────────

  /**
   * `coach_knowledge`：只查部署目录里的 `coach-knowledge.json`。
   *
   * 为什么不内置：胜率在 `sources/`，而「谁克谁」属于结论性判断，写死在代码里就会以一张过期表格
   * 冒充事实。放不放由部署方决定；没放就说没放。
   */
  private knowledgeText(args: Record<string, unknown>): string {
    const loaded = this.knowledgeFile.load();
    this.knowledgeNote = loaded.note || '已读';
    if (!loaded.pack) {
      // 「没部署」与「坏包」分开说：坏 JSON 不能先回一份看起来正常的空包。
      const head = loaded.note.startsWith('没部署')
        ? `知识包没部署：${loaded.note}。`
        : `知识包读不出：${loaded.note}。`;
      return [
        head,
        '这个工具只查本地文件，不联网、不抓公告，也不拿别的数据凑答案。',
        '要启用，就在部署目录放一份 JSON：{"champions":[{"name":"劫","alias":"Zed","counters":["…"],"synergies":["…"]}],"augments":[{"name":"…","note":"…"}]}。',
      ].join('\n');
    }
    const pack = loaded.pack;
    const limitRaw = Number(args.limit);
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(10, Math.round(limitRaw))) : 5;
    const query = typeof args.query === 'string' ? args.query.trim() : '';

    const lines = [packSourceLine(pack)];
    if (loaded.note) lines.push(`说明：${loaded.note}`);
    if (!query) {
      lines.push(`包里有 ${pack.champions.length} 个英雄条目、${pack.augments.length} 个强化条目。给一个名字才会查。`);
      const names = [...pack.champions.map((item) => item.name), ...pack.augments.map((item) => item.name)];
      if (names.length > 0) lines.push(`现有条目：${names.slice(0, 12).join('、')}${names.length > 12 ? '…' : ''}`);
      return lines.join('\n');
    }

    const hits = searchKnowledge(pack, query, limit);
    if (hits.length === 0) {
      lines.push(`知识包里没有「${cleanName(query)}」。查不到就说查不到，不做联想。`);
      return lines.join('\n');
    }
    for (const entry of hits) {
      lines.push(`【${entry.kind === 'champion' ? '英雄' : '强化'}】${entry.title}`);
      for (const line of entry.lines) lines.push(`· ${line}`);
    }
    lines.push('口径：这里只有机制描述，没有胜率与段位结论；随版本变化，过期了请改文件。');
    return lines.join('\n');
  }

  // ── 连接变化（`SH13`）：只进流水，不投递事件 ──────────────────────────────

  /**
   * 连上 / 掉线各记一条流水。**不推事件**：这类变化每次启动都会有，
   * 单独投递一次就等于每开一次客户端敲一下人（对照 `lol.client` 的「只进流水」口径）。
   */
  private noteLink(state: 'up' | 'down', text: string): void {
    if (this.linkState === state) return;
    this.linkState = state;
    this.linkSeq += 1;
    this.history.add({
      key: `link:${this.linkSeq}`,
      kind: 'link',
      at: this.clockLabel(new Date()),
      label: cleanText(text, 80),
      importance: state === 'down' ? 2 : 1,
      eventType: 'link',
    });
  }

  private stateText(): string {
    const lines = [presenceLine(this.presence)];
    if (!this.snapshot) {
      lines.push(this.error
        ? `读不到客户端的状态：${this.error}`
        : '还没读到客户端的状态：客户端可能没开。');
      // TFT 独立客户端（国服 `TFTTencentClient.exe`）实测在跑时，LCU 的 gameflow 直接 404：
      // 它不是「没开」，也不是「没应答」，而是根本不走这条路。分清这两种，人才知道该不该等。
      if (this.presence?.tft) {
        lines.push(tftLine(this.tftState ?? judgeTftState({ presence: null, clientUp: true, lolInGame: false })));
        lines.push(...this.tftDetailLines());
        lines.push('云顶独立版不写 LoL 的 gameflow（实测 phase 恒为 None）：上面的结论来自 TFT 自己的日志');
        lines.push('（%LOCALAPPDATA%\\TFT\\Saved\\Logs\\TFT.log），日志缺失时才退回账号在线状态。');
        lines.push('棋盘细节仍拿不到，赛前阵容用 coach_tft_comps、牌库用 coach_tft_pool。');
      }
      lines.push('用 coach_health 看是哪一步断了。');
      return lines.join('\n');
    }
    const facts = this.snapshot;
    lines.push(...stateLines(facts, this.queueInfo(facts)));
    const state = this.gameState ?? judgeGameState(facts.phase);
    lines.push(`对局状态：${state.label}（${state.why}）`);
    // 云顶独立版的对局不写 gameflow：这一行是「云顶在不在打」的唯一来源。
    // 依据写在 why 里——日志（LobbyState）还是退回去的在线状态，一眼能分清。
    if (this.presence?.tft) {
      lines.push(tftLine(this.tftState ?? judgeTftState({ presence: null, clientUp: true, lolInGame: false })));
      lines.push(...this.tftDetailLines());
    }
    if (state.kind === 'in-game') {
      lines.push(
        facts.queueKind.startsWith('tft-')
          ? '局内：云顶不给峡谷口径的局内数据，阵容用 coach_tft_comps、牌库用 coach_tft_pool。'
          : `局内数据：用 coach_live 取（127.0.0.1:2999）${this.liveNote === '还没取过局内数据' ? '' : `，上次：${this.liveNote}`}`,
      );
      // 峡谷与乱斗多一条通道：局内每拍只读 eventdata（`SR3` / `AR5`）。它坏了要在这里看得见，
      // 否则人会以为「这一局它不想说话」——那是把故障说成性格。
      if (modeLineOf(facts.queueKind) === 'aram' || modeLineOf(facts.queueKind) === 'rift') {
        lines.push(`局内播报：${this.liveVoiceNote}`);
      }
    }
    if (state.kind === 'settling') {
      // 「打完了没有」这个问题在这里给出明确答案，连佐证一起说，省得靠阶段名自己猜。
      lines.push(`结算：${this.endOfGameNote}`);
      const last = this.lastInGame;
      if (last) {
        const id = last.gameId === null ? '客户端没给这一局的编号' : `编号 ${last.gameId}`;
        lines.push(`刚打完的一局：${id}，${kindLabel(last.queueKind)}`);
      }
    }
    if (facts.phase === 'ChampSelect') {
      const select = this.champSelect;
      if (!select) {
        lines.push(`选人数据：${this.champSelectNote}`);
      } else {
        const picked = select.self.filter((player) => player.championId !== null).length;
        const counts: string[] = [];
        if (select.subset.length > 0) counts.push(`本轮候选 ${select.subset.length} 个`);
        if (select.bench.length > 0) counts.push(`可用 ${select.bench.length} 个`);
        const pool = counts.length > 0 ? counts.join('，') : '候选与可用客户端都没给';
        lines.push(`选人数据：我方 ${select.self.length} 格里 ${picked} 个已有英雄，${pool}`);
      }
    }
    if (this.lastOk) lines.push(`读取时间：${this.localTime(this.lastOk)}`);
    return lines.join('\n');
  }

  private healthText(): string {
    const lines: string[] = [];
    lines.push(presenceLine(this.presence));
    lines.push(`凭据：${this.credentialLine()}`);
    lines.push(`客户端版本：${this.patch || '客户端没给'}`);
    lines.push(
      this.catalog
        ? `队列表：${this.catalog.source}，${this.catalog.size} 条`
        : `队列表：没取到${this.factsRetryAt ? '（稍后重试）' : ''}`,
    );
    lines.push(`英雄表：${this.championNote}`);
    lines.push(`三选一：${this.mayhem ? this.mayhemNote : `没在听（${this.mayhemNote}）`}${this.choiceNote ? `；${this.choiceNote}` : ''}`);
    lines.push(`局内播报：${this.liveVoiceNote}`);
    // 轮询节奏：两档 + 退避（`SR9`）。「为什么现在这么慢 / 这么快」是 health 该回答的问题，
    // 退避时也说明这是有意的，不是卡住了。
    lines.push(`轮询：${(this.pollPlan ?? this.pollPlanNow()).why}`);
    lines.push(this.acceptHealthLine());
    lines.push(
      `强化胜率：${this.ctx.cfg.hideAugmentWinRates === true ? '合规模式，已隐藏（胜率与名次都不显示；默认）' : '显示（本机自用；对外分享前把 worlds.coach.hideAugmentWinRates 设回 true）'}`,
    );
    lines.push(
      `云顶：${this.metatft ? this.metatft.status : '阵容榜关着'}；${this.tftStatic ? this.tftStatic.status : '资料表关着'}`,
    );
    // 云顶线的两条状态：一局说了几条、局末统计读没读到。它们各自会在 state 里出现，
    // 这里再写一份是因为「为什么云顶这么安静」是 health 最该回答的问题。
    if (this.presence?.tft) {
      lines.push(`云顶播报：${this.tftMomentNote}`);
      if (this.tftResultPushed) lines.push(`云顶局末：${this.tftResultNote}`);
    }
    lines.push(`外部资料：${this.ctx.cfg.onlineTables === false ? '关着（worlds.coach.onlineTables = false）' : 'gtimg 强化表 + 101 强化榜 / 峡谷分路榜 + aramhex 英雄榜'}；${this.riftRank ? this.riftRank.status : '峡谷榜没接'}`);
    const state = this.gameState ?? judgeGameState(this.snapshot?.phase ?? 'None');
    lines.push(`对局状态：${state.label}；结算接口：${this.endOfGameOpen ? '已应答' : '没应答'}（${this.endOfGameNote}）`);
    lines.push(
      this.matchResult
        ? `上一局胜负：${outcomeBrief(this.matchResult)}，来源 ${this.matchResult.source === 'lcd' ? '局内 GameEnd' : '结算面板'}`
        : `上一局胜负：${this.resultNote}`,
    );
    lines.push(`赛后一页：${this.resultPageNote()}；coach_result 可回看`);
    lines.push(`局内数据：${this.liveNote}`);
    lines.push(`本局流水：${this.history.size} 条（coach_events 可回看；只记录，不投递）`);
    lines.push(`账本：${this.ledgerNote}；文件 ${this.ledgerFile}`);
    lines.push(`知识包：${this.knowledgeNote}（${this.knowledgeFile.fileName}，可选，没放就明说没放）`);
    lines.push(this.lastOk ? `上次应答：${this.localTime(this.lastOk)}` : '上次应答：没有');
    lines.push(this.error ? `当前错误：${this.error}` : '状态：正常');
    return lines.join('\n');
  }

  /** Which channel the port and password came from, never the password itself. */
  private credentialLine(): string {
    const creds = this.creds;
    if (!creds) return `没找到${this.credentialTried.length > 0 ? `（${this.credentialTried.join('；')}）` : ''}`;
    const where = creds.source === 'lockfile' ? `lockfile ${creds.file}` : '进程命令行（lockfile 是 0 字节占位）';
    return `${where}，端口 ${creds.port}，pid ${creds.pid}`;
  }

  private localTime(at: Date): string {
    return at.toLocaleString('zh-CN', { timeZone: this.ctx.timezone, hour12: false });
  }

  /**
   * `HH:MM:SS` in this World's timezone.
   *
   * The page's own `ui.fmt.clock()` only slices characters 11–19 out of a string and assumes the
   * server already sent wall-clock time — it deliberately avoids `new Date()` so a timezone offset
   * cannot creep in. Handing it `toISOString()` therefore prints UTC, which read as "10:15" on a
   * machine whose clock said 18:15. Formatting here keeps that contract and still honours
   * `ctx.timezone`, which the browser cannot know.
   */
  private clockLabel(at: Date): string {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: this.ctx.timezone,
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(at);
  }

  // ── 运行日志（`SH12`）────────────────────────────────────────────────

  /**
   * 往页面下方的日志区追加一行。
   *
   * 只在**事情发生**时调用，不在每拍调用：轮询心跳、阶段名不变这两类会让日志变成噪声，
   * 真正要找的那一行会被冲走。要写「状态变了没有」用 `noteOnce`。
   */
  private note(text: string, tone: RunLogTone = 'plain'): void {
    const line = text.trim();
    if (!line) return;
    this.runLogSeq += 1;
    this.runLog.push({ seq: this.runLogSeq, at: this.clockLabel(new Date()), tone, text: line });
    if (this.runLog.length > RUN_LOG_MAX) this.runLog.splice(0, this.runLog.length - RUN_LOG_MAX);
  }

  /**
   * 同一个键只在文本变了时写一行。`text` 给空串表示「回到没有这件事」，只在下次变化时再说。
   *
   * 用途：进程上下线、对局状态、云顶状态这类每拍都在读、但只在切换时才有意义的东西。
   */
  private noteOnce(key: string, text: string, tone: RunLogTone = 'plain'): void {
    const next = text.trim();
    if ((this.logFingerprints.get(key) ?? '') === next) return;
    this.logFingerprints.set(key, next);
    if (next) this.note(next, tone);
  }

  /** 一行的正文：多行的 Moment 只取第一行（事实行），参考行不进日志。 */
  private static headLine(text: string): string {
    return headLineOf(text);
  }
}

/** 同上，放在类外：类名在这里只是类型（`import type`），拿不到静态方法。 */
function headLineOf(text: string): string {
  return text.split('\n')[0].replace(/[。；]$/, '');
}
