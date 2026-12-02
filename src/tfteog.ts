/**
 * 云顶局末一页（`TF6`，设计文档 §6.7）：`TFTEoGStats.json` → 四段正文。
 *
 * 这份文件是云顶**唯一**在局内之外给出「打了什么」的来源：编号、队列、时长、自己的强化、
 * 最终棋子（`boardPieces`，`DA_` 前缀）。它也是「赛前说过的话，赛后要有回音」的落点——
 * 局末能不能和赛前那张阵容榜对上号，是这一页唯一有信息量的一句。
 *
 * 三条边界：
 *   1. **名次不能猜**（`V13` 未核对）：文件里有 `placement` / `rank` / `ffaStanding` 才给，没有就写
 *      「名次客户端没给」，绝不用血量或棋子数反推。
 *   2. **认不出的棋子写「资料表未收录」**，不拿相近名字顶替；静态资料没加载时也一样。
 *   3. **文件可能是上一局的残留**：调用方拿 mtime 与这一局的开局时刻比，过旧就按「没读到」处理。
 *
 * 实测结构（2026-11-30，国服独立版，恭喜发财 6080）：玩家与时长在 `statsBlock` 里，棋子行用
 * `championName`，名次用 `ffaStanding`，`players[]` 没有本地玩家标记——识别自己只能靠 PUUID。
 * 这一节的口径照着实测写，不再按「想象的文件形状」写。
 */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { durationText } from './result.ts';
import { errorText } from './sanitize.ts';

/** 国服独立版的局末统计。与 `TFT.log` 同一个目录。 */
export function defaultTftEogPath(): string {
  const base = process.env.LOCALAPPDATA ?? '';
  return base ? join(base, 'TFT', 'Saved', 'Logs', 'TFTEoGStats.json') : '';
}

/** 一份局末统计几十 KB；超过这个体积说明读错了文件。 */
const MAX_BYTES = 4 * 1024 * 1024;

export interface TftEogPiece {
  /** 客户端给的 id，如 `DA_18_Cassiopeia`。 */
  apiName: string;
  /** 文件里自带的名字；没有就是 null，交给静态资料。 */
  name: string | null;
}

export interface TftEogSummary {
  gameId: number | null;
  queueId: number | null;
  durationSec: number | null;
  /** 名次（1 最好）。`V13` 未核对前，字段不在就是 null。 */
  placement: number | null;
  /** 自己的强化名。局内只报过窗口，这里才第一次看到名字（§6.5）。 */
  augments: string[];
  /** 最终棋子。 */
  pieces: TftEogPiece[];
  /** 这份页面的底气：读到了什么、缺了什么。 */
  note: string;
}

/**
 * 用来在 `players[]` 里认出「自己」的那一行。
 *
 * 实测（2026-11-30，恭喜发财 6080）：文件里**没有** `localPlayer` / `isYou` 这类标记，
 * 八行都带 `boardPieces`，只能靠 `PUUID` 对上 LCU 的 `current-summoner`。名字是第二道保险：
 * 国服独立版给的是 `riotIdGameName`（`揚城丶Bobbie`），与 LCU 的 `displayName` 同源。
 */
export interface TftEogMe {
  puuid?: string;
  name?: string;
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function num(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** 数组里的「名字」：字符串就是它自己；对象取常见的那几个字段。 */
function itemName(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  const row = obj(value);
  return str(row.name) || str(row.augmentName) || str(row.displayName) || str(row.apiName) || str(row.character_id) || str(row.pieceId);
}

/**
 * 实测结构把玩家与时长装在 `statsBlock` 里，编号与队列留在根上：
 *
 *   { gameId, gameMode, isRanked, queueId, queueType,
 *     statsBlock: { gameLengthSeconds, setCoreName, customAugmentContainer, players[] } }
 *
 * 早期版本是扁平的（`players` / `gameLengthSeconds` 直接在根上），所以两套都认：
 * 有 `statsBlock` 就把它摊平到根上，根上已有的键不被覆盖以外的键补齐。
 */
function flatten(root: Record<string, unknown>): Record<string, unknown> {
  const block = obj(root.statsBlock);
  return Object.keys(block).length > 0 ? { ...root, ...block } : root;
}

/**
 * 自己那一行。文件有两种形态（整份就是自己的 / `players[]` 里挑自己），所以按
 * 「明确的本地标记 → PUUID → 名字 → 只有一行带棋子」的顺序找，找不到就只认整份的那几个字段。
 */
function localRow(root: Record<string, unknown>, me?: TftEogMe): Record<string, unknown> {
  const players = Array.isArray(root.players) ? root.players : [];
  if (players.length === 0) return root;
  const rows = players.map(obj);
  for (const row of rows) {
    if (row.localPlayer === true || row.isLocalPlayer === true || row.isYou === true) return row;
  }
  const puuid = (me?.puuid ?? '').trim().toLowerCase();
  if (puuid) {
    const hit = rows.find(
      (row) => str(row.PUUID).toLowerCase() === puuid || str(row.puuid).toLowerCase() === puuid,
    );
    if (hit) return hit;
  }
  const name = (me?.name ?? '').trim().toLowerCase();
  if (name) {
    const hit = rows.find(
      (row) => str(row.riotIdGameName).toLowerCase() === name || str(row.summonerName).toLowerCase() === name,
    );
    if (hit) return hit;
  }
  const withPieces = rows.filter((row) => Array.isArray(row.boardPieces) && row.boardPieces.length > 0);
  if (withPieces.length === 1) return withPieces[0];
  return root;
}

/**
 * 局末统计 → 摘要。**空对象返回 null**（不是「一局零数据」）；字段缺一项就那一项为 null，
 * 其余的照给——一张缺名次的页面仍然有用。
 */
export function parseTftEog(raw: unknown, me?: TftEogMe): TftEogSummary | null {
  const outer = obj(raw);
  if (Object.keys(outer).length === 0) return null;
  const root = flatten(outer);

  const myRow = localRow(root, me);
  // 认不出自己那一行时，`myRow` 就是整份：这时只说整份给得出的（时长、棋盘规模），
  // 名次与强化都不编，`note` 里写明为什么。
  const identified = myRow !== root || !Array.isArray(root.players) || root.players.length === 0;
  const queueId = num(outer.queueId) ?? num(root.queueId) ?? num(myRow.queueId);
  const gameId = num(outer.gameId) ?? num(root.gameId) ?? num(myRow.gameId);

  // 时长：实测字段是 `gameLengthSeconds`；`gameLength` 有的版本给毫秒。按大小判单位——
  // 一局云顶 15–45 分钟，毫秒一定是五位数以上（90 万上下），秒一定在四位数以内，两者不重叠。
  let durationSec = num(root.gameLengthSeconds) ?? num(myRow.gameLengthSeconds);
  if (durationSec === null) {
    const length = num(root.gameLength) ?? num(myRow.gameLength);
    if (length !== null) durationSec = length >= 10_000 ? Math.round(length / 1000) : Math.round(length);
  }

  // 名次：实测（恭喜发财 6080）叫 `ffaStanding`，不是 `placement`；0 表示还没定，按「没给」。
  const standing = num(myRow.ffaStanding) ?? num(root.ffaStanding);
  const placement =
    num(myRow.placement) ??
    num(myRow.rank) ??
    num(root.placement) ??
    num(root.rank) ??
    (standing !== null && standing > 0 ? standing : null);

  const augments = (Array.isArray(myRow.augments) ? myRow.augments : Array.isArray(root.augments) ? root.augments : [])
    .map(itemName)
    .filter((name) => name.length > 0);

  const rawPieces = Array.isArray(myRow.boardPieces)
    ? myRow.boardPieces
    : Array.isArray(root.boardPieces)
      ? root.boardPieces
      : [];
  const pieces: TftEogPiece[] = [];
  for (const item of rawPieces) {
    if (typeof item === 'string') {
      const apiName = item.trim();
      if (apiName) pieces.push({ apiName, name: null });
      continue;
    }
    const row = obj(item);
    // 实测棋子行是 `{ championName: 'DA_18_Ivern', starLevel, itemNames, price }`，
    // 没有 `apiName` / `pieceId`——旧写法在这个字段上一条都读不到。
    const apiName =
      str(row.championName) || str(row.apiName) || str(row.pieceId) || str(row.character_id) || str(row.unit);
    const name = str(row.name) || str(row.displayName);
    if (apiName) pieces.push({ apiName, name: name || null });
    else if (name) pieces.push({ apiName: '', name });
  }

  const missing: string[] = [];
  if (durationSec === null) missing.push('时长');
  if (placement === null) missing.push('名次');
  if (augments.length === 0) missing.push('强化');
  if (pieces.length === 0 && identified) missing.push('最终棋子');
  if (!identified) missing.push('自己那一行（文件里没有 PUUID 或名字对不上）');
  const note = missing.length === 0 ? '局末统计读到了' : `局末统计缺：${missing.join('、')}`;

  if (durationSec === null && placement === null && augments.length === 0 && pieces.length === 0) return null;

  return { gameId, queueId, durationSec, placement, augments, pieces, note };
}

/** 读文件 → 解析。文件不在 / 不是 JSON / 太大时返回 null，并把原因留给调用方说。 */
export function readTftEog(
  path = defaultTftEogPath(),
  me?: TftEogMe,
): { summary: TftEogSummary | null; mtimeMs: number; reason: string } {
  if (!path) return { summary: null, mtimeMs: 0, reason: '本机没有 LOCALAPPDATA，找不到云顶局末统计' };
  try {
    const stat = statSync(path);
    if (!stat.size) return { summary: null, mtimeMs: stat.mtimeMs, reason: '局末统计是空文件' };
    if (stat.size > MAX_BYTES) {
      return { summary: null, mtimeMs: stat.mtimeMs, reason: `局末统计 ${(stat.size / 1024 / 1024).toFixed(1)}MB，不像是这份文件` };
    }
    const parsed = parseTftEog(JSON.parse(readFileSync(path, 'utf8')), me);
    if (!parsed) return { summary: null, mtimeMs: stat.mtimeMs, reason: '局末统计里没有可用的字段' };
    return { summary: parsed, mtimeMs: stat.mtimeMs, reason: parsed.note };
  } catch (err) {
    const code = (err as { code?: string }).code;
    // `err.message` 是外部文本：它会经 `finishTftGame` → `coach.result` / `coach_result` 的回执，
    // 必须和 `fail()` 同一条清洗口径，否则一个带换行的报错能在回执里伪造第二行。
    const reason = code === 'ENOENT' ? '没有局末统计（这一局可能没写完，或不是国服独立版）' : `局末统计读不了：${errorText(err)}`;
    return { summary: null, mtimeMs: 0, reason };
  }
}

/** 队列名：客户端自己写的中文模式名优先，其次是队列号。 */
function queueText(queue: string, queueId: number | null): string {
  if (queue.trim()) return queue.trim();
  return queueId === null ? '队列客户端没给' : `队列 ${queueId}`;
}

/**
 * 与赛前榜对照：棋子重合最多的那一套，重合数至少 4 个才算「像这一套」。
 *
 * 为什么不能给名字：metatft 的阵容没有名字，只有 cluster 与弈子表；编一个「XX 阵容」出来
 * 就是把社区叫法当成数据。所以这里只给「第几套 + 平均名次 + 样本」，人自己认。
 */
export interface CompRef {
  avgPlace: number;
  games: number;
  units: readonly string[];
}

export function matchComp(
  pieces: readonly TftEogPiece[],
  comps: readonly CompRef[],
  minOverlap = 4,
): { index: number; comp: CompRef; overlap: number } | null {
  const mine = new Set(pieces.map((piece) => piece.apiName).filter((apiName) => apiName.length > 0));
  if (mine.size === 0) return null;
  let bestIndex = -1;
  let bestOverlap = 0;
  for (let index = 0; index < comps.length; index += 1) {
    const comp = comps[index];
    const overlap = comp.units.reduce((sum, unit) => (mine.has(unit) ? sum + 1 : sum), 0);
    if (overlap < minOverlap) continue;
    if (bestIndex < 0 || overlap > bestOverlap) {
      bestIndex = index;
      bestOverlap = overlap;
      continue;
    }
    // 重合数一样时取平均名次更靠前的那套：同样是「像」，先说榜上更强的那个。
    if (overlap === bestOverlap && comp.avgPlace < comps[bestIndex].avgPlace) bestIndex = index;
  }
  if (bestIndex < 0) return null;
  return { index: bestIndex, comp: comps[bestIndex], overlap: bestOverlap };
}

export interface TftResultInput {
  summary: TftEogSummary;
  /** 说出口的队列名。 */
  queue: string;
  /** `DA_` id → 中文名；静态资料没加载时给 null，页面写「资料表未收录」。 */
  nameOf?(apiName: string): string | null;
  /** 赛前榜那一段；没有查过阵容榜时是 null。 */
  compare?: string | null;
  /** 这一局最值得记住的一条（`SH7` 的第四段）。云顶通常没有。 */
  highlight?: string | null;
}

/**
 * 四段正文：结果 / 我 / 对照 / 一句。
 *
 * 缺哪一段就说缺什么，不做「本局发挥一般」这类空话；`对照` 没有榜就不出现。
 */
export function tftResultLines(input: TftResultInput): string[] {
  const { summary } = input;
  const lines: string[] = [];

  const place = summary.placement === null ? '名次客户端没给' : `第 ${summary.placement} 名`;
  const spent = durationText(summary.durationSec);
  lines.push(`结果：${place}${spent ? `｜时长 ${spent}` : ''}（${queueText(input.queue, summary.queueId)}）`);

  if (summary.pieces.length > 0) {
    const names = summary.pieces.map((piece) => {
      if (piece.name) return piece.name;
      const resolved = input.nameOf?.(piece.apiName) ?? null;
      return resolved ?? `${piece.apiName || '未知棋子'}（资料表未收录）`;
    });
    lines.push(`我：最终棋子 ${summary.pieces.length} 个：${names.join('、')}`);
  } else {
    lines.push('我：最终棋子客户端没给');
  }
  lines.push(`　　强化：${summary.augments.length > 0 ? summary.augments.join(' / ') : '客户端没给'}`);

  if (input.compare) lines.push(`对照：${input.compare}`);
  if (input.highlight) lines.push(`一句：${input.highlight}`);
  return lines;
}

/** 把 `matchComp` 的结果写成一句话；没配上就说没配上，不拿「差一点」凑。 */
export function compareText(match: ReturnType<typeof matchComp>): string | null {
  if (!match) return null;
  const { index, comp, overlap } = match;
  const avg = Number.isFinite(comp.avgPlace) ? comp.avgPlace.toFixed(2) : '未给';
  return `这套最接近赛前榜第 ${index + 1} 套（平均第 ${avg} 名，样本 ${comp.games} 局），弈子重合 ${overlap} 个。`;
}
