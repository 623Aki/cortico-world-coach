/**
 * aramhex-data 的解析与两级缓存：英雄榜是赛前要用的那一份，英雄 × 强化是进对局后预热的那一份。
 */
import { describe, expect, it } from 'vitest';
import { ARAMHEX_LICENSE, AramhexSource, parseHeroAugments, parseHeroStats, parseLatest } from '../src/sources/aramhex.ts';

describe('解析', () => {
  it('keeps the fields the advice needs and drops rows without a win rate', () => {
    const stats = parseHeroStats({
      '238': { name: '劫', title: '影流之主', win_rate: 0.523, pick_rate: 0.061, rank: 12, games: 120000, low_sample: false },
      '999': { name: '坏数据' },
    });
    expect(stats.get(238)).toEqual({
      championId: 238,
      name: '劫',
      title: '影流之主',
      win: 0.523,
      pick: 0.061,
      rank: 12,
      games: 120000,
      lowSample: false,
    });
    expect(stats.has(999)).toBe(false);
  });

  it('reads the hero × augment matrix by both ids', () => {
    const matrix = parseHeroAugments({ '238': { '1': { games: 612, win_rate: 0.612, wins: 375, low_sample: false } } });
    expect(matrix.get(238)?.get(1)).toEqual({ games: 612, win: 0.612, wins: 375, lowSample: false });
  });

  it('needs a patch and a path before it can name a version', () => {
    expect(parseLatest({ patch: '16.23', path: 'patches/16.23/normal' })).toMatchObject({ patch: '16.23' });
    expect(parseLatest({ patch: '16.23' })).toBeNull();
  });
});

function source(fail = false) {
  return new AramhexSource({
    fetchJson: async (url: string) => {
      if (fail) throw new Error('502 Bad Gateway');
      if (url.endsWith('latest.json')) {
        return { patch: '16.23', path: 'patches/16.23/normal', snapshot_at: '2026-11-26T09:00:00+08:00', matches: 8_401_866 };
      }
      if (url.endsWith('heroes.json')) {
        return {
          '238': { name: '劫', win_rate: 0.523, pick_rate: 0.061, rank: 12, games: 120000 },
          '157': { name: '亚索', win_rate: 0.55, pick_rate: 0.07, rank: 3, games: 300000 },
        };
      }
      return { '238': { '1': { games: 612, win_rate: 0.612, wins: 375 } } };
    },
  });
}

describe('AramhexSource', () => {
  it('names the version, the snapshot and the licence in one note', async () => {
    const catalog = await source().load();
    expect(catalog.note).toContain('aramhex-data 16.23');
    expect(catalog.note).toContain('快照 2026-11-26');
    expect(catalog.note).toContain('CC BY-NC 4.0');
    expect(catalog.hero(238)?.rank).toBe(12);
    expect(catalog.top(2).map((hero) => hero.name)).toEqual(['亚索', '劫']);
  });

  it('has no matrix until it is warmed, and then answers per champion', async () => {
    const aram = source();
    const before = await aram.load();
    expect(before.heroAugment(238, 1)).toBeNull();
    expect(before.matrixNote).toContain('还没开始取');

    aram.warm();
    await aram.ready(2000);
    const after = await aram.load();
    expect(after.heroAugment(238, 1)).toEqual({ games: 612, win: 0.612, wins: 375, lowSample: false });
    expect(after.heroAugment(238, 999)).toBeNull();
    expect(after.matrixNote).toContain('1 个英雄');
  });

  it('answers a sentence instead of throwing when the board is unreachable', async () => {
    const catalog = await source(true).load();
    expect(catalog.dataset).toBeNull();
    expect(catalog.note).toContain('没取到');
    expect(catalog.note).toContain('502');
    expect(catalog.hero(238)).toBeNull();
    expect(catalog.top(3)).toEqual([]);
  });

  it('names the licence constant so output and docs cannot drift', () => {
    expect(ARAMHEX_LICENSE).toContain('CC BY-NC 4.0');
  });
});
