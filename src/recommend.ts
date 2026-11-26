/**
 * 英雄推荐（R2）：只回答「我方可选里有哪几个更值」，不回答「你该选谁」。
 *
 * 三条分支的取数与口径不同，所以分成三组函数，不做成一个万能入口：
 *   大乱斗 / 海克斯 → 我方可选 = 我当前 + 备战席 + 队友手上；依据是 aramhex 英雄榜
 *   排位 / 匹配     → 只给结构事实（位置空缺 + 客户端职业标签计数），峡谷没有可信胜率源
 *   局内            → 双方英雄各自的名次，供模型自己判断，不生成打法
 *
 * 共同前提：赛前对面取不全——大乱斗对面不公开，排位对面锁定后才出现。所以推荐一律以我方为视角，
 * 对面拿不到就明说，不推测。
 *
 * 硬规则（R2.4）：句式是「A 第 n 名、样本 m 局」，不是「选 A」；没有数据就不排强弱，
 * 每条结论都能追到当次取到的那一行与快照日期。
 */
import type { ChampSelectFacts, ChampSelectPlayer } from './champselect.ts';
import type { ChampionBook } from './champions.ts';
import { percent } from './format.ts';
import { positionLabel } from './modes.ts';
import type { AramhexCatalog, HeroStat } from './sources/aramhex.ts';

/** 我方可选里的一个英雄，`from` 记录它从哪儿来的，分组的时候要用。 */
export interface PoolEntry {
  championId: number;
  name: string;
  from: 'mine' | 'subset' | 'bench' | 'teammate';
}

export interface ChampionPool {
  mine: PoolEntry | null;
  /** 本轮候选（`subset-champion-list`）：系统给这一轮挑的名单，选人一开始就有。 */
  picks: PoolEntry[];
  /** 可用（`benchChampions`）：挑完之后能换上场的，界面上那一行「可用」。 */
  bench: PoolEntry[];
  /** 队友手上的英雄。换不换要队友同意，程序不点。 */
  teammates: PoolEntry[];
}

export interface RankedPoolEntry {
  entry: PoolEntry;
  stat: HeroStat;
}

/** 样本量的写法：过万换成「万局」，免得一行里出现七位数字。 */
export function sampleText(games: number): string {
  if (!Number.isFinite(games) || games <= 0) return '样本量未给';
  if (games >= 10_000) return `${(games / 10_000).toFixed(1)} 万局`;
  return `${Math.round(games)} 局`;
}

function nameOf(entry: { championId: number; name: string }): string {
  return entry.name || `id ${entry.championId}`;
}

/**
 * 大乱斗 / 海克斯的「我方可选」。按 id 去重，顺序是 我当前 → 本轮候选 → 可用 → 队友手上：
 * 同一个英雄出现在两处时只留靠前的那一处，免得同一句话里报两遍。
 *
 * 候选与可用是两件事，不再二选一：候选是「这一轮让你挑哪几个」，可用是「挑完还能换成谁」。
 * 合在一起会得出「候选里有 7 个可选」这种和界面不一致的说法。
 */
export function aramPool(select: ChampSelectFacts): ChampionPool {
  const seen = new Set<number>();
  const take = (championId: number | null, name: string, from: PoolEntry['from']): PoolEntry | null => {
    if (championId === null || championId <= 0) return null;
    if (seen.has(championId)) return null;
    seen.add(championId);
    return { championId, name, from };
  };
  const group = (
    list: Array<{ championId: number; name: string }>,
    from: PoolEntry['from'],
  ): PoolEntry[] => list.map((item) => take(item.championId, item.name, from)).filter((item): item is PoolEntry => item !== null);

  const mine = select.myChampion ? take(select.myChampion.championId, select.myChampion.championName, 'mine') : null;
  const picks = group(select.subset, 'subset');
  const bench = group(select.bench, 'bench');
  const teammates = select.self
    .filter((player) => !player.isLocal)
    .map((player) => take(player.championId, player.championName, 'teammate'))
    .filter((item): item is PoolEntry => item !== null);

  return { mine, picks, bench, teammates };
}

/** 池子里有榜上数据的按名次升序（1 最强），没数据的单独拿出来，交给调用方明说。 */
export function rankPool(
  pool: ChampionPool,
  catalog: AramhexCatalog,
): { ranked: RankedPoolEntry[]; missing: PoolEntry[] } {
  const all = [...(pool.mine ? [pool.mine] : []), ...pool.picks, ...pool.bench, ...pool.teammates];
  const ranked: RankedPoolEntry[] = [];
  const missing: PoolEntry[] = [];
  for (const entry of all) {
    const stat = catalog.hero(entry.championId);
    if (stat) ranked.push({ entry, stat });
    else missing.push(entry);
  }
  ranked.sort((a, b) => a.stat.rank - b.stat.rank);
  return { ranked, missing };
}

function groupLine(label: string, entries: PoolEntry[], hint = ''): string {
  if (entries.length === 0) return `· ${label}：没有`;
  return `· ${label}（${entries.length}）：${entries.map(nameOf).join('、')}${hint}`;
}

/** 一组里名次最高的那个（名次小 = 榜上更强）。组里一个都没收录时返回 null，不拿别的东西凑。 */
function bestOf(entries: readonly PoolEntry[], catalog: AramhexCatalog): RankedPoolEntry | null {
  let best: RankedPoolEntry | null = null;
  for (const entry of entries) {
    const stat = catalog.hero(entry.championId);
    if (stat && (best === null || stat.rank < best.stat.rank)) best = { entry, stat };
  }
  return best;
}

/**
 * 「我方可选」这一段。`catalog` 为 null 时只列名单，不排强弱——先有名单再有结论，
 * 不能因为榜没取到就把可选英雄也一起吞掉。
 *
 * 候选与可用分开列、分开比：候选是「这一轮让你挑哪几个」，可用是「挑完还能换成谁」。
 * 两处的结论都只报名次与样本，不给「选谁/换谁」的指令（Riot 对代做决策有限制）。
 */
export function poolLines(pool: ChampionPool, catalog: AramhexCatalog | null): string[] {
  const lines = ['我方可选（大乱斗赛前看不到对面，这里只有我方）：'];
  const mineStat = pool.mine && catalog ? catalog.hero(pool.mine.championId) : null;
  lines.push(
    `· 我当前：${pool.mine ? nameOf(pool.mine) : '客户端没给'}${
      mineStat ? `（第 ${mineStat.rank} 名，胜率 ${percent(mineStat.win)}）` : ''
    }`,
  );
  if (pool.picks.length > 0) lines.push(groupLine('本轮候选（系统给的）', pool.picks));
  if (pool.bench.length > 0) lines.push(groupLine('可用（能换上的）', pool.bench));
  if (pool.teammates.length > 0) lines.push(groupLine('队友手上的', pool.teammates, '（换人要看队友是否同意）'));
  if (pool.picks.length === 0 && pool.bench.length === 0 && pool.teammates.length === 0 && !pool.mine) {
    lines.push('· 这一轮客户端没给任何可选英雄，不给结论');
    return lines;
  }

  const dataset = catalog?.dataset ?? null;
  if (!catalog || !dataset) {
    lines.push('强度：英雄榜没取到，只列可选，不排强弱。');
    return lines;
  }

  const { ranked, missing } = rankPool(pool, catalog);
  if (ranked.length === 0) {
    lines.push(`榜上没收录：${missing.map(nameOf).join('、')}（上游还没统计到，不给强弱结论）`);
    return lines;
  }

  const date = dataset.snapshotAt ? dataset.snapshotAt.slice(0, 10) : '快照时间未给';
  lines.push(`依据（大乱斗榜 ${dataset.patch}，快照 ${date}，不是指令）：`);
  for (const [index, { entry, stat }] of ranked.slice(0, 3).entries()) {
    const low = stat.lowSample ? '，样本偏少，别当结论' : '';
    lines.push(
      `${index + 1}. ${nameOf(entry)} 第 ${stat.rank} 名（胜率 ${percent(stat.win)}，${sampleText(stat.games)}${low}）`,
    );
  }
  if (missing.length > 0) {
    lines.push(`榜上没收录：${missing.map(nameOf).join('、')}（上游还没统计到，不给强弱结论）`);
  }

  // 候选到手时先回答「这几个里谁名次最高」；可用到手后再回答「换谁比现在强」。
  const bestPick = bestOf(pool.picks, catalog);
  if (bestPick) {
    lines.push(
      `· 候选里名次最高的：${nameOf(bestPick.entry)} 第 ${bestPick.stat.rank} 名（胜率 ${percent(bestPick.stat.win)}，${sampleText(
        bestPick.stat.games,
      )}）`,
    );
  }
  const bestBench = bestOf(pool.bench, catalog);
  if (bestBench) {
    lines.push(
      `· 可用里名次最高的：${nameOf(bestBench.entry)} 第 ${bestBench.stat.rank} 名（胜率 ${percent(bestBench.stat.win)}，${sampleText(
        bestBench.stat.games,
      )}）`,
    );
  }
  if (mineStat && pool.bench.length > 0) {
    const better = pool.bench
      .flatMap((entry) => {
        const stat = catalog.hero(entry.championId);
        return stat && stat.rank < mineStat.rank ? [{ entry, stat }] : [];
      })
      .sort((a, b) => a.stat.rank - b.stat.rank);
    lines.push(
      better.length > 0
        ? `· 可用里名次比「我当前」更好的：${better
            .slice(0, 3)
            .map((row) => `${nameOf(row.entry)}（第 ${row.stat.rank} 名）`)
            .join('、')}——名次小的在榜上更强，换不换你自己判断`
        : '· 可用里没有名次比「我当前」更好的',
    );
  }
  return lines;
}

/** 客户端职业标签里，可以算作「前排」的那两个。标签不等于实际出装，所以要一起说明。 */
const FRONT_LINE_ROLES = ['tank', 'fighter'];

function roleNames(players: readonly ChampSelectPlayer[], role: string): string[] {
  return players.filter((player) => player.roleTags.includes(role)).map((player) => player.championName || `id ${player.championId}`);
}

/**
 * 排位 / 匹配的阵容结构。只数客户端给的职业标签，不推断伤害类型、不引用任何胜率：
 * 峡谷这一档没有可信的公开胜率源（M3.1），编一个数字比不给更有害。
 */
export function riftStructureLines(select: ChampSelectFacts): string[] {
  const picked = select.self.filter((player) => player.championId !== null);
  if (picked.length === 0) return ['阵容结构：己方还没选人，没有结构可看。'];

  const lines: string[] = ['阵容结构（按客户端职业标签统计，标签不等于实际出装）：'];

  const front = FRONT_LINE_ROLES.flatMap((role) => roleNames(picked, role));
  lines.push(
    front.length > 0
      ? `· 前排（坦克/战士标签）：${[...new Set(front)].join('、')}`
      : '· 前排：已选里没有坦克或战士标签',
  );

  const mages = roleNames(picked, 'mage');
  lines.push(
    mages.length === 0
      ? '· 法师标签：一个都还没有'
      : mages.length === 1
        ? `· 法师标签只有一处：${mages[0]}（法术输出是否够，取决于实际出装）`
        : `· 法师标签 ${mages.length} 处：${mages.join('、')}`,
  );

  const marksmen = roleNames(picked, 'marksman');
  lines.push(marksmen.length === 0 ? '· 射手标签：一个都还没有' : `· 射手标签：${marksmen.join('、')}`);

  const supports = roleNames(picked, 'support');
  if (supports.length === 0) lines.push('· 辅助标签：一个都还没有');

  if (select.openPositions.length > 0) {
    lines.push(`· 还没定人的位置：${select.openPositions.map(positionLabel).join('、')}`);
  }
  lines.push(`· 已选 ${picked.length} 人；对面只有锁定后才出现在会话里，这里不推测`);
  return lines;
}

export interface NamedChampion {
  championName: string;
}

/**
 * 局内的双方强度（R2.3）。只把榜上的名次摆出来，不做「打谁、怎么打」的方案：
 * 对位判断留给模型，模型手上还有 KDA / 装备 / 经济这些这里没有的东西。
 *
 * 认不出英雄（英雄表没取到）或榜上没有时，明说不评价强弱，不拿别的东西凑。
 */
export function inMatchStrengthLines(
  self: readonly NamedChampion[],
  enemy: readonly NamedChampion[],
  catalog: AramhexCatalog | null,
  book: ChampionBook | null,
): string[] {
  if (!catalog || !catalog.dataset) return [];
  if (!book) return ['强度：英雄表没取到，认不出英雄 id，不评价强弱。'];

  const statOf = (player: NamedChampion): HeroStat | null => {
    const info = book.byAlias(player.championName);
    return info ? catalog.hero(info.id) : null;
  };
  const best = (players: readonly NamedChampion[]): { stat: HeroStat } | null => {
    let pick: HeroStat | null = null;
    for (const player of players) {
      const stat = statOf(player);
      if (stat && (pick === null || stat.rank < pick.rank)) pick = stat;
    }
    return pick ? { stat: pick } : null;
  };

  const mine = best(self);
  const theirs = best(enemy);
  if (!mine && !theirs) return ['强度：双方的英雄在榜上都没收录，不评价强弱。'];

  const describe = (stat: HeroStat): string =>
    `${stat.name} 第 ${stat.rank} 名（胜率 ${percent(stat.win)}，${sampleText(stat.games)}${stat.lowSample ? '，样本偏少' : ''}）`;
  const parts: string[] = [];
  if (mine) parts.push(`己方最好的：${describe(mine.stat)}`);
  if (theirs) parts.push(`对方最好的：${describe(theirs.stat)}`);
  if (mine && theirs) {
    const gap = Math.abs(mine.stat.rank - theirs.stat.rank);
    parts.push(`名次差 ${gap} 位（名次小的在榜上更强）`);
  }
  return [`强度（大乱斗榜 ${catalog.dataset.patch}）：${parts.join('；')}`];
}
