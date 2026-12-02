/**
 * 本局流水：一条事件只记一次、有界、按类型与重要度筛「最近 N 条」。
 *
 * 这一层的价值在于「说过的不等于发生的」——所以 `said` 单独一个字段，且被闸门挡下的事件
 * 照样在流水里。
 */
import { describe, expect, it } from 'vitest';
import { HISTORY_MAX, MatchHistory, filterNote, historyLines, importanceOf } from '../src/history.ts';
import type { LiveEvent } from '../src/lcd.ts';

function event(type: string, at: number, detail?: LiveEvent['detail']): LiveEvent {
  return { type, at, label: type, key: `id:${at}`, detail };
}

describe('MatchHistory', () => {
  it('同一个 key 只记一次，重复返回 null', () => {
    const history = new MatchHistory();
    const entry = { key: 'id:1', kind: 'event' as const, at: '01:00', label: '小龙（火）', importance: 2 as const, eventType: 'DragonKill' };
    expect(history.add(entry)).not.toBeNull();
    expect(history.add(entry)).toBeNull();
    expect(history.size).toBe(1);
  });

  it('超过上限时丢最早的，保留最近的', () => {
    const history = new MatchHistory();
    for (let i = 0; i < HISTORY_MAX + 5; i += 1) {
      history.add({ key: `k${i}`, kind: 'event', at: '00:01', label: `事件 ${i}`, importance: 1, eventType: 'X' });
    }
    expect(history.size).toBe(HISTORY_MAX);
    expect(history.all()[0].label).toBe('事件 5');
  });

  it('按类型与重要度筛，limit 取最近的那几条', () => {
    const history = new MatchHistory();
    history.add({ key: 'a', kind: 'event', at: '01:00', label: '一血', importance: 3, eventType: 'FirstBlood' });
    history.add({ key: 'b', kind: 'phase', at: '10:00:00', label: '阶段变为「选人」', importance: 1, eventType: 'phase' });
    history.add({ key: 'c', kind: 'event', at: '02:00', label: '推塔', importance: 2, eventType: 'TurretKilled' });

    expect(history.query({ kind: 'event' }).map((entry) => entry.label)).toEqual(['一血', '推塔']);
    expect(history.query({ kind: 'event', minImportance: 3 }).map((entry) => entry.label)).toEqual(['一血']);
    expect(history.query({ kind: 'event', limit: 1 }).map((entry) => entry.label)).toEqual(['推塔']);
    expect(history.query({ kind: 'all' })).toHaveLength(3);
  });

  it('markSaid 只标已存在的那条，找不到就算了', () => {
    const history = new MatchHistory();
    history.add({ key: 'a', kind: 'event', at: '01:00', label: '一血', importance: 3, eventType: 'FirstBlood' });
    history.markSaid('a');
    history.markSaid('没有这条');
    expect(history.all()[0].said).toBe(true);
    expect(history.all()).toHaveLength(1);
  });

  it('reset 清空一切，换局不会带着上一局的键', () => {
    const history = new MatchHistory();
    history.add({ key: 'a', kind: 'event', at: '01:00', label: '一血', importance: 3, eventType: 'FirstBlood' });
    history.reset();
    expect(history.size).toBe(0);
    expect(history.add({ key: 'a', kind: 'event', at: '01:00', label: '一血', importance: 3, eventType: 'FirstBlood' })).not.toBeNull();
  });

  it('重要度按事件类型给，认不出的记 1', () => {
    expect(importanceOf(event('Ace', 10))).toBe(3);
    expect(importanceOf(event('BaronKill', 10))).toBe(3);
    expect(importanceOf(event('DragonKill', 10))).toBe(2);
    expect(importanceOf(event('ChampionKill', 10, { killStreak: 3 }))).toBe(3);
    expect(importanceOf(event('ChampionKill', 10, { killStreak: 1 }))).toBe(2);
    expect(importanceOf(event('MinionsSpawning', 10))).toBe(1);
  });

  it('正文标出「已播报」，筛选说明是人话', () => {
    const lines = historyLines([
      { seq: 1, key: 'a', kind: 'event', at: '01:00', label: '一血', importance: 3, eventType: 'FirstBlood', said: true },
      { seq: 2, key: 'b', kind: 'event', at: '02:00', label: '推塔', importance: 2, eventType: 'TurretKilled', said: false },
    ]);
    expect(lines).toEqual(['01:00 一血（已播报）', '02:00 推塔']);
    expect(filterNote('event', 2)).toBe('局内事件，重要度 ≥2');
  });
});
