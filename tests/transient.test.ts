/**
 * 本局内存态：陈旧度按**对局钟**算（暂停不计），不推断人在做什么。
 *
 * 这一层最容易被写坏的地方，是用挂钟算「多少秒没变」：客户端暂停时挂钟照走，
 * 于是同一份数据会凭空变旧。
 */
import { describe, expect, it } from 'vitest';
import { advance, ageText, lastObjective, transientLines } from '../src/transient.ts';
import type { LiveEvent } from '../src/lcd.ts';

function objective(type: string, at: number): LiveEvent {
  return { type, at, label: '小龙（火）', key: `id:${at}` };
}

describe('transient', () => {
  it('值变了的项把「最后变化时刻」推到现在，没变的保留原时刻', () => {
    const first = advance(null, { gameTime: 100, gold: 300, level: 5, teamKills: 2 });
    expect(first.fields.gold).toEqual({ value: '300', sinceGameTime: 100 });

    const second = advance(first, { gameTime: 160, gold: 300, level: 6, teamKills: 2 });
    expect(second.fields.gold).toEqual({ value: '300', sinceGameTime: 100 });
    expect(second.fields.level).toEqual({ value: '6', sinceGameTime: 160 });
    expect(second.samples).toBe(2);
  });

  it('第一次只记基线，不声称「多久没变」', () => {
    const state = advance(null, { gameTime: 100, gold: 300, level: 5, teamKills: 2 });
    const lines = transientLines({
      state,
      readAt: '20:00:00',
      events: [],
      selfDead: false,
      respawnSec: null,
      augments: [],
      note: '',
    }).join('\n');
    expect(lines).toContain('这一拍只记了基线');
    expect(lines).toContain('对局 01:40');
  });

  it('第二拍起给「多久没变」，用的是对局钟差', () => {
    let state = advance(null, { gameTime: 100, gold: 300, level: 5, teamKills: 2 });
    state = advance(state, { gameTime: 145, gold: 300, level: 5, teamKills: 2 });
    const lines = transientLines({
      state,
      readAt: '20:00:00',
      events: [],
      selfDead: false,
      respawnSec: null,
      augments: [],
      note: '',
    }).join('\n');
    expect(lines).toContain('金币 300：01:40 之后没变（已 45 秒）');
  });

  it('对局钟读不到时不编秒数，明说这一项不给', () => {
    const state = advance(null, { gameTime: null, gold: 300, level: 5, teamKills: 2 });
    const lines = transientLines({
      state,
      readAt: '20:00:00',
      events: [],
      selfDead: null,
      respawnSec: null,
      augments: [],
      note: '',
    }).join('\n');
    expect(lines).toContain('对局钟读不到');
    expect(lines).toContain('客户端没给「在等复活」这个字段');
    expect(lines).not.toContain('秒没变');
  });

  it('第一拍没有对局钟时，第二拍不把 00:00 当成「从这时起没变」', () => {
    // 第一拍读不到对局钟、第二拍读到了，值恰好没变：这只是「从第一次看到它起过了多久」，
    // 中间可能变过。这一层的价值就是「不假装知道新鲜度」。
    let state = advance(null, { gameTime: null, gold: 300, level: 5, teamKills: 2 });
    state = advance(state, { gameTime: 750, gold: 300, level: 5, teamKills: 2 });
    const lines = transientLines({
      state,
      readAt: '20:00:00',
      events: [],
      selfDead: false,
      respawnSec: null,
      augments: [],
      note: '',
    }).join('\n');
    expect(lines).toContain('对局 12:30');
    expect(lines).toContain('这一项没有对局钟基线');
    expect(lines).not.toContain('00:00 之后没变');
  });

  it('资源那一段给「多久以前」，没有就明说还没有', () => {
    const events = [objective('DragonKill', 320), objective('TurretKilled', 560)];
    expect(lastObjective(events)?.type).toBe('TurretKilled');
    expect(lastObjective([])).toBeNull();
    let state = advance(null, { gameTime: 700, gold: 1, level: 1, teamKills: 0 });
    state = advance(state, { gameTime: 700, gold: 1, level: 1, teamKills: 0 });
    const lines = transientLines({
      state,
      readAt: '20:00:00',
      events,
      selfDead: false,
      respawnSec: null,
      augments: [{ name: '无尽饥渴', at: '09:12' }],
      note: '',
    }).join('\n');
    expect(lines).toContain('上一条是 小龙（火）（09:20），之后过了 2 分 20 秒');
    expect(lines).toContain('本局见过的强化（1 张）：无尽饥渴（09:12）');
    expect(lines).toContain('不推断人在做什么');
  });

  it('在等复活时把客户端给的秒数原样写出来，不给就明说没给', () => {
    const state = advance(null, { gameTime: 100, gold: 1, level: 1, teamKills: 0 });
    const dead = transientLines({
      state,
      readAt: '20:00:00',
      events: [],
      selfDead: true,
      respawnSec: 8.4,
      augments: [],
      note: '',
    }).join('\n');
    expect(dead).toContain('在等复活，客户端给了 8 秒');
    const unknown = transientLines({
      state,
      readAt: '20:00:00',
      events: [],
      selfDead: true,
      respawnSec: null,
      augments: [],
      note: '',
    }).join('\n');
    expect(unknown).toContain('复活剩余秒数客户端没给');
  });

  it('时长写法：两分钟以内说秒', () => {
    expect(ageText(45)).toBe('45 秒');
    expect(ageText(120)).toBe('2 分');
    expect(ageText(183)).toBe('3 分 3 秒');
  });
});
