/**
 * 云顶线（`TF3`–`TF5`、`TF8`，设计文档 §6.3 / §6.4）：从日志事实产出「可以开口」的 Moment。
 *
 * 这一条线是三条里**数据最瞎**的：看不到棋盘、商店、血量、金币、名次。所以它的分寸不是「少说」
 * 而是**不装懂**——只说四类确定事件（进局、确认框、选秀、强化窗口），其余时间闭嘴；进局第一句就
 * 承认看不到棋盘（`TF7`），把「问」做成语气的出口（`TF8`）。
 *
 * 三条写死的规则：
 *   1. 强化只报窗口，不报名字、不评强弱。日志里只有 `ChoiceCount[N]`，没有名字；有名字的是局末
 *      的 `TFTEoGStats`，到那时才谈（§6.5）。
 *   2. `planning` / `combat` 不播。一局 30 分钟要切几十次，逐次播就是把一局说成直播间；阶段只进
 *      状态（`coach_state`），不进事件流。
 *   3. 问句只在四个节点、一局最多三句，`quiet` 档一句不问。问的是**信息**（走哪套 / 几人口），
 *      不是选择（要不要换阵容）——后者是 `R2.4` 的红线。
 *
 * 这个模块不读时钟、不碰 I/O：`clock` 与 `now` 都由调用方给，测试可以直接排一条时间线。
 */
import type { TftLogFacts } from '../tftlog.ts';
import { TFT_LOG_STALE_MS } from '../tftlog.ts';
import type { TftPhase } from '../tftclient.ts';
import type { Moment } from './moment.ts';
import { enteredText } from './speak.ts';

/**
 * 一个强化窗口内客户端会连写几行生命周期日志（`Event[BeginGame]`、选择确认……），每一行的时间戳
 * 都不同。窗口之间至少隔一轮，所以 20 秒内只算一个窗口：宁可少报一次，也不在同一个窗口里念两遍。
 * `V15` 核对的是「窗口里到底写几行」，不是这个去抖要不要有。
 */
export const TFT_CHOICE_DEBOUNCE_MS = 20_000;

/**
 * 窗口那一行离日志末尾超过这么久，就不是「现在正在选」。世界刚启动、或从半局接进来时，
 * 日志里留着几分钟前的一次窗口——那时说「该选强化了」是纯粹的马后炮。
 */
export const TFT_CHOICE_FRESH_MS = 90_000;

/** 云顶没有局内计时器，`at` 用日志最后一行的墙钟换算；日志没读到时写 `--:--`，不写 `00:00` 冒充。 */
const NO_CLOCK = '--:--';

/** 上一拍的状态。只留判断「刚发生了什么」需要的四项。 */
export interface TftVoicePrev {
  kind: TftPhase | 'absent';
  afkCheck: boolean;
  phase: string;
  choiceAt: string | null;
}

export interface TftVoiceInput {
  /** 这一拍读到的日志事实；日志没读到是 null（这时什么都不说）。 */
  facts: TftLogFacts | null;
  /** 这一拍判出来的云顶状态（`judgeTftFromLog` / `judgeTftState` 的结论）。 */
  state: { kind: TftPhase; queueId: number | null; queueName: string; phase: string };
  /** 上一拍的状态；第一次见到这个客户端时是 null。 */
  previous: TftVoicePrev | null;
  /** 说出口的队列名（客户端的中文模式名优先）。 */
  queue: string;
  /** 日志最后一行换算成墙钟 `HH:MM`（调用方按 `ctx.timezone` 算）；没有日志时 null。 */
  clock: string | null;
  /** 这一局是否已经报过第一次选秀——一局只报第一次（`TF3`）。 */
  draftSaid: boolean;
  /** 上一次报强化窗口的时刻（epoch ms），用于窗口去抖。 */
  lastChoiceAt: number | null;
  /** 允许问信息。`voice.tft = quiet` 时为 false：安静档只留 `choice` 与赛果，不提问。 */
  allowAsk: boolean;
  now: number;
}

function clockAt(clock: string | null): string {
  return clock && clock.trim() ? clock.trim() : NO_CLOCK;
}

/**
 * 这一拍值得说的 Moment，按「先发生先说」返回；调用方再过闸门与排序。
 *
 * 没有任何一条时返回空数组——沉默是这一条线的常态，不是异常。
 */
export function tftMoments(input: TftVoiceInput): Moment[] {
  const { facts, state, previous, clock } = input;
  if (!facts) return [];
  const at = clockAt(clock);
  const moments: Moment[] = [];
  // 日志没在写的时候，「确认框在等」这类状态是上一次会话留下的，不是现在。
  const live = facts.ageMs < TFT_LOG_STALE_MS;

  // 1) 确认框：只在「刚弹出来」那一拍说一次。这是必说的一条——框只等十几秒，人可能正看着别的窗口。
  if (live && facts.afkCheck && previous?.afkCheck !== true) {
    moments.push({
      // 去重键用**那一行**的时间：同一个框在后续每一拍都还在等，不能因为 `at` 变了就再说一遍。
      id: `tft:afk:${facts.afkAt ?? 'nodate'}`,
      line: 'tft',
      kind: 'milestone',
      weight: 1,
      side: 'none',
      // 带上模式名：只说「确认框在等」，对面的人看不出这是哪个程序的框（2026-11-30 实机：
      // Coo 当场回了一句「框？我这边看不见屏幕，它是哪个程序的框」）。模式名本来就在手上。
      text: input.queue ? `确认框在等（${input.queue}），这个框只能你点。` : '确认框在等，这个框只能你点。',
      facts: {
        // 里程碑的「类」也按这一次确认算：同一个会话里排两次队，是两个框，各说一次。
        milestone: `tft-afk:${facts.afkAt ?? 'nodate'}`,
        queueId: state.queueId,
        queueName: state.queueName,
        afkAt: facts.afkAt,
      },
      at,
    });
  }

  if (state.kind !== 'ingame') return moments;
  // 日志两分钟没动：`InGame` 与阶段都可能是上一次会话的残留（独立版退出时不一定写一句 Exiting），
  // 这时说「进了」就是冲着一段旧状态说话。
  if (!live) return moments;

  // 2) 进局：一局一次，第一句就承认看不到棋盘（`TF7`），并给一个能接话的口子（`TF8`）。
  if (previous?.kind !== 'ingame') {
    const moment: Moment = {
      id: 'tft:enter',
      line: 'tft',
      kind: 'milestone',
      weight: 2,
      side: 'none',
      text: enteredText('tft', input.queue),
      facts: {
        milestone: 'tft-enter',
        queueId: state.queueId,
        queueName: state.queueName,
        /** 这一条线的诚实声明：看不到棋盘，是从这里开始的（页面与 coach_health 也各有一份）。 */
        blindSpot: '棋盘、商店、血量、金币、名次',
      },
      at,
    };
    if (input.allowAsk) moment.ask = '这局打算走哪套？';
    moments.push(moment);
  }

  // 3) 第一次选秀：只报第一次。云顶的选秀一局很多轮，逐轮播就是噪音。
  if (facts.phase === 'draft' && previous?.phase !== 'draft' && !input.draftSaid) {
    const moment: Moment = {
      id: 'tft:draft',
      line: 'tft',
      kind: 'milestone',
      weight: 1,
      side: 'none',
      text: '选秀开始了。',
      facts: { milestone: 'tft-draft', queueId: state.queueId, phase: 'draft' },
      at,
    };
    if (input.allowAsk) moment.ask = '现在几人口？';
    moments.push(moment);
  }

  // 4) 强化窗口：只说「该选了」。没有名字就没有强弱判断——那是编的（§6.5）。
  const choiceCount = facts.choiceCount;
  const newWindow = facts.choiceAt !== null && facts.choiceAt !== previous?.choiceAt;
  const quiet =
    input.lastChoiceAt !== null && input.now - input.lastChoiceAt < TFT_CHOICE_DEBOUNCE_MS;
  // 窗口那一行离日志末尾太远 = 这一轮早就选完了（世界刚启动、或从半局接进来）。
  const windowAgeMs =
    facts.choiceAt && facts.at ? Date.parse(facts.at) - Date.parse(facts.choiceAt) : Number.NaN;
  const fresh = !Number.isFinite(windowAgeMs) || windowAgeMs <= TFT_CHOICE_FRESH_MS;
  if (live && fresh && newWindow && choiceCount !== null && choiceCount > 0 && !quiet) {
    moments.push({
      id: `tft:choice:${facts.choiceAt}`,
      line: 'tft',
      kind: 'choice',
      weight: 3,
      side: 'none',
      text: '该选强化了。',
      facts: {
        choiceCount,
        choiceEvent: facts.choiceEvent,
        /** 窗口开始的那一刻（日志时间），给回看与排查用。 */
        windowAt: facts.choiceAt,
        /** 只报窗口：名字与档位在局末的 `TFTEoGStats` 里才有（§6.5）。 */
        namesAvailable: false,
      },
      at,
    });
  }

  return moments;
}
