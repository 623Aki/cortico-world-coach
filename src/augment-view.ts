/**
 * 三选一与名单的展示层：把「三张牌 + 十个人」压成给模型看的几行。
 *
 * 抽成纯函数的原因：这里的口径改过两次（位号从 0 起、只有自己一个英雄），而它又是最容易悄悄退化的
 * 地方——放在 World 里就只能靠起一个假客户端去断言文本。
 */
import type { RosterPlayer } from './icreate.ts';
import type { AramhexCatalog } from './sources/aramhex.ts';
import type { AugmentCatalog, AugmentInfo } from './sources/augments.ts';
import { isAnvilDesc, isAnvilName, joinNames, percent, slotLabel, sourceLine, versionNote } from './format.ts';

/**
 * 这一张是不是锻造器类（`AR10`）。日志名、中文名、效果说明三处任一命中即算：
 * 三张 `ARAM_Stats*` 的说明写着「获得 N 个【属性锻造器】」，牌名看不出来，说明看得出来。
 */
export function isAnvilCandidate(name: string, info: AugmentInfo | null): boolean {
  if (isAnvilName(name)) return true;
  if (!info) return false;
  return isAnvilName(info.apiName) || isAnvilName(info.nameCn) || isAnvilDesc(info.desc);
}

/** 十人名单分边。`null` 表示没有本地玩家标记，分不出敌我——这时不猜。 */
export function splitSides(players: readonly RosterPlayer[]): {
  selfTeamId: number | null;
  self: RosterPlayer[];
  enemy: RosterPlayer[];
} {
  const local = players.find((player) => player.isLocal);
  if (!local) return { selfTeamId: null, self: [], enemy: [] };
  return {
    selfTeamId: local.teamId,
    self: players.filter((player) => player.teamId === local.teamId),
    enemy: players.filter((player) => player.teamId !== local.teamId),
  };
}

/** 双方英雄各一行。拿不到名单时明说，不补空位。 */
export function rosterLines(players: readonly RosterPlayer[]): string[] {
  if (players.length === 0) return ['双方英雄：客户端没给（631 名单还没读到）'];
  const { selfTeamId, self, enemy } = splitSides(players);
  if (selfTeamId === null) {
    return [`十人名单（没有本地玩家标记，分不出敌我）：${joinNames(players.map((player) => player.heroName), 10)}`];
  }
  const line = (title: string, list: RosterPlayer[]): string =>
    `${title}（${list.length}）：${list.length > 0 ? joinNames(list.map((player) => player.heroName), 5) : '客户端没给'}`;
  return [line('己方', self), line('对方', enemy)];
}

/** 一条候选在「本英雄」与「全局」两个口径下的说法。 */
function candidateLine(
  slot: number,
  name: string,
  info: AugmentInfo | null,
  heroWin: { win: number; games: number; lowSample: boolean } | null,
  hasCatalog: boolean,
  hideWinRates = false,
): { text: string; score: number | null; basis: 'hero' | 'global' | null } {
  if (!info) {
    return { text: `${slotLabel(slot)} ${name}（没取到资料表）`, score: null, basis: null };
  }
  const display = info.nameCn || name;
  // 锻造器：列出来（这是这一轮的事实），但明确说不参与排序，也不给名次——它本来就不是一道题。
  if (isAnvilCandidate(name, info)) {
    return { text: `${slotLabel(slot)} ${display}｜锻造器：不参与排序（后期买得到，选它不构成决策）`, score: null, basis: null };
  }
  const level = info.level === 'prismatic' ? '棱彩' : info.level === 'gold' ? '金' : info.level === 'silver' ? '银' : '';
  const head = level ? `${display}（${level}）` : display;

  // 合规模式：Riot 的 LoL 政策禁止在任何网站 / 应用 / 覆盖层里展示强化胜率，
  // 所以名次（由胜率算出来的）也一起去掉，只留样本量与选取率这类非胜率字段。
  if (hideWinRates) {
    const sample = heroWin ? `本英雄 ${heroWin.games} 局` : '';
    const pick = info.pick === null ? '' : `选取 ${percent(info.pick)}`;
    const tail = [sample, pick].filter((part) => part.length > 0).join('，');
    return {
      text: `${slotLabel(slot)} ${head}${tail ? `｜${tail}` : ''}｜合规模式：不显示胜率与名次`,
      score: null,
      basis: null,
    };
  }

  const heroPart = heroWin
    ? `本英雄 胜率 ${percent(heroWin.win)}（${heroWin.games} 局${heroWin.lowSample ? '，样本偏少' : ''}）`
    : '本英雄数据没取到';
  const globalPart =
    info.win === null || info.winRank === null
      ? `全局榜上没有这一条${hasCatalog ? '' : '（榜也没取到）'}`
      : `全局 胜率 ${percent(info.win)}，第 ${info.winRank} 名`;
  const pickPart = info.pick === null ? '' : `，选取 ${percent(info.pick)}`;
  return { text: `${slotLabel(slot)} ${head}｜${heroPart}｜${globalPart}${pickPart}`, score: heroWin?.win ?? info.win, basis: heroWin ? 'hero' : info.win !== null ? 'global' : null };
}

export interface AugmentViewInput {
  candidates: readonly string[];
  catalog: AugmentCatalog | null;
  aramhex: AramhexCatalog | null;
  /** 本局英雄的数值 id；没有就退回全局口径。 */
  championId: number | null;
  /** 本局英雄的 api 名，只用于标题。 */
  heroName: string;
  roster: readonly RosterPlayer[];
  /** 客户端版本，用来和数据源的版本对一下。 */
  clientPatch?: string;
  /** 合规模式：隐藏强化胜率与名次（对外发布前必须打开）。 */
  hideWinRates?: boolean;
}

/**
 * 三选一正文：三张牌各自的英雄内 / 全局战绩，一句排序，一段双方名单，一行数据说明。
 * 排序优先用本英雄口径（三张都有才用），否则退回全局；两个口径都不全就不排序。
 */
export function augmentLines(input: AugmentViewInput): string[] {
  const { candidates, catalog, aramhex, championId } = input;
  const who = input.heroName ? `（${input.heroName}）` : '';
  const lines: string[] = [`三选一${who}：`];

  const scored: Array<{ slot: number; score: number; basis: 'hero' | 'global' }> = [];
  let anvils = 0;
  candidates.forEach((name, slot) => {
    const info = catalog?.get(name) ?? null;
    const isAnvil = isAnvilCandidate(name, info);
    if (isAnvil) anvils += 1;
    const augmentId = info?.id ?? null;
    const heroWin = aramhex && championId !== null && augmentId !== null
      ? aramhex.heroAugment(championId, augmentId)
      : null;
    const line = candidateLine(slot, name, info, heroWin, catalog !== null, input.hideWinRates === true);
    lines.push(`· ${line.text}`);
    if (line.score !== null && line.basis !== null) scored.push({ slot, score: line.score, basis: line.basis });
  });

  // 三张全是锻造器：这一轮没有题可做。说清楚，而不是硬排一个名次。
  if (anvils === candidates.length && candidates.length > 0) {
    lines.push('三张都是锻造器类：不排序、不播报（后期买得到，选哪个都行）。');
    lines.push(...rosterLines(input.roster));
    return lines;
  }

  // 只用同一口径比较：英雄内混着全局比，会把「英雄少样本」当成「牌弱」。
  // 分母用「能参与排序的张数」——锻造器那张永远没有分数，用它当分母会让整轮排不出来。
  const eligible = candidates.length - anvils;
  for (const basis of ['hero', 'global'] as const) {
    const pool = scored.filter((item) => item.basis === basis);
    if (pool.length !== eligible || pool.length < 2) continue;
    const best = pool.reduce((a, b) => (b.score > a.score ? b : a));
    const gap = (best.score - Math.min(...pool.map((item) => item.score))) * 100;
    const scope = basis === 'hero' ? '本英雄口径' : '全局口径';
    const anvilNote = anvils > 0 ? '（锻造器不参与）' : '';
    lines.push(
      `${scope}下胜率最高的是 ${slotLabel(best.slot)}${anvilNote}${
        gap < 1.5 ? '，可比的几张差别很小（不到 1.5 个百分点），按手感与阵容选' : `，比最低的高 ${gap.toFixed(1)} 个百分点`
      }；这里只排序，不是指令。`,
    );
    break;
  }

  if (aramhex && championId !== null && aramhex.matrixNote && !aramhex.matrixNote.startsWith('英雄 × 强化 ')) {
    lines.push(`口径：${aramhex.matrixNote}`);
  }

  const mismatch = input.clientPatch && aramhex?.dataset ? versionNote(input.clientPatch, aramhex.dataset.patch) : null;
  if (mismatch) lines.push(mismatch);

  lines.push(...rosterLines(input.roster));
  lines.push(`资料：${catalog?.note ?? '没取资料（worlds.coach.onlineTables 关着，或两个表都没连上）'}`);
  if (catalog) lines.push(sourceLine(catalog.sources));
  if (aramhex) {
    lines.push(`英雄数据：${aramhex.note}`);
    lines.push(sourceLine(aramhex.sources));
  }
  return lines;
}

/** 已选之后的那一行，位号同样是 1-based。 */
export function pickedLine(
  index: number,
  name: string | null,
  catalog: AugmentCatalog | null,
  aramhex: AramhexCatalog | null,
  championId: number | null,
  heroName: string,
  hideWinRates = false,
): string {
  const info = name ? catalog?.get(name) ?? null : null;
  const heroWin = info && aramhex && championId !== null && info.id !== null
    ? aramhex.heroAugment(championId, info.id)
    : null;
  const line = candidateLine(index, name ?? '', info, heroWin, catalog !== null, hideWinRates);
  const who = heroName ? `（${heroName}）` : '';
  return name ? `已选${who}：${line.text}` : `已选${who}：${slotLabel(index)}（当时那一格是空的）`;
}
