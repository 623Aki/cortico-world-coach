/**
 * 自家账本：跨局的赛后摘要（对齐 `cortico-world-lol` 的 `lol_ledger_read` / `lol-games.jsonl`）。
 *
 * 为什么需要它：`coach_result` 每局算一份，转头就丢；「我最近打得怎么样、常玩什么」这类问题在本包
 * 里此前没有答案（仓库里一处落盘都没有）。这一层只做**只读**那一半：对局结束时自动入账，工具只读。
 *
 * 三条硬口径：
 *   1. **判重不是可选项**。局号有真号与本地兜底号两个来源，进程重启后对不上；真号缺失时就按
 *      「模式 + KDA + 时长 ±2 秒 + 12 小时窗口」比内容，防止同一局记两条（`sameGame`）。
 *   2. **两个数分开说**：盘上有几条摘要（`对局摘要 N 条`）与其中真正带胜负的几局，互不顶替。
 *   3. **坏行不沉默**：不是合法 JSON、或没有对局号的行分别计数，回执末尾点名。
 *      「账本里还没有摘要」不许掩盖「文件坏了」。
 *
 * 纯模块：解析、判重、汇总都在这里；读写文件由 World 做（要注入路径与失败口径）。
 */
import { cleanName, cleanToken, errorText } from './sanitize.ts';

/** 一局的摘要。字段缺就是 `null`，不补 0——「客户端没给」与「0」是两件事。 */
export interface LedgerEntry {
  /** 客户端给的对局号；没给就是 `null`（入账时用本地兜底号判重）。 */
  gameId: number | null;
  /** 入账时刻，ISO（墙钟）。判重的时间窗口用它。 */
  at: string;
  patch: string;
  queueKind: string;
  gameMode: string;
  champion: string;
  outcome: 'win' | 'loss' | 'unknown';
  durationSec: number | null;
  kills: number | null;
  deaths: number | null;
  assists: number | null;
  cs: number | null;
  gold: number | null;
  damage: number | null;
}

/** 判重窗口：12 小时内、内容对得上，就认同一局（进程重启后真号丢了也能兜住）。 */
export const DEDUPE_WINDOW_MS = 12 * 60 * 60_000;
/** 时长允许的误差（秒）。客户端两处给的时长会差 1 秒。 */
export const DURATION_SLACK_SEC = 2;

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * 落盘前与读回后都过一遍：名字 24 字、令牌 64 字、去隐形字符。
 *
 * 两侧都洗的理由：盘上的值是历史值（旧构建写的、或人手改的），读侧不能指望「写的时候洗过了」。
 */
export function normalizeEntry(entry: LedgerEntry): LedgerEntry {
  return {
    gameId: typeof entry.gameId === 'number' && Number.isFinite(entry.gameId) ? entry.gameId : null,
    at: cleanToken(entry.at),
    patch: cleanToken(entry.patch),
    queueKind: cleanName(entry.queueKind),
    gameMode: cleanName(entry.gameMode),
    champion: cleanName(entry.champion),
    outcome: entry.outcome === 'win' || entry.outcome === 'loss' ? entry.outcome : 'unknown',
    durationSec: entry.durationSec,
    kills: entry.kills,
    deaths: entry.deaths,
    assists: entry.assists,
    cs: entry.cs,
    gold: entry.gold,
    damage: entry.damage,
  };
}

/** 一行 JSONL。字段顺序固定，人肉 diff 时也能看。 */
export function ledgerLine(entry: LedgerEntry): string {
  const clean = normalizeEntry(entry);
  return JSON.stringify({
    gameId: clean.gameId,
    at: clean.at,
    patch: clean.patch,
    queueKind: clean.queueKind,
    gameMode: clean.gameMode,
    champion: clean.champion,
    outcome: clean.outcome,
    durationSec: clean.durationSec,
    kills: clean.kills,
    deaths: clean.deaths,
    assists: clean.assists,
    cs: clean.cs,
    gold: clean.gold,
    damage: clean.damage,
  });
}

/**
 * 盘上的文本 → 摘要。坏行与「没有对局号」的行分别计数，不抛错：
 * 一份坏掉的账本不该让 `coach_ledger_read` 变成异常。
 */
export function parseLedger(text: string): { entries: LedgerEntry[]; bad: number; noId: number } {
  const entries: LedgerEntry[] = [];
  let bad = 0;
  let noId = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      bad += 1;
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      bad += 1;
      continue;
    }
    const rec = parsed as Record<string, unknown>;
    const at = str(rec.at);
    if (!at) {
      bad += 1;
      continue;
    }
    const entry = normalizeEntry({
      gameId: num(rec.gameId),
      at,
      patch: str(rec.patch),
      queueKind: str(rec.queueKind),
      gameMode: str(rec.gameMode),
      champion: str(rec.champion),
      outcome: rec.outcome === 'win' || rec.outcome === 'loss' ? rec.outcome : 'unknown',
      durationSec: num(rec.durationSec),
      kills: num(rec.kills),
      deaths: num(rec.deaths),
      assists: num(rec.assists),
      cs: num(rec.cs),
      gold: num(rec.gold),
      damage: num(rec.damage),
    });
    if (entry.gameId === null) noId += 1;
    entries.push(entry);
  }
  return { entries, bad, noId };
}

/**
 * 两条摘要是不是同一局。
 *
 * 真号都有：比号，一字不差才算同一局——客户端给的真号是唯一的。
 * 有一边没有真号（或两边都没有）：比内容。模式、KDA、时长（±2 秒）与入账时刻（12 小时窗口）全对上
 * 才认同一局。宁可不合并（多一条），也不把两局不同对局合成一局。
 */
export function sameGame(a: LedgerEntry, b: LedgerEntry): boolean {
  if (a.gameId !== null && b.gameId !== null) return a.gameId === b.gameId;
  if (a.queueKind && b.queueKind && a.queueKind !== b.queueKind) return false;
  if (a.gameMode && b.gameMode && a.gameMode !== b.gameMode) return false;
  if (a.kills !== b.kills || a.deaths !== b.deaths || a.assists !== b.assists) return false;
  if (a.durationSec !== null && b.durationSec !== null && Math.abs(a.durationSec - b.durationSec) > DURATION_SLACK_SEC) {
    return false;
  }
  const at = Date.parse(a.at);
  const bt = Date.parse(b.at);
  if (Number.isNaN(at) || Number.isNaN(bt)) return false;
  return Math.abs(at - bt) <= DEDUPE_WINDOW_MS;
}

/** 新的一条要不要跳过。只跟最近若干条比——一局一局的账，不需要全表扫。 */
export function isDuplicate(entries: readonly LedgerEntry[], entry: LedgerEntry, window = 20): boolean {
  const tail = entries.slice(Math.max(0, entries.length - window));
  return tail.some((existing) => sameGame(existing, entry));
}

/** `MM-DD HH:mm`，按 World 的时区。时区由调用方给，模块自己不猜。 */
export function formatAt(at: string, timezone: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return cleanToken(at).slice(0, 16) || '时刻没给';
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: timezone,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return at.slice(0, 16).replace('T', ' ');
  }
}

function outcomeLabel(outcome: LedgerEntry['outcome']): string {
  if (outcome === 'win') return '胜';
  if (outcome === 'loss') return '负';
  return '胜负没给';
}

function durationLabel(sec: number | null): string {
  if (sec === null || sec <= 0) return '时长没给';
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function kdaLabel(entry: LedgerEntry): string {
  if (entry.kills === null || entry.deaths === null || entry.assists === null) return 'KDA 没给';
  return `${entry.kills}/${entry.deaths}/${entry.assists}`;
}

/** 最近一局的一行。 */
export function entryLine(entry: LedgerEntry, timezone: string): string {
  const parts = [
    formatAt(entry.at, timezone),
    entry.queueKind || '队列没给',
    entry.champion || '英雄没给',
    outcomeLabel(entry.outcome),
    durationLabel(entry.durationSec),
    kdaLabel(entry),
  ];
  if (entry.cs !== null) parts.push(`补刀 ${entry.cs}`);
  return parts.join(' · ');
}

/**
 * 账本 → 回执。三块：总量、我的画像（模式分布与英雄池）、最近几局。
 *
 * 「摘要 N 条」与「画像累计 M 场」是两个数：前者是盘上有几行，后者是这 N 行里真正能算进画像的。
 * 用一个数顶替另一个，是账本类功能最常见的那种谎。
 */
export function summarize(
  entries: readonly LedgerEntry[],
  opts: { limit?: number; timezone?: string; bad?: number; noId?: number } = {},
): string[] {
  const timezone = opts.timezone ?? 'Asia/Shanghai';
  const limit = Math.max(1, Math.min(50, opts.limit ?? 5));
  if (entries.length === 0) {
    const lines = ['账本里还没有对局摘要。打一局，`coach.result` 之后会自动记一条。'];
    if (opts.bad) lines.push(`注：账本文件里有 ${opts.bad} 行读不出，已跳过。`);
    return lines;
  }

  const wins = entries.filter((entry) => entry.outcome === 'win').length;
  const losses = entries.filter((entry) => entry.outcome === 'loss').length;
  const decided = wins + losses;

  const lines: string[] = [];
  lines.push(
    `账本：对局摘要 ${entries.length} 条${decided > 0 ? `，其中 ${decided} 局有胜负（${wins} 胜 ${losses} 负）` : '，胜负都还没给'}`,
  );

  const counts = new Map<string, number>();
  for (const entry of entries) {
    const key = entry.queueKind || '队列没给';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const modes = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  lines.push(`模式分布：${modes.map(([kind, count]) => `${kind} ${count} 局`).join('；')}`);

  const champions = new Map<string, number>();
  for (const entry of entries) {
    if (!entry.champion) continue;
    champions.set(entry.champion, (champions.get(entry.champion) ?? 0) + 1);
  }
  const pool = [...champions.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  lines.push(pool.length > 0 ? `英雄池：${pool.map(([name, count]) => `${name} ${count} 局`).join('、')}` : '英雄池：每次都没读到英雄名');

  const recent = entries.slice(Math.max(0, entries.length - limit));
  lines.push(`最近 ${recent.length} 局（新的在前）：`);
  for (const entry of [...recent].reverse()) lines.push(`· ${entryLine(entry, timezone)}`);

  if (opts.bad) lines.push(`注：账本文件里有 ${opts.bad} 行读不出，已跳过。`);
  if (opts.noId) lines.push(`注：其中有 ${opts.noId} 行没有对局号，判重时按内容比对。`);
  return lines;
}

/** 入账失败的说明：一句人话，不抛错。 */
export function ledgerProblem(err: unknown): string {
  return `账本写不进去：${errorText(err)}`;
}
