/**
 * 本轮三选一的状态机：只喂日志行，看它把状态压成什么。
 *
 * 这里的关键不是"能解析"，而是几条容易写错的规则：同一条候选会重推两次、重掷会整条换掉、
 * 选完会先推 694 再推一条全空 693，而这条全空不能被当成"又来了新的一轮"。
 */
import { createCipheriv } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { deriveKey } from '../src/icreate.ts';
import { MayhemTracker, emptySnapshot, logTime } from '../src/mayhem.ts';

const KEY = deriveKey('c091ef39-359e-5f7a-aba9-c9589ea1ef5e');

function encrypt(plain: string): string {
  const cipher = createCipheriv('aes-128-cbc', KEY, KEY);
  return Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]).toString('hex');
}

function line(at: string, payload: unknown): string {
  return `[${at}] [info]  ${encrypt(`game-log-> ${JSON.stringify(payload)}`)}`;
}

const at = (t: string) => `2026-11-26 ${t}`;

function candidates(...names: string[]) {
  return {
    dwSubCmd: 693,
    form: 'game',
    params: {
      astAugments: [0, 1, 2, 3, 4].map((i) => ({ bIsAbilityAugment: 0, chSpellSlot: 0, szAugmentName: names[i] ?? '' })),
    },
  };
}

const pick = (index: number) => ({ dwSubCmd: 694, form: 'game', params: { dwAugmentIndex: index } });

const players = (hero: string, rankName = 'EMERALD') => ({
  dwSubCmd: 631,
  form: 'game',
  params: {
    astPlayerList: [
      { dwIsLocal: 0, dwNetWorkID: 1, szHeroName: '%4e%61%61%66%69%72%69', dwTeamID: 100 },
      { dwIsLocal: 1, dwNetWorkID: 2, szHeroName: hero, dwTeamID: 100, szCurrentEloRank: rankName },
    ],
  },
});

/** 一个只回放一次的读取器：第一次给出全部行，之后给空。 */
function replay(lines: string[]) {
  let served = false;
  return (_path: string, offset: number) => {
    if (served) return { lines: [], offset };
    served = true;
    return { lines, offset: offset + 1 };
  };
}

describe('MayhemTracker', () => {
  it('reports a new offering once and ignores the duplicate push', () => {
    const tracker = new MayhemTracker({
      path: 'x',
      key: KEY,
      read: replay([
        line(at('00:06:41.828'), candidates('ARAM_Flashy', 'ARAM_ThreadtheNeedle', 'ARAM_WithHaste')),
        line(at('00:06:41.844'), candidates('ARAM_Flashy', 'ARAM_ThreadtheNeedle', 'ARAM_WithHaste')),
      ]),
    });
    const transitions = tracker.poll();
    expect(transitions).toEqual([
      { kind: 'offered', names: ['ARAM_Flashy', 'ARAM_ThreadtheNeedle', 'ARAM_WithHaste'], at: at('00:06:41.828') },
    ]);
    expect(tracker.snapshot().candidates).toHaveLength(3);
  });

  it('treats a changed list as a reroll, keeping slot order', () => {
    const tracker = new MayhemTracker({
      path: 'x',
      key: KEY,
      read: replay([
        line(at('00:06:45.679'), candidates('ARAM_Flashy', 'ARAM_ThreadtheNeedle', 'PinballSnowball')),
        line(at('00:06:46.711'), candidates('ARAM_Upgrade_Sheen', 'ARAM_ThreadtheNeedle', 'PinballSnowball')),
      ]),
    });
    const transitions = tracker.poll();
    expect(transitions.map((t) => t.kind)).toEqual(['offered', 'offered']);
    expect(tracker.snapshot()).toMatchObject({
      candidates: ['ARAM_Upgrade_Sheen', 'ARAM_ThreadtheNeedle', 'PinballSnowball'],
      offeredAt: at('00:06:46.711'),
    });
  });

  it('resolves the picked slot to the name that was on it, then clears the offering', () => {
    const tracker = new MayhemTracker({
      path: 'x',
      key: KEY,
      read: replay([
        line(at('00:11:21.790'), candidates('ARAM_BluntForce', 'EscapePlan', 'VeilOfWarding')),
        line(at('00:11:22.497'), pick(0)),
        line(at('00:11:22.558'), candidates()),
      ]),
    });
    const transitions = tracker.poll();
    expect(transitions[1]).toEqual({ kind: 'picked', index: 0, name: 'ARAM_BluntForce', at: at('00:11:22.497') });
    // 选完那条全空 693 是收尾，不是新一轮。
    expect(transitions.map((t) => t.kind)).toEqual(['offered', 'picked']);
    const snapshot = tracker.snapshot();
    expect(snapshot.candidates).toEqual([]);
    expect(snapshot.chosen).toEqual({ index: 0, name: 'ARAM_BluntForce', at: at('00:11:22.497') });
  });

  it('does not invent a round out of the all-empty push at the very start', () => {
    const tracker = new MayhemTracker({
      path: 'x',
      key: KEY,
      read: replay([line(at('00:04:04.600'), candidates())]),
    });
    expect(tracker.poll()).toEqual([]);
    expect(tracker.snapshot()).toEqual(emptySnapshot());
  });

  it('reports the chosen name as null when the slot was empty', () => {
    const tracker = new MayhemTracker({
      path: 'x',
      key: KEY,
      read: replay([line(at('00:11:21.790'), candidates('A', 'B')), line(at('00:11:22.497'), pick(4))]),
    });
    const transitions = tracker.poll();
    expect(transitions[1]).toEqual({ kind: 'picked', index: 4, name: null, at: at('00:11:22.497') });
  });

  it('remembers only the local player from the roster', () => {
    const tracker = new MayhemTracker({
      path: 'x',
      key: KEY,
      read: replay([line(at('00:04:00.000'), players('Zed'))]),
    });
    expect(tracker.poll()).toEqual([]); // 名单不是转移，不该触发推送
    expect(tracker.snapshot().me).toEqual({ heroName: 'Zed', rank: 'EMERALD' });
  });

  it('ignores lines it cannot decrypt instead of throwing', () => {
    const tracker = new MayhemTracker({
      path: 'x',
      key: KEY,
      read: replay(['[2026-11-26 00:04:00.000] [info]  deadbeef', 'not a log line']),
    });
    expect(tracker.poll()).toEqual([]);
  });
});

describe('时效', () => {
  it('counts a fresh offering as fresh and an old one as stale', () => {
    const tracker = new MayhemTracker({
      path: 'x',
      key: KEY,
      read: replay([line(at('00:11:21.790'), candidates('A', 'B', 'C'))]),
    });
    tracker.poll();
    const offered = logTime(at('00:11:21.790'));
    expect(tracker.fresh(offered + 30_000)).toBe(true);
    expect(tracker.fresh(offered + 61_000)).toBe(false);
  });

  it('is never fresh without candidates', () => {
    expect(new MayhemTracker({ path: 'x', key: KEY }).fresh(Date.now())).toBe(false);
  });

  it('parses log timestamps as local wall-clock time', () => {
    expect(logTime('2026-11-26 00:11:21.790')).toBeGreaterThan(0);
    expect(logTime('garbage')).toBe(0);
  });
});
