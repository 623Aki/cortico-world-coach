/**
 * Turns what the client reports into the facts Coo needs: which stage the client is in, which mode and
 * queue it is about to play or is playing, and which game version it is on.
 *
 * A value that is not in the tables is reported as unrecognized rather than echoed, so a client change
 * shows up as "未识别" instead of as text of unknown meaning.
 */
import type { QueueInfo } from './queues.ts';
import { clock } from './format.ts';

const PHASES: Record<string, string> = {
  None: '空闲',
  Lobby: '大厅',
  Matchmaking: '匹配中',
  ReadyCheck: '确认对局',
  ChampSelect: '选择英雄',
  GameStart: '载入中',
  InProgress: '对局中',
  Reconnect: '重连中',
  WaitingForStats: '统计中',
  PreEndOfGame: '结算前',
  EndOfGame: '结算',
  TerminatedInError: '异常结束',
};

const MODES: Record<string, string> = {
  CLASSIC: '召唤师峡谷',
  ARAM: '极地大乱斗',
  KIWI: '海克斯大乱斗',
  TFT: '云顶之弈',
  CHERRY: '斗魂竞技场',
  PRACTICETOOL: '训练模式',
};

export const PHASE_LABELS = PHASES;
export const MODE_LABELS = MODES;

/**
 * 选人会话与局内数据都用这套位置名。两处各写一份会漂移（`MIDDLE` 一边叫「中单」一边叫「中路」），
 * 所以留在归一化层。
 */
const POSITION_LABELS: Record<string, string> = {
  TOP: '上单',
  JUNGLE: '打野',
  MIDDLE: '中单',
  BOTTOM: '下路',
  UTILITY: '辅助',
};

export function positionLabel(position: string): string {
  return POSITION_LABELS[position] ?? (position ? position : '位置没给');
}

export function phaseLabel(phase: string | null | undefined): string {
  if (!phase) return '未识别';
  return PHASES[phase] ?? '未识别';
}

export function modeLabel(gameMode: string | null | undefined): string {
  if (!gameMode) return '未识别';
  return MODES[gameMode] ?? '未识别';
}

/**
 * 云顶对局现在不给 `gameData.gameMode`（实测国服 16.23.8406595，队列 1210：gameData 里只有
 * gameId / gameName / queue / 双方玩家，没有 gameMode 也没有 map）。队列目录里同一条自己写着
 * `gameMode: TFT`，所以这不是猜，是换个字段读同一件事；目录没给类型时再从 type 里认一次。
 */
export function impliedGameMode(info: QueueInfo | null): string {
  if (!info) return '';
  if (info.gameMode) return info.gameMode;
  return /TFT/i.test(info.type) ? 'TFT' : '';
}

/**
 * The bucket advice is routed by. Deliberately coarser than the queue list: two queues share a kind
 * whenever the same data source and the same advice apply to both.
 */
export type QueueKind =
  | 'ranked-solo'
  | 'ranked-flex'
  | 'normal'
  | 'aram'
  | 'mayhem'
  | 'tft-ranked'
  | 'tft-normal'
  | 'tft-other'
  | 'arena'
  | 'other';

export const QUEUE_KIND_LABELS: Record<QueueKind, string> = {
  'ranked-solo': '单双排',
  'ranked-flex': '灵活组排',
  normal: '匹配',
  aram: '极地大乱斗',
  mayhem: '海克斯大乱斗',
  'tft-ranked': '云顶排位',
  'tft-normal': '云顶普通',
  'tft-other': '云顶其他',
  arena: '斗魂竞技场',
  other: '其他',
};

/**
 * 这一版的一级单位：人正在玩什么。`queueKind` 是「用哪套数据、给哪套建议」的技术分桶，
 * 模式线是「人坐在哪」的产品分桶——两者不是一回事，`aram` 与 `mayhem` 同属乱斗线但仍然分桶。
 */
export type ModeLine = 'rift' | 'aram' | 'tft' | 'none';

export const MODE_LINE_LABELS: Record<ModeLine, string> = {
  rift: '峡谷',
  aram: '乱斗',
  tft: '云顶',
  none: '未支持的模式',
};

/**
 * `none` 也要在场：不支持的队列不能沉默得像坏了。这句是参与感的最低保证，三条线之外固定说它。
 */
export const MODE_LINE_NONE_NOTE = '这个模式我没有数据，能给的是客户端阶段与这局的编号。';

/**
 * SH1：10 个 `QueueKind` → 3 条线 + `none`。纯收敛，粒度不动（`tft-other` 还要留着区分 1130/1160）。
 *
 * 收敛成一层的原因：播报的节拍、句子长度、静默窗口都按线给，按 `queueKind` 给会散成 10 份；
 * 而赛前建议仍然要 10 个桶的细节，所以这里只是**多一层**，不替换 `queueKind`。
 */
export function modeLineOf(kind: QueueKind): ModeLine {
  switch (kind) {
    case 'ranked-solo':
    case 'ranked-flex':
    case 'normal':
      return 'rift';
    case 'aram':
    case 'mayhem':
      return 'aram';
    case 'tft-ranked':
    case 'tft-normal':
    case 'tft-other':
      return 'tft';
    default:
      // arena / other / 未来新增的桶：宁可说「没有数据」，也不把它们塞进某条线里凑数。
      return 'none';
  }
}

/**
 * 子档：乱斗要分普通与海克斯（海克斯多一个三选一决策节拍），其余线没有子档。
 * 设计文档 §3.1 的那张表就是这两个函数的全部内容。
 */
export type ModeLineDetail = 'rift' | 'aram.classic' | 'aram.mayhem' | 'tft' | 'none';

export function modeLineDetail(kind: QueueKind): ModeLineDetail {
  if (kind === 'mayhem') return 'aram.mayhem';
  const line = modeLineOf(kind);
  // 剩下的乱斗就是普通乱斗；`rift` / `tft` / `none` 没有子档，原样返回。
  return line === 'aram' ? 'aram.classic' : line;
}

/** 模式线的中文名，播报与页面共用。 */
export function modeLineLabel(kind: QueueKind): string {
  return MODE_LINE_LABELS[modeLineOf(kind)];
}

/**
 * Queue ids as the client itself lists them in `/lol-game-data/assets/v1/queues.json` (mirrored at
 * CommunityDragon, checked 2026-11-25). Ids are stable across languages and patches; queue *names* are
 * not, which is why nothing here matches on names.
 */
const QUEUE_KINDS: Record<number, QueueKind> = {
  0: 'other', // Custom: the client uses id 0 for lobbies it does not name
  400: 'normal', // Normal (draft)
  420: 'ranked-solo', // Ranked Solo/Duo
  440: 'ranked-flex', // Ranked Flex
  450: 'aram', // ARAM
  2400: 'mayhem', // ARAM: Mayhem
  2401: 'mayhem', // ARAM: Mayhem, internal variants
  2403: 'mayhem',
  2405: 'mayhem',
  2410: 'mayhem', // ARAM: Mayhem Tournament
  2450: 'mayhem', // ARAM: Mayhem Classic-ish
  1090: 'tft-normal', // Teamfight Tactics (Normal)
  1100: 'tft-ranked', // Teamfight Tactics (Ranked)
  1110: 'tft-other', // Teamfight Tactics (Tutorial)
  1130: 'tft-other', // Teamfight Tactics (Hyper Roll)
  1160: 'tft-other', // Teamfight Tactics (Double Up)
  1210: 'tft-other', // Teamfight Tactics (Choncc's Treasure / 英雄联盟传奇 恭喜发财)
  1700: 'arena', // Arena
  1701: 'arena', // 1v0 (Arena)
  1704: 'arena',
  1710: 'arena',
  1720: 'arena',
  1731: 'arena',
  1732: 'arena',
  1740: 'arena', // Bravery Arena
  1750: 'arena', // Arena 3x6
};

/** Queue types from `/lol-game-queues/v1/queues`, for queues that are not in the id table yet. */
const TYPE_KINDS: Array<[RegExp, QueueKind]> = [
  [/^RANKED_TFT_TURBO|^RANKED_TFT_DOUBLE_UP/, 'tft-other'],
  [/^RANKED_TFT/, 'tft-ranked'],
  [/^TFT/, 'tft-normal'],
  [/^RANKED_SOLO_5x5$/, 'ranked-solo'],
  [/^RANKED_FLEX_SR$/, 'ranked-flex'],
  [/^ARAM_UNRANKED_5x5$/, 'aram'],
  [/^ARENA|^CHERRY$/, 'arena'],
  [/^NORMAL$/, 'normal'],
];

/**
 * Which kind of game this is. The id table answers first because it can tell queues apart that share a
 * type (draft and blind pick are both `NORMAL`); the catalogue then answers by type, then by mode group,
 * so a queue added by a future patch still lands in a sensible bucket instead of "other".
 */
export function queueKindOf(queueId: number | null | undefined, info: QueueInfo | null): QueueKind {
  if (typeof queueId === 'number') {
    const known = QUEUE_KINDS[queueId];
    if (known) return known;
  }
  if (info) {
    // Mayhem shares the ARAM queue type, so its name is read before the type decides for it.
    if (info.group === 'kARAM' && /mayhem/i.test(info.name)) return 'mayhem';
    for (const [pattern, kind] of TYPE_KINDS) {
      if (info.type && pattern.test(info.type)) return kind;
    }
    if (info.group === 'kTeamfightTactics') return 'tft-other';
    if (info.group === 'kARAM') return 'aram';
  }
  return 'other';
}

export function kindLabel(kind: QueueKind): string {
  return QUEUE_KIND_LABELS[kind];
}

/** The queue as the person knows it: the client's own name when it has one, else its number. */
export function queueLabel(queueId: number | null, queueName: string | null, info?: QueueInfo | null): string {
  const name = typeof queueName === 'string' ? queueName.trim() : '';
  if (name) return name;
  const catalogName = info?.name?.trim() ?? '';
  if (catalogName) return catalogName;
  if (typeof queueId === 'number' && queueId > 0) return `队列 ${queueId}`;
  return '未识别';
}

/**
 * One line for reports: the coaching bucket, then the client's own name when it says something the
 * bucket does not. `海克斯大乱斗 · ARAM: Mayhem`, or just `单双排` when the name says the same thing.
 */
export function queueLine(
  queueId: number | null,
  queueName: string | null,
  kind: QueueKind,
  info?: QueueInfo | null,
): string {
  const name = queueLabel(queueId, queueName, info);
  const label = QUEUE_KIND_LABELS[kind];
  const named = name === '未识别' ? '' : name;
  if (kind === 'other') return named || '未识别';
  if (!named || named === label) return label;
  return `${label} · ${named}`;
}

export interface GameflowSession {
  phase?: string;
  gameData?: {
    gameMode?: string;
    /** 这一局的编号，对局中才有；空闲大厅时整段 `gameData` 可能不在。 */
    gameId?: number;
    /** 客户端自己算的对局时长（秒）。部分版本不给，缺失即缺。 */
    gameTime?: number;
    queue?: { id?: number; name?: string };
  };
}

/** The parts of a gameflow session this World keeps. */
export interface SessionFacts {
  phase: string;
  gameMode: string;
  queueId: number | null;
  queueName: string | null;
  /** 这一局的编号；没有就是 null（空闲大厅的正常形态），不写 0。 */
  gameId: number | null;
  /** 对局已进行的秒数；客户端没给就是 null。 */
  gameTime: number | null;
}

/** A snapshot: the client's session plus what the catalogue and the patch endpoint said about it. */
export interface SessionSnapshot extends SessionFacts {
  queueKind: QueueKind;
  /** Game version such as `14.23.1`; empty when the client did not answer. */
  patch: string;
}

export function readSession(session: GameflowSession | null | undefined): SessionFacts | null {
  if (!session || typeof session !== 'object') return null;
  const game = session.gameData ?? {};
  const queue = game.queue ?? {};
  const queueId = typeof queue.id === 'number' ? queue.id : null;
  const queueName = typeof queue.name === 'string' ? queue.name : null;
  return {
    phase: typeof session.phase === 'string' ? session.phase : '',
    gameMode: typeof game.gameMode === 'string' ? game.gameMode : '',
    queueId,
    queueName,
    gameId: typeof game.gameId === 'number' && Number.isFinite(game.gameId) ? game.gameId : null,
    gameTime:
      typeof game.gameTime === 'number' && Number.isFinite(game.gameTime) && game.gameTime >= 0
        ? game.gameTime
        : null,
  };
}

/** `/lol-patch/v1/game-version` answers a bare JSON string; some builds wrap it in an object. */
export function parseGameVersion(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (raw && typeof raw === 'object') {
    const version = (raw as Record<string, unknown>).version;
    if (typeof version === 'string') return version.trim();
  }
  return '';
}

/**
 * Mode and queue in one phrase, without saying the same thing twice: `海克斯大乱斗 · ARAM: Mayhem`
 * for a mode whose queue is the same game, `召唤师峡谷，单双排 · Ranked Solo/Duo` for one whose queue
 * narrows it.
 */
export function gameLine(facts: SessionSnapshot, info: QueueInfo | null): string {
  const mode = modeLabel(facts.gameMode);
  const queue = queueLine(facts.queueId, facts.queueName, facts.queueKind, info);
  if (queue !== '未识别' && mode !== '未识别' && queue.startsWith(mode)) return queue;
  return [mode, queue].filter((part) => part !== '未识别').join('，') || '未识别';
}

/**
 * 「这一局是哪一局」：编号与已进行时长。空闲时没有这一行；进了对局但客户端没给编号时明说，
 * 不写 0（0 是一个合法的编号值，拿它冒充「没有」会骗人）。
 */
export function gameFactsLine(facts: SessionFacts): string | null {
  const inGame = facts.phase === 'InProgress' || facts.phase === 'Reconnect' || facts.phase === 'GameStart';
  if (facts.gameId === null && facts.gameTime === null && !inGame) return null;
  if (facts.gameId === null) return '对局：客户端没给这一局的编号（gameId）';
  const time =
    facts.gameTime === null ? '，对局时长客户端没给' : `，已进行 ${clock(facts.gameTime)}`;
  return `对局：${facts.gameId}${time}`;
}

/** The lines `coach_state` answers with, in order. */
export function stateLines(facts: SessionSnapshot, info: QueueInfo | null): string[] {
  const lines = [
    `阶段：${phaseLabel(facts.phase)}`,
    `模式：${modeLabel(facts.gameMode)}`,
    `队列：${queueLine(facts.queueId, facts.queueName, facts.queueKind, info)}`,
    `版本：${facts.patch || '客户端没给'}`,
  ];
  const game = gameFactsLine(facts);
  if (game) lines.push(game);
  return lines;
}
