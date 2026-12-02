/**
 * 召唤师名 → 英雄 / 阵营（任务清单 `R3.2`）。
 *
 * 为什么需要这一层：LCD 的 `eventdata` 里，人多半只以**召唤师名**出现
 * （`ChampionKill.KillerName` / `VictimName`），而项目规则是「召唤师名不进输出」。
 * 于是需要一个只活在内存里的映射：`summonerName → { championName, team, isDead }`，
 * 来源是 `playerlist` 与 `/liveclientdata/activeplayername`。
 *
 * 三条硬规则：
 *   1. 映射不到就退到「（未识别）」或「对面的一位」，**绝不回显原串**；
 *   2. 阵营只看客户端给的 `team`，不按名字顺序猜；
 *   3. 这里的 `summonerName` 只用于比对，任何返回值都不带它。
 */

/** 名单里的一位。`summonerName` 只在内存里比对用，不进任何输出。 */
export interface RosterEntry {
  summonerName: string;
  championName: string;
  /** `ORDER` / `CHAOS`，客户端原值。 */
  team: string;
  /** 正在等复活。团灭判定与「这波谁不在」都靠它。 */
  isDead: boolean;
  /**
   * 复活剩余秒数（客户端 `respawnTimer`）。只有 `isDead` 为真时客户端才给，其余时候是 `null`。
   *
   * 这是**客户端给的字段**，不是按刷新间隔推算出来的；所以它可以出现在 `coach_transient` 里，
   * 但不会变成一句播报——一秒钟之后就不准了。
   */
  respawnSec?: number | null;
}

/** 一个人相对于我的位置。`self` 是我本人。 */
export type ActorSide = 'self' | 'ours' | 'theirs' | 'unknown';

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** 去掉 `#TAG`、大小写与首尾空格：同一个人的两种写法要能对上。 */
export function normalizeName(name: string): string {
  return name.split('#')[0].trim().toLowerCase();
}

/** `playerlist` → 名单。没有英雄名的那几条直接丢掉（不是玩家行）。 */
export function parseRoster(raw: unknown): RosterEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: RosterEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const championName = str(row.championName) || str(row.rawChampionName);
    if (!championName) continue;
    const name = str(row.summonerName) || str(row.riotId);
    out.push({
      summonerName: name,
      championName,
      team: str(row.team),
      // 只有明确的 `true` 才算死：字段缺失等于不知道，不当成活着也不当成死了。
      isDead: row.isDead === true,
      // 复活倒计时同理：不是有限数就当客户端没给，不写 0。
      respawnSec: typeof row.respawnTimer === 'number' && Number.isFinite(row.respawnTimer) ? row.respawnTimer : null,
    });
  }
  return out;
}

/** 我在哪一队：按 activeplayername 去名单里对，对不上就空串（不拿第一个人凑）。 */
export function localTeamOf(roster: readonly RosterEntry[], meName: string): string {
  const key = normalizeName(meName);
  if (!key) return '';
  return roster.find((entry) => normalizeName(entry.summonerName) === key)?.team ?? '';
}

/** 这个人是哪边的。名字为空或对不上 = `unknown`。 */
export function sideOf(
  roster: readonly RosterEntry[],
  name: string,
  localTeam: string,
  meName = '',
): ActorSide {
  const key = normalizeName(name);
  if (!key) return 'unknown';
  const entry = roster.find((item) => normalizeName(item.summonerName) === key);
  if (!entry) return 'unknown';
  const mine = normalizeName(meName);
  if (mine && normalizeName(entry.summonerName) === mine) return 'self';
  if (!localTeam || !entry.team) return 'unknown';
  return entry.team === localTeam ? 'ours' : 'theirs';
}

/** 这个人的英雄名。名字对不上就是空串——由调用方决定怎么说，不在这里编一个。 */
export function championOf(roster: readonly RosterEntry[], name: string): string {
  const key = normalizeName(name);
  if (!key) return '';
  return roster.find((item) => normalizeName(item.summonerName) === key)?.championName ?? '';
}

/**
 * 正文里怎么称呼这个人。
 *
 * 「你」/「亚索」/「对面的劫」/「对面的一位」/「（未识别）」——五种形态，都不带召唤师名。
 * 队友用英雄名直呼，因为乱斗里人认的是英雄不是 ID；对面加「对面的」，一句话就能分清是谁的高光。
 */
export function actorLabel(
  roster: readonly RosterEntry[],
  name: string,
  localTeam: string,
  meName = '',
): string {
  const side = sideOf(roster, name, localTeam, meName);
  const entry = roster.find((item) => normalizeName(item.summonerName) === normalizeName(name));
  if (side === 'self') return '你';
  if (side === 'ours') return entry?.championName ? entry.championName : '队友';
  if (side === 'theirs') return entry?.championName ? `对面的${entry.championName}` : '对面的一位';
  return '（未识别）';
}

/**
 * 哪一边被团灭了：一队的人全在等复活。拿不到名单、或某队不足五人时返回 null。
 *
 * 为什么不用 `Ace` 事件：海克斯大乱斗实测拿不到这条事件（`V8`），而「五个人同时躺着」
 * 是名单里直接看得到的现场事实，比一条不一定来的事件可靠。`Ace` 事件留作没有名单时的退路。
 */
export function acedTeam(roster: readonly RosterEntry[], localTeam: string): 'ours' | 'theirs' | null {
  if (roster.length < 10 || !localTeam) return null;
  const ours = roster.filter((entry) => entry.team === localTeam);
  const theirs = roster.filter((entry) => entry.team !== localTeam);
  if (ours.length < 5 || theirs.length < 5) return null;
  if (theirs.every((entry) => entry.isDead)) return 'theirs';
  if (ours.every((entry) => entry.isDead)) return 'ours';
  return null;
}
