/**
 * The two pure parts: reading a gameflow answer, and turning its values into what Coo is told.
 *
 * The fixtures are shaped like the client's own answers; none of them names a real queue beyond the
 * numbers the client uses for them.
 */
import { describe, expect, it } from 'vitest';
import {
  gameLine,
  impliedGameMode,
  modeLabel,
  MODE_LINE_NONE_NOTE,
  modeLineDetail,
  modeLineLabel,
  modeLineOf,
  phaseLabel,
  queueKindOf,
  queueLabel,
  readSession,
  stateLines,
  type QueueKind,
} from '../src/modes.ts';
import { parseLockfile } from '../src/lcu.ts';
import type { QueueInfo } from '../src/queues.ts';

describe('parseLockfile', () => {
  it('reads the five fields the client writes', () => {
    const lockfile = parseLockfile('LeagueClient:4321:54321:secret:https', 'C:\\x\\lockfile');
    expect(lockfile).toEqual({
      pid: 4321,
      port: 54321,
      password: 'secret',
      protocol: 'https',
      source: 'lockfile',
      file: 'C:\\x\\lockfile',
    });
  });

  it('rejects a line with fewer parts', () => {
    expect(parseLockfile('LeagueClient:4321:54321', 'x')).toBeNull();
  });

  it('rejects a port that is not a positive number', () => {
    expect(parseLockfile('LeagueClient:1:0:p:https', 'x')).toBeNull();
  });
});

describe('readSession', () => {
  it('keeps the stage, the mode and the queue', () => {
    const facts = readSession({
      phase: 'InProgress',
      gameData: { gameMode: 'KIWI', queue: { id: 450, name: '极地大乱斗' } },
    });
    expect(facts).toEqual({
      phase: 'InProgress',
      gameMode: 'KIWI',
      queueId: 450,
      queueName: '极地大乱斗',
      gameId: null,
      gameTime: null,
    });
  });

  it('gives empty values rather than throwing when the client leaves parts out', () => {
    expect(readSession({ phase: 'Lobby' })).toEqual({
      phase: 'Lobby',
      gameMode: '',
      queueId: null,
      queueName: null,
      gameId: null,
      gameTime: null,
    });
  });

  it('returns nothing for a session that is not an object', () => {
    expect(readSession(null)).toBeNull();
  });
});

describe('labels', () => {
  it('names the stages the client can be in', () => {
    expect(phaseLabel('ChampSelect')).toBe('选择英雄');
    expect(phaseLabel('InProgress')).toBe('对局中');
  });

  it('names the modes by the string the client sends', () => {
    expect(modeLabel('CLASSIC')).toBe('召唤师峡谷');
    expect(modeLabel('KIWI')).toBe('海克斯大乱斗');
    expect(modeLabel('TFT')).toBe('云顶之弈');
  });

  it('says a mode is unrecognized instead of echoing it', () => {
    expect(modeLabel('SOMETHING_NEW')).toBe('未识别');
    expect(phaseLabel('SomeFuturePhase')).toBe('未识别');
  });

  it('prefers the queue name the client gives, and falls back to its number', () => {
    expect(queueLabel(450, '极地大乱斗')).toBe('极地大乱斗');
    expect(queueLabel(450, null)).toBe('队列 450');
    expect(queueLabel(null, null)).toBe('未识别');
  });
});

const MAYHEM: QueueInfo = {
  id: 2400,
  name: 'ARAM: Mayhem',
  group: 'kARAM',
  type: '',
  isRanked: null,
  gameMode: '',
};

const RANKED_SOLO: QueueInfo = {
  id: 420,
  name: 'Ranked Solo/Duo',
  group: 'kSummonersRift',
  type: 'RANKED_SOLO_5x5',
  isRanked: true,
  gameMode: 'CLASSIC',
};

describe('gameLine', () => {
  it('does not repeat the mode when the queue is the same game', () => {
    const line = gameLine(
      {
        phase: 'InProgress',
        gameMode: 'KIWI',
        queueId: 2400,
        queueName: null,
        queueKind: 'mayhem',
        patch: '14.23.1',
        gameId: null,
        gameTime: null,
      },
      MAYHEM,
    );
    expect(line).toBe('海克斯大乱斗 · ARAM: Mayhem');
  });

  it('puts the mode first when the queue narrows it', () => {
    const line = gameLine(
      {
        phase: 'ChampSelect',
        gameMode: 'CLASSIC',
        queueId: 420,
        queueName: null,
        queueKind: 'ranked-solo',
        patch: '',
        gameId: null,
        gameTime: null,
      },
      RANKED_SOLO,
    );
    expect(line).toBe('召唤师峡谷，单双排 · Ranked Solo/Duo');
  });

  it('says one "unrecognized" rather than two when nothing is known', () => {
    const line = gameLine(
      { phase: 'None', gameMode: '', queueId: null, queueName: null, queueKind: 'other', patch: '', gameId: null, gameTime: null },
      null,
    );
    expect(line).toBe('未识别');
  });
});

describe('stateLines', () => {
  it('answers the four facts in a fixed order', () => {
    const lines = stateLines(
      {
        phase: 'Lobby',
        gameMode: 'KIWI',
        queueId: 2400,
        queueName: null,
        queueKind: 'mayhem',
        patch: '14.23.1',
        gameId: null,
        gameTime: null,
      },
      MAYHEM,
    );
    expect(lines).toEqual([
      '阶段：大厅',
      '模式：海克斯大乱斗',
      '队列：海克斯大乱斗 · ARAM: Mayhem',
      '版本：14.23.1',
    ]);
  });

  it('says the client did not give the version rather than leaving the line out', () => {
    const lines = stateLines(
      { phase: 'Lobby', gameMode: 'CLASSIC', queueId: 420, queueName: null, queueKind: 'ranked-solo', patch: '', gameId: null, gameTime: null },
      RANKED_SOLO,
    );
    expect(lines[3]).toBe('版本：客户端没给');
  });

  it('names the match and its elapsed time while one is running', () => {
    const lines = stateLines(
      {
        phase: 'InProgress',
        gameMode: 'KIWI',
        queueId: 2400,
        queueName: null,
        queueKind: 'mayhem',
        patch: '14.23.1',
        gameId: 7451234567,
        gameTime: 754,
      },
      MAYHEM,
    );
    expect(lines[4]).toBe('对局：7451234567，已进行 12:34');
  });

  it('says the match id is missing instead of writing a zero', () => {
    const lines = stateLines(
      {
        phase: 'InProgress',
        gameMode: 'KIWI',
        queueId: 2400,
        queueName: null,
        queueKind: 'mayhem',
        patch: '',
        gameId: null,
        gameTime: null,
      },
      MAYHEM,
    );
    expect(lines[4]).toBe('对局：客户端没给这一局的编号（gameId）');
  });
});

describe('对局字段（P2）', () => {
  it('reads the match id and elapsed seconds when the client gives them', () => {
    const facts = readSession({
      phase: 'InProgress',
      gameData: { gameMode: 'CLASSIC', gameId: 7451234567, gameTime: 61.5, queue: { id: 420 } },
    });
    expect(facts?.gameId).toBe(7451234567);
    expect(facts?.gameTime).toBe(61.5);
  });

  it('keeps both empty on the idle lobby session', () => {
    const facts = readSession({ phase: 'None' });
    expect(facts?.gameId).toBeNull();
    expect(facts?.gameTime).toBeNull();
    expect(stateLines({ ...facts!, queueKind: 'other', patch: '' }, null)).toHaveLength(4);
  });
});

describe('云顶对局不给 gameMode（实测 1210）', () => {
  /** 国服 16.23 实测：gameData 里只有 gameId / queue / 双方玩家，没有 gameMode 也没有 map。 */
  const QUEUE_1210: QueueInfo = {
    id: 1210,
    name: '云顶之弈 (英雄联盟传奇 恭喜发财)',
    group: 'kTeamfightTactics',
    type: 'CHONCC_TREASURE_TFT',
    isRanked: false,
    gameMode: 'TFT',
  };

  it('classifies 1210 as a cloud-top queue even without the id table', () => {
    expect(queueKindOf(1210, QUEUE_1210)).toBe('tft-other');
    expect(queueKindOf(1210, null)).toBe('tft-other'); // 表里已收录，不靠目录
  });

  it('takes the mode from the queue catalogue when the session gives none', () => {
    expect(impliedGameMode(QUEUE_1210)).toBe('TFT');
    // assets 源没有 gameMode 字段时，从 type 认同一件事。
    expect(impliedGameMode({ ...QUEUE_1210, gameMode: '' })).toBe('TFT');
    expect(impliedGameMode(null)).toBe('');
    expect(impliedGameMode({ ...QUEUE_1210, gameMode: '', type: 'NORMAL' })).toBe('');
  });
});

describe('modeLineOf（SH1：10 个桶 → 3 条线 + none）', () => {
  const ALL: QueueKind[] = [
    'ranked-solo',
    'ranked-flex',
    'normal',
    'aram',
    'mayhem',
    'tft-ranked',
    'tft-normal',
    'tft-other',
    'arena',
    'other',
  ];

  it('逐桶断言，一个不漏', () => {
    expect(ALL.map((kind) => [kind, modeLineOf(kind)])).toEqual([
      ['ranked-solo', 'rift'],
      ['ranked-flex', 'rift'],
      ['normal', 'rift'],
      ['aram', 'aram'],
      ['mayhem', 'aram'],
      ['tft-ranked', 'tft'],
      ['tft-normal', 'tft'],
      ['tft-other', 'tft'],
      ['arena', 'none'],
      ['other', 'none'],
    ]);
  });

  it('子档只分乱斗，其余线不带子档', () => {
    expect(modeLineDetail('aram')).toBe('aram.classic');
    expect(modeLineDetail('mayhem')).toBe('aram.mayhem');
    expect(modeLineDetail('ranked-solo')).toBe('rift');
    expect(modeLineDetail('tft-other')).toBe('tft');
    expect(modeLineDetail('arena')).toBe('none');
  });

  it('none 也有一句固定的在场说明，不沉默得像坏了', () => {
    expect(modeLineLabel('arena')).toBe('未支持的模式');
    expect(modeLineLabel('mayhem')).toBe('乱斗');
    expect(MODE_LINE_NONE_NOTE).toContain('没有数据');
  });
});
