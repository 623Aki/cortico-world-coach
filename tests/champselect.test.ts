/**
 * 选人阶段的事实：双方、禁用、位置、大乱斗备战席。
 *
 * 夹具照 LCU 的会话形状写：`actions` 是二维数组，锁定信息藏在 `completed` 里；备战席只在随机模式有。
 */
import { describe, expect, it } from 'vitest';
import { champSelectLines, flattenActions, parseChampSelect } from '../src/champselect.ts';
import { parseChampionSummary } from '../src/champions.ts';

const BOOK = parseChampionSummary([
  { id: 1, name: '安妮', alias: 'Annie', roles: ['mage'] },
  { id: 54, name: '墨菲特', alias: 'Malphite', roles: ['tank'] },
  { id: 157, name: '亚索', alias: 'Yasuo', roles: ['fighter'] },
  { id: 238, name: '劫', alias: 'Zed', roles: ['assassin'] },
  { id: 950, name: '纳亚菲利', alias: 'Naafiri', roles: ['assassin', 'fighter'] },
]);

function classicSession() {
  return {
    localPlayerCellId: 2,
    timer: { phase: 'BAN_PICK' },
    bans: { myTeamBans: [157], theirTeamBans: [1] },
    myTeam: [
      { cellId: 0, championId: 0, assignedPosition: 'TOP' },
      { cellId: 1, championId: 54, assignedPosition: 'JUNGLE' },
      { cellId: 2, championId: 238, assignedPosition: 'MIDDLE' },
      { cellId: 3, championId: 0, assignedPosition: 'BOTTOM' },
      { cellId: 4, championId: 0, assignedPosition: 'UTILITY' },
    ],
    theirTeam: [
      { cellId: 5, championId: 157, assignedPosition: 'MIDDLE' },
      { cellId: 6, championId: 0, assignedPosition: 'TOP' },
    ],
    actions: [
      [{ actorCellId: 1, championId: 54, type: 'pick', completed: true, isAllyAction: true }],
      [{ actorCellId: 5, championId: 157, type: 'pick', completed: true, isAllyAction: false }],
      [{ actorCellId: 2, championId: 238, type: 'pick', completed: false, isAllyAction: true }],
    ],
  };
}

function aramSession() {
  return {
    localPlayerCellId: 1,
    timer: { phase: 'FINALIZATION' },
    benchEnabled: true,
    benchChampions: [{ championId: 950, isPriority: true }, { championId: 1 }],
    myTeam: [
      { cellId: 0, championId: 54 },
      { cellId: 1, championId: 238 },
    ],
    theirTeam: [{ cellId: 5, championId: 157 }],
    actions: [],
  };
}

describe('parseChampSelect', () => {
  it('lists both sides, the bans, the positions still open and who I am', () => {
    const facts = parseChampSelect(classicSession(), BOOK)!;
    expect(facts.isAram).toBe(false);
    expect(facts.localCellId).toBe(2);
    expect(facts.myChampion?.championName).toBe('劫');
    expect(facts.myChampion?.locked).toBe(false);
    expect(facts.self.map((p) => p.position)).toEqual(['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY']);
    expect(facts.enemy.map((p) => p.championName)).toEqual(['', '亚索']); // 上单还没选，中单是亚索
    expect(facts.bansSelf).toEqual([157]);
    expect(facts.bansEnemy).toEqual([1]);
    expect(facts.openPositions).toEqual(['TOP', 'BOTTOM', 'UTILITY']);
  });

  it('knows when it is my turn to pick, from the incomplete pick action', () => {
    const facts = parseChampSelect(classicSession(), BOOK)!;
    // 夹具里本地格位 2 有一条未完成的 pick 动作，所以这一拍轮到我。
    expect(facts.myTurn).toBe(true);

    const done = classicSession();
    done.actions[2] = [{ actorCellId: 2, championId: 238, type: 'pick', completed: true, isAllyAction: true }];
    expect(parseChampSelect(done, BOOK)!.myTurn).toBe(false);

    // 别人的回合不算「轮到我」，哪怕我这一格还是空的。
    const otherTurn = classicSession();
    otherTurn.actions[2] = [{ actorCellId: 3, championId: 0, type: 'pick', completed: false, isAllyAction: true }];
    expect(parseChampSelect(otherTurn, BOOK)!.myTurn).toBe(false);
  });

  it('marks the locked pick from the actions, not from the team list', () => {
    const facts = parseChampSelect(classicSession(), BOOK)!;
    const jungle = facts.self.find((p) => p.position === 'JUNGLE')!;
    expect(jungle.locked).toBe(true);
    expect(facts.enemy.find((p) => p.position === 'MIDDLE')?.locked).toBe(true);
  });

  it('reads the ARAM bench as this side’s selectable champions', () => {
    const facts = parseChampSelect(aramSession(), BOOK)!;
    expect(facts.isAram).toBe(true);
    expect(facts.bench.map((item) => item.name)).toEqual(['纳亚菲利', '安妮']);
    expect(facts.myChampion?.championName).toBe('劫');
  });

  it('says what is missing instead of making names up', () => {
    const facts = parseChampSelect(classicSession(), null)!;
    expect(facts.self[2].championName).toBe('');
    expect(facts.note).toContain('英雄表');
    const text = champSelectLines(facts, '单双排', null).join('\n');
    expect(text).toContain('英雄表未收录（id 238）');
    expect(text).toContain('禁用：己方 id 157；对方 id 1');
  });

  it('returns null for a session that is not an object', () => {
    expect(parseChampSelect(null, BOOK)).toBeNull();
  });
});

describe('champSelectLines', () => {
  it('states the facts and points out the side that is hidden', () => {
    const facts = parseChampSelect(aramSession(), BOOK)!;
    const text = champSelectLines(facts, '极地大乱斗', BOOK).join('\n');
    expect(text).toContain('选人（极地大乱斗，FINALIZATION）');
    expect(text).toContain('本地格位：1');
    expect(text).toContain('位置没给 劫（已选未锁，刺客） ← 我');
    expect(text).toContain('我方可用（能换上的）：纳亚菲利、安妮');
    expect(text).not.toMatch(/必须选|建议选|应该选/);
  });

  it('says the enemy side was not given rather than leaving it blank', () => {
    const facts = parseChampSelect({ myTeam: [], theirTeam: [], actions: [] }, BOOK)!;
    const text = champSelectLines(facts, '单双排', BOOK).join('\n');
    expect(text).toContain('对方：客户端没给');
    expect(text).toContain('己方：客户端没给');
    expect(text).toContain('禁用：己方 客户端没给；对方 客户端没给');
  });

  it('uses the subset endpoint for the new ARAM candidate list', () => {
    // 新版客户端没有重掷：五格还没有英雄、benchChampions 为空，候选只在子集端点里。
    const session = {
      localPlayerCellId: 0,
      timer: { phase: 'BAN_PICK' },
      myTeam: [{ cellId: 0, championId: 0 }],
      theirTeam: [],
      actions: [],
    };
    const facts = parseChampSelect(session, BOOK, [157, 238])!;
    expect(facts.isAram).toBe(true);
    expect(facts.bench).toEqual([]);
    expect(facts.subset.map((item) => item.name)).toEqual(['亚索', '劫']);
    const text = champSelectLines(facts, '极地大乱斗', BOOK).join('\n');
    expect(text).toContain('我方本轮候选（系统给的）：亚索、劫');
    // 新机制里候选与可用是两回事：没有「可用」时不该编一行空的出来。
    expect(text).not.toContain('我方可用');
    expect(text).not.toContain('备战席');
  });

  it('keeps candidates and “available” side by side instead of dropping one', () => {
    // 实测界面：上方一行「可用」有英雄，同时子集端点也给着这一轮的候选。
    // 之前写成「子集非空就用子集」，bench 一到手就被整块吞掉——界面上明明有，输出里没有。
    const session = {
      localPlayerCellId: 0,
      benchEnabled: true,
      benchChampions: [{ championId: 1 }, { championId: 54 }],
      timer: { phase: 'FINALIZATION' },
      myTeam: [{ cellId: 0, championId: 238 }],
      theirTeam: [],
      actions: [],
    };
    const facts = parseChampSelect(session, BOOK, [157, 238])!;
    expect(facts.subset.map((item) => item.name)).toEqual(['亚索', '劫']);
    expect(facts.bench.map((item) => item.name)).toEqual(['安妮', '墨菲特']);
    const text = champSelectLines(facts, '极地大乱斗', BOOK).join('\n');
    expect(text).toContain('我方本轮候选（系统给的）：亚索、劫');
    expect(text).toContain('我方可用（能换上的）：安妮、墨菲特');
  });

  it('ignores a subset that is not an id array (404 body, object, null)', () => {
    for (const subset of [null, undefined, { errorCode: 'RESOURCE_NOT_FOUND' }, 'nope', [0, -1, 'x']]) {
      const facts = parseChampSelect(aramSession(), BOOK, subset)!;
      expect(facts.subset).toEqual([]);
      expect(facts.bench).toHaveLength(2);
    }
  });
});

describe('flattenActions', () => {
  it('flattens the turn groups and keeps only the fields the caller needs', () => {
    const rows = flattenActions([[{ actorCellId: 1, championId: 5, type: 'ban', completed: true, isAllyAction: true, id: 9 }]]);
    expect(rows).toEqual([{ actorCellId: 1, championId: 5, type: 'ban', completed: true, isAllyAction: true }]);
  });
});
