import { describe, expect, it } from 'vitest';
import { judgeTftState, parseTftPresence, tftLine } from '../src/tftclient.ts';

describe('parseTftPresence', () => {
  it('reads the four fields out of the lol subtree', () => {
    const presence = parseTftPresence({
      availability: 'away',
      lol: { gameStatus: 'inGame', gameMode: 'KIWI', queueId: '1100', gameId: '901148277421' },
    });
    expect(presence).toEqual({ gameStatus: 'inGame', gameMode: 'KIWI', queueId: 1100, gameId: 901148277421 });
  });

  it('returns null when the client has not filled the status yet', () => {
    expect(parseTftPresence(null)).toBeNull();
    expect(parseTftPresence({})).toBeNull();
    expect(parseTftPresence({ lol: {} })).toEqual({ gameStatus: '', gameMode: '', queueId: null, gameId: null });
  });

  it('does not turn a missing queue id into zero', () => {
    // `Number('')` 是 0，若直接转就会印出「队列 0」，看起来像读到了一个编号。
    expect(parseTftPresence({ lol: { gameStatus: 'inGame', queueId: '' } })?.queueId).toBeNull();
    expect(parseTftPresence({ lol: { gameStatus: 'inGame', queueId: '-1' } })?.queueId).toBeNull();
  });
});

describe('judgeTftState', () => {
  it('says nothing is there when the client process is not running', () => {
    const state = judgeTftState({ presence: null, clientUp: false, lolInGame: false });
    expect(state.kind).toBe('absent');
    expect(state.why).toContain('没运行');
  });

  it('does not take the presence for TFT while League itself is in a game', () => {
    // 同一账号不会同时打两局：LoL 在局内时，presence 的 inGame 是那一局的。
    const state = judgeTftState({
      presence: { gameStatus: 'inGame', gameMode: 'KIWI', queueId: 2400, gameId: 1 },
      clientUp: true,
      lolInGame: true,
    });
    expect(state.kind).toBe('lobby');
    expect(state.why).toContain('英雄联盟在打一局');
  });

  it('treats outOfGame as the lobby even though the last queue id is still attached', () => {
    // 实测：回到大厅后 queueId / gameMode / gameId 都还是上一局的残留。
    const state = judgeTftState({
      presence: { gameStatus: 'outOfGame', gameMode: 'KIWI', queueId: 2400, gameId: 901148277421 },
      clientUp: true,
      lolInGame: false,
    });
    expect(state.kind).toBe('lobby');
    expect(state.why).toContain('outOfGame');
  });

  it('takes inGame with a TFT queue id as this match', () => {
    const state = judgeTftState({
      presence: { gameStatus: 'inGame', gameMode: 'KIWI', queueId: 1100, gameId: 7 },
      clientUp: true,
      lolInGame: false,
    });
    expect(state.kind).toBe('ingame');
    expect(state.queueKind).toBe('tft-ranked');
    expect(state.why).toContain('云顶排位');
  });

  it('still says in-match when the queue id is missing, without inventing a queue', () => {
    const state = judgeTftState({
      presence: { gameStatus: 'inGame', gameMode: 'KIWI', queueId: null, gameId: null },
      clientUp: true,
      lolInGame: false,
    });
    expect(state.kind).toBe('ingame');
    expect(state.queueKind).toBeNull();
    expect(state.why).toContain('没给队列号');
  });

  it('does not call an ARAM queue a TFT queue', () => {
    const state = judgeTftState({
      presence: { gameStatus: 'inGame', gameMode: 'KIWI', queueId: 2400, gameId: 1 },
      clientUp: true,
      lolInGame: false,
    });
    expect(state.kind).toBe('ingame');
    expect(state.queueKind).toBeNull();
    expect(state.why).toContain('不在云顶段');
  });

  it('explains a missing presence instead of guessing', () => {
    const state = judgeTftState({ presence: null, clientUp: true, lolInGame: false });
    expect(state.kind).toBe('lobby');
    expect(state.why).toContain('读不到');
  });

  it('prints one line for the panel', () => {
    expect(tftLine({ kind: 'lobby', label: '大厅', why: '在线状态 outOfGame', queueKind: null, queueId: null, queueName: '', phase: '' }))
      .toBe('云顶：大厅（在线状态 outOfGame）');
  });
});
