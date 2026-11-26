/**
 * 国服 icreate-sdk 日志的读取与解密。
 *
 * 背景：海克斯三选一的三个候选不在任何官方接口里。国服客户端装的 icreate-sdk 组件会把对局事件写进
 * `%LOCALAPPDATA%\icreate-sdk\lol\iCreateLogs\main.log`，每行是 `[时间] [级别]  <hex>` 形状的
 * AES-128-CBC 密文。密钥在本机推导：`sha256('10014' + puuid)` 的十六进制前 16 字符按 UTF-8 字节取，
 * IV 与 key 相同。
 *
 * 本文件只做纯解析，不碰网络，也不判断建议。三条事件：
 *   693 → `params.astAugments[]`，本轮候选（按卡位顺序，未填的位 `szAugmentName` 为空串）
 *   694 → `params.dwAugmentIndex`，选了第几个卡位
 *   696 → `params.astPlayerHextechAugmentSelectionList[]`，各玩家已选（带 `dwHeroNetID`）
 *
 * 事件号命名是客户端的原样（日志里写的是「TFT事件 693/694/696」，与本模式共用一套编号）。
 */
import { createDecipheriv, createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** 密钥盐。文档与实测一致。 */
const KEY_SALT = '10014';

/** 候选：本轮三个强化。 */
export const CMD_CANDIDATES = 693;
/** 选择：选了第几个。 */
export const CMD_PICK = 694;
/** 全体：每人已选的强化。 */
export const CMD_ALL_PICKS = 696;
/** 玩家名单：带 `dwIsLocal`、英雄名、段位。 */
export const CMD_PLAYERS = 631;

/** `[2026-11-26 00:08:53.373] [info]  <hex>` */
const LINE = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\]\s+\[(\w+)\]\s+([0-9a-fA-F]+)\s*$/;

/** 一行日志拆出来的形状。 */
export interface LogLine {
  at: string;
  level: string;
  cipher: string;
}

/** 解出来的一条客户端事件。`params` 与 `form` 按事件号自行取用。 */
export interface IcreateEvent {
  at: string;
  cmd: number;
  form: string;
  params: Record<string, unknown>;
}

/** 一个卡位上的候选强化。`apiName` 为空表示这一位还没填。 */
export interface AugmentSlot {
  apiName: string;
  /** 技能型强化时指出替换的是哪个技能位（Q/W/E），否则 -1。 */
  spellSlot: number;
}

/** 本文件的默认位置。 */
export function defaultLogPath(): string {
  const local = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
  return join(local, 'icreate-sdk', 'lol', 'iCreateLogs', 'main.log');
}

/** 日志在不在、多大。不在就没必要往下走。 */
export function logStatus(path = defaultLogPath()): { exists: boolean; size: number; mtime: Date | null } {
  if (!existsSync(path)) return { exists: false, size: 0, mtime: null };
  const st = statSync(path);
  return { exists: true, size: st.size, mtime: st.mtime };
}

/**
 * 由 PUUID 推密钥。取 sha256 十六进制串的前 16 个字符，**当作 UTF-8 文本的字节**，不是把十六进制解成字节。
 * 这一步弄错会一条都解不开，但不会报错，只会得到乱码或 padding 失败。
 */
export function deriveKey(puuid: string): Buffer {
  const digest = createHash('sha256').update(KEY_SALT + puuid, 'utf8').digest('hex');
  return Buffer.from(digest.slice(0, 16), 'utf8');
}

export function parseLogLine(line: string): LogLine | null {
  const m = LINE.exec(line);
  if (!m) return null;
  return { at: m[1], level: m[2], cipher: m[3] };
}

/** 解一行。不是完整块、或 padding 不对，都当作这条不是我们能解的。 */
export function decryptLine(cipher: string, key: Buffer): string | null {
  if (cipher.length === 0 || cipher.length % 32 !== 0) return null;
  try {
    const decipher = createDecipheriv('aes-128-cbc', key, key);
    decipher.setAutoPadding(true);
    return Buffer.concat([decipher.update(Buffer.from(cipher, 'hex')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/**
 * 明文里只有 `game-log-> {json}` 这些行是对局事件；其余是 SDK 自己的运行日志（gzip、上报、过滤提示）。
 * 过滤提示那几行有用：「TFT事件693被过滤，符文名称不完整」说明客户端自己丢弃了空候选。
 */
export function parseEvent(text: string, at: string): IcreateEvent | null {
  const marker = 'game-log->';
  const i = text.indexOf(marker);
  if (i < 0) return null;
  const body = text.slice(i + marker.length).trim();
  if (!body.startsWith('{')) return null;
  try {
    const raw = JSON.parse(body) as { dwSubCmd?: unknown; form?: unknown; params?: unknown };
    if (typeof raw.dwSubCmd !== 'number') return null;
    return {
      at,
      cmd: raw.dwSubCmd,
      form: typeof raw.form === 'string' ? raw.form : '',
      params: (raw.params && typeof raw.params === 'object' ? raw.params : {}) as Record<string, unknown>,
    };
  } catch {
    return null;
  }
}

/** 693 的候选，保持卡位顺序；空位留空串，长度就是客户端给的数组长度。 */
export function candidatesOf(event: IcreateEvent): AugmentSlot[] {
  const list = event.params.astAugments;
  if (!Array.isArray(list)) return [];
  return list.map((raw) => {
    const slot = (raw ?? {}) as Record<string, unknown>;
    return {
      apiName: typeof slot.szAugmentName === 'string' ? slot.szAugmentName : '',
      spellSlot: typeof slot.chSpellSlot === 'number' ? slot.chSpellSlot : -1,
    };
  });
}

/** 有名字的卡位才算数。全是空串的 693 是「本轮已结束」，客户端自己也会过滤掉。 */
export function filledCandidates(event: IcreateEvent): string[] {
  return candidatesOf(event)
    .map((s) => s.apiName)
    .filter((name) => name.length > 0);
}

/** 694 的选择位。`null` 表示这条事件没给。 */
export function pickedIndexOf(event: IcreateEvent): number | null {
  const i = event.params.dwAugmentIndex;
  return typeof i === 'number' ? i : null;
}

/** 每位玩家已选的强化，键是英雄的 net id。 */
export function allPicksOf(event: IcreateEvent): Map<number, string[]> {
  const out = new Map<number, string[]>();
  const list = event.params.astPlayerHextechAugmentSelectionList;
  if (!Array.isArray(list)) return out;
  for (const raw of list) {
    const entry = (raw ?? {}) as Record<string, unknown>;
    const netId = typeof entry.dwHeroNetID === 'number' ? entry.dwHeroNetID : null;
    if (netId === null) continue;
    const slots = Array.isArray(entry.astAugments) ? entry.astAugments : [];
    const names = slots
      .map((s) => (s && typeof s === 'object' ? (s as Record<string, unknown>).szAugmentName : ''))
      .filter((n): n is string => typeof n === 'string' && n.length > 0);
    out.set(netId, names);
  }
  return out;
}

/**
 * 631 名单里的一位玩家。只留「谁在哪边、玩什么」，PUUID 不读、不存、不输出。
 * 国服的 net id 每局重排，所以这些只在同一局内有效，不能跨局缓存。
 */
export interface RosterPlayer {
  netId: number;
  /** 英雄 api 名，如 `Naafiri`。日志里是百分号编码的。 */
  heroName: string;
  /** 100 与 200 是双方；0 表示这条没给队伍。 */
  teamId: number;
  isLocal: boolean;
  /** 当前段位名，如 `EMERALD`；没有就空串。 */
  rank: string;
}

/** 玩家名单里「我自己」的那一条。国服的 net id 每局重排，所以只在同一局内有效。 */
export interface LocalPlayer {
  netId: number;
  /** 英雄 api 名，如 `Naafiri`。日志里是百分号编码的。 */
  heroName: string;
  teamId: number;
  summonerName: string;
  /** 当前段位名，如 `EMERALD`；没有就空串。 */
  rank: string;
}

function decodePercent(value: unknown): string {
  if (typeof value !== 'string') return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function localPlayerOf(event: IcreateEvent): LocalPlayer | null {
  const list = event.params.astPlayerList;
  if (!Array.isArray(list)) return null;
  for (const raw of list) {
    const p = (raw ?? {}) as Record<string, unknown>;
    if (p.dwIsLocal !== 1) continue;
    return {
      netId: typeof p.dwNetWorkID === 'number' ? p.dwNetWorkID : 0,
      heroName: decodePercent(p.szHeroName),
      teamId: typeof p.dwTeamID === 'number' ? p.dwTeamID : 0,
      summonerName: decodePercent(p.szSummonerName),
      rank: typeof p.szCurrentEloRank === 'string' ? p.szCurrentEloRank : '',
    };
  }
  return null;
}

/**
 * 整份 631 名单：双方十个人各玩什么。
 *
 * 只读英雄名、队伍、是否本地、段位四项；同一行里的 PUUID 字段不读，也不返回召唤师名——名单是给
 * 「对面在玩什么」用的，不需要任何玩家标识。英雄名为空的条目不算人（客户端会推未填的占位）。
 */
export function rosterOf(event: IcreateEvent): RosterPlayer[] {
  const list = event.params.astPlayerList;
  if (!Array.isArray(list)) return [];
  const out: RosterPlayer[] = [];
  for (const raw of list) {
    const p = (raw ?? {}) as Record<string, unknown>;
    const heroName = decodePercent(p.szHeroName);
    if (!heroName) continue;
    out.push({
      netId: typeof p.dwNetWorkID === 'number' ? p.dwNetWorkID : 0,
      heroName,
      teamId: typeof p.dwTeamID === 'number' ? p.dwTeamID : 0,
      isLocal: p.dwIsLocal === 1,
      rank: typeof p.szCurrentEloRank === 'string' ? p.szCurrentEloRank : '',
    });
  }
  return out;
}

/**
 * 从文件尾部读一段新的内容。返回行与新的偏移，供下一次接着读。
 *
 * 只读到需要的片段：这份日志在打一局之后就有好几 MB，而跟尾是 400 ms 一次，整份读进来会白扔
 * 每秒十几 MB 的内存。
 */
export function readFrom(
  path: string,
  offset: number,
  maxBytes = 2 * 1024 * 1024,
): { lines: string[]; offset: number } {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return { lines: [], offset };
  }
  try {
    const size = fstatSync(fd).size;
    if (size <= offset) return { lines: [], offset: size };
    const start = Math.max(offset, size - maxBytes);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, start);
    const chunk = buffer.subarray(0, read).toString('utf8');
    const lines = chunk.split(/\r?\n/);
    // 最后一段可能是写了一半的行，留给下一轮。
    const tail = lines.pop() ?? '';
    const nextOffset = size - Buffer.byteLength(tail, 'utf8');
    return { lines, offset: nextOffset };
  } finally {
    closeSync(fd);
  }
}
