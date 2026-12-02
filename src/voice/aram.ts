/**
 * 乱斗（`aram`：普通 450 / 海克斯 2400）的说话规则（设计文档 §5.3–§5.5、`AR3`/`AR5`/`AR8`）。
 *
 * 为什么这一条线要单独一个文件：
 *   1. 节拍是十秒级，句子只允许一行（峡谷的两行在这里读不完）；
 *   2. 三选一是「插队」事件，普通播报是「排队」事件，两条路径的取舍完全不同；
 *   3. 大乱斗没有野区、没有兵营，照搬峡谷的词会直接说错东西。
 *
 * 这里只有纯函数：不进网络、不读时钟、不认识 World。句子与事实分开返回（`Moment` 的形状），
 * 模型想改写有 `facts`，不想改写就直接说——十次十个样的根源就是只给它事实。
 */
import { percent } from '../format.ts';
import type { LiveEvent } from '../lcd.ts';
import { championOf, sideOf, type RosterEntry } from '../live-roster.ts';
import type { ChampionPool, PoolEntry } from '../recommend.ts';
import type { AramhexCatalog, HeroStat } from '../sources/aramhex.ts';
import { continuedStreak, killLabel, matchClock, objectSide, safeFacts, streakAt, turretTier } from './events.ts';
import { momentId, type Moment } from './moment.ts';
import { gamesLabel } from './speak.ts';

/** 局内时刻与连杀读法在 `events.ts`（峡谷共用）。这里原样转出，老的引用不必改。 */
export { matchClock, streakAt, STREAK_WINDOW_SEC } from './events.ts';

/**
 * 候选列表到了那一句（`AR1` 的 `note` 档）。
 *
 * 「这一轮 3 个，第 2 位名次最高（51.2%，8.4 万局）。」——位号在前，因为人的动作是「点第几个」，
 * 胜率是补充依据。榜上没有收录的英雄不补 0、不排序，宁可只说「榜上都没收录」。
 */
export function candidateNote(pool: ChampionPool, aramhex: AramhexCatalog | null): string | null {
  const picks = pool.picks;
  if (picks.length === 0) return null;

  if (!aramhex) {
    return `这一轮 ${picks.length} 个：${picks.map((entry) => entryName(entry)).join('、')}。英雄榜没取到，不给名次。`;
  }
  const ranked = rankOf(picks, aramhex);
  if (ranked.length === 0) return `这一轮 ${picks.length} 个，榜上都没收录。`;

  const best = ranked.reduce((a, b) => (b.stat.rank < a.stat.rank ? b : a));
  const low = best.stat.lowSample ? '，样本偏少' : '';
  return `这一轮 ${picks.length} 个，第 ${best.index + 1} 位名次最高（${percent(best.stat.win)}，${gamesLabel(best.stat.games)}${low}）。`;
}

/**
 * 「可用」到了那一句（`AR2` 的 `note` 档）。
 *
 * 只有「换上去确实更强」时才给名次差；换上去更弱就直说，不给一个看起来像建议的句子。
 * 没有「我现在的英雄」时只报可用里最高的一位——不拿候选当基准。
 */
export function benchNote(pool: ChampionPool, aramhex: AramhexCatalog | null): string | null {
  if (pool.bench.length === 0 || !aramhex) return null;
  const ranked = rankOf(pool.bench, aramhex);
  if (ranked.length === 0) return null;

  const best = ranked.reduce((a, b) => (b.stat.rank < a.stat.rank ? b : a));
  const mine = pool.mine;
  const mineStat = mine ? aramhex.hero(mine.championId) : null;
  if (!mine || !mineStat) {
    return `可用里 ${entryName(best.entry)} 名次最高（第 ${best.stat.rank}）。`;
  }
  const gap = mineStat.rank - best.stat.rank;
  if (gap > 0) return `可用里 ${entryName(best.entry)} 比你现在的 ${entryName(mine)} 名次高 ${gap} 位。`;
  return `可用里最好的 ${entryName(best.entry)} 是第 ${best.stat.rank} 名，换上去不比 ${entryName(mine)} 强。`;
}

interface RankedEntry {
  index: number;
  entry: PoolEntry;
  stat: HeroStat;
}

function rankOf(entries: readonly PoolEntry[], aramhex: AramhexCatalog): RankedEntry[] {
  const out: RankedEntry[] = [];
  entries.forEach((entry, index) => {
    const stat = aramhex.hero(entry.championId);
    if (stat) out.push({ index, entry, stat });
  });
  return out;
}

function entryName(entry: PoolEntry): string {
  return entry.name || `英雄 ${entry.championId}`;
}

/** 局内播报要用到的现场事实。阵营读不到就空串——那时不猜谁推的塔、谁被团灭。 */
export interface AramLiveContext {
  /** 我方阵营 `ORDER` / `CHAOS`。空串表示没读到，归因会退到「未识别」。 */
  localTeam: string;
  /** 自己的召唤师名。只在内存里比对，不进任何输出。 */
  meName?: string;
  /** `playerlist` 折出来的名单。空数组表示没读到，归因退到「未识别」。 */
  roster?: readonly RosterEntry[];
  /**
   * 这一局到此刻为止的**全部**事件（`eventdata` 本来就是累积的）。
   * 连杀必须数前面的击杀，所以单看这一拍的新事件不够。
   */
  all?: readonly LiveEvent[];
}

/** 连杀口径：两次击杀间隔 ≤10 秒算同一次连杀（客户端口径）。低于 3 杀不值得开口。 */
export const STREAK_MIN = 3;

/**
 * 新到的局内事件 → 这一拍要说的话（`AR5`）。
 *
 * 只认三类：**多杀**（含是谁的）、**团灭**（名单读不到时退回 `Ace` 事件）、**推塔**。
 * 其余一律丢掉——乱斗的注意力极碎，多报一条无关事件就多占一次 25 秒静默窗口。
 *
 * 为什么多杀不再读 `Multikill` 事件：那条事件**不带击杀者**（`V8` 实测），
 * 拿它说话就只能说「三杀」，分不出是你、队友还是对面——这正是要修的那个 bug。
 * 所以连杀改从 `ChampionKill`（带 `KillerName` / `VictimName`）自己数：
 * 同一个击杀者、相邻两刀 ≤10 秒、中间自己没死，数到 3 才算。
 *
 * 四条硬约束：
 *   1. 短句 ≤20 字（含时刻），一行说完；
 *   2. 不出现野区词汇（乱斗没有野区，说「刷新」就是错）；
 *   3. 缺字段就不说——`KillerName` 没给不猜是谁，`AcingTeam` 没给不说团灭对面；
 *   4. 归因不到人时说「三杀」而不说「你三杀」，绝不把别人的高光算到自己头上。
 */
export function aramLiveMoments(fresh: readonly LiveEvent[], ctx: AramLiveContext): Moment[] {
  const all = ctx.all ?? fresh;
  const roster = ctx.roster ?? [];
  const out: Moment[] = [];
  for (const event of fresh) {
    const moment = oneMoment(event, all, ctx, roster);
    if (moment) out.push(moment);
  }
  return out;
}

function oneMoment(
  event: LiveEvent,
  all: readonly LiveEvent[],
  ctx: AramLiveContext,
  roster: readonly RosterEntry[],
): Moment | null {
  const at = matchClock(event.at);
  const facts: Record<string, unknown> = safeFacts(event);

  if (event.type === 'ChampionKill') {
    // 自己阵亡先判：乱斗里这是最频繁的一件事，也是唯一「主语一定是自己」的一类事件。
    // 不带复活秒数——客户端那个字段一秒就旧，说出口就是错的（该数值在 `coach_transient` 里按需给）。
    const victim = event.detail?.victim ?? '';
    if (ctx.meName && victim && victim === ctx.meName) {
      const killer = event.detail?.killer ?? '';
      const killerSide = killer ? sideOf(roster, killer, ctx.localTeam, ctx.meName ?? '') : 'unknown';
      const champion = killer ? championOf(roster, killer) : '';
      facts.death = true;
      if (killerSide === 'theirs') {
        return build(event, 'note', 2, 'theirs', `你被对面的${champion || '一位'}击杀（${at}）。`, facts, at);
      }
      return build(event, 'note', 2, 'none', `你阵亡了（${at}）。`, facts, at);
    }
    const killer = event.detail?.killer ?? '';
    if (!killer) return null;
    const streak = streakAt(all, event);
    if (streak < STREAK_MIN) return null;
    // 同一拍里后面还有一刀（≤10 秒）就先不说：等这一串打完，一次说「四杀 / 五杀」。
    // `eventdata` 是累积的，所以「后面还有没有」在这一次读里就看得到。
    if (continuedStreak(all, event)) return null;

    const label = killLabel(streak);
    const side = sideOf(roster, killer, ctx.localTeam, ctx.meName ?? '');
    const champion = championOf(roster, killer);
    // `facts` 里只放英雄名与分边，不放召唤师名。
    facts.killStreak = streak;
    facts.actorSide = side;
    if (champion) facts.champion = champion;

    if (side === 'self') return build(event, 'highlight', 3, 'ours', `${label}，漂亮（${at}）。`, facts, at);
    if (side === 'ours') {
      return build(event, 'highlight', 3, 'ours', `${champion || '队友'}${label}，接得漂亮（${at}）。`, facts, at);
    }
    if (side === 'theirs') {
      return build(event, 'note', 2, 'theirs', `对面的${champion || '一位'}${label}（${at}）。`, facts, at);
    }
    return build(event, 'note', 2, 'none', `${label}（${at}）。`, facts, at);
  }

  if (event.type === 'Ace') {
    // 退路：名单读不到时才用这条事件（海克斯大乱斗实测不给，所以它只是兜底）。
    if (roster.length > 0) return null;
    const acing = event.detail?.acingTeam ?? '';
    if (ctx.localTeam && acing === ctx.localTeam) {
      return build(event, 'highlight', 3, 'ours', `团灭对面（${at}）。`, facts, at);
    }
    if (ctx.localTeam && acing) {
      return build(event, 'encourage', 1, 'theirs', `这波没打成，复活就回来（${at}）。`, facts, at);
    }
    // 阵营不明时只说事实，不说「对面」——团灭这个词本身不分敌我。
    return build(event, 'highlight', 2, 'none', `团灭（${at}）。`, facts, at);
  }

  if (event.type === 'TurretKilled') {
    const turret = event.detail?.turret ?? '';
    const side = objectSide(turret, ctx.localTeam);
    // 大乱斗没有兵营与门牙，所以只认一塔 / 二塔；再往上说「一座塔」，不造「高地塔」。
    const tier = turretTier(turret);
    // 说得出是哪一级才说「二塔」；说不出来就说「一座塔」，别造一个「己方推掉塔」的病句。
    const object = tier === '塔' ? '一座塔' : tier;
    if (side === 'ours') return build(event, 'note', 2, 'ours', `己方推掉${object}（${at}）。`, facts, at);
    if (side === 'theirs') return build(event, 'note', 2, 'theirs', `对面推掉${object}（${at}）。`, facts, at);
    return build(event, 'note', 1, 'none', `一座塔掉了（${at}）。`, facts, at);
  }

  return null;
}

/**
 * 团灭那一句（名单路径，`AR5` 的团灭口径）。
 *
 * 不用 `Ace` 事件：海克斯大乱斗实测不给这条事件。改用「五个人同时躺着」这个现场事实，
 * 在 `playerlist` 里直接看得到——`aced` 是**被团灭**的那一边。
 */
export function aceMoment(aced: 'ours' | 'theirs', at: string): Moment {
  if (aced === 'theirs') {
    return {
      id: momentId({ at, kind: 'highlight', subject: 'ace:theirs' }),
      line: 'aram',
      kind: 'highlight',
      weight: 3,
      side: 'ours',
      text: `团灭对面（${at}）。`,
      facts: { event: 'Ace', at, aceSource: 'roster' },
      at,
    };
  }
  return {
    id: momentId({ at, kind: 'encourage', subject: 'ace:ours' }),
    line: 'aram',
    kind: 'encourage',
    weight: 1,
    side: 'theirs',
    text: `这波没打成，复活就回来（${at}）。`,
    facts: { event: 'Ace', at, aceSource: 'roster' },
    at,
  };
}

function build(
  event: LiveEvent,
  kind: Moment['kind'],
  weight: Moment['weight'],
  side: Moment['side'],
  text: string,
  facts: Record<string, unknown>,
  at: string,
): Moment {
  return {
    id: momentId({ eventId: event.key, at, kind, subject: event.type }),
    line: 'aram',
    kind,
    weight,
    side,
    text,
    facts,
    at,
  };
}

/**
 * 三选一那一句的「过期判定」（`AR3` 第三条）：窗口只有 5–6 秒，60 秒前的候选推出去只是马后炮。
 * 判定写成纯函数，World 只负责在推送前调一次——测试因此不需要起假时钟。
 */
export function expiredCandidate(offeredAt: number, now: number, ttlMs = 60_000): boolean {
  return offeredAt > 0 && now - offeredAt > ttlMs;
}

/** 端到端延迟的写法：日志时刻 → 推送落地，目标是 ≤1.5 秒（§5.4）。 */
export function latencyText(ms: number): string {
  return `端到端 ${(ms / 1000).toFixed(1)} 秒${ms <= 1500 ? '' : '（超过 1.5 秒的目标，窗口可能已经过去）'}`;
}
