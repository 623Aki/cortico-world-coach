/**
 * 赛前建议：按队列分档，只用当次取到的数据说话。
 *
 * 分档的依据是「有没有可信数据源」，不是「想不想给」：
 *   mayhem / aram → 强化全局榜（101）+ 英雄强弱（aramhex）+ 我方备战席（LCU 选人）
 *   ranked / normal → 峡谷分路榜（101 `lol_101strategy`）+ 选人事实，禁用与选择只给名单不给指令
 *   tft            → 阵容榜走 M5，没做完就明说没有
 *
 * 三条硬规则（M3.4）：
 *   1. 只给判断与依据，不给操作指令（Riot 对「代做决策」有明确限制）。
 *   2. 包里不存版本相关的推荐名单，所有结论都来自这一次的取数。
 *   3. 数据缺失或过期时先说这件事，再说能说什么——不拿旧数据凑。
 */
import type { AramhexCatalog } from './sources/aramhex.ts';
import type { AugmentCatalog } from './sources/augments.ts';
import type { RiftRankCatalog } from './sources/rift-rank.ts';
import { ARAMHEX_LICENSE } from './sources/aramhex.ts';
import { champSelectLines, type ChampSelectFacts } from './champselect.ts';
import type { ChampionBook } from './champions.ts';
import { percent, slotLabel, sourceLine, versionNote } from './format.ts';
import { kindLabel, modeLabel, phaseLabel, type QueueKind, type SessionSnapshot } from './modes.ts';
import { aramPool, poolLines, riftBanPickLines, riftStructureLines, type BanPickFocus } from './recommend.ts';

export type AdviceRoute = 'mayhem' | 'aram' | 'rift' | 'tft' | 'none';

/**
 * 队列 → 数据档。同档的两个队列共用一套数据源，所以这里只分五档，不跟着队列枚举走。
 */
export function routeOf(kind: QueueKind): AdviceRoute {
  switch (kind) {
    case 'mayhem':
      return 'mayhem';
    case 'aram':
      return 'aram';
    case 'ranked-solo':
    case 'ranked-flex':
    case 'normal':
      return 'rift';
    case 'tft-ranked':
    case 'tft-normal':
    case 'tft-other':
      return 'tft';
    default:
      return 'none';
  }
}

export interface AdviceInput {
  facts: SessionSnapshot;
  /** 强化全局榜；没取到就是 null。 */
  catalog?: AugmentCatalog | null;
  /** 英雄强弱与英雄 × 强化；`null` 表示这一档不用。 */
  aramhex?: AramhexCatalog | null;
  /** 峡谷分路榜（101）；只在 ranked / normal 这一档用，没取到就是 null。 */
  riftRank?: RiftRankCatalog | null;
  /** 当前关心的英雄 id（选人阶段来自 LCU，局内来自 631 名单反查）。 */
  championId?: number | null;
  /** 模型显式问的英雄名（别名或中文名），用来覆盖上面那个 id。 */
  champion?: string;
  /** 选人事实；不在选人阶段就是 null。 */
  champSelect?: ChampSelectFacts | null;
  book?: ChampionBook | null;
  /** 现在场上的三个强化候选（海克斯）。 */
  candidates?: readonly string[];
  /** 合规模式：隐藏强化胜率与名次。 */
  hideWinRates?: boolean;
}

function header(input: AdviceInput): string[] {
  const { facts } = input;
  const mode = modeLabel(facts.gameMode);
  const kind = kindLabel(facts.queueKind);
  // 大乱斗与海克斯的模式名和队列档名是同一个词，别写成「极地大乱斗（极地大乱斗）」。
  return [`模式：${mode === kind ? mode : `${mode}（${kind}）`}`, `版本：${facts.patch || '客户端没给'}`];
}

/** 把「用户问的英雄」解析成 id：先后按别名、再按中文名，都认不出就算没问。 */
function resolveChampion(input: AdviceInput): number | null {
  const asked = input.champion?.trim();
  if (asked && input.book) {
    const byAlias = input.book.byAlias(asked);
    if (byAlias) return byAlias.id;
    const byName = input.champSelect?.self.find((player) => player.championName === asked);
    if (byName?.championId) return byName.championId;
  }
  return input.championId ?? null;
}

/** 英雄强弱那一条：名次、胜率、样本量、低样本提示。没有这条数据就返回 null。 */
function heroStrengthLine(aramhex: AramhexCatalog, championId: number): string | null {
  const stat = aramhex.hero(championId);
  if (!stat) return null;
  const sample = stat.games > 0 ? `${stat.games} 局` : '样本量未给';
  const low = stat.lowSample ? '，样本偏少，别当结论' : '';
  return `${stat.name || `英雄 ${championId}`} 在大乱斗排第 ${stat.rank} 名，胜率 ${percent(stat.win)}，选取 ${percent(
    stat.pick,
  )}，${sample}${low}`;
}

/** 榜上最强的三个英雄，作为「本模式当前强势英雄」的事实。 */
function topHeroLine(aramhex: AramhexCatalog): string | null {
  const heroes = aramhex.top?.(3) ?? [];
  if (heroes.length === 0) return null;
  return `本模式当前名次最高的三个：${heroes
    .map((hero) => `${hero.name}（第 ${hero.rank}，胜率 ${percent(hero.win)}）`)
    .join('、')}`;
}

function augmentCandidateLine(
  catalog: AugmentCatalog | null | undefined,
  candidates: readonly string[],
  hideWinRates = false,
): string | null {
  if (!catalog || candidates.length === 0) return null;
  if (hideWinRates) {
    const names = candidates.map((name, slot) => {
      const info = catalog.get(name);
      const level = info.level === 'prismatic' ? '棱彩' : info.level === 'gold' ? '金' : info.level === 'silver' ? '银' : '';
      return `${slotLabel(slot)} ${info.nameCn || name}${level ? `（${level}）` : ''}`;
    });
    return `这三张：${names.join('；')}。合规模式：不显示强化胜率与名次，所以不排序`;
  }
  const scored = candidates.map((name, slot) => ({ name, slot, info: catalog.get(name) }));
  const rated = scored.filter((item) => item.info.win !== null);
  if (rated.length === 0) return null;
  const best = rated.reduce((a, b) => ((b.info.win ?? 0) > (a.info.win ?? 0) ? b : a));
  const parts = scored.map((item) =>
    item.info.win === null
      ? `${slotLabel(item.slot)} ${item.info.nameCn || item.name}（榜上没有）`
      : `${slotLabel(item.slot)} ${item.info.nameCn || item.name}（胜率 ${percent(item.info.win)}，第 ${
          item.info.winRank ?? '?'
        } 名）`,
  );
  return `这三张的全局榜：${parts.join('；')}。其中全局胜率最高的是 ${slotLabel(best.slot)}；这是全局口径，不是本英雄口径`;
}

/** 「这一档没有数据」时的说明，按档写清楚缺什么。 */
function noDataLines(route: AdviceRoute): string[] {
  if (route === 'rift') {
    return [
      '数据：101 的峡谷分路榜这一轮没取到，所以只给选人事实，不给强弱与禁用排序。',
      '不拿大乱斗的数据凑峡谷——两边的英雄强度不是一回事。',
    ];
  }
  if (route === 'tft') {
    return ['数据：云顶阵容榜还没接（M5 未完成），这一档暂时没有可给的内容。'];
  }
  return ['数据：这一档没有对应的数据源，只能说出正在打什么。'];
}

/** 池子里有没有这个英雄：模型显式问的那个可能不在池子里（队友没拿到、或对面），要单独回答。 */
function poolHas(pool: ReturnType<typeof aramPool>, championId: number): boolean {
  if (pool.mine?.championId === championId) return true;
  return [...pool.picks, ...pool.bench, ...pool.teammates].some((entry) => entry.championId === championId);
}

/**
 * 建议正文。先用事实把局面讲清楚，再给能追到数据行的依据；没有依据的条目直接不写。
 */
export function adviceLines(input: AdviceInput): string[] {
  const route = routeOf(input.facts.queueKind);
  const lines: string[] = [...header(input)];

  // 赛前建议只在进对局之前给：大厅里说了也没用，局内该用 coach_live。
  if (input.facts.phase !== 'ChampSelect' && input.facts.phase !== 'GameStart') {
    lines.push('');
    lines.push(`现在不在选人阶段（${phaseLabel(input.facts.phase)}）：赛前建议只在选人时给，进了对局用 coach_live。`);
    return lines;
  }

  const mismatch = input.aramhex?.dataset ? versionNote(input.facts.patch, input.aramhex.dataset.patch) : null;
  if (mismatch) lines.push(mismatch);

  // 随机模式有备战席，「我方可选」由建议层整块讲，选人事实里就不再重复一遍名单。
  const pool = input.champSelect?.isAram ? aramPool(input.champSelect) : null;
  if (input.champSelect) {
    lines.push('');
    lines.push(
      ...champSelectLines(input.champSelect, kindLabel(input.facts.queueKind), input.book ?? null, { bench: pool === null }),
    );
  }

  if (route === 'mayhem' || route === 'aram') {
    const aramhex = input.aramhex ?? null;
    const dataset = aramhex?.dataset ?? null;
    const championId = resolveChampion(input);

    lines.push('');
    if (pool) {
      lines.push(...poolLines(pool, aramhex));
      // 模型点名问的英雄可能不在我方可选里（队友没拿到、或对面），这时单独补一条。
      if (input.champion && championId !== null && !poolHas(pool, championId)) {
        const stat = dataset ? heroStrengthLine(aramhex as AramhexCatalog, championId) : null;
        if (stat) lines.push(`你问的英雄：${stat}`);
        else if (dataset) {
          lines.push(`你问的英雄：不在 ${dataset.patch} 的英雄榜里（可能是新英雄，或上游还没收录），不给强弱结论`);
        }
      }
    } else if (championId !== null) {
      const stat = dataset ? heroStrengthLine(aramhex as AramhexCatalog, championId) : null;
      if (stat) lines.push(`英雄：${stat}`);
      else if (dataset) {
        lines.push(`英雄：这个英雄不在 ${dataset.patch} 的英雄榜里（可能是新英雄，或上游还没收录），不给强弱结论`);
      }
    }

    if (!dataset) {
      lines.push('');
      lines.push('数据：aramhex-data 这一轮没取到，所以不给英雄维度的结论。');
      lines.push(aramhex?.note ?? 'aramhex-data 没配置或没取到');
    }

    if (route === 'mayhem') {
      const augment = augmentCandidateLine(input.catalog, input.candidates ?? [], input.hideWinRates === true);
      if (augment) {
        lines.push('');
        lines.push(`可选依据：${augment}`);
      } else if (aramhex?.matrixNote) {
        lines.push(`强化口径：${aramhex.matrixNote}`);
      }
    }

    // 什么都没问、也没有选人会话时，至少给出「本模式当前什么强」这个公共事实。
    if (!pool && championId === null && dataset) {
      const top = topHeroLine(aramhex as AramhexCatalog);
      if (top) {
        lines.push('');
        lines.push(top);
      }
    }

    lines.push('');
    if (dataset) {
      lines.push(`数据：${aramhex?.note}`);
      if (aramhex) lines.push(sourceLine(aramhex.sources));
    }
    if (route === 'mayhem') {
      lines.push(`强化榜：${input.catalog?.note ?? '没取到（worlds.coach.onlineTables 关着，或榜没连上）'}`);
      if (input.catalog) lines.push(sourceLine(input.catalog.sources));
    }
    lines.push(`许可：${ARAMHEX_LICENSE}`);
    return lines;
  }

  const rank = input.riftRank ?? null;
  const select = input.champSelect ?? null;

  lines.push('');
  // 阵容分析放在「BP 结束」之后：BP 中间双方都还没锁完，那时说结构只能是「己方还没选人」，
  // 反而把这一条最该看的东西（榜、名单、缺口）挤下去。轮到我那一手的缺口清单在下面。
  const draftOver =
    select !== null &&
    (select.phase === 'FINALIZATION' || (select.self.length > 0 && select.self.every((player) => player.championId !== null)));
  if (select && draftOver) lines.push(...riftStructureLines(select));

  // 峡谷的胜率与禁用参考来自 101 的分路榜：榜在就说榜，榜不在就明说没有，
  // 中间不插一句「数据不足」——两种状态各有一句自己的话。
  // 视角由这一拍的状态决定，不由推送阶段决定：轮到我选时讲「按现有阵容挑谁」，
  // 其余时候讲「这一路谁强、禁谁」。`coach_advice` 随时问也用同一套判断。
  const focus: BanPickFocus = select?.myTurn === true && select.myChampion?.locked !== true ? 'pick' : 'draft';
  const bp = rank?.board ? riftBanPickLines(select, rank, input.book ?? null, focus) : [];
  if (bp.length > 0) {
    lines.push('');
    lines.push(...bp);
    lines.push(`数据：${rank?.note}`);
    if (rank) lines.push(sourceLine(rank.sources));
    // 版本对不上时说差异，与 aramhex 同一个口径：先说不同，再给内容。
    const mismatch = rank?.board ? versionNote(input.facts.patch, rank.board.version) : null;
    if (mismatch) lines.push(mismatch);
  } else if (rank?.note) {
    lines.push('');
    lines.push(`数据：${rank.note}`);
  } else {
    lines.push(...noDataLines(route));
  }
  return lines;
}

/** 事件用的短版本：首行带上「赛前」二字，其余与工具一致。 */
export function adviceEventText(input: AdviceInput, stage?: AdviceStage | null): string {
  const body = adviceLines(input);
  const tag = stage === 'candidates' ? '·候选' : stage === 'bench' ? '·可用' : stage === 'pick' ? '·选人' : '';
  const head = [`赛前建议（${kindLabel(input.facts.queueKind)}${tag}）`, ...body.slice(2)];
  // 随机模式的候选与可用是两批取数，各一条：候选到手先说「这几个里谁名次最高」，可用到手再说「换谁」。
  // 峡谷没有备战席，这句话在那里是没有意义的，所以只在随机模式补。
  if (stage === 'candidates' && input.champSelect?.isAram === true && input.champSelect.bench.length === 0) {
    head.push('（「可用」名单客户端还没发下来，发下来会再推一条换人建议。）');
  }
  return head.join('\n');
}

/** 这一局是不是该推一次建议：只在选人阶段、且这一档确实有东西可推时推。 */
export function shouldAnnounce(facts: SessionSnapshot): boolean {
  if (facts.phase !== 'ChampSelect') return false;
  const route = routeOf(facts.queueKind);
  // 云顶这一档还没接数据源，推一条「没有内容」的事件只是噪音。
  return route === 'mayhem' || route === 'aram' || route === 'rift';
}

/** 同一局只推一次的键。有 gameId 用 gameId，没有就用队列号 + 版本（同一局内不变）。 */
export function adviceKey(facts: SessionSnapshot): string {
  if (facts.gameId !== null) return `game:${facts.gameId}`;
  return `queue:${facts.queueId ?? 'none'}:${facts.patch}`;
}

/**
 * 建议的阶段。随机模式的取数是分两次到的，所以建议也分两次给：
 *   candidates —— 系统候选（subset）到手：这一轮能挑哪几个、里面谁名次最高；
 *   bench      —— 「可用」（benchChampions）到手：挑完之后还能换成谁、比现在强还是弱。
 * 峡谷按 BP 的两个时点各给一次：
 *   candidates —— 进 BP：这一路谁强、该禁谁（榜前五 + 两组名单）；
 *   pick       —— 轮到我选：按双方已出的阵容挑谁（对位克制 + 己方缺口）。
 * 早前把两者压成一次推送，候选先到、可用后到，后到的永远没机会说。
 */
export type AdviceStage = 'open' | 'candidates' | 'bench' | 'pick';

/**
 * 峡谷「轮到我」那一条的进度键：双方已锁人数。
 *
 * 用它当键，同一次选人里每多一个人锁定就重新算一次，但两次读之间没有变化时不会再推——
 * 否则 2 秒一拍会把同一份名单刷十几次。
 */
export function pickProgress(select: ChampSelectFacts): string {
  const locked = (list: ChampSelectFacts['self']): number => list.filter((player) => player.championId !== null).length;
  return `${locked(select.self)}-${locked(select.enemy)}`;
}

/**
 * 现在能推哪几条。返回的是「这一拍可以考虑的阶段」，调用方自己去重：
 * 每个阶段每局只推一次（`pick` 另按进度去重），所以候选与可用各有一条，不会互相吞掉。
 *
 * 排位 / 匹配只要进了 BP 就能说（讲位置缺口与禁用），轮到我那一手再说一次。
 * 随机模式要等客户端把名单发下来——实测进选人 2 秒时五格还全空，
 * 那时推出去的内容是「己方五人全部还没选」，等于没推。
 */
export function adviceStages(facts: SessionSnapshot, select: ChampSelectFacts | null): AdviceStage[] {
  if (!shouldAnnounce(facts)) return [];
  const route = routeOf(facts.queueKind);
  if (route === 'rift') {
    const stages: AdviceStage[] = ['candidates'];
    // 轮到我、我这一格还没锁、而且**场上已经有人锁了**：这时给的是「按现在双方已出的阵容挑谁」。
    // 一选（双方都还是 0）时这一条没有新内容，只会把开局那一条重复一遍。
    if (select && select.myTurn && select.myChampion?.locked !== true && pickProgress(select) !== '0-0') {
      stages.push('pick');
    }
    return stages;
  }
  if (!select) return [];
  const stages: AdviceStage[] = [];
  // 候选只由 subset 触发：旧客户端没有这个端点，bench 非空就够说换人了，不必再补一条「候选没发」。
  if (select.subset.length > 0) stages.push('candidates');
  if (select.bench.length > 0) stages.push('bench');
  return stages;
}
