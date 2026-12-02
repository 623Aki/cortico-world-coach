import { describe, expect, it } from 'vitest';
import {
  BACKOFF_SECONDS_MAX,
  BACKOFF_SECONDS_MIN,
  IDLE_POLL_SECONDS_MAX,
  IDLE_POLL_SECONDS_MIN,
  clampActiveSeconds,
  clampBackoffSeconds,
  clampIdleSeconds,
  planPoll,
  type PollTiers,
} from '../src/polling.ts';

const tiers: PollTiers = { activeSeconds: 2, idleSeconds: 15, backoffMaxSeconds: 60 };

function plan(over: Partial<{ phase: string; clientReady: boolean; errorStreak: number }> = {}) {
  return planPoll({ phase: 'InProgress', clientReady: true, errorStreak: 0, tiers, ...over });
}

describe('轮询两档', () => {
  it('局内、选人、匹配中都按对局档', () => {
    for (const phase of ['InProgress', 'ChampSelect', 'Matchmaking', 'ReadyCheck', 'GameStart', 'EndOfGame']) {
      const out = plan({ phase });
      expect(out.tier).toBe('active');
      expect(out.delayMs).toBe(2000);
    }
  });

  it('大厅与空闲按待机档', () => {
    for (const phase of ['Lobby', 'None', '']) {
      const out = plan({ phase });
      expect(out.tier).toBe('idle');
      expect(out.delayMs).toBe(15000);
    }
  });

  it('客户端没开时哪怕残留着局内阶段也按待机档', () => {
    const out = plan({ phase: 'InProgress', clientReady: false });
    expect(out.tier).toBe('idle');
    expect(out.delayMs).toBe(15000);
    expect(out.why).toContain('客户端没开');
  });

  it('认不出的阶段按对局档：宁可多问几次，也不让一整个阶段慢下来', () => {
    const out = plan({ phase: 'SomeFuturePhase' });
    expect(out.tier).toBe('active');
    expect(out.delayMs).toBe(2000);
  });

  it('正常时给一句能对账的话', () => {
    expect(plan().why).toBe('对局中，每 2 秒问一次');
    expect(plan({ phase: 'Lobby' }).why).toBe('待机，每 15 秒问一次');
  });
});

describe('退避', () => {
  it('连错一次翻一倍，之后继续翻，封顶在上限', () => {
    expect(plan({ errorStreak: 1 }).delayMs).toBe(4000);
    expect(plan({ errorStreak: 2 }).delayMs).toBe(8000);
    expect(plan({ errorStreak: 3 }).delayMs).toBe(16000);
    // 2 秒 × 2^5 = 64 秒，已越过 60 秒的上限。
    expect(plan({ errorStreak: 5 }).delayMs).toBe(60000);
    expect(plan({ errorStreak: 8 }).delayMs).toBe(60000);
  });

  it('上限比基础间隔还小时不缩短等待', () => {
    // 待机 15 秒、上限被配成 30：第一次退避应该是 30 秒，而不是被 15 秒压回去。
    const out = planPoll({
      phase: 'Lobby',
      clientReady: true,
      errorStreak: 1,
      tiers: { activeSeconds: 2, idleSeconds: 15, backoffMaxSeconds: 30 },
    });
    expect(out.delayMs).toBe(30000);
    expect(out.why).toContain('已到上限');
  });

  it('退避时说明「这是有意的」：连错几次、退到多少、上限多少', () => {
    const out = plan({ errorStreak: 2 });
    expect(out.why).toContain('客户端在跑');
    expect(out.why).toContain('连续 2 次');
    expect(out.why).toContain('每 8 秒');
    expect(out.why).toContain('上限 60 秒');
    expect(out.errors).toBe(2);
  });

  it('读不通时的档位沿用上一次读到的阶段：局内掉线不该掉回待机档', () => {
    const out = plan({ phase: 'InProgress', errorStreak: 1 });
    expect(out.tier).toBe('active');
    expect(out.delayMs).toBe(4000);
  });
});

describe('夹子', () => {
  it('对局档仍是 1–30 秒', () => {
    expect(clampActiveSeconds(0)).toBe(1);
    expect(clampActiveSeconds(999)).toBe(30);
    expect(clampActiveSeconds('x')).toBe(2);
  });

  it('待机档 1–300 秒，缺省 15', () => {
    expect(IDLE_POLL_SECONDS_MIN).toBe(1);
    expect(clampIdleSeconds(0)).toBe(1);
    expect(clampIdleSeconds(9999)).toBe(IDLE_POLL_SECONDS_MAX);
    expect(clampIdleSeconds(undefined)).toBe(15);
  });

  it('退避上限 30–600 秒，缺省 60', () => {
    expect(BACKOFF_SECONDS_MIN).toBe(30);
    expect(clampBackoffSeconds(1)).toBe(30);
    expect(clampBackoffSeconds(9999)).toBe(BACKOFF_SECONDS_MAX);
    expect(clampBackoffSeconds(undefined)).toBe(60);
  });

  it('手改出来的小数按秒取整：定时器只要整数秒', () => {
    expect(clampActiveSeconds(2.6)).toBe(3);
    expect(clampIdleSeconds('20')).toBe(20);
  });
});
