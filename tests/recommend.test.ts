/**
 * 英雄推荐（R2）：三组可选英雄、榜单依据、排位结构缺口、局内强度。
 *
 * 断言的重点不是「推荐得对不对」，而是「说的每句话能不能追到数据」：
 * 有榜单才给名次，没有就只列名单；峡谷不出现任何胜率数字；全程没有命令式措辞。
 */
import { describe, expect, it } from 'vitest';
import { parseChampSelect } from '../src/champselect.ts';
import { parseChampionSummary } from '../src/champions.ts';
import {
  aramPool,
  riftBanPickLines,
  inMatchStrengthLines,
  poolLines,
  rankPool,
  riftStructureLines,
  sampleText,
} from '../src/recommend.ts';
import { AramhexSource } from '../src/sources/aramhex.ts';
import { RiftRankSource } from '../src/sources/rift-rank.ts';

const BOOK = parseChampionSummary([
  { id: 1, name: '安妮', alias: 'Annie', roles: ['mage'] },
  { id: 54, name: '墨菲特', alias: 'Malphite', roles: ['tank'] },
  { id: 157, name: '亚索', alias: 'Yasuo', roles: ['fighter'] },
  { id: 222, name: '金克丝', alias: 'Jinx', roles: ['marksman'] },
  { id: 238, name: '劫', alias: 'Zed', roles: ['assassin'] },
  { id: 412, name: '锤石', alias: 'Thresh', roles: ['support', 'tank'] },
  { id: 950, name: '纳亚菲利', alias: 'Naafiri', roles: ['assassin', 'fighter'] },
]);

function source(heroes: unknown = defaultHeroes()) {
  return new AramhexSource({
    fetchJson: async (url: string) => {
      if (url.endsWith('latest.json')) {
        return { patch: '16.23', path: 'patches/16.23/normal', snapshot_at: '2026-11-26T09:00:00+08:00', matches: 8_401_866 };
      }
      if (url.endsWith('heroes.json')) return heroes;
      return {};
    },
  });
}

function defaultHeroes() {
  return {
    '238': { name: '劫', win_rate: 0.523, pick_rate: 0.061, rank: 12, games: 120000, low_sample: false },
    '157': { name: '亚索', win_rate: 0.55, pick_rate: 0.07, rank: 3, games: 300000, low_sample: false },
    '950': { name: '纳亚菲利', win_rate: 0.5, pick_rate: 0.01, rank: 88, games: 400, low_sample: true },
    '54': { name: '墨菲特', win_rate: 0.51, pick_rate: 0.03, rank: 30, games: 90000, low_sample: false },
  };
}

const ARAM = {
  localPlayerCellId: 1,
  benchEnabled: true,
  timer: { phase: 'FINALIZATION' },
  benchChampions: [{ championId: 157 }, { championId: 950 }],
  myTeam: [
    { cellId: 1, championId: 238 },
    { cellId: 2, championId: 54 },
    { cellId: 3, championId: 222 },
  ],
  theirTeam: [{ cellId: 5, championId: 1 }],
  actions: [],
};

describe('我方可选（R2.1）', () => {
  it('splits the pool into mine / bench / teammates and drops duplicates', () => {
    const facts = parseChampSelect(
      { ...ARAM, benchChampions: [{ championId: 157 }, { championId: 238 }] },
      BOOK,
    )!;
    const pool = aramPool(facts);
    expect(pool.mine?.name).toBe('劫');
    expect(pool.picks).toEqual([]); // 这个夹具没有子集，候选就是空的
    expect(pool.bench.map((entry) => entry.name)).toEqual(['亚索']); // 劫 在备战席里重复，只留「我当前」
    expect(pool.teammates.map((entry) => entry.name)).toEqual(['墨菲特', '金克丝']);
    expect(pool.teammates.some((entry) => entry.championId === 1)).toBe(false); // 对面不进我方可选
  });

  it('keeps candidates and the available bench apart, and lets the candidates win a tie', () => {
    const facts = parseChampSelect({ ...ARAM, benchChampions: [{ championId: 157 }, { championId: 950 }] }, BOOK, [157, 238])!;
    const pool = aramPool(facts);
    expect(pool.mine?.name).toBe('劫');
    expect(pool.picks.map((entry) => entry.name)).toEqual(['亚索']); // 劫 已在「我当前」，候选里不再重报
    expect(pool.bench.map((entry) => entry.name)).toEqual(['纳亚菲利']); // 亚索 已在候选里，可用不重报
  });

  it('ranks what the board has and names what it does not', async () => {
    const facts = parseChampSelect(ARAM, BOOK)!;
    const catalog = await source().load();
    const { ranked, missing } = rankPool(aramPool(facts), catalog);
    expect(ranked.map((entry) => entry.stat.name)).toEqual(['亚索', '劫', '墨菲特', '纳亚菲利']);
    expect(missing.map((entry) => entry.name)).toEqual(['金克丝']);

    const text = poolLines(aramPool(facts), catalog).join('\n');
    expect(text).toContain('· 我当前：劫');
    expect(text).toContain('· 可用（能换上的）（2）：亚索、纳亚菲利');
    expect(text).toContain('· 队友手上的（2）：墨菲特、金克丝');
    expect(text).toContain('1. 亚索 第 3 名（胜率 55.0%，30.0 万局）');
    expect(text).not.toContain('4.'); // 只列前三条，第四名以后不塞进正文
    expect(text).toContain('榜上没收录：金克丝');
    expect(text).not.toMatch(/必须|一定要|应该选/);
  });

  it('still lists the pool when the board is down, and says why it will not rank', () => {
    const facts = parseChampSelect(ARAM, BOOK)!;
    const text = poolLines(aramPool(facts), null).join('\n');
    expect(text).toContain('· 可用（能换上的）（2）：亚索、纳亚菲利');
    expect(text).toContain('英雄榜没取到，只列可选，不排强弱');
    expect(text).not.toContain('第 3 名');
  });

  it('formats sample sizes without a seven-digit number in the line', () => {
    expect(sampleText(300000)).toBe('30.0 万局');
    expect(sampleText(9000)).toBe('9000 局');
    expect(sampleText(0)).toBe('样本量未给');
  });
});

describe('阵容分析（R2.2）', () => {
  it('两边的标签都数，缺什么直接写缺口，全程不出现胜率', () => {
    const facts = parseChampSelect(
      {
        localPlayerCellId: 0,
        timer: { phase: 'BAN_PICK' },
        myTeam: [
          { cellId: 0, championId: 238, assignedPosition: 'MIDDLE' },
          { cellId: 1, championId: 222, assignedPosition: 'BOTTOM' },
          { cellId: 2, championId: 0, assignedPosition: 'TOP' },
          { cellId: 3, championId: 0, assignedPosition: 'JUNGLE' },
          { cellId: 4, championId: 0, assignedPosition: 'UTILITY' },
        ],
        theirTeam: [{ cellId: 5, championId: 54, assignedPosition: 'TOP' }],
        actions: [],
      },
      BOOK,
    )!;
    const text = riftStructureLines(facts).join('\n');
    expect(text).toContain('己方 2 人已选：没有坦克/战士标签；没有法师标签；射手 金克丝');
    expect(text).toContain('对方 1 人已选：前排 墨菲特');
    // 缺口只挑一条说，两条都缺时先前排（那句更硬）。
    expect(text).toContain('己方缺口：没有坦克或战士标签的前排');
    expect(text).toContain('己方还没定人的位置：上单、打野、辅助');
    // 对面只锁了一个：不能写成「五格都已锁定」。
    expect(text).toContain('双方已选：己方 2 人、对方 1 人');
    expect(text).not.toContain('%');
    for (const banned of ['必须', '应该', '建议选', '该拿']) expect(text).not.toContain(banned);
  });

  it('一方法师就写一处，不当成结论', () => {
    const facts = parseChampSelect(
      {
        myTeam: [
          { cellId: 0, championId: 1, assignedPosition: 'MIDDLE' },
          { cellId: 1, championId: 54, assignedPosition: 'TOP' },
        ],
        theirTeam: [],
        actions: [],
      },
      BOOK,
    )!;
    const text = riftStructureLines(facts).join('\n');
    expect(text).toContain('己方 2 人已选：前排 墨菲特；法师 安妮；没有射手标签');
    // 己方有前排了，缺口不该再报前排。
    expect(text).not.toContain('己方缺口：没有坦克或战士标签');
  });

  it('一个人都没锁：只说没有结构可看，不编阵容', () => {
    const facts = parseChampSelect({ myTeam: [{ cellId: 0, championId: 0 }], theirTeam: [], actions: [] }, BOOK)!;
    const lines = riftStructureLines(facts);
    expect(lines.join('\n')).toContain('双方都还没锁人，这一拍没有结构可看');
  });
});

describe('局内强度（R2.3）', () => {
  const SELF = [{ championName: 'Zed' }];
  const ENEMY = [{ championName: 'Malphite' }];

  it('puts both sides’ best ranks and the gap, in one line', async () => {
    const lines = inMatchStrengthLines(SELF, ENEMY, await source().load(), BOOK);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('己方最好的：劫 第 12 名');
    expect(lines[0]).toContain('对方最好的：墨菲特 第 30 名');
    expect(lines[0]).toContain('名次差 18 位');
  });

  it('stays silent for a queue with no board to quote', () => {
    expect(inMatchStrengthLines(SELF, ENEMY, null, BOOK)).toEqual([]);
  });

  it('says it cannot read ids rather than rating the champions anyway', async () => {
    const lines = inMatchStrengthLines(SELF, ENEMY, await source().load(), null);
    expect(lines[0]).toContain('不评价强弱');
  });

  it('admits when neither side is on the board', async () => {
    const lines = inMatchStrengthLines([{ championName: 'Nunu' }], [{ championName: 'Sett' }], await source().load(), BOOK);
    expect(lines[0]).toContain('都没收录');
  });
});

describe('峡谷 BP 名单（R2.5）', () => {
  const details = [
    '1_105_T0_MIDDLE_52.96_5.36_13.72_268,31,75_0_0_0',
    '2_3_T1_MIDDLE_51.35_6.93_4.4_901,86,91_18_0_0',
    '3_238_T2_MIDDLE_49.1_6.1_6.1_4_2_0_0',
  ].join('#');

  async function board(rows = details) {
    return new RiftRankSource({
      now: () => Date.UTC(2026, 10, 27),
      fetchJson: async (url: string) => {
        if (url.includes('versionlist')) return { data: [{ name: '16.23' }] };
        return { data: { _fieldValues: { R17960: JSON.stringify({ dtstatdate: '20261126', datadetails: rows }) } } };
      },
    }).load('MIDDLE', '16.23.1');
  }

  function select(overrides: Record<string, unknown> = {}) {
    return parseChampSelect(
      {
        localPlayerCellId: 0,
        timer: { phase: 'BAN_PICK' },
        bans: { myTeamBans: [], theirTeamBans: [] },
        myTeam: [{ cellId: 0, championId: 238, assignedPosition: 'MIDDLE' }],
        theirTeam: [],
        actions: [],
        ...overrides,
      },
      BOOK,
    );
  }

  it('lists the board even before the session is readable', async () => {
    const lines = riftBanPickLines(null, await board(), BOOK);
    expect(lines[0]).toContain('中路榜');
    expect(lines.join('\n')).toContain('只给榜');
  });

  it('removes banned and locked champions from both lists', async () => {
    const lines = riftBanPickLines(select({ bans: { myTeamBans: [105], theirTeamBans: [] } }), await board(), BOOK);
    const text = lines.join('\n');
    const lists = lines.filter((line) => line.includes('还没被禁')).join('\n');
    expect(lists).not.toContain('id 105');
    expect(text).toContain('你现在这个 劫');
  });

  it('says the lists are empty when every champion on the board is taken', async () => {
    const lines = riftBanPickLines(select({ bans: { myTeamBans: [105, 3], theirTeamBans: [] } }), await board(), BOOK);
    expect(lines.join('\n')).toContain('名单给不出');
  });

  it('says nothing when there is no board', () => {
    expect(riftBanPickLines(select(), null, BOOK)).toEqual([]);
  });
});
