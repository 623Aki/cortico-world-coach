/**
 * 账本：判重、坏行计数、汇总口径。
 *
 * 判重那几条是这一层的核心——局号有两个来源（真号 / 本地兜底号），进程重启后对不上，
 * 所以真号缺失时必须按内容比；而内容比又不能把两局不同的对局合成一局。
 */
import { describe, expect, it } from 'vitest';
import { DEDUPE_WINDOW_MS, entryLine, isDuplicate, ledgerLine, normalizeEntry, parseLedger, sameGame, summarize, type LedgerEntry } from '../src/ledger.ts';

function entry(overrides: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    gameId: 100,
    at: '2026-11-30T10:00:00.000Z',
    patch: '16.23',
    queueKind: 'ranked-solo',
    gameMode: 'CLASSIC',
    champion: '劫',
    outcome: 'win',
    durationSec: 1800,
    kills: 8,
    deaths: 3,
    assists: 9,
    cs: 210,
    gold: 12000,
    damage: 24000,
    ...overrides,
  };
}

describe('ledger', () => {
  it('解析时把坏行与「没有对局号」分开计数', () => {
    const text = [
      ledgerLine(entry()),
      '{ 这不是 JSON',
      ledgerLine(entry({ gameId: null, kills: 1 })),
      JSON.stringify({ noAt: true }),
    ].join('\n');
    const parsed = parseLedger(text);
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.bad).toBe(2);
    expect(parsed.noId).toBe(1);
  });

  it('两边都有真号时只比号', () => {
    expect(sameGame(entry({ gameId: 1 }), entry({ gameId: 1, kills: 99 }))).toBe(true);
    expect(sameGame(entry({ gameId: 1 }), entry({ gameId: 2 }))).toBe(false);
  });

  it('真号缺失时按内容比：模式 + KDA + 时长 ±2 秒 + 12 小时窗口', () => {
    const base = entry({ gameId: null });
    expect(sameGame(base, entry({ gameId: null, durationSec: 1801 }))).toBe(true);
    expect(sameGame(base, entry({ gameId: null, durationSec: 1810 }))).toBe(false);
    expect(sameGame(base, entry({ gameId: null, kills: 7 }))).toBe(false);
    expect(sameGame(base, entry({ gameId: null, queueKind: 'aram' }))).toBe(false);
    const old = new Date(Date.parse(base.at) - DEDUPE_WINDOW_MS - 60_000).toISOString();
    expect(sameGame(base, entry({ gameId: null, at: old }))).toBe(false);
  });

  it('isDuplicate 只跟最近若干条比，不扫全表', () => {
    const old = entry({ gameId: 1 });
    const newer = Array.from({ length: 25 }, (_, index) => entry({ gameId: 100 + index }));
    expect(isDuplicate([old, ...newer], entry({ gameId: 1 }), 20)).toBe(false);
    expect(isDuplicate([old], entry({ gameId: 1 }), 20)).toBe(true);
  });

  it('落盘前把外来文本洗干净', () => {
    const clean = normalizeEntry(entry({ champion: '\u200B劫\u202E', patch: 'v'.repeat(80) }));
    expect(clean.champion).toBe('劫');
    expect(clean.patch).toHaveLength(64);
    expect(clean.outcome).toBe('win');
    expect(normalizeEntry(entry({ outcome: 'draw' as LedgerEntry['outcome'] })).outcome).toBe('unknown');
  });

  it('空账本说「还没有」，坏行不沉默', () => {
    expect(summarize([]).join('\n')).toContain('账本里还没有对局摘要');
    expect(summarize([], { bad: 3 }).join('\n')).toContain('有 3 行读不出');
  });

  it('汇总：摘要条数、胜负、模式分布、英雄池与最近几局（新的在前）', () => {
    const entries = [
      entry({ gameId: 1, at: '2026-11-28T10:00:00.000Z', champion: '劫', outcome: 'win' }),
      entry({ gameId: 2, at: '2026-11-29T10:00:00.000Z', champion: '劫', outcome: 'loss', queueKind: 'aram' }),
      entry({ gameId: 3, at: '2026-11-30T10:00:00.000Z', champion: '亚索', outcome: 'win' }),
    ];
    const lines = summarize(entries, { limit: 2, timezone: 'Asia/Shanghai' }).join('\n');
    expect(lines).toContain('对局摘要 3 条');
    expect(lines).toContain('2 胜 1 负');
    expect(lines).toContain('英雄池：劫 2 局、亚索 1 局');
    expect(lines.indexOf('亚索')).toBeLessThan(lines.indexOf('劫 ·'));
  });

  it('一局的短行带胜负、时长与 KDA；缺的写「没给」', () => {
    expect(entryLine(entry(), 'Asia/Shanghai')).toContain('胜 · 30:00 · 8/3/9 · 补刀 210');
    expect(entryLine(entry({ durationSec: null, kills: null }), 'Asia/Shanghai')).toContain('时长没给 · KDA 没给');
  });
});
