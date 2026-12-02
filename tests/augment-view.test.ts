/**
 * 三选一的明细层：把「三张牌」压成给模型看的几行。
 *
 * 这一层最容易悄悄退化的是**排序的分母**：锻造器永远没有分数，拿它当分母会让整轮排不出来，
 * 或者把「三张都是锻造器」排出一个假的第一名。这里逐条钉住。
 */
import { describe, expect, it } from 'vitest';
import { augmentLines, isAnvilCandidate } from '../src/augment-view.ts';
import type { AugmentCatalog, AugmentInfo } from '../src/sources/augments.ts';

function info(apiName: string, over: Partial<AugmentInfo> = {}): AugmentInfo {
  return {
    apiName,
    id: 100,
    nameCn: apiName,
    level: 'gold',
    desc: '',
    win: 0.52,
    winRank: 10,
    pick: 0.15,
    ...over,
  };
}

/** 只按 api 名答的目录；`null` 表示「资料表里没有这一条」。 */
function catalogOf(table: Record<string, AugmentInfo | null>): AugmentCatalog {
  return {
    get: (apiName) => table[apiName] ?? info(apiName),
    rankDate: '20261126',
    note: '资料表 241 条，榜单 200 条',
    sources: [],
  };
}

describe('isAnvilCandidate', () => {
  it('三个入口都算：api 名、中文名、效果说明', () => {
    expect(isAnvilCandidate('ARAM_Anvil', null)).toBe(true);
    expect(isAnvilCandidate('ARAM_Stats', null)).toBe(true);
    expect(isAnvilCandidate('ARAM_StatsOnStatsOnStats', null)).toBe(true);
    expect(isAnvilCandidate('ARAM_X', info('ARAM_X', { nameCn: '属性锻造器' }))).toBe(true);
    expect(isAnvilCandidate('ARAM_X', info('ARAM_X', { nameCn: '某强化', desc: '获得2个【属性锻造器】！' }))).toBe(true);
  });

  it('普通强化不算：名字里带「属性」但不是锻造器', () => {
    expect(isAnvilCandidate('ARAM_ThreadtheNeedle', info('ARAM_ThreadtheNeedle', { nameCn: '穿针引线' }))).toBe(false);
    expect(isAnvilCandidate('ARAM_X', info('ARAM_X', { nameCn: '属性！', desc: '获得 15 点适应之力' }))).toBe(false);
  });
});

describe('augmentLines 里的锻造器（AR10）', () => {
  const base = { aramhex: null, championId: null, heroName: '', roster: [] };

  it('一张锻造器 + 两张正常：排序只在两张里做，分母不含锻造器', () => {
    const lines = augmentLines({
      ...base,
      candidates: ['ARAM_A', 'ARAM_Stats', 'ARAM_B'],
      catalog: catalogOf({
        ARAM_A: info('ARAM_A', { nameCn: '大力', win: 0.5, winRank: 20 }),
        ARAM_Stats: info('ARAM_Stats', { nameCn: '属性！', desc: '获得2个【属性锻造器】！' }),
        ARAM_B: info('ARAM_B', { nameCn: '防护面纱', win: 0.55, winRank: 8 }),
      }),
    }).join('\n');

    // 锻造器仍然列出来（这是这一轮的事实），但写明不参与。
    expect(lines).toContain('属性！｜锻造器：不参与排序');
    // 排序落在两张能比的牌上，并且说明剔掉了谁。
    expect(lines).toContain('全局口径下胜率最高的是 位3（锻造器不参与）');
    expect(lines).not.toContain('第 9 名');
  });

  it('只剩一张能比时不排序：一张牌没有「最高」', () => {
    const lines = augmentLines({
      ...base,
      candidates: ['ARAM_Stats', 'ARAM_B'],
      catalog: catalogOf({
        ARAM_Stats: info('ARAM_Stats', { nameCn: '属性！', desc: '获得2个【属性锻造器】！' }),
        ARAM_B: info('ARAM_B', { nameCn: '防护面纱', win: 0.55 }),
      }),
    }).join('\n');
    expect(lines).not.toContain('胜率最高的是');
    expect(lines).toContain('锻造器：不参与排序');
  });

  it('三张全是锻造器：说清楚这一轮没有题可做，不硬排', () => {
    const lines = augmentLines({
      ...base,
      candidates: ['ARAM_Stats', 'ARAM_StatsOnStats', 'ARAM_StatsOnStatsOnStats'],
      catalog: catalogOf({}),
    }).join('\n');
    expect(lines).toContain('三张都是锻造器类：不排序、不播报');
    expect(lines).not.toContain('胜率最高的是');
    // 仍然给得出双方名单，回看时这一轮不是一片空白。
    expect(lines).toContain('双方英雄');
  });

  it('合规模式下锻造器同样标出来，但不带任何胜率与名次', () => {
    const lines = augmentLines({
      ...base,
      candidates: ['ARAM_Stats'],
      catalog: catalogOf({
        ARAM_Stats: info('ARAM_Stats', { nameCn: '属性！', desc: '获得2个【属性锻造器】！' }),
      }),
      hideWinRates: true,
    }).join('\n');
    expect(lines).toContain('不参与排序');
    expect(lines).not.toContain('%');
  });
});
