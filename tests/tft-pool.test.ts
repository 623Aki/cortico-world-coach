/**
 * 牌库计算器（M5.7）：配置驱动、只算可见信息、没有概率表就不编百分比。
 */
import { describe, expect, it } from 'vitest';
import { parseTftStatic } from '../src/sources/tft-static.ts';
import { parseShopOdds, poolLines, poolResult, poolSizeOf, SET18_POOL, type TftPoolConfig } from '../src/tft-pool.ts';

const BOOK = parseTftStatic(
  {
    sets: {
      '18': {
        name: 'Set10',
        champions: [{ apiName: 'DA_18_Cassiopeia', name: '卡西奥佩娅', cost: 3 }],
        traits: [],
      },
    },
  },
  18,
);
const UNIT = BOOK.findUnit('卡西奥佩娅')!;

const ODDS = { 8: [0.18, 0.25, 0.32, 0.22, 0.03], 9: [0.1, 0.2, 0.25, 0.35, 0.1] };

describe('牌库配置', () => {
  it('computes a cost tier’s size from copies × units', () => {
    expect(poolSizeOf(1, SET18_POOL)).toBe(30 * 14);
    expect(poolSizeOf(3, SET18_POOL)).toBe(18 * 14);
    expect(poolSizeOf(9, SET18_POOL)).toBe(0); // 没有这一档就是 0，不猜
  });

  it('changes behaviour with the config, not with the code', () => {
    const other: TftPoolConfig = { setNumber: 99, copiesByCost: { 3: 20 }, unitsByCost: { 3: 10 } };
    expect(poolSizeOf(3, other)).toBe(200);
    expect(poolResult({ unit: UNIT, owned: 2, opponents: 0, level: null }, other, null).remaining).toBe(18);
  });
});

describe('剩余张数与命中率', () => {
  it('subtracts only what the player reported', () => {
    const result = poolResult({ unit: UNIT, owned: 2, opponents: 3, level: 8 }, SET18_POOL, ODDS);
    expect(result.copiesTotal).toBe(18);
    expect(result.remaining).toBe(13);
    // 8 级 3 费 32%，分母 252 - 5 = 247，每格 32% × 13/247 ≈ 1.68%，5 格至少一张 ≈ 8.1%
    expect(result.chance).toBeGreaterThan(0.075);
    expect(result.chance).toBeLessThan(0.09);
  });

  it('gives no chance without an odds table, and says why', () => {
    const result = poolResult({ unit: UNIT, owned: 0, opponents: 0, level: 8 }, SET18_POOL, null);
    expect(result.chance).toBeNull();
    expect(result.chanceNote).toContain('没有商店概率表');
    const text = poolLines({
      book: BOOK,
      config: SET18_POOL,
      unit: UNIT,
      result,
      owned: 0,
      opponents: 0,
      level: 8,
      slots: 5,
    }).join('\n');
    expect(text).toContain('剩余 18 张');
    expect(text).toContain('命中率：没有商店概率表');
    expect(text).not.toContain('%');
  });

  it('needs a level before it will compute a chance', () => {
    const result = poolResult({ unit: UNIT, owned: 0, opponents: 0, level: null }, SET18_POOL, ODDS);
    expect(result.chance).toBeNull();
    expect(result.chanceNote).toContain('没给等级');
  });

  it('never goes below zero copies', () => {
    expect(poolResult({ unit: UNIT, owned: 30, opponents: 30, level: 8 }, SET18_POOL, ODDS).remaining).toBe(0);
  });

  it('writes the visible-only caveat into the text', () => {
    const result = poolResult({ unit: UNIT, owned: 1, opponents: 0, level: 9 }, SET18_POOL, ODDS);
    const text = poolLines({
      book: BOOK,
      config: SET18_POOL,
      unit: UNIT,
      result,
      owned: 1,
      opponents: 0,
      level: 9,
      slots: 5,
    }).join('\n');
    expect(text).toContain('9 级商店（5 格）至少出现 1 张');
    expect(text).toContain('没输入的对手持有不计');
    expect(text).toContain('不读取任何对手棋盘');
  });
});

describe('概率表配置', () => {
  it('accepts a well-formed table', () => {
    const odds = parseShopOdds(JSON.stringify(ODDS));
    expect(odds?.[8]).toEqual(ODDS[8]);
  });

  it('rejects an empty, malformed or short table rather than guessing', () => {
    expect(parseShopOdds('')).toBeNull();
    expect(parseShopOdds('{')).toBeNull();
    expect(parseShopOdds('{"8":[1,2]}')).toBeNull();
    expect(parseShopOdds('{"8":["a",0,0,0,0]}')).toBeNull();
    expect(parseShopOdds('{"11":[0,0,0,0,1]}')).toBeNull();
  });
});
