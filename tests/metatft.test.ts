/**
 * 云顶阵容榜：名次分布的计算、字段合并、展示口径。
 *
 * 夹具照实测响应写：`comps_stats` 的 `places` 是八个名次的场次，`comps_data` 的 cluster 里带
 * `units_string` / `traits_string`，`comp_augment_tiers` 只给档位（没有胜率）。
 */
import { describe, expect, it } from 'vitest';
import {
  ALL_RANKS,
  MetatftSource,
  MIN_GAMES,
  parseComps,
  placesToStat,
  ranksFrom,
  setNumberFrom,
  splitIds,
  statsUrl,
} from '../src/sources/metatft.ts';
import { parseTftStatic, TftStaticSource } from '../src/sources/tft-static.ts';
import { parseTftRank, rankText, tftCompLines, tftQueueText, traitText, unitAlias, unitText } from '../src/tft.ts';

function statsFixture(rows: Array<{ cluster: string; places: number[] }>) {
  return { results: [{ cluster: '', places: [999_999] }, ...rows] };
}

function dataFixture(clusters: Record<string, { units: string; traits: string }>) {
  const details: Record<string, unknown> = {};
  for (const [cluster, value] of Object.entries(clusters)) {
    details[cluster] = { Cluster: Number(cluster), units_string: value.units, traits_string: value.traits, name_string: cluster };
  }
  return {
    results: {
      data: { cluster_id: 426, tft_set: 'TFTSet18', cluster_details: details, portals: [] },
      games: {},
    },
    updated: 1_795_685_605_658,
    tft_set: 'TFTSet18',
    queue_id: 1100,
  };
}

const STATS = statsFixture([
  { cluster: '426001', places: [1000, 1200, 1300, 1200, 1100, 900, 800, 500] }, // 8000 局
  { cluster: '426002', places: [600, 700, 800, 900, 1000, 1100, 1200, 1700] }, // 8000 局
]);

const DATA = dataFixture({
  '426001': { units: 'DA_18_Cassiopeia, DA_18_Lillia', traits: 'DA_18_Defender_3, DA_18_Spellweaver_1' },
  '426002': { units: 'DA_18_Ornn', traits: 'DA_18_Rival_1' },
});

const TIERS = {
  results: {
    '426001': { augments: [{ id: 'DA_BoxingLessons', tier: 'S' }, { id: 'DA_18_BranchingOut', tier: 'A' }] },
    '426002': { augments: [] },
  },
};

const BOOK = parseTftStatic(
  {
    sets: {
      '18': {
        name: 'Set10',
        champions: [
          { apiName: 'DA_18_Cassiopeia', name: '卡西奥佩娅', cost: 3, traits: ['魔女'] },
          { apiName: 'DA_18_Lillia', name: '莉莉娅', cost: 4, traits: ['法师'] },
          { apiName: 'DA_18_Ornn', name: '奥恩', cost: 4, traits: ['守卫'] },
        ],
        traits: [
          { apiName: 'DA_18_Defender', name: '守卫' },
          { apiName: 'DA_18_Spellweaver', name: '织法者' },
          { apiName: 'DA_18_Rival', name: '宿敌' },
        ],
      },
    },
  },
  18,
);

describe('名次分布（M5.2）', () => {
  it('turns eight placement buckets into average, top four and win rate', () => {
    const stat = placesToStat([1, 1, 1, 1, 0, 0, 0, 0])!;
    expect(stat.avgPlace).toBe(2.5);
    expect(stat.top4).toBe(1);
    expect(stat.win).toBe(0.25);
    expect(stat.games).toBe(4);
  });

  it('refuses a distribution it cannot read instead of guessing', () => {
    expect(placesToStat(null)).toBeNull();
    expect(placesToStat([1, 2, 3])).toBeNull();
    expect(placesToStat([0, 0, 0, 0, 0, 0, 0, 0])).toBeNull();
  });

  it('joins the three endpoints and sorts by average placement', () => {
    const parsed = parseComps(STATS, DATA, TIERS);
    expect(parsed.patch).toBe('TFTSet18');
    expect(parsed.setNumber).toBe(18);
    expect(parsed.comps).toHaveLength(2);
    // 426001 平均名次更低（前四更多），排前面
    expect(parsed.comps[0].cluster).toBe('426001');
    expect(parsed.comps[0].units).toEqual(['DA_18_Cassiopeia', 'DA_18_Lillia']);
    expect(parsed.comps[0].augments).toEqual([
      { id: 'DA_BoxingLessons', tier: 'S' },
      { id: 'DA_18_BranchingOut', tier: 'A' },
    ]);
  });

  it('reads the set number and the rank list from the strings upstream gives', () => {
    expect(setNumberFrom('TFTSet18')).toBe(18);
    expect(setNumberFrom('Set 9.5')).toBeNull();
    expect(splitIds('DA_18_A, DA_18_B , ')).toEqual(['DA_18_A', 'DA_18_B']);
    expect(ranksFrom('DIAMOND')).toBe('CHALLENGER,GRANDMASTER,MASTER,DIAMOND');
    expect(ranksFrom('没见过')).toBe(ALL_RANKS);
  });

  it('builds the stats URL with the queue, window and ranks', () => {
    const url = statsUrl({ queueId: 1100, days: 3, ranks: 'MASTER,DIAMOND' });
    expect(url).toContain('queue=1100');
    expect(url).toContain('days=3');
    expect(url).toContain('rank=MASTER%2CDIAMOND');
  });
});

describe('MetatftSource', () => {
  it('drops comps below the sample floor and records where the numbers came from', async () => {
    const source = new MetatftSource({
      fetchJson: async (url: string) => {
        if (url.includes('comps_stats')) return STATS;
        if (url.endsWith('comps_data')) return DATA;
        return TIERS;
      },
    });
    const catalog = await source.load({ queueId: 1100, days: 3, ranks: 'MASTER' });
    expect(catalog.comps).toHaveLength(2); // 8000 局都过 MIN_GAMES
    expect(catalog.sources).toHaveLength(3);
    expect(catalog.note).toContain(`样本 ≥ ${MIN_GAMES} 局`);
  });

  it('answers once with a reason when the board is unreachable', async () => {
    const source = new MetatftSource({
      fetchJson: async () => {
        throw new Error('403');
      },
    });
    const catalog = await source.load({ queueId: 1100, days: 3, ranks: 'MASTER' });
    expect(catalog.comps).toEqual([]);
    expect(catalog.note).toContain('403');
    expect(source.status).toContain('403');
  });
});

describe('展示（M5.3）', () => {
  const catalog = { ...parseComps(STATS, DATA, TIERS), note: 'TFTSet18，近 3 天', sources: [] };

  it('names units with their cost, traits with their count, and augments by tier only', () => {
    const text = tftCompLines({
      catalog,
      book: BOOK,
      queueKind: 'tft-ranked',
      days: 3,
      ranks: 'MASTER',
      limit: 1,
    }).join('\n');
    expect(text).toContain('云顶阵容（云顶排位，Set 18，近 3 天，MASTER 及以上）');
    expect(text).toContain('弈子：卡西奥佩娅（3 费）、莉莉娅（4 费）');
    expect(text).toContain('羁绊：守卫 3、织法者 1');
    expect(text).toContain('强化档位：S BoxingLessons、A 18_BranchingOut');
    expect(text).toContain('强化只有档位，没有胜率');
    expect(text).not.toContain('胜率 5'); // 强化没有胜率
  });

  it('says the table was not reached rather than printing an empty board', () => {
    const text = tftCompLines({
      catalog: { ...catalog, comps: [], note: 'metatft 没取到（403）' },
      book: BOOK,
      queueKind: 'tft-normal',
      days: 3,
      ranks: ALL_RANKS,
    }).join('\n');
    expect(text).toContain('这一轮没有可给的阵容');
    expect(text).toContain('403');
  });

  it('marks an id the static table does not have', () => {
    expect(unitText('DA_18_Unknown', BOOK)).toContain('资料表未收录');
    expect(traitText('DA_18_Unknown_2', BOOK)).toContain('资料表未收录');
    expect(traitText('DA_18_Defender_3', null)).toContain('资料表未收录');
  });

  // 静态资料（24MB）没加载过时，局末一页靠客户端英雄表兜底；这一步只是把 id 削成别名。
  it('unitAlias turns a DA_ id into the champion alias', () => {
    expect(unitAlias('DA_18_Cassiopeia')).toBe('Cassiopeia');
    expect(unitAlias('DA_Fiddlesticks18')).toBe('Fiddlesticks');
    expect(unitAlias('DA_18_GnarSmall')).toBe('GnarSmall');
    expect(unitAlias('DA_Sentinel18')).toBe('Sentinel');
    expect(unitAlias('DA_18_Defender_3')).toBe('Defender_3');
  });
});

describe('静态资料（M5.8）', () => {
  it('indexes one set, resolves traits with a count suffix, and finds units by name', () => {
    expect(BOOK.setNumber).toBe(18);
    expect(BOOK.unit('DA_18_Cassiopeia')?.name).toBe('卡西奥佩娅');
    expect(BOOK.trait('DA_18_Defender_3')).toBe('守卫');
    expect(BOOK.findUnit('莉莉娅')?.cost).toBe(4);
    expect(BOOK.all()).toHaveLength(3);
    expect(BOOK.note).toContain('Set 18');
  });

  it('falls back to the newest set it has, and says so', () => {
    const book = parseTftStatic({ sets: { '17': { name: 'Set17', champions: [], traits: [] } } }, 18);
    expect(book.setNumber).toBe(17);
    expect(book.note).toContain('临时用了 Set 17');
  });

  it('returns null when the static file cannot be read', async () => {
    const source = new TftStaticSource({
      fetchJson: async () => {
        throw new Error('超时');
      },
    });
    expect(await source.load(18)).toBeNull();
    expect(source.status).toContain('超时');
  });
});

describe('段位与队列', () => {
  it('reads the TFT tier from the client and admits when it is unranked', () => {
    expect(parseTftRank({ queueMap: { RANKED_TFT: { tier: 'MASTER', division: 'I', leaguePoints: 42 } } })).toEqual({
      tier: 'MASTER',
      division: 'I',
      leaguePoints: 42,
    });
    expect(parseTftRank({ queueMap: { RANKED_TFT: { tier: 'NONE' } } })).toBeNull();
    expect(parseTftRank({})).toBeNull();
  });

  it('labels the queue and the rank window', () => {
    expect(tftQueueText(1100, 'tft-ranked')).toBe('云顶排位');
    expect(tftQueueText(1090, 'tft-normal')).toBe('云顶普通');
    expect(tftQueueText(1100, 'tft-other')).toBe('云顶排位');
    expect(rankText(ALL_RANKS)).toBe('全部段位');
    // 上游的列表是高 → 低，最后一个是「及以上」的底
    expect(rankText('CHALLENGER,MASTER,DIAMOND')).toBe('DIAMOND 及以上');
  });
});
