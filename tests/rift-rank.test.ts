/**
 * 峡谷分路榜（101 `lol_101strategy`）：解析、退版、缓存与「取不到」的说法。
 *
 * 断言的重点是三个容易写错的地方：
 *   1. `datadetails` 只能按 `#` 切记录——第 8 个字段是逗号分隔的克制英雄；
 *   2. `_fieldValues` 的键是 SQL 别名，不能写死；
 *   3. 上游没有当前版本的数据时要退版，并且必须把「退了」写进 note。
 */
import { describe, expect, it } from 'vitest';
import {
  laneOf,
  laneLabel,
  parseBoard,
  parseDatadetails,
  parseVersionList,
  RiftRankSource,
  shortPatch,
} from '../src/sources/rift-rank.ts';

const DETAILS = [
  '1_105_T0_MIDDLE_52.96_5.36_13.72_268,31,75_0_0_0',
  '2_3_T1_MIDDLE_51.35_6.93_4.4_901,86,91_18_0_0',
  '3_112_T1_MIDDLE_50.92_8.85_11.68_38,101,84_-1_0_1',
].join('#');

/** 应答外壳：键是别名，值与真实接口同形。 */
function payload(details: string, date = '20261126', key = 'R17960') {
  return {
    code: 0,
    data: { _fieldValues: { [key]: JSON.stringify({ dtstatdate: date, datadetails: details }) } },
  };
}

describe('laneOf', () => {
  it('maps the client position to the lane the API wants', () => {
    expect(laneOf('TOP')).toBe('TOP');
    expect(laneOf('JUNGLE')).toBe('JUNGLE');
    expect(laneOf('MIDDLE')).toBe('MIDDLE');
    expect(laneOf('BOTTOM')).toBe('BOTTOM');
    expect(laneOf('UTILITY')).toBe('SUPPORT');
  });

  it('falls back to ALL instead of guessing a lane', () => {
    expect(laneOf('')).toBe('ALL');
    expect(laneOf(null)).toBe('ALL');
    expect(laneOf('NONE')).toBe('ALL');
  });

  it('has a Chinese label per lane', () => {
    expect(laneLabel('MIDDLE')).toBe('中路');
    expect(laneLabel('ALL')).toBe('全位置');
  });
});

describe('parseDatadetails', () => {
  it('splits records on # only, so the comma-joined counter list stays in one field', () => {
    const rows = parseDatadetails(DETAILS, 'MIDDLE');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ rank: 1, championId: 105, tier: 'T0', rankChange: 0 });
    // 百分数换成 0–1 会有浮点尾巴，按数值比而不是按字面比。
    expect(rows[0].win).toBeCloseTo(0.5296, 6);
    expect(rows[0].pick).toBeCloseTo(0.0536, 6);
    expect(rows[0].ban).toBeCloseTo(0.1372, 6);
    // 268,31,75 是克制英雄，不是三条记录。
    expect(rows[0].counters).toEqual([268, 31, 75]);
    expect(rows[1].rankChange).toBe(18);
    expect(rows[2].rankChange).toBe(-1);
  });

  it('marks hot rows only when the last field is 1', () => {
    const rows = parseDatadetails(DETAILS, 'MIDDLE');
    expect(rows.map((row) => row.hot)).toEqual([false, false, true]);
  });

  it('drops rows with a missing rate instead of filling in zero', () => {
    expect(parseDatadetails('1_105_T0_MIDDLE__5.36_13.72_1,2,3_0_0_0', 'MIDDLE')).toEqual([]);
    expect(parseDatadetails('1_0_T0_MIDDLE_52.96_5.36_13.72_1_0_0_0', 'MIDDLE')).toEqual([]);
  });

  it('returns [] for an empty payload', () => {
    expect(parseDatadetails('', 'MIDDLE')).toEqual([]);
  });
});

describe('parseBoard', () => {
  it('reads the JSON inside whichever alias the response uses', () => {
    const board = parseBoard(payload(DETAILS, '20261126', 'R99999'), 'MIDDLE', '16.23');
    expect(board?.statDate).toBe('20261126');
    expect(board?.rows).toHaveLength(3);
    expect(board?.askedVersion).toBe('16.23');
  });

  it('returns null when the version has no data (empty string)', () => {
    const empty = { code: 0, data: { _fieldValues: { R17960: '' } } };
    expect(parseBoard(empty, 'MIDDLE', '16.23')).toBeNull();
  });

  it('returns null when the value is not JSON', () => {
    expect(parseBoard({ data: { _fieldValues: { R17960: 'not json' } } }, 'MIDDLE', '16.23')).toBeNull();
    expect(parseBoard({ data: null }, 'MIDDLE', '16.23')).toBeNull();
  });
});

describe('parseVersionList / shortPatch', () => {
  it('keeps only version-shaped names', () => {
    expect(parseVersionList({ data: [{ name: '16.23' }, { name: '16.22' }, { name: 'oops' }] })).toEqual([
      '16.23',
      '16.22',
    ]);
    expect(parseVersionList({ data: null })).toEqual([]);
  });

  it('takes the first two segments of the client version', () => {
    expect(shortPatch('16.23.840.6595')).toBe('16.23');
    expect(shortPatch('16.23.8406595+branch.releases')).toBe('16.23');
    expect(shortPatch('')).toBe('');
  });
});

describe('RiftRankSource', () => {
  /** 版本列表正常，16.23 空、16.22 有数据：模拟上游新版本还没出榜。 */
  function sourceWithFallback() {
    const calls: string[] = [];
    const source = new RiftRankSource({
      now: () => 1_000,
      fetchJson: async (url) => {
        calls.push(url);
        if (url.includes('versionlist')) {
          return { data: [{ name: '16.23' }, { name: '16.22' }, { name: '16.21' }] };
        }
        if (url.includes('version_id=16.23')) return { data: { _fieldValues: { R17960: '' } } };
        return payload(DETAILS);
      },
    });
    return { source, calls };
  }

  it('falls back to the previous version and says so in the note', async () => {
    const { source } = sourceWithFallback();
    const catalog = await source.load('MIDDLE', '16.23.840.6595');
    expect(catalog.board?.version).toBe('16.22');
    expect(catalog.board?.askedVersion).toBe('16.23');
    expect(catalog.note).toContain('退到 16.22');
    expect(catalog.note).toContain('中路');
    expect(catalog.note).toContain('20261126');
  });

  it('exposes hero() and top() off the board', async () => {
    const { source } = sourceWithFallback();
    const catalog = await source.load('MIDDLE', '16.23.840.6595');
    expect(catalog.hero(105)?.rank).toBe(1);
    expect(catalog.hero(999)).toBeNull();
    expect(catalog.hero(null)).toBeNull();
    expect(catalog.top(2).map((row) => row.championId)).toEqual([105, 3]);
    expect(catalog.top(0)).toEqual([]);
  });

  it('caches per lane + patch instead of refetching on every call', async () => {
    const { source, calls } = sourceWithFallback();
    await source.load('MIDDLE', '16.23.840.6595');
    const afterFirst = calls.length;
    await source.load('MIDDLE', '16.23.840.6595');
    expect(calls.length).toBe(afterFirst);
    expect(source.cachedLanes).toEqual(['MIDDLE|16.23']);
  });

  it('reports a failure as a sentence, not a throw', async () => {
    const source = new RiftRankSource({
      now: () => 1_000,
      fetchJson: async () => {
        throw new Error('boom');
      },
    });
    const catalog = await source.load('TOP', '16.23.840.6595');
    expect(catalog.board).toBeNull();
    expect(catalog.note).toContain('没取到');
    expect(catalog.note).toContain('boom');
    expect(source.status).toContain('没取到');
  });

  it('says the upstream has no data when every candidate version is empty', async () => {
    const source = new RiftRankSource({
      now: () => 1_000,
      fetchJson: async (url) => {
        if (url.includes('versionlist')) return { data: [{ name: '16.23' }, { name: '16.22' }] };
        return { data: { _fieldValues: { R17960: '' } } };
      },
    });
    const catalog = await source.load('JUNGLE', '16.23.840.6595');
    expect(catalog.board).toBeNull();
    expect(catalog.note).toContain('都没有数据');
  });

  it('waits out the cooldown after a failure instead of hitting the endpoint again', async () => {
    let calls = 0;
    let now = 1_000;
    const source = new RiftRankSource({
      now: () => now,
      fetchJson: async () => {
        calls += 1;
        throw new Error('down');
      },
    });
    await source.load('MIDDLE', '16.23.840.6595');
    const afterFirst = calls;
    now += 5_000;
    await source.load('MIDDLE', '16.23.840.6595');
    expect(calls).toBe(afterFirst);
  });
});
