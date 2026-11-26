/**
 * 云顶牌库计算器（M5.7）：只算「自己看得见的信息 + 手动输入的对手张数」。
 *
 * 三条边界，写死在代码里而不是写在注释里：
 *   1. 不读取对手棋盘 / 商店 / 备战席。对手持有多少张，只能由人输进来。
 *   2. 商店概率表不在客户端静态数据里（CommunityDragon 的 tft 文件没有这一节），所以概率表是
 *      **可选注入**：没配就只给剩余张数，不编百分比。项目规则「读不到的字段不猜」优先于「功能完整」。
 *   3. 换 Set 只改 `SET18_POOL` 这类配置，逻辑不跟着改。
 *
 * 命中率是近似值：只扣掉「你自己 + 你手动输入的对手」，没输入的对手持有不计，
 * 所以算出来的概率只会偏高——文本里明说这一点。
 */
import type { TftStaticBook, TftUnit } from './sources/tft-static.ts';

export interface TftPoolConfig {
  setNumber: number;
  /** 每个费用单张卡的 copies 数。 */
  copiesByCost: Readonly<Record<number, number>>;
  /** 每个费用有多少个不同弈子。 */
  unitsByCost: Readonly<Record<number, number>>;
}

/**
 * Set 18 的牌库配置：1 费 30×14、2 费 25×13、3 费 18×14、4 费 10×14、5 费 9×10。
 * 换 Set 时只换这张表；`tests/tft-pool.test.ts` 用另一个 Set 的配置跑同一套逻辑。
 */
export const SET18_POOL: TftPoolConfig = {
  setNumber: 18,
  copiesByCost: { 1: 30, 2: 25, 3: 18, 4: 10, 5: 9 },
  unitsByCost: { 1: 14, 2: 13, 3: 14, 4: 14, 5: 10 },
};

/**
 * 商店概率：等级 → 五个费用的出现概率（0–1，和为 1）。
 * 客户端没有暴露这张表，所以不内置；需要时由调用方传进来。
 */
export type ShopOdds = Readonly<Record<number, readonly number[]>>;

/**
 * 配置里那张表 → `ShopOdds`。形状要求：`{ "8": [0.18, 0.25, 0.32, 0.22, 0.03], ... }`，
 * 每个等级五个数、和为 1（不校验和，只校验形状——校验和会让四舍五入的表直接失效）。
 * 空串或形状不对都返回 null：宁可不算概率，也不拿错的表算。
 */
export function parseShopOdds(text: string): ShopOdds | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const out: Record<number, number[]> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const level = Number(key);
    if (!Number.isInteger(level) || level < 1 || level > 10) continue;
    if (!Array.isArray(value) || value.length < 5) continue;
    const row = value.slice(0, 5).map((item) => (typeof item === 'number' && Number.isFinite(item) ? item : null));
    if (row.some((item) => item === null || item < 0)) continue;
    out[level] = row as number[];
  }
  return Object.keys(out).length > 0 ? out : null;
}

export interface PoolInput {
  unit: TftUnit;
  /** 自己场上 + 备战席 + 商店里留着的张数。 */
  owned: number;
  /** 手动输入的对手持有张数；不输就是 0。 */
  opponents: number;
  /** 商店等级，用来算命中率；不给就不算。 */
  level: number | null;
  slots?: number;
}

export interface PoolResult {
  cost: number | null;
  copiesTotal: number;
  remaining: number;
  /** 一次刷新至少见到一张的近似概率；没有概率表或没有等级时是 null。 */
  chance: number | null;
  /** 为什么没有概率。 */
  chanceNote: string;
}

/** 这个费用一共有多少张。配置缺这一档就返回 0，不猜。 */
export function poolSizeOf(cost: number, config: TftPoolConfig): number {
  const copies = config.copiesByCost[cost];
  const units = config.unitsByCost[cost];
  if (!copies || !units) return 0;
  return copies * units;
}

/**
 * 剩余张数与一次刷新的命中概率。
 *
 * 近似公式：`1 - (1 - 该费用概率 × 剩余张数 / 该费用剩余总张数) ^ 格数`。
 * 分母只扣掉「这张卡的持有」，不扣其他卡 —— 没有棋盘数据，扣不了。
 */
export function poolResult(input: PoolInput, config: TftPoolConfig, odds: ShopOdds | null): PoolResult {
  const cost = input.unit.cost;
  const owned = Math.max(0, Math.round(input.owned));
  const opponents = Math.max(0, Math.round(input.opponents));
  const copiesTotal = cost === null ? 0 : (config.copiesByCost[cost] ?? 0);
  const remaining = Math.max(0, copiesTotal - owned - opponents);

  if (cost === null) {
    return { cost, copiesTotal: 0, remaining: 0, chance: null, chanceNote: '资料表没给这个弈子的费用，算不了牌库' };
  }
  if (!odds) {
    return { cost, copiesTotal, remaining, chance: null, chanceNote: '没有商店概率表，只给剩余张数' };
  }
  if (input.level === null) {
    return { cost, copiesTotal, remaining, chance: null, chanceNote: '没给等级，算不了命中率' };
  }
  const row = odds[input.level];
  if (!row || row.length < 5) {
    return { cost, copiesTotal, remaining, chance: null, chanceNote: `${input.level} 级没有概率数据` };
  }

  const poolOfCost = poolSizeOf(cost, config);
  const leftOfCost = Math.max(1, poolOfCost - owned - opponents);
  const perSlot = (row[cost - 1] ?? 0) * (remaining / leftOfCost);
  const slots = Math.min(10, Math.max(1, Math.round(input.slots ?? 5)));
  const chance = 1 - Math.pow(1 - Math.min(1, perSlot), slots);
  return { cost, copiesTotal, remaining, chance, chanceNote: '' };
}

export interface PoolViewInput {
  book: TftStaticBook | null;
  config: TftPoolConfig;
  unit: TftUnit;
  result: PoolResult;
  owned: number;
  opponents: number;
  level: number | null;
  slots: number;
}

/** 牌库一页：剩余张数 + （有概率表时的）命中率 + 口径说明。 */
export function poolLines(input: PoolViewInput): string[] {
  const { unit, result } = input;
  const cost = unit.cost === null ? '费用未给' : `${unit.cost} 费`;
  const lines = [`牌库（Set ${input.config.setNumber}，${cost}）：${unit.name || unit.apiName}`];
  lines.push(`· 总张数：${result.copiesTotal}（${input.config.unitsByCost[unit.cost ?? 0] ?? '?'} 个同费弈子 × ${
    input.config.copiesByCost[unit.cost ?? 0] ?? '?'
  } 张）`);
  lines.push(`· 你持有 ${input.owned} 张，手动输入的对手持有 ${input.opponents} 张，剩余 ${result.remaining} 张`);

  if (result.chance === null) {
    lines.push(`· 命中率：${result.chanceNote}`);
  } else {
    lines.push(
      `· ${input.level} 级商店（${input.slots} 格）至少出现 1 张：${(result.chance * 100).toFixed(1)}%`,
    );
  }
  lines.push('说明：只扣你自己与手动输入的对手；没输入的对手持有不计，所以命中率只会偏高。不读取任何对手棋盘。');
  if (input.book) lines.push(`资料表：${input.book.note}`);
  return lines;
}
