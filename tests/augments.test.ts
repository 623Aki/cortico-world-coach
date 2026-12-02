/**
 * 强化资料与强度：两张公开表的解析，以及取不到时的说法。
 *
 * 解析用真实形状（gtimg 的 241 条、101 的 `_fieldValues` 里那段编码字符串），因为这两处最容易
 * 按印象写错：101 的下标是位置编码，gtimg 的字段名前后改过。
 */
import { describe, expect, it, vi } from 'vitest';
import { AugmentSource, parseKiwiTable, parseRankTable } from '../src/sources/augments.ts';

const KIWI = [
  {
    augmentID: 1001,
    name_en: 'ARAM_ImTheJuggernaut',
    name_cn: '泰坦的坚决',
    mode: 'KIWI, KIWI_JADE',
    level: 'kPrismatic',
    desc: '在承受或造成伤害时获得层数。',
    tooltip: '短描述',
  },
  { augmentID: 1084, name_en: 'ARAM_ThreadtheNeedle', name_cn: '穿针引线', level: 'kGold', tooltip: '' },
  { augmentID: 0, name_en: '', name_cn: '没有名字的条目' },
];

/** 101 真实形状：`_fieldValues` 里某个值是一段带 `augmentlist` 的 JSON 字符串。 */
function rankPayload(records: string[], date = '20261124') {
  return {
    data: {
      _fieldValues: {
        other: 'ignored',
        encoded: JSON.stringify({ dtstatdate: date, augmentlist: records.join('#') }),
      },
    },
  };
}

// 位置：0=id 2=选取 3=选取名次 5=胜率 6=胜率名次
const RECORDS = ['1084_0_0.228_30_0_0.505_157_0', '1001_0_0.477_10_0_0.593_10_0'];

describe('gtimg 资料表', () => {
  it('keys by the api name the client logs, and maps rarity', () => {
    const table = parseKiwiTable(KIWI);
    expect(table.get('ARAM_ImTheJuggernaut')).toMatchObject({
      id: 1001,
      nameCn: '泰坦的坚决',
      level: 'prismatic',
      desc: '短描述',
    });
    expect(table.get('ARAM_ThreadtheNeedle')).toMatchObject({ level: 'gold', id: 1084 });
  });

  it('skips rows without an api name, and shrugs at a non-array payload', () => {
    expect(parseKiwiTable(KIWI).has('')).toBe(false);
    expect(parseKiwiTable({ nope: true }).size).toBe(0);
  });
});

describe('101 榜单', () => {
  it('pulls the win rate, its rank and the pick rate out of the positional encoding', () => {
    const { date, rows } = parseRankTable(rankPayload(RECORDS));
    expect(date).toBe('20261124');
    expect(rows.get(1084)).toEqual({ win: 0.505, winRank: 157, pick: 0.228 });
    expect(rows.get(1001)).toEqual({ win: 0.593, winRank: 10, pick: 0.477 });
  });

  it('says it got nothing when the payload is not the shape it knows', () => {
    expect(parseRankTable({ data: {} })).toEqual({ date: '', rows: new Map() });
    expect(parseRankTable(rankPayload([], ''))).toEqual({ date: '', rows: new Map() });
    expect(parseRankTable(rankPayload(['1_0_0.1']))).toEqual({ date: '20261124', rows: new Map() });
  });
});

describe('AugmentSource', () => {
  it('joins the two tables by numeric id', async () => {
    const fetchJson = vi.fn(async (url: string) =>
      url.includes('gtimg') ? KIWI : rankPayload(RECORDS),
    );
    const catalog = await new AugmentSource({ fetchJson }).load();
    expect(catalog.get('ARAM_ThreadtheNeedle')).toMatchObject({ nameCn: '穿针引线', win: 0.505, winRank: 157 });
    expect(catalog.rankDate).toBe('20261124');
    expect(catalog.note).toContain('资料表 2 条');
  });

  it('returns an empty entry rather than a guess for an augment the table has not caught up with', async () => {
    const fetchJson = vi.fn(async (url: string) => (url.includes('gtimg') ? KIWI : rankPayload(RECORDS)));
    const catalog = await new AugmentSource({ fetchJson }).load();
    expect(catalog.get('Overextender')).toEqual({
      apiName: 'Overextender',
      id: null,
      nameCn: '',
      level: '',
      desc: '',
      win: null,
      winRank: null,
      pick: null,
    });
  });

  it('keeps the names when the leaderboard fails, and says so', async () => {
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes('gtimg')) return KIWI;
      throw new Error('mlol.qt.qq.com answered 503');
    });
    const catalog = await new AugmentSource({ fetchJson }).load();
    expect(catalog.get('ARAM_ThreadtheNeedle').nameCn).toBe('穿针引线');
    expect(catalog.get('ARAM_ThreadtheNeedle').win).toBeNull();
    expect(catalog.note).toContain('榜单没取到');
    expect(catalog.note).toContain('503');
  });

  it('still answers when both tables are unreachable', async () => {
    const catalog = await new AugmentSource({
      fetchJson: async () => {
        throw new Error('offline');
      },
    }).load();
    expect(catalog.get('Anything').nameCn).toBe('');
    expect(catalog.note).toContain('资料表 0 条');
  });

  it('reuses a table inside its lifetime and refetches after it', async () => {
    let now = 1_000_000;
    const fetchJson = vi.fn(async (url: string) => (url.includes('gtimg') ? KIWI : rankPayload(RECORDS)));
    const source = new AugmentSource({ fetchJson, now: () => now });
    await source.load();
    const afterFirst = fetchJson.mock.calls.length;
    await source.load();
    expect(fetchJson.mock.calls.length).toBe(afterFirst);

    now += 31 * 60_000; // 榜单 30 分钟过期，资料表 6 小时才过期
    await source.load();
    expect(fetchJson.mock.calls.length).toBe(afterFirst + 1);
  });

  it('失败后进入冷却：冷却期内不再发请求，错误只留一条', async () => {
    let now = 1_000_000;
    const fetchJson = vi.fn(async () => {
      throw new Error('offline');
    });
    const source = new AugmentSource({ fetchJson, now: () => now });

    const first = await source.load();
    expect(fetchJson.mock.calls.length).toBe(2);
    // 同一来源的失败只留最后一条，重复 load 不会一行一行地堆。
    expect(first.note.match(/资料表：offline/g)).toHaveLength(1);
    expect(first.note.match(/榜单：offline/g)).toHaveLength(1);
    expect(first.note).toContain('秒后再试');

    const second = await source.load();
    expect(fetchJson.mock.calls.length).toBe(2);
    expect(second.note.match(/资料表：offline/g)).toHaveLength(1);

    now += 61_000;
    await source.load();
    expect(fetchJson.mock.calls.length).toBe(4);
  });

  it('并发的 load 合并成一次刷新（页面刷新不叠请求）', async () => {
    const fetchJson = vi.fn(async (url: string) => (url.includes('gtimg') ? KIWI : rankPayload(RECORDS)));
    const source = new AugmentSource({ fetchJson });
    await Promise.all([source.load(), source.load(), source.load()]);
    // 两个 URL 各一次，而不是三倍。
    expect(fetchJson.mock.calls.length).toBe(2);
  });
});
