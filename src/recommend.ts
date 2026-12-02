/**
 * 英雄推荐（R2）：只回答「我方可选里有哪几个更值」，不回答「你该选谁」。
 *
 * 三条分支的取数与口径不同，所以分成三组函数，不做成一个万能入口：
 *   大乱斗 / 海克斯 → 我方可选 = 我当前 + 备战席 + 队友手上；依据是 aramhex 英雄榜
 *   排位 / 匹配     → 我这一路的强弱与禁用参考，依据是 101 的峡谷分路榜；阵容结构单独一段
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
import { laneLabel, type RiftHeroStat, type RiftRankCatalog } from './sources/rift-rank.ts';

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

/** BP 的两种视角：开局讲「这一路谁强、禁谁」；轮到我时讲「按双方现在已出的阵容挑谁」。 */
export type BanPickFocus = 'draft' | 'pick';

function roleNames(players: readonly ChampSelectPlayer[], role: string): string[] {
  return players.filter((player) => player.roleTags.includes(role)).map((player) => player.championName || `id ${player.championId}`);
}

/**
 * 「对面这一手谁在榜上被标着克制」。
 *
 * 只比同一路：101 的克制字段是分路内统计的，拿上路的数据去说中路是错的。对面这一路还没锁就
 * 返回空数组——没有对手就没有对位，不按「对面最强的那个」凑一句。
 */
function counterLines(
  select: ChampSelectFacts,
  board: { rows: RiftHeroStat[] },
  nameOf: (id: number) => string,
  taken: ReadonlySet<number>,
): string[] {
  const local = select.self.find((player) => player.isLocal) ?? null;
  const position = local?.position ?? '';
  if (!position) return [];
  const opponent = select.enemy.find((player) => player.position === position && player.championId !== null && player.locked);
  if (!opponent || opponent.championId === null) return [];
  const enemyId = opponent.championId;
  const enemyName = opponent.championName || nameOf(enemyId);
  const rows = board.rows.filter((row) => row.counters.includes(enemyId) && !taken.has(row.championId));
  if (rows.length === 0) {
    return [`· 对面${positionLabel(position)}已锁 ${enemyName}：本路榜上没有标着克制它的英雄——榜没给，不等于打不过`];
  }
  return [
    `· 对面${positionLabel(position)}已锁 ${enemyName}：本路榜上标着克制它、还没被禁的 ${rows
      .slice(0, 3)
      .map((row) => `${nameOf(row.championId)}（第 ${row.rank}，胜率 ${percent(row.win)}）`)
      .join('、')}——榜单自己的克制字段，只对同一路成立`,
  ];
}

/**
 * 「己方还缺什么」→ 榜上还拿得到谁。
 *
 * 只看两个缺口：前排（坦克 / 战士标签）与法术（法师标签）。标签不等于实际出装，所以措辞是
 * 「还没有这个标签」，不是「没有前排」。缺哪条说哪条，两条都缺就两条都说，一条不缺就一条不说。
 */
function gapLines(
  select: ChampSelectFacts,
  board: { rows: RiftHeroStat[] },
  nameOf: (id: number) => string,
  taken: ReadonlySet<number>,
  book: ChampionBook | null,
): string[] {
  if (!book) return [];
  const picked = select.self.filter((player) => player.championId !== null);
  if (picked.length === 0) return [];
  const roles = new Set(picked.flatMap((player) => player.roleTags));
  const out: string[] = [];
  const has = (row: RiftHeroStat, tags: readonly string[]): boolean =>
    (book.byId(row.championId)?.roles ?? []).some((role) => tags.includes(role));

  if (!FRONT_LINE_ROLES.some((role) => roles.has(role))) {
    const rows = board.rows.filter((row) => !taken.has(row.championId) && has(row, FRONT_LINE_ROLES));
    out.push(
      rows.length > 0
        ? `· 己方还没有坦克或战士标签：榜上还没被禁的前排有 ${rows
            .slice(0, 3)
            .map((row) => `${nameOf(row.championId)}（第 ${row.rank}）`)
            .join('、')}`
        : '· 己方还没有坦克或战士标签；这一路榜上也没剩前排，名单给不出',
    );
  }
  if (!roles.has('mage')) {
    const rows = board.rows.filter((row) => !taken.has(row.championId) && has(row, ['mage']));
    if (rows.length > 0) {
      out.push(
        `· 己方还没有法师标签：榜上还没被禁的法师有 ${rows
          .slice(0, 3)
          .map((row) => `${nameOf(row.championId)}（第 ${row.rank}）`)
          .join('、')}`,
      );
    }
  }
  return out;
}

/**
 * 峡谷 BP 的禁用与选择参考（`R2.5`）。
 *
 * 数据来自 101 的分路榜（`sources/rift-rank.ts`），所以这一段只做三件事：
 *   1. 把我这一路的强弱摆出来（榜前五）；
 *   2. 回答「我现在这个英雄在本路排第几」；
 *   3. 给两组可以自己筛的名单——还没被禁的榜上最强、还没被禁的禁用率最高。
 *
 * `focus === 'pick'`（轮到我这手）换一套内容：榜前五与禁用率不再有用（禁人已经结束），
 * 改成「对面这一手谁克制」与「己方缺什么标签、榜上还剩谁」。两套都不写「禁 A、选 B」
 * （`R2.4`）：这是赛前静态数据的陈列，不是代做决策。
 *
 * 已经禁掉、已经锁掉的英雄从名单里剔掉，否则说出来的名字在界面上已经点不了了。
 * `catalog` 为 null 时返回空数组，由建议层统一说「榜没取到」。
 */
export function riftBanPickLines(
  select: ChampSelectFacts | null,
  catalog: RiftRankCatalog | null,
  book: ChampionBook | null,
  focus: BanPickFocus = 'draft',
): string[] {
  const board = catalog?.board ?? null;
  if (!board || board.rows.length === 0) return [];

  const nameOf = (championId: number): string => book?.byId(championId)?.name || `id ${championId}`;
  const live = catalog as RiftRankCatalog;

  const lines: string[] =
    focus === 'pick'
      ? [`峡谷英雄榜（${laneLabel(board.lane)}榜，按现在已出的阵容，不是指令）：`]
      : [`峡谷英雄榜（${laneLabel(board.lane)}榜，不是指令）：`];

  if (focus === 'draft') {
    lines.push(
      `· 榜前五：${live
        .top(5)
        .map((row) => `${nameOf(row.championId)}（${row.tier || '档位未给'}，胜率 ${percent(row.win)}）`)
        .join('、')}`,
    );
    if (!select) {
      lines.push('· 还没进选人会话，所以只给榜，不给禁用与选择的名单');
      return lines;
    }
  } else if (!select) {
    return lines;
  }

  // 已禁 + 已锁：这两类英雄在界面上已经点不了了，名单里必须剔掉。
  const taken = new Set<number>([...select.bansSelf, ...select.bansEnemy]);
  for (const player of [...select.self, ...select.enemy]) {
    if (player.championId !== null) taken.add(player.championId);
  }
  const free = board.rows.filter((row) => !taken.has(row.championId));

  const local = select.self.find((player) => player.isLocal) ?? null;
  const mine = local?.championId ?? null;
  if (mine !== null) {
    const stat = live.hero(mine);
    lines.push(
      stat
        ? `· 你现在这个 ${nameOf(mine)}：${laneLabel(board.lane)}榜第 ${stat.rank} 名（${stat.tier || '档位未给'}，胜率 ${percent(
            stat.win,
          )}，禁用 ${percent(stat.ban)}）`
        : `· 你现在这个 ${nameOf(mine)}：${laneLabel(board.lane)}榜上没有收录（可能是新英雄或这一路样本太少），不给强弱结论`,
    );
  } else if (local) {
    lines.push(
      focus === 'pick'
        ? '· 你这一格还没选：下面是按当前阵容能挑的名字'
        : '· 你这一格还没选；本路榜前五见上，禁用与选择的名单见下',
    );
  }

  // 轮到我这一手：先给「按对面这一手挑谁」「按己方缺口挑谁」，这两条是这一拍最该看的。
  if (focus === 'pick') {
    lines.push(...counterLines(select, board, nameOf, taken));
    lines.push(...gapLines(select, board, nameOf, taken, book));
  }

  const strongest = free.slice(0, 3);
  if (strongest.length > 0) {
    lines.push(
      `· 还没被禁、也还没被选的榜上最强三个：${strongest
        .map((row) => `${nameOf(row.championId)}（第 ${row.rank}，胜率 ${percent(row.win)}）`)
        .join('、')}`,
    );
  } else {
    lines.push('· 榜上的英雄都已经被禁或被选了，这一路的名单给不出');
  }

  if (focus === 'draft') {
    const mostBanned = [...free].sort((a, b) => b.ban - a.ban).slice(0, 3);
    const banned = mostBanned.filter((row) => row.ban > 0);
    if (banned.length > 0) {
      lines.push(
        `· 还没被禁的里面，禁用率最高的三个：${banned
          .map((row) => `${nameOf(row.championId)}（禁用 ${percent(row.ban)}，胜率 ${percent(row.win)}）`)
          .join('、')}——对面通常也按这个顺序禁`,
      );
    }
  }

  const enemyLocked = select.enemy.filter((player) => player.championId !== null);
  if (enemyLocked.length > 0) {
    const parts = enemyLocked.map((player) => {
      const stat = live.hero(player.championId);
      const name = player.championName || nameOf(player.championId as number);
      return stat ? `${name}（第 ${stat.rank}，胜率 ${percent(stat.win)}）` : `${name}（榜上没收录）`;
    });
    lines.push(`· 对面已锁：${parts.join('、')}；这是同一路榜的名次，跨路比较没有意义`);
  }
  return lines;
}

/** 一侧阵容的一句话：前排 / 法师 / 射手各是谁。没有就明说没有，不省略。 */
function sideStructure(players: readonly ChampSelectPlayer[]): string[] {
  const picked = players.filter((player) => player.championId !== null);
  if (picked.length === 0) return ['还没锁人'];
  const front = FRONT_LINE_ROLES.flatMap((role) => roleNames(picked, role));
  const mages = roleNames(picked, 'mage');
  const marksmen = roleNames(picked, 'marksman');
  const parts: string[] = [];
  parts.push(front.length > 0 ? `前排 ${[...new Set(front)].join('、')}` : '没有坦克/战士标签');
  parts.push(mages.length > 0 ? `法师 ${mages.join('、')}` : '没有法师标签');
  parts.push(marksmen.length > 0 ? `射手 ${marksmen.join('、')}` : '没有射手标签');
  // 「已选」而不是「已锁」：`championId` 非空也可能只是选中没锁，说成已锁就多了一句猜测。
  return [`${picked.length} 人已选：${parts.join('；')}`];
}

/**
 * 阵容分析（`R2.5` 的赛后一段）：BP 结束到载入完成之间推一次。
 *
 * 双方各一句结构，再加三条「还缺什么」：己方缺口、对面对我方的标签威胁、未定位置。
 * 只数客户端给的职业标签，不推断伤害类型、不引用胜率——强度在上面的分路榜，两件事分开讲
 * 才不会把「标签」当成「强度」。对面只有锁定后才会出现在会话里，没锁就写没锁，不推测。
 */
export function riftStructureLines(select: ChampSelectFacts): string[] {
  const lines: string[] = ['阵容分析（按客户端职业标签统计，标签不等于实际出装）：'];
  if (select.self.every((player) => player.championId === null) && select.enemy.every((player) => player.championId === null)) {
    lines.push('· 双方都还没锁人，这一拍没有结构可看');
    return lines;
  }
  lines.push(`· 己方 ${sideStructure(select.self).join('')}`);
  lines.push(`· 对方 ${sideStructure(select.enemy).join('')}`);

  const mine = select.self.filter((player) => player.championId !== null);
  if (mine.length > 0) {
    const roles = new Set(mine.flatMap((player) => player.roleTags));
    if (!FRONT_LINE_ROLES.some((role) => roles.has(role))) lines.push('· 己方缺口：没有坦克或战士标签的前排');
    else if (!roles.has('mage')) lines.push('· 己方缺口：没有法师标签');
  }

  const enemy = select.enemy.filter((player) => player.championId !== null);
  if (enemy.length > 0) {
    const assassins = roleNames(enemy, 'assassin');
    const tanks = roleNames(enemy, 'tank');
    if (assassins.length >= 2) lines.push(`· 对面刺客标签 ${assassins.length} 个：${assassins.join('、')}`);
    else if (tanks.length >= 2) lines.push(`· 对面坦克标签 ${tanks.length} 个：${tanks.join('、')}`);
  }

  if (select.openPositions.length > 0) {
    lines.push(`· 己方还没定人的位置：${select.openPositions.map(positionLabel).join('、')}`);
  }
  // 只数会话里真有格子的人：对面只锁了一格时，说「五格都已锁定」就是错的。
  const unlockedEnemy = select.enemy.filter((player) => player.championId === null).length;
  lines.push(
    unlockedEnemy > 0
      ? `· 双方已选：己方 ${mine.length} 人、对方 ${enemy.length} 人；对方还有 ${unlockedEnemy} 格没锁，锁定后才出现在会话里`
      : `· 双方已选：己方 ${mine.length} 人、对方 ${enemy.length} 人`,
  );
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
