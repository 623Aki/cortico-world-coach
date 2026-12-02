/**
 * 云顶独立版（国服 `TFTTencentClient.exe`）自己的状态来源：它的 UE 日志。
 *
 * 为什么不读 LCU：实测（2026-11-26）独立版的排队、确认、对局**都不写** LoL 的 `/lol-gameflow`
 * ——phase 恒 `None`、session / lobby / matchmaking / `/lol-tft/*` 全 404；`/lol-chat/v1/me` 的
 * `gameStatus` 进局内后也仍是 `outOfGame`。LCU 只有登录态是共用的。
 *
 * 但 TFT 自己把整条流程写进了 `%LOCALAPPDATA%\TFT\Saved\Logs\TFT.log`，实测每拍都在追加：
 *
 *   TFTLobbySubsystem: Setting ActiveQueueId=[6080]; current=[0]
 *   TFTLobbySubsystem: Selecting GameMode[自然之力 恭喜发财 (BETA)] with QueueId[6080]
 *   TFTLobbySubsystem: Exiting LobbyState[ETFTLobbyState::Matchmaking]
 *   TFTLobbySubsystem: Entering LobbyState[ETFTLobbyState::InGame]
 *   TFTLobbySubsystem: Match found, showing AFK Check Modal
 *   TFTLobbySubsystem: Accepted match
 *   TFTPerformanceSubsystem: ... Phase[ETFTPhaseType::CombatDeparture]
 *   TFTAugmentPlayerSubsystem: Augment choice lifecycle Event[...] ChoiceCount[3] ...
 *
 * 这一层只做「读日志 → 事实」，不做任何判断口径之外的事：没有的行就是没读到，绝不补。
 * 日志是追加写的，所以每次只读末尾一块，往前扫到能确定当前状态为止。
 */
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { queueKindOf, type QueueKind } from './modes.ts';
import type { TftState } from './tftclient.ts';

/** 国服独立版的日志目录。`LOCALAPPDATA` 缺了（非 Windows）就没有这个来源。 */
export function defaultTftLogPath(): string {
  const base = process.env.LOCALAPPDATA ?? '';
  return base ? join(base, 'TFT', 'Saved', 'Logs', 'TFT.log') : '';
}

/** 每次读末尾这么多字节。文件小的时候整份读——队列号那行可能写在几十分钟前。 */
const TAIL_BYTES = 2 * 1024 * 1024;

/** 小于这个体积就整份读。实测一个会话的日志 2 MB 上下（超过就轮转成 TFT-backup-*.log）。 */
const WHOLE_FILE_MAX = 8 * 1024 * 1024;

/**
 * 日志多久没动就算「TFT 没在写」。大厅里它也在写（光标/贴图），所以这个窗口可以很短。
 * 导出给说话层用：一份两分钟没动的日志里那行 `AFK Check` 是上个世纪的，不该拿去提醒人。
 */
export const TFT_LOG_STALE_MS = 120_000;

export type TftLobbyState = 'frontend' | 'solomode' | 'matchmaking' | 'ingame' | 'endofgame' | 'unknown';

export interface TftLogFacts {
  /** 最后一行的时间（ISO）。日志是 UTC 写的，这里按 UTC 解析。 */
  at: string | null;
  lobbyState: TftLobbyState;
  /** 局内阶段：planning / combat / draft。日志只在切阶段时打，空串表示还没读到。 */
  phase: '' | 'planning' | 'combat' | 'draft';
  /** 这一局（或这一轮排队）的队列号。`Setting ActiveQueueId` 与 `Selecting GameMode` 都会给。 */
  queueId: number | null;
  /** 客户端自己写的模式名，例如「自然之力 恭喜发财 (BETA)」。有就不用再查队列表。 */
  queueName: string;
  /** 确认框在等（`Match found, showing AFK Check Modal` 之后还没 `Accepted match`）。 */
  afkCheck: boolean;
  /**
   * 确认框弹出那一行的时间（ISO）。**不是**日志最后一行的时间：最后一行每几秒就变，
   * 拿它当去重键会让同一个确认框每次都被当成新的一次。
   */
  afkAt: string | null;
  /** 强化符文候选数量。`ChoiceCount[3]` 就是三选一；0 表示这一轮没给。 */
  choiceCount: number | null;
  /**
   * 最后一次强化窗口那一行的时间。`ChoiceCount` 是一个**状态**不是事件：同一个窗口里客户端会连写
   * 几行（`Event[BeginGame]` / 选择确认……），所以窗口的同一性只能靠这一行自己的时间戳认。
   */
  choiceAt: string | null;
  /** 那一行的生命周期事件名（`Event[BeginGame]` → `BeginGame`）；日志没给就是空串。 */
  choiceEvent: string;
  /** 日志的 mtime：判断这份日志是不是还在写。 */
  ageMs: number;
  /** 扫描时看到的时间跨度，排查用。 */
  firstAt: string | null;
}

const LOBBY_STATES: Record<string, TftLobbyState> = {
  Frontend: 'frontend',
  SoloMode: 'solomode',
  Matchmaking: 'matchmaking',
  InGame: 'ingame',
  // 实测（2026-11-30 16:10）一局打完会依次进这两个状态，之前没登记 → 落到 `unknown`，
  // 状态页于是印成「大厅（日志里还没出现状态切换）」，与屏幕上正显示的结算页矛盾。
  EndOfGameInterstitial: 'endofgame',
  EndOfGameSummary: 'endofgame',
};

const PHASES: Record<string, TftLogFacts['phase']> = {
  PlanningDeparture: 'planning',
  CombatDeparture: 'combat',
  DraftDeparture: 'draft',
};

/** `[2026.11.26-14.08.24:118]` → ISO（日志时间是 UTC，本机是 UTC+8，别当本地时间读）。 */
export function parseTftLogStamp(line: string): string | null {
  const m = /^\[(\d{4})\.(\d{2})\.(\d{2})-(\d{2})\.(\d{2})\.(\d{2}):(\d{3})\]/.exec(line);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, ms] = m;
  const t = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), Number(ms));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

interface Accum {
  lobbyState: TftLobbyState;
  phase: TftLogFacts['phase'];
  queueId: number | null;
  queueName: string;
  afkCheck: boolean;
  afkAt: string | null;
  choiceCount: number | null;
  choiceAt: string | null;
  choiceEvent: string;
  at: string | null;
  firstAt: string | null;
}

function emptyAccum(): Accum {
  return {
    lobbyState: 'unknown',
    phase: '',
    queueId: null,
    queueName: '',
    afkCheck: false,
    afkAt: null,
    choiceCount: null,
    choiceAt: null,
    choiceEvent: '',
    at: null,
    firstAt: null,
  };
}

/**
 * 一行 → 累积状态。纯函数：同一批行按顺序喂进来，最后一次结果就是「现在」。
 *
 * 只认这几类行，其余的（贴图、shader、遥测 429）一律忽略——它们每秒几十条，认了也没意义。
 */
function feed(acc: Accum, line: string): void {
  const at = parseTftLogStamp(line);
  if (at) {
    acc.at = at;
    if (!acc.firstAt) acc.firstAt = at;
  }

  const entering = /Entering LobbyState\[ETFTLobbyState::(\w+)\]/.exec(line);
  if (entering) {
    acc.lobbyState = LOBBY_STATES[entering[1]] ?? 'unknown';
    // 进对局就把确认框的等待状态清掉：那一轮已经过去了。
    if (acc.lobbyState === 'ingame') acc.afkCheck = false;
    // 离开局内 = 这一局的阶段与强化窗口都不再成立。留着它们会让「局内阶段」在结算页上
    // 继续显示 `combat`，也会让 `choiceCount` 一直是上一局的值。
    else {
      acc.phase = '';
      acc.choiceCount = null;
      acc.choiceAt = null;
      acc.choiceEvent = '';
    }
    return;
  }
  const exiting = /Exiting LobbyState\[ETFTLobbyState::(\w+)\]/.exec(line);
  if (exiting) {
    const leaving = LOBBY_STATES[exiting[1]] ?? 'unknown';
    // 两种情况：
    //   - 当前状态就是「正在离开」的那个 → 先清成未知，紧跟的 `Entering[Y]` 会填上。旧写法在这里
    //     不动，于是「局内 → 结算」只读到 Exiting[InGame] 时仍停在 `ingame`，一局的结束判不出来。
    //   - 还没读到过任何 Entering（日志从中间开始读）→ 用退出的那个状态兜底。
    if (acc.lobbyState === leaving) acc.lobbyState = 'unknown';
    else if (acc.lobbyState === 'unknown') acc.lobbyState = leaving;
    return;
  }

  const mode = /Selecting GameMode\[([^\]]+)\] with QueueId\[(\d+)\]/.exec(line);
  if (mode) {
    acc.queueName = mode[1];
    acc.queueId = Number(mode[2]);
    return;
  }
  const queue = /Setting ActiveQueueId=\[(\d+)\]/.exec(line);
  if (queue) {
    acc.queueId = Number(queue[1]);
    return;
  }
  const loading = /Loading lobby;.*?ActiveQueueId=\[(\d+)\]/.exec(line);
  if (loading) {
    acc.queueId = Number(loading[1]);
    return;
  }

  if (/Match found, showing AFK Check Modal/.test(line)) {
    acc.afkCheck = true;
    acc.afkAt = at;
    return;
  }
  if (/Accepted match|Match accepted successfully/.test(line)) {
    acc.afkCheck = false;
    return;
  }

  const phase = /Phase\[ETFTPhaseType::(\w+)\]/.exec(line);
  if (phase) {
    acc.phase = PHASES[phase[1]] ?? acc.phase;
    return;
  }

  const choices = /Augment choice lifecycle.*?ChoiceCount\[(\d+)\]/.exec(line);
  if (choices) {
    acc.choiceCount = Number(choices[1]);
    acc.choiceAt = at;
    const event = /Augment choice lifecycle.*?Event\[([^\]]*)\]/.exec(line);
    acc.choiceEvent = event ? event[1] : '';
  }
}

/** 整段文本 → 事实。导出成纯函数，测试不用碰文件。 */
export function reduceTftLog(text: string, mtimeMs = Date.now(), now = Date.now()): TftLogFacts {
  const acc = emptyAccum();
  for (const line of text.split(/\r?\n/)) {
    if (line) feed(acc, line);
  }
  return { ...acc, ageMs: Math.max(0, now - mtimeMs) };
}

/** 读日志末尾一块。文件不存在/没权限时返回 null——这是「没有来源」，不是「不在对局」。 */
export function readTftLogTail(path = defaultTftLogPath(), bytes = TAIL_BYTES): { text: string; mtimeMs: number } | null {
  if (!path) return null;
  try {
    const stat = statSync(path);
    const size = stat.size;
    if (!size) return null;
    // 小文件整份读：`Setting ActiveQueueId` 这种「一轮只写一次」的行可能在任何位置，
    // 只读末尾会把它漏掉，于是局内反而说「队列没给」。
    const start = size <= WHOLE_FILE_MAX ? 0 : Math.max(0, size - bytes);
    const length = size - start;
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.allocUnsafe(length);
      // 用返回值，不用 `length`：`stat` 与 `readSync` 之间文件被截短时，尾部会是堆上的残留字节。
      const read = readSync(fd, buf, 0, length, start);
      if (read <= 0) return null;
      // 从文件中间开始读时，第一行多半是半截，丢掉——半截行可能把状态读错。
      // 整块都没有换行时也是半截（正在写）：丢掉，而不是把 `-1 + 1` 当成 0 留下来。
      const text = buf.toString('utf8', 0, read);
      const nl = text.indexOf('\n');
      const body = start > 0 ? (nl >= 0 ? text.slice(nl + 1) : '') : text;
      return { text: body, mtimeMs: stat.mtimeMs };
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** 读一次日志 → 事实。日志不在或读不到时返回 null。 */
export function readTftFacts(path = defaultTftLogPath()): TftLogFacts | null {
  const tail = readTftLogTail(path);
  if (!tail) return null;
  return reduceTftLog(tail.text, tail.mtimeMs);
}

/**
 * 增量读（`TF1`）。
 *
 * 为什么不能每 2 秒整读：一份会话日志 2 MB 上下，2 秒一次就是每分钟 60 MB 的无谓 IO；更要紧的是
 * 整读会把「只关心最后一行的状态」变成「每次都重新扫全文件」。这里记一个 offset，此后只读新增的
 * 那一截，把新行喂进累积状态——事实是连续的，不是每次从零算的。
 *
 * 三条边界：
 *   - 第一次读不知道历史长度，仍然按「小文件整读 / 大文件读末块」建立基线（队列号那种一轮只写一次
 *     的行可能在任何位置，漏了它局内反而说「队列没给」）；
 *   - 文件变小（轮转 / 截断 / 客户端重启）→ 丢掉累积状态，重新建立基线；
 *   - 最后一行没有换行时（正在写）→ 不消费，留到下一拍，绝不把半截行喂进状态机。
 */
export class TftLogWatcher {
  private acc: Accum = emptyAccum();
  private offset: number | null = null;

  constructor(private readonly path: string = defaultTftLogPath()) {}

  /** 下一次读会从零重建（换账号、换日志路径时调用）。 */
  reset(): void {
    this.acc = emptyAccum();
    this.offset = null;
  }

  /** 读新增的字节 → 当前事实。日志不在 / 读不到时返回 null，并把累积状态清掉。 */
  poll(now = Date.now()): TftLogFacts | null {
    if (!this.path) return null;
    let stat;
    try {
      stat = statSync(this.path);
    } catch {
      // 「没有来源」不是「不在对局」：清掉累积状态，免得旧局的事实被当成现在。
      this.reset();
      return null;
    }
    const size = stat.size;
    if (size === 0) {
      this.reset();
      return null;
    }
    if (this.offset !== null && size < this.offset) this.reset();

    const start = this.offset ?? (size <= WHOLE_FILE_MAX ? 0 : Math.max(0, size - TAIL_BYTES));
    let consumed = start;
    if (size > start) {
      const length = size - start;
      const buf = Buffer.allocUnsafe(length);
      const fd = openSync(this.path, 'r');
      let read = 0;
      try {
        // 只认实际读到的字节：`stat` 之后文件被截短时，`length` 的尾部是未初始化内存。
        read = readSync(fd, buf, 0, length, start);
      } finally {
        closeSync(fd);
      }
      const chunk = buf.subarray(0, Math.max(0, read));
      const end = chunk.lastIndexOf(0x0a); // '\n'
      if (end >= 0) {
        // 从文件中间开始时，第一行是半截，丢掉；半截行可能把状态读错。
        const begin = start > 0 && this.offset === null ? chunk.indexOf(0x0a) + 1 : 0;
        if (begin <= end) {
          for (const line of chunk.toString('utf8', begin, end).split(/\r?\n/)) {
            if (line) feed(this.acc, line);
          }
        }
        consumed = start + end + 1;
      }
    }
    this.offset = consumed;
    return { ...this.acc, ageMs: Math.max(0, now - stat.mtimeMs) };
  }
}

/** 云顶队列号 → 归类。6000/7000 段这类新号还没进 `QUEUE_KINDS`，但在云顶里一律算云顶。 */
export function tftQueueKind(queueId: number | null): QueueKind | null {
  if (queueId === null) return null;
  const known = queueKindOf(queueId, null);
  if (known.startsWith('tft-')) return known;
  return 'tft-other';
}

/**
 * 日志事实 → 三态。日志比 presence 可信，所以只要日志还在写就以它为准。
 *
 * `lolInGame` 优先级最高：同一账号不会同时打两局，LoL 在局内时这份日志里的 `InGame`
 * 只可能是残留（独立版退出时不一定写一句「Exiting」）。
 */
export function judgeTftFromLog(
  facts: TftLogFacts,
  input: { clientUp: boolean; lolInGame: boolean },
): TftState {
  if (!input.clientUp) return { kind: 'absent', label: '没在跑', why: 'TFT 客户端没运行', queueKind: null, queueId: null, queueName: '', phase: '' };
  const stale = facts.ageMs > TFT_LOG_STALE_MS;
  const why = stale
    ? `日志 ${Math.round(facts.ageMs / 1000)} 秒没动，状态可能过期`
    : `日志 LobbyState=${facts.lobbyState}`;

  if (input.lolInGame) {
    return { kind: 'lobby', label: '大厅', why: '英雄联盟在打一局，云顶没在打', queueKind: null, queueId: null, queueName: '', phase: '' };
  }

  const queueId = facts.queueId ?? null;
  const queueName = facts.queueName;
  const queueKind = facts.lobbyState === 'ingame' ? tftQueueKind(queueId) : null;

  if (facts.afkCheck && facts.lobbyState !== 'ingame') {
    return { kind: 'matchmaking', label: '待确认', why: '客户端弹了确认框，还在等接受', queueKind: null, queueId, queueName, phase: '' };
  }
  if (facts.lobbyState === 'ingame') {
    return { kind: 'ingame', label: '局内', why: `${why}，阶段 ${facts.phase || '未给'}`, queueKind, queueId, queueName, phase: facts.phase };
  }
  if (facts.lobbyState === 'endofgame') {
    return { kind: 'lobby', label: '结算', why: `${why}（局末结算页）`, queueKind: null, queueId, queueName, phase: '' };
  }
  if (facts.lobbyState === 'matchmaking') {
    return { kind: 'matchmaking', label: '排队中', why, queueKind: null, queueId, queueName, phase: '' };
  }
  if (facts.lobbyState === 'unknown') {
    return { kind: 'lobby', label: '大厅', why: `${why}（日志里还没出现状态切换）`, queueKind: null, queueId, queueName, phase: '' };
  }
  return { kind: 'lobby', label: '大厅', why, queueKind: null, queueId, queueName, phase: '' };
}
