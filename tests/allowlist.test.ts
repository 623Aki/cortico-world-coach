/**
 * 出网边界（M6.3）与来源标注（M6.1）。
 *
 * 这两件事都容易在改动里悄悄丢掉：加一个数据源忘了进白名单，或者输出里少一行来源。
 * 所以这里既断言地址，也断言「来源行」的形状。
 */
import { describe, expect, it } from 'vitest';
import { sourceLine } from '../src/format.ts';
import { allowedHosts, assertAllowedUrl, CDRAGON_TFT_PREFIX, RAW_REPO_PREFIX } from '../src/sources/allowlist.ts';
import { AUGMENT_RANK_URL, AUGMENT_TABLE_URL } from '../src/sources/augments.ts';
import { ARAMHEX_BASE } from '../src/sources/aramhex.ts';
import { TFT_STATIC_URL } from '../src/sources/tft-static.ts';

describe('出网白名单', () => {
  it('lets each of the five documented hosts through', () => {
    expect(assertAllowedUrl(AUGMENT_TABLE_URL).hostname).toBe('game.gtimg.cn');
    expect(assertAllowedUrl(AUGMENT_RANK_URL).hostname).toBe('mlol.qt.qq.com');
    expect(assertAllowedUrl('https://api-hc.metatft.com/comps_stats').hostname).toBe('api-hc.metatft.com');
    expect(assertAllowedUrl(`${ARAMHEX_BASE}/latest.json`).hostname).toBe('raw.githubusercontent.com');
    expect(assertAllowedUrl(TFT_STATIC_URL).hostname).toBe('raw.communitydragon.org');
    expect(allowedHosts().sort()).toEqual(
      [
        'api-hc.metatft.com',
        'game.gtimg.cn',
        'mlol.qt.qq.com',
        'raw.communitydragon.org',
        'raw.githubusercontent.com',
      ].sort(),
    );
  });

  it('refuses any other host, and says which one', () => {
    expect(() => assertAllowedUrl('https://example.com/x.json')).toThrow('不在出网白名单里：example.com');
    expect(() => assertAllowedUrl('https://raw.githubusercontent.com/other/repo/main/x.json')).toThrow(RAW_REPO_PREFIX);
    expect(() => assertAllowedUrl('https://raw.communitydragon.org/latest/plugins/x.js')).toThrow(CDRAGON_TFT_PREFIX);
  });

  it('不吃原型链上的键：constructor / __proto__ 也必须被拒', () => {
    // `in` 会把这两个当成「在名单里」，而它们是任何对象字面量都能命中的键。
    expect(() => assertAllowedUrl('https://constructor/x.json')).toThrow('不在出网白名单里：constructor');
    expect(() => assertAllowedUrl('https://__proto__/x.json')).toThrow('不在出网白名单里：__proto__');
    expect(() => assertAllowedUrl('https://toString/x.json')).toThrow('不在出网白名单里：tostring');
  });

  it('refuses plain http even on an allowed host', () => {
    expect(() => assertAllowedUrl('http://game.gtimg.cn/x.json')).toThrow('https');
  });

  it('sends no player identifier in any outbound URL', () => {
    for (const url of [AUGMENT_TABLE_URL, AUGMENT_RANK_URL, `${ARAMHEX_BASE}/latest.json`, TFT_STATIC_URL]) {
      expect(url).not.toMatch(/puuid|summoner|gameId|game_id/i);
    }
  });
});

describe('来源标注（M6.1）', () => {
  it('prints the address, the fetch time and the licence', () => {
    const line = sourceLine([
      {
        url: `${ARAMHEX_BASE}/latest.json`,
        fetchedAt: '2026-11-26T09:12:33.000Z',
        license: 'CC BY-NC 4.0',
      },
    ]);
    expect(line).toContain(ARAMHEX_BASE);
    expect(line).toContain('取数 2026-11-26');
    expect(line).toContain('CC BY-NC 4.0');
  });

  it('skips a source that was not reached, and says so when none was', () => {
    expect(sourceLine([{ url: 'https://x', fetchedAt: '' }])).toBe('来源：这一轮没有任何外部数据取到');
  });
});
