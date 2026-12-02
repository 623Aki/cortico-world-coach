/**
 * 选人阶段（LCU `/lol-champ-select/v1/session`）的事实：双方已选、已禁、位置、我方的可选英雄。
 *
 * 这一层只回答「现在场上有哪些英雄」，不回答「该选谁」：给结论要数据，胜率与禁用率在
 * `sources/rift-rank.ts`（峡谷分路榜）与 `sources/aramhex.ts`（大乱斗英雄榜）里，两个口径不混用。
 *
 * 随机模式（大乱斗 / 海克斯）的「我方可选」有**两个并存的来源**，不是二选一：
 *   - 候选（subset）：这一轮系统给你挑的名单，在
 *     `/lol-lobby-team-builder/champ-select/v1/subset-champion-list`。这个端点在
 *     `/lol-champ-select/v1/session` 里**没有**对应字段，只读会话一定拿不到；
 *   - 可用（bench）：挑完初始英雄之后「能换上场的」名单，在会话的 `benchChampions`，
 *     这就是游戏界面上那一行「可用」，会随重掷/交换增长。
 *
 * 早前把两者当成互斥、子集非空就丢掉 bench，结果界面上的「可用」一行从来读不到——
 * 那是个展示层的 bug，不是客户端没给。
 *
 * 拿不到的字段一律写成「客户端没给」，绝不补空位：少一个位置比编一个位置更安全。
 */
import type { ChampionBook } from './champions.ts';
import { roleLabel } from './champions.ts';
import { positionLabel } from './modes.ts';

export const CHAMP_SELECT_PATH = '/lol-champ-select/v1/session';

/**
 * 新版大乱斗的「我这一轮能挑哪几个」：返回英雄 id 的数组。
 * 只在选人阶段有内容，局内与空闲时答 404。
 */
export const SUBSET_PATH = '/lol-lobby-team-builder/champ-select/v1/subset-champion-list';

export interface ChampSelectPlayer {
  cellId: number | null;
  championId: number | null;
  /** 客户端语言下的英雄名；英雄表没取到或 id 为 0 时为空串。 */
  championName: string;
  /** 客户端给的位置，如 `TOP`；大乱斗里为空。 */
  position: string;
  /** 只是「想选」，还没锁定。 */
  intent: boolean;
  locked: boolean;
  isLocal: boolean;
  /** 职业标签的中文，没有就空串。 */
  roles: string;
  /** 客户端原始职业标签（`tank` / `mage` …），结构分析按它计数。 */
  roleTags: string[];
}

export interface ChampSelectFacts {
  /** 客户端给的选人子阶段，如 `BAN_PICK` / `FINALIZATION`。 */
  phase: string;
  /** 是否随机模式（有备战席）。大乱斗与海克斯都是。 */
  isAram: boolean;
  localCellId: number | null;
  self: ChampSelectPlayer[];
  enemy: ChampSelectPlayer[];
  bansSelf: number[];
  bansEnemy: number[];
  /**
   * 「可用」——挑完初始英雄之后能换上场的（会话里的 `benchChampions`，界面上那一行「可用」）。
   * 与 `subset` 并存，不是互斥：候选决定你这一轮能挑谁，可用决定挑完还能换成谁。
   */
  bench: Array<{ championId: number; name: string }>;
  /** 「本轮候选」——系统给你这一轮挑的名单，来自 `subset-champion-list`。 */
  subset: Array<{ championId: number; name: string }>;
  /** 我这格现在拿到的英雄。 */
  myChampion: ChampSelectPlayer | null;
  /**
   * 现在是不是轮到我选（有未完成的 `pick` 动作指向本地格位）。
   *
   * 只有这一步值得再推一次键议：BP 开局那一条讲的是「这一路谁强、禁谁」，
   * 轮到我时讲的是「按双方现在已出的阵容挑谁」。两个问题不同，句子里能用的东西也不同。
   */
  myTurn: boolean;
  /** 排位/匹配里还没定人的位置（`TOP` / `JUNGLE` …）。 */
  openPositions: string[];
  /** 哪一部分没取到，写在这一句里。 */
  note: string;
}

const POSITION_ORDER = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'];

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function int(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null;
}

function ids(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => int(item)).filter((id): id is number => id !== null && id > 0);
}

interface ActionRow {
  actorCellId: number | null;
  championId: number | null;
  type: string;
  completed: boolean;
  isAllyAction: boolean;
}

/** `actions` 是「按回合分组的二维数组」，这里摊平成一维，顺便只留需要的四个字段。 */
export function flattenActions(raw: unknown): ActionRow[] {
  if (!Array.isArray(raw)) return [];
  const out: ActionRow[] = [];
  for (const group of raw) {
    const rows = Array.isArray(group) ? group : [group];
    for (const row of rows) {
      const action = obj(row);
      out.push({
        actorCellId: int(action.actorCellId),
        championId: int(action.championId),
        type: typeof action.type === 'string' ? action.type : '',
        completed: action.completed === true,
        isAllyAction: action.isAllyAction === true,
      });
    }
  }
  return out;
}

function onePlayer(
  raw: unknown,
  localCellId: number | null,
  lockedCells: Set<number>,
  book: ChampionBook | null,
): ChampSelectPlayer | null {
  const row = obj(raw);
  const cellId = int(row.cellId);
  const championId = int(row.championId);
  const intentId = int(row.championPickIntent);
  const shown = championId !== null && championId > 0 ? championId : intentId !== null && intentId > 0 ? intentId : null;
  const info = book && shown !== null ? book.byId(shown) : null;
  if (cellId === null && shown === null) return null;
  return {
    cellId,
    championId: shown,
    championName: info?.name ?? '',
    position: typeof row.assignedPosition === 'string' ? row.assignedPosition : '',
    intent: shown !== null && (championId === null || championId <= 0),
    locked: cellId !== null && lockedCells.has(cellId),
    isLocal: cellId !== null && localCellId !== null && cellId === localCellId,
    roles: (info?.roles ?? []).map(roleLabel).join('/'),
    roleTags: info?.roles ?? [],
  };
}

function byPosition(a: ChampSelectPlayer, b: ChampSelectPlayer): number {
  const ai = POSITION_ORDER.indexOf(a.position);
  const bi = POSITION_ORDER.indexOf(b.position);
  return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi) || (a.cellId ?? 99) - (b.cellId ?? 99);
}

/**
 * 选人会话 → 事实。`book` 可以缺：缺了英雄名就是空串，输出层会说「英雄表没取到」，不拿 id 冒充名字。
 * 传进来的不是对象时返回 null（空闲时该端点回 404，调用方据此把旧的选人事实清掉）。
 *
 * `subsetRaw` 是 `SUBSET_PATH` 的原样应答（一个 id 数组）：新版大乱斗的可选英雄只在这里。
 * 传 null / 404 / 别的形状都按「没有子集」处理，不抛错——老客户端本来就没有这个端点。
 */
export function parseChampSelect(raw: unknown, book: ChampionBook | null, subsetRaw: unknown = null): ChampSelectFacts | null {
  if (!raw || typeof raw !== 'object') return null;
  const session = obj(raw);
  const localCellId = int(session.localPlayerCellId);
  const actions = flattenActions(session.actions);
  const lockedCells = new Set(
    actions.filter((action) => action.type === 'pick' && action.completed && action.actorCellId !== null).map((a) => a.actorCellId as number),
  );

  const self = (Array.isArray(session.myTeam) ? session.myTeam : [])
    .map((row) => onePlayer(row, localCellId, lockedCells, book))
    .filter((p): p is ChampSelectPlayer => p !== null)
    .sort(byPosition);
  const enemy = (Array.isArray(session.theirTeam) ? session.theirTeam : [])
    .map((row) => onePlayer(row, localCellId, lockedCells, book))
    .filter((p): p is ChampSelectPlayer => p !== null)
    .sort(byPosition);

  const bans = obj(session.bans);
  const banActions = actions.filter((action) => action.type === 'ban' && action.championId !== null && action.championId > 0);
  const bansSelf =
    ids(bans.myTeamBans).length > 0
      ? ids(bans.myTeamBans)
      : banActions.filter((action) => action.isAllyAction).map((action) => action.championId as number);
  const bansEnemy =
    ids(bans.theirTeamBans).length > 0
      ? ids(bans.theirTeamBans)
      : banActions.filter((action) => !action.isAllyAction).map((action) => action.championId as number);

  const benchRaw = Array.isArray(session.benchChampions) ? session.benchChampions : [];
  const bench = benchRaw
    .map((item) => {
      const id = int(obj(item).championId);
      if (id === null || id <= 0) return null;
      return { championId: id, name: book?.byId(id)?.name ?? '' };
    })
    .filter((item): item is { championId: number; name: string } => item !== null);

  // 子集端点给的是裸 id 数组；顺序就是客户端给的候选顺序，照抄不重排。
  const subset = (Array.isArray(subsetRaw) ? subsetRaw : [])
    .map((item) => int(item))
    .filter((id): id is number => id !== null && id > 0)
    .map((id) => ({ championId: id, name: book?.byId(id)?.name ?? '' }));

  const isAram = session.benchEnabled === true || bench.length > 0 || subset.length > 0;
  const timer = obj(session.timer);
  const myChampion = self.find((player) => player.isLocal) ?? null;
  // 「轮到我」看动作而不是看格子：`championId` 为 0 也可能是别人已经锁完、这一轮还没轮到我。
  const myTurn =
    localCellId !== null &&
    actions.some(
      (action) => action.type === 'pick' && !action.completed && action.actorCellId !== null && action.actorCellId === localCellId,
    );

  const missing: string[] = [];
  if (!book) missing.push('英雄表没取到');
  if (enemy.length === 0) missing.push('对方阵容客户端没给');

  return {
    phase: typeof timer.phase === 'string' ? timer.phase : '',
    isAram,
    localCellId,
    self,
    enemy,
    bansSelf,
    bansEnemy,
    bench,
    subset,
    myChampion,
    myTurn,
    openPositions: self.filter((player) => player.championId === null).map((player) => player.position),
    note: missing.length > 0 ? missing.join('；') : '双方与禁用都取到了',
  };
}

function playerText(player: ChampSelectPlayer): string {
  const name = player.championName || (player.championId !== null ? `英雄表未收录（id ${player.championId}）` : '客户端没给');
  const state = player.championId === null ? '还没选' : player.locked ? '已锁定' : player.intent ? '只是想选' : '已选未锁';
  const roles = player.roles ? `，${player.roles}` : '';
  return `${positionLabel(player.position)} ${name}（${state}${roles}）${player.isLocal ? ' ← 我' : ''}`;
}

/**
 * 选人一页的正文。只列事实；「该选谁/该保谁」留给建议层，且必须有数据支撑。
 *
 * `bench: false` 用来避开重复：随机模式的建议层会把备战席并进「我方可选」一起讲，
 * 这里就不再多打印一遍名单。
 */
export function champSelectLines(
  facts: ChampSelectFacts,
  modeText: string,
  book: ChampionBook | null,
  options: { bench?: boolean } = {},
): string[] {
  const lines: string[] = [];
  const phase = facts.phase ? `，${facts.phase}` : '';
  lines.push(`选人（${modeText}${phase}）`);
  lines.push(`本地格位：${facts.localCellId === null ? '客户端没给' : facts.localCellId}`);

  lines.push(facts.self.length > 0 ? '己方：' : '己方：客户端没给');
  for (const player of facts.self) lines.push(`· ${playerText(player)}`);

  lines.push(facts.enemy.length > 0 ? '对方：' : '对方：客户端没给（对面还没锁定，或这一阶段不公开）');
  for (const player of facts.enemy) lines.push(`· ${playerText(player)}`);

  const banText = (list: number[]): string => {
    if (list.length === 0) return '客户端没给';
    return list.map((id) => book?.byId(id)?.name || `id ${id}`).join('、');
  };
  lines.push(`禁用：己方 ${banText(facts.bansSelf)}；对方 ${banText(facts.bansEnemy)}`);

  if (facts.isAram && options.bench !== false) {
    // 两个来源各占一行。之前这里写成「子集非空就用子集」，bench 一到手就被整块吞掉，
    // 界面上明明有「可用」一行，输出里却永远看不到。
    const body = (list: Array<{ championId: number; name: string }>): string =>
      list.map((item) => item.name || `id ${item.championId}`).join('、');
    if (facts.subset.length > 0) lines.push(`我方本轮候选（系统给的）：${body(facts.subset)}`);
    if (facts.bench.length > 0) lines.push(`我方可用（能换上的）：${body(facts.bench)}`);
    if (facts.subset.length === 0 && facts.bench.length === 0) {
      lines.push('我方候选与可用：客户端没给（可能还没发英雄，或这一阶段没有可选英雄）');
    }
  } else if (facts.openPositions.length > 0) {
    lines.push(`还没定人的位置：${facts.openPositions.map(positionLabel).join('、')}`);
  }

  lines.push(`数据：${facts.note}`);
  return lines;
}
