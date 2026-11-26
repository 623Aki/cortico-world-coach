/**
 * 「这一局还在不在」的判定。三态是给工具、事件与面板共用的唯一答案，
 * 所以这里把国服实测过的每个阶段都钉住，别让某处再自己写一遍 `phase === 'InProgress'`。
 */
import { describe, expect, it } from 'vitest';
import { judgeGameState, justEnded } from '../src/gamestate.ts';

describe('judgeGameState', () => {
  it('treats the three in-match phases as in a game', () => {
    for (const phase of ['GameStart', 'InProgress', 'Reconnect']) {
      const state = judgeGameState(phase);
      expect(state.kind).toBe('in-game');
      expect(state.why).toContain(phase);
    }
    expect(judgeGameState('GameStart').label).toContain('载入');
    expect(judgeGameState('Reconnect').label).toContain('重连');
  });

  it('counts the post-match phases as ended, with the step the client is on', () => {
    const pre = judgeGameState('PreEndOfGame');
    expect(pre.kind).toBe('settling');
    expect(pre.label).toContain('结算前');

    const end = judgeGameState('EndOfGame');
    expect(end.kind).toBe('settling');
    expect(end.label).toBe('已结束·结算');

    // 国服的大乱斗没抓到过这条，但客户端有这个阶段，认它而不是当成「未知」。
    expect(judgeGameState('WaitingForStats').kind).toBe('settling');
    expect(judgeGameState('TerminatedInError').label).toBe('异常结束');
  });

  it('treats the lobby and the pre-game stages as not in a game', () => {
    for (const phase of ['None', '', 'Lobby', 'Matchmaking', 'ReadyCheck', 'ChampSelect']) {
      expect(judgeGameState(phase).kind).toBe('idle');
    }
    expect(judgeGameState('None').label).toBe('不在对局（空闲）');
  });

  it('keeps an unknown phase out of the label but in the reason', () => {
    const state = judgeGameState('SomethingNew');
    expect(state.kind).toBe('idle');
    expect(state.label).toBe('不在对局');
    expect(state.why).toContain('SomethingNew');
  });

  it('accepts a missing phase as idle instead of throwing', () => {
    expect(judgeGameState(null).kind).toBe('idle');
    expect(judgeGameState(undefined).kind).toBe('idle');
  });
});

describe('justEnded', () => {
  it('fires only when the previous tick was in a game', () => {
    const inGame = judgeGameState('InProgress');
    expect(justEnded(inGame, judgeGameState('EndOfGame'))).toBe(true);
    expect(justEnded(inGame, judgeGameState('None'))).toBe(true);
    // 从大厅进选人、或结算里再走一步，都不是「刚打完」。
    expect(justEnded(judgeGameState('Lobby'), judgeGameState('ChampSelect'))).toBe(false);
    expect(justEnded(judgeGameState('EndOfGame'), judgeGameState('None'))).toBe(false);
    // 第一次读到时没有上一拍，不能算结束。
    expect(justEnded(null, judgeGameState('EndOfGame'))).toBe(false);
  });
});
