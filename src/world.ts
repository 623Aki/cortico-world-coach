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
import type { ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { WorldContext } from 'cortico/world.ts';
import { adviceEventText, adviceKey, adviceLines, adviceStages, shouldAnnounce, type AdviceInput } from './advice.ts';
import { augmentLines, pickedLine, rosterLines } from './augment-view.ts';
import { CHAMP_SELECT_PATH, parseChampSelect, SUBSET_PATH, type ChampSelectFacts } from './champselect.ts';
import { fetchChampionBook, type ChampionBook } from './champions.ts';
import { COACH_ID, AUTO_ACCEPT_DELAY_MAX, POLL_SECONDS_MAX, POLL_SECONDS_MIN, type CoachConfigSection } from './config.ts';
import { judgeGameState, justEnded, type GameState } from './gamestate.ts';
import { presenceLine, readRunningProcesses, type RunningProcesses } from './game.ts';
import { defaultLogPath, deriveKey, logStatus } from './icreate.ts';
import { LcdClient, liveLines, type LcdFacts } from './lcd.ts';
import { resolveCredentials, lcuGet, lcuPost, LcuError, type ClientCredentials, type CredentialResult } from './lcu.ts';
import { MayhemTracker } from './mayhem.ts';
import { inMatchStrengthLines } from './recommend.ts';
import {
  gameLine,
  impliedGameMode,
  kindLabel,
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
import { AramhexSource, type AramhexCatalog } from './sources/aramhex.ts';
import { AugmentSource, type AugmentCatalog } from './sources/augments.ts';
import { ALL_RANKS, MetatftSource, TFT_QUEUE, ranksFrom } from './sources/metatft.ts';
import { TftStaticSource } from './sources/tft-static.ts';
import { parseTftRank, tftCompLines } from './tft.ts';
import {
  judgeTftState,
  parseTftPresence,
  tftLine,
  TFT_PRESENCE_PATH,
  type TftPresence,
  type TftState,
} from './tftclient.ts';
import { judgeTftFromLog, TftLogWatcher, type TftLogFacts } from './tftlog.ts';
import { parseShopOdds, poolLines, poolResult, SET18_POOL } from './tft-pool.ts';
import { coachToolDecls } from './tools.ts';
import {
  choiceText,
  enteredText,
  lookBackLine,
  momentId,
  spokenQueue,
  VoiceGate,
  type CandidateView,
  type Moment,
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
 * How often the operating system is asked whether the client and the match process are up. It
 * answers even with no client credentials, so the page can say "game running, client not answering"
 * instead of only "unreachable".
 */
const PRESENCE_MS = 5000;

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
 * 主动开口的唯一出口（`SH4`）。`coach.phase` / `coach.augment` / `coach.gameover` 是**状态变化**，
 * 这一个才是「比赛里发生了什么」：正文是可以直接说出口的成句，`meta` 里带同一份事实供改写。
 *
 * 不新增 read 工具来装播报：播报是「它主动说」，不是「你去查」。多一个工具只会让模型在局内反复调用。
 */
export const MOMENT_EVENT = 'coach.moment';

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
}

export class CoachWorld implements World {
  readonly id = COACH_ID;

  private host: WorldHost | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private mayhemTimer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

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
  private readonly metatft: MetatftSource | null;
  private readonly tftStatic: TftStaticSource | null;
  private aramhexCache: AramhexCatalog | null = null;

  private champions: ChampionBook | null = null;
  private championNote = '英雄表还没读';
  private championRetryAt = 0;
  private champSelect: ChampSelectFacts | null = null;
  private champSelectNote = '不在选人阶段';
  /** 进选人的时刻：给「客户端一直不发英雄」设上限，到点先推一次，之后英雄出现再补一次。 */
  private champSelectSince = 0;
  /** 这一局已经推过哪些阶段（键是 `gameId:阶段`）。候选与可用各一条，互不吞掉。 */
  private advisedStages = new Set<string>();

  /**
   * 说话层（`SH4`）：一局一个闸门。`gameId` 变了才换；`Reconnect` 阶段判出来的仍然是「局内」，
   * 所以重连不会重建闸门，也就不会重播（设计文档 §3.7 的第三条硬规则）。
   */
  private voice: VoiceGate | null = null;
  /** 这一局说过的 Moment。三处出口（事件 / coach_live 回看 / 页面时间轴）共用同一份措辞。 */
  private moments: Moment[] = [];
  /** 已知的这一局编号，用来识别「换局了没有」。客户端不给编号时为 null，靠进场重建兜底。 */
  private spokenGameId: number | null = null;

  /** 上一拍判出来的对局状态，用来识别「刚从局内出来」。 */
  private gameState: GameState | null = null;
  /** 结算接口是否答了：局内 404，结算阶段 200，是「真的打完了」的佐证。 */
  private endOfGameOpen = false;
  private endOfGameNote = '还没到结算';
  /** 局内那一局的编号与队列。结算阶段 `queue` 可能还在，但空闲后会清空，所以自己留一份。 */
  private lastInGame: { gameId: number | null; queueKind: QueueKind; queueId: number | null; patch: string } | null = null;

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
    const online = this.ctx.cfg.onlineTables !== false;
    this.augments = deps.augments ?? (online ? new AugmentSource() : null);
    this.aramhex = deps.aramhex ?? (online ? new AramhexSource() : null);
    this.metatft = deps.metatft ?? (online ? new MetatftSource() : null);
    this.tftStatic = deps.tftStatic ?? (online ? new TftStaticSource() : null);
    this.lcd = deps.lcd ?? new LcdClient();
  }

  /** Nothing to put in the environment section: the state changes every couple of seconds, and a prefix is not. */
  envPromptVars(): null {
    return null;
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
    };
  }

  /**
   * The settings panel's contents. The host renders config groups for personas and providers, but a
   * World's own section has no form of its own — so this page draws the few switches worth touching
   * and writes them back through `persist()`, which keeps `worlds.coach` in config.json in sync.
   */
  private configSnapshot(): Record<string, unknown> {
    const cfg = this.ctx.cfg;
    return {
      autoAccept: cfg.autoAccept === true,
      autoAcceptDelaySeconds: clampAcceptDelay(cfg.autoAcceptDelaySeconds),
      autoAcceptDelayMax: AUTO_ACCEPT_DELAY_MAX,
      hideAugmentWinRates: cfg.hideAugmentWinRates === true,
      mayhem: cfg.mayhem !== false,
      onlineTables: cfg.onlineTables !== false,
      acceptLine: this.acceptHealthLine(),
    };
  }

  /**
   * Write the panel's switches. Every field is validated here rather than trusted from the page:
   * a wrong type is dropped, the delay is clamped to the same 0–10 the config file allows, and an
   * empty patch writes nothing. Returns the state after the write so the page cannot drift.
   */
  private applyConfig(patch: unknown): Record<string, unknown> {
    const input = (patch ?? {}) as Record<string, unknown>;
    const next: Partial<CoachConfigSection> = {};
    if (typeof input.autoAccept === 'boolean') next.autoAccept = input.autoAccept;
    if (typeof input.hideAugmentWinRates === 'boolean') next.hideAugmentWinRates = input.hideAugmentWinRates;
    if (typeof input.mayhem === 'boolean') next.mayhem = input.mayhem;
    if (typeof input.onlineTables === 'boolean') next.onlineTables = input.onlineTables;
    if (typeof input.autoAcceptDelaySeconds === 'number' && Number.isFinite(input.autoAcceptDelaySeconds)) {
      next.autoAcceptDelaySeconds = clampAcceptDelay(input.autoAcceptDelaySeconds);
    }
    if (Object.keys(next).length > 0) {
      this.ctx.persist(next);
      // Turning the switch off has to cancel a timer that is already waiting, not wait for the next poll.
      void this.syncAutoAccept();
    }
    return this.configSnapshot();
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
      },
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
    await this.tick();
    const seconds = Math.min(POLL_SECONDS_MAX, Math.max(POLL_SECONDS_MIN, Number(this.ctx.cfg.pollSeconds) || 2));
    this.timer = setInterval(() => void this.tick(), seconds * 1000);
    // The three cards are only on screen for a few seconds, so the log is tailed faster than the gameflow.
    this.mayhemTimer = setInterval(() => void this.pollMayhem(), MAYHEM_POLL_MS);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.mayhemTimer) clearInterval(this.mayhemTimer);
    if (this.acceptTimer !== null) clearTimeout(this.acceptTimer);
    this.timer = null;
    this.mayhemTimer = null;
    this.acceptTimer = null;
    this.acceptState = 'idle';
    this.mayhem = null;
    this.offered = null;
    this.voice = null;
    this.moments = [];
    this.spokenGameId = null;
    this.tftWatcher.reset();
    this.gameState = null;
    this.lastInGame = null;
    this.endOfGameOpen = false;
    this.champSelectSince = 0;
    this.host = null;
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      // Before the credentials: a match process with no client answering is worth reporting.
      await this.refreshPresence();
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
          this.fail(err instanceof Error ? err.message : String(err));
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
      await this.syncAutoAccept();
      await this.announcePhase(wasIn);
      await this.syncGameState();
      await this.syncTft();
      await this.syncChampSelect();
      await this.announceAdvice();
      await this.syncMayhem();
    } finally {
      this.ticking = false;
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

    if (next.kind === 'in-game' && facts) {
      this.lastInGame = {
        gameId: facts.gameId,
        queueKind: facts.queueKind,
        queueId: facts.queueId,
        patch: facts.patch,
      };
      this.endOfGameOpen = false;
      this.endOfGameNote = '对局还在打，结算接口此刻不答';
      // 每一次「从局外进来」都算新的一局：`Reconnect` 判出来仍是局内，所以重连不会走到这儿，
      // 也就不会重建闸门、不会重播。客户端不给 `gameId` 时也照样按进场分界，否则第二局的
      // 「进了」会被上一局的已播集挡掉。
      if (previous?.kind !== 'in-game') await this.startVoice(facts);
    }

    if (next.kind === 'settling' && !this.endOfGameOpen) {
      const state = await this.tryGet(END_OF_GAME_PATH);
      this.endOfGameOpen = state !== null;
      this.endOfGameNote = this.endOfGameOpen
        ? '结算接口已应答，确认这一局打完了'
        : '客户端已进入结算阶段，结算接口还没应答';
    }

    if (next.kind === 'idle') {
      this.endOfGameOpen = false;
      this.endOfGameNote = '不在结算里';
    }

    if (justEnded(previous, next)) await this.announceGameOver(previous, next);
  }

  // ── 说话层：一次「可以开口」的事实，一个闸门，三处出口 ──────────────────────

  /**
   * 进对局：这一局的闸门与已播集在这里重置，然后说第一句（`milestone`，一局一次）。
   *
   * 线由 `modeLineOf` 定，不由工具选项定——「人正在玩什么」才是节拍与句长的依据。
   * `none` 档也说话：一句「这个模式我没有数据」比整局沉默更像在场。
   */
  private async startVoice(facts: SessionSnapshot): Promise<void> {
    const line = modeLineOf(facts.queueKind);
    this.voice = new VoiceGate(line);
    this.moments = [];
    this.spokenGameId = facts.gameId;

    const queue = spokenQueue(queueLabel(facts.queueId, facts.queueName, this.queueInfo(facts)), kindLabel(facts.queueKind));
    await this.speak({
      id: momentId({ at: '00:00', kind: 'milestone', subject: `enter:${facts.gameId ?? 'noid'}` }),
      line,
      kind: 'milestone',
      weight: 1,
      side: 'none',
      text: enteredText(line, queue),
      facts: { milestone: 'enter', gameId: facts.gameId, queueKind: facts.queueKind, queueId: facts.queueId },
      at: '00:00',
    });
  }

  /**
   * 说出一个 Moment。闸门在这里、也只在这里：`coach.moment` 事件与 `coach_live` 的回看
   * 读的是同一份 `this.moments`，所以「同一条事实在三处措辞一致」是结构保证，不是约定。
   *
   * 被闸门挡下的一律不记账、不入事件流——那是设计的一部分，不是失败（§2.1「沉默是设计的一部分」）。
   */
  private async speak(moment: Moment): Promise<void> {
    const gate = this.voice;
    const host = this.host;
    if (!gate || !host) return;
    if (!gate.admit(moment, Date.now()).ok) return;
    this.moments.push(moment);
    // 一局上限远小于这个数；留一块是为了「回看」能在结算阶段仍说出最近几条。
    if (this.moments.length > 40) this.moments.splice(0, this.moments.length - 40);
    try {
      await host.pushEvent({
        type: MOMENT_EVENT,
        source: this.id,
        senderKey: MOMENT_EVENT,
        ts: new Date().toISOString(),
        text: moment.text,
        meta: {
          momentId: moment.id,
          line: moment.line,
          kind: moment.kind,
          weight: moment.weight,
          side: moment.side,
          at: moment.at,
          ask: moment.ask ?? '',
          facts: moment.facts,
        },
      });
    } catch {
      // 宿主关掉了就丢掉这条；闸门已经记账，重连时不会为了补这一条而重播整局。
    }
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
      this.tftPresence = null;
      this.tftFacts = null;
      this.tftState = judgeTftState({ presence: null, clientUp: false, lolInGame: false });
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
    const text = `对局结束：${name}（${idText}），现在在「${next.label}」。${this.endOfGameNote}。`;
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
          endOfGame: this.endOfGameOpen,
          patch: facts?.patch ?? last?.patch ?? this.patch,
        },
      });
    } catch {
      // A closed host drops the event; coach_state still answers with the same judgement.
    }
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
      this.champSelect = null;
      this.champSelectNote = '不在选人阶段';
      this.champSelectSince = 0;
      return;
    }
    if (this.champSelectSince === 0) this.champSelectSince = Date.now();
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
      return;
    }
    // 取数分两次到：系统候选（subset）先来，挑完之后「可用」（benchChampions）才出现。
    // 两个阶段各推一条，键里带阶段名，所以先到的不会把后到的吞掉。
    const stages = adviceStages(facts, this.champSelect);
    const waited = this.champSelectSince > 0 && Date.now() - this.champSelectSince >= ADVICE_WAIT_MS;
    const keyOf = (stage: string): string => `${adviceKey(facts)}:${stage}`;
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
  }

  private async adviceInput(champion?: string): Promise<AdviceInput> {
    const facts = this.snapshot;
    if (!facts) throw new Error('还没读到客户端状态');
    if (this.champSelect) await this.ensureChampions();
    const heroName = this.mayhem?.snapshot().me?.heroName ?? '';
    const fromSelect = this.champSelect?.myChampion?.championId ?? null;
    return {
      facts,
      catalog: await this.loadCatalog(),
      aramhex: await this.loadAramhex(),
      championId: fromSelect ?? this.championIdOf(heroName),
      champion,
      champSelect: this.champSelect,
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
    if (!facts) {
      return this.error
        ? `读不到客户端的状态，所以给不了云顶阵容：${this.error}`
        : '还没读到客户端的状态：客户端可能没开。';
    }
    const kind = facts.queueKind;
    if (kind !== 'tft-ranked' && kind !== 'tft-normal' && kind !== 'tft-other') {
      return `现在不是云顶队列（${kindLabel(kind)}）：coach_tft_comps 只在云顶给阵容。`;
    }
    if (!this.metatft) {
      return '外部资料被关掉了（worlds.coach.onlineTables = false），没有阵容榜可给。';
    }
    const days = Math.min(30, Math.max(1, Math.round(Number(args.days) || 3)));
    const asked = typeof args.rank === 'string' ? args.rank.trim().toUpperCase() : '';
    const fromClient = await this.tftTier();
    const ranks = asked ? ranksFrom(asked) : fromClient ? ranksFrom(fromClient) : ALL_RANKS;
    const queueId = facts.queueId === TFT_QUEUE.normal ? TFT_QUEUE.normal : TFT_QUEUE.ranked;
    const catalog = await this.metatft.load({ queueId, days, ranks });
    const book = await this.tftBook(catalog.setNumber);
    const lines = tftCompLines({ catalog, book, queueKind: kind, days, ranks });
    // 恭喜发财 / 双人作战这类没有独立榜单，只能用排位榜当参考——但必须说破，不能让人以为
    // 这就是他那个队列的数据。
    if (kind === 'tft-other') {
      const name = this.queueInfo(facts)?.name || (facts.queueId !== null ? `队列 ${facts.queueId}` : '这一条队列');
      lines.unshift(`当前是「${name}」：这条队列没有独立榜单，下面用排位榜作参考。`);
    }
    if (!asked && !fromClient) lines.push('段位：客户端没给云顶段位，按全部段位统计。');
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
    if (this.offered && this.offered.key === key && now - this.offered.at < AUGMENT_REPEAT_MS) return;
    this.offered = { key, at: now };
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
    await this.speak({
      id: momentId({ eventId: null, at: momentAt, kind: 'choice', subject: `augment:${key}` }),
      line: this.voice?.line ?? 'aram',
      kind: 'choice',
      weight: 3,
      side: 'none',
      text: choiceText(this.candidateViews(names, catalog, aramhex, championId), {
        hideWinRates: this.ctx.cfg.hideAugmentWinRates === true,
      }),
      facts: { milestone: 'augment-choice', candidates: names, offeredAt: at, hero: heroName, championId },
      at: momentAt,
    });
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
    if (this.snapshot?.queueKind.startsWith('tft-')) {
      const lines = [
        '云顶对局不给峡谷口径的局内数据（十人 KDA / 装备价值在云顶没有意义）。',
        '阵容与强度用 coach_tft_comps，牌库里还剩几张用 coach_tft_pool。',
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
   * 说话层的第二处出口：错过推送的人回看。措辞与 `coach.moment` 的正文是同一份
   * （同一个 `moments` 数组、同一个 `lookBackLine`），所以两处不会各说一套。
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
    return lines;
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
    lines.push(`三选一：${this.mayhem ? this.mayhemNote : `没在听（${this.mayhemNote}）`}`);
    lines.push(this.acceptHealthLine());
    lines.push(
      `强化胜率：${this.ctx.cfg.hideAugmentWinRates === true ? '合规模式，已隐藏（胜率与名次都不显示）' : '显示（仅本地自用；对外发布前把 worlds.coach.hideAugmentWinRates 设为 true）'}`,
    );
    lines.push(
      `云顶：${this.metatft ? this.metatft.status : '阵容榜关着'}；${this.tftStatic ? this.tftStatic.status : '资料表关着'}`,
    );
    lines.push(`外部资料：${this.ctx.cfg.onlineTables === false ? '关着（worlds.coach.onlineTables = false）' : 'gtimg 强化表 + 101 胜率榜 + aramhex 英雄榜'}`);
    const state = this.gameState ?? judgeGameState(this.snapshot?.phase ?? 'None');
    lines.push(`对局状态：${state.label}；结算接口：${this.endOfGameOpen ? '已应答' : '没应答'}（${this.endOfGameNote}）`);
    lines.push(`局内数据：${this.liveNote}`);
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
}
