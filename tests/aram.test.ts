/**
 * 乱斗线的说话规则（`AR3` / `AR5` / `AR8`）。
 *
 * 这个文件守的是设计文档里最容易悄悄退化的几件事：
 *   1. 三选一的成句「一行、首 8 字给位号」；
 *   2. 局内短句 ≤20 字，且不出现野区词汇（乱斗没有野区，说「刷新」就是错）；
 *   3. 缺字段就不说——没有 `KillStreak` 不猜三杀，没有 `AcingTeam` 不说「对面」；
 *   4. 普通乱斗没有 `choice`。
 */
import { describe, expect, it } from 'vitest';
import type { LiveEvent } from '../src/lcd.ts';
import type { ChampionPool } from '../src/recommend.ts';
import type { AramhexCatalog, HeroStat } from '../src/sources/aramhex.ts';
import {
  aceMoment,
  aramLiveMoments,
  benchNote,
  candidateNote,
  expiredCandidate,
  latencyText,
  matchClock,
} from '../src/voice/aram.ts';
import type { RosterEntry } from '../src/live-roster.ts';
import { VoiceGate } from '../src/voice/gate.ts';

function hero(championId: number, name: string, rank: number, win: number, games = 120_000): HeroStat {
  return { championId, name, title: '', win, pick: 0.05, rank, games, lowSample: false };
}

/** 只需要 `hero()` 的目录替身：乱斗的两条短句只查英雄榜，不碰矩阵。 */
function catalog(rows: HeroStat[]): AramhexCatalog {
  const byId = new Map(rows.map((row) => [row.championId, row]));
  return {
    note: 'heroes.json（测试）',
    sources: [],
    dataset: { patch: '16.23', snapshotAt: '2026-11-26T09:00:00+08:00', matches: 8_400_000, path: 'p' },
    hero: (championId) => (championId === null || championId === undefined ? null : byId.get(championId) ?? null),
    top: (limit) => [...rows].sort((a, b) => a.rank - b.rank).slice(0, limit),
    heroAugment: () => null,
    matrixNote: 'off',
  };
}

function pool(over: Partial<ChampionPool> = {}): ChampionPool {
  return { mine: null, picks: [], bench: [], teammates: [], ...over };
}

const ZED = { championId: 238, name: '劫', from: 'mine' as const };
const YASUO = { championId: 157, name: '亚索', from: 'bench' as const };
const MALPHITE = { championId: 54, name: '墨菲特', from: 'subset' as const };
const NAAFIRI = { championId: 950, name: '纳亚菲利', from: 'subset' as const };

describe('candidateNote（候选到了那一句）', () => {
  const book = catalog([hero(238, '劫', 12, 0.523), hero(157, '亚索', 3, 0.55, 300_000), hero(950, '纳亚菲利', 40, 0.511, 9000)]);

  it('位号在前：人要先知道点第几个，胜率是补充', () => {
    const text = candidateNote(pool({ picks: [MALPHITE, YASUO, NAAFIRI] }), book);
    expect(text).toBe('这一轮 3 个，第 2 位名次最高（55.0%，30.0 万局）。');
    expect(text?.split('\n')).toHaveLength(1);
  });

  it('只有收录了的参与比较，没收录的不补 0、不排最后', () => {
    // 墨菲特不在榜上：只有两份样本，仍然报「第 3 位」（它在候选里的真实位置）。
    const text = candidateNote(pool({ picks: [MALPHITE, NAAFIRI, YASUO] }), book);
    expect(text).toBe('这一轮 3 个，第 3 位名次最高（55.0%，30.0 万局）。');
  });

  it('一个都没收录时直说，不排序', () => {
    expect(candidateNote(pool({ picks: [MALPHITE] }), book)).toBe('这一轮 1 个，榜上都没收录。');
  });

  it('榜没取到时不装懂：说清没有名次', () => {
    const text = candidateNote(pool({ picks: [MALPHITE, YASUO] }), null);
    expect(text).toContain('英雄榜没取到');
    expect(text).not.toContain('%');
  });

  it('没有候选就不出声', () => {
    expect(candidateNote(pool(), book)).toBeNull();
  });
});

describe('benchNote（可用到了那一句）', () => {
  const book = catalog([hero(238, '劫', 12, 0.523), hero(157, '亚索', 3, 0.55, 300_000)]);

  it('换上去更强才报名次差', () => {
    expect(benchNote(pool({ mine: ZED, bench: [YASUO] }), book)).toBe('可用里 亚索 比你现在的 劫 名次高 9 位。');
  });

  it('换上去更弱就直说，不给一个看起来像建议的句子', () => {
    const text = benchNote(pool({ mine: { championId: 157, name: '亚索', from: 'mine' }, bench: [ZED] }), book);
    expect(text).toContain('不比 亚索 强');
    expect(text).not.toContain('高');
  });

  it('还没有当前英雄时只报可用里最高的一位', () => {
    expect(benchNote(pool({ bench: [ZED, YASUO] }), book)).toBe('可用里 亚索 名次最高（第 3）。');
  });

  it('榜没取到或没有可用时不出声', () => {
    expect(benchNote(pool({ bench: [YASUO] }), null)).toBeNull();
    expect(benchNote(pool({ mine: ZED }), book)).toBeNull();
  });
});

describe('matchClock', () => {
  it('客户端给秒，人要看 04:12 而不是 4:12', () => {
    expect(matchClock(252.4)).toBe('04:12');
    expect(matchClock(0)).toBe('00:00');
    expect(matchClock(600)).toBe('10:00');
  });
});

describe('aramLiveMoments（AR5：局内三类事件）', () => {
  const event = (over: Partial<LiveEvent> & Pick<LiveEvent, 'type' | 'at'>): LiveEvent => ({
    label: over.type,
    key: `id:${over.at}:${over.type}`,
    ...over,
  });

  /** 一串击杀：默认同一个人，间隔 6 秒。 */
  const streak = (count: number, startAt: number, killer = 'me', victim = 'foe'): LiveEvent[] =>
    Array.from({ length: count }, (_, i) =>
      event({ type: 'ChampionKill', at: startAt + i * 6, detail: { killer, victim: `${victim}${i}` } }),
    );

  const me = (over: Partial<RosterEntry> = {}): RosterEntry => ({
    summonerName: 'me',
    championName: '劫',
    team: 'ORDER',
    isDead: false,
    ...over,
  });

  /** 只把最后一刀当新事件：`eventdata` 是累积的，前面几刀早就读过了。 */
  const one = (all: LiveEvent[], over: Partial<RosterEntry> = {}): ReturnType<typeof aramLiveMoments> =>
    aramLiveMoments([all[all.length - 1]], {
      localTeam: 'ORDER',
      meName: 'me',
      roster: [me(over)],
      all,
    });

  it('三杀以上才说，且带局内时刻', () => {
    const all = streak(3, 240);
    const [moment] = one(all);
    expect(moment?.text).toBe('三杀，漂亮（04:12）。');
    expect(moment?.kind).toBe('highlight');
    expect(moment?.at).toBe('04:12');
  });

  it('双杀不说——乱斗里那不是值得打断人的事', () => {
    expect(one(streak(2, 96))).toHaveLength(0);
  });

  it('客户端没给击杀者就不猜', () => {
    expect(one([event({ type: 'ChampionKill', at: 100 })]).length).toBe(0);
  });

  it('五杀单独说', () => {
    const [moment] = one(streak(5, 900));
    expect(moment?.text).toContain('五杀');
  });

  it('同一串还没打完就先不说：等这一串结束再报一次', () => {
    const all = streak(3, 240);
    const early = aramLiveMoments([all[1]], { localTeam: 'ORDER', meName: 'me', roster: [me()], all });
    expect(early).toHaveLength(0);
  });

  it('队友的三杀用英雄名，不把高光算到自己头上', () => {
    const all = streak(3, 240, 'mate');
    const [moment] = aramLiveMoments([all[2]], {
      localTeam: 'ORDER',
      meName: 'me',
      roster: [me(), me({ summonerName: 'mate', championName: '亚索' })],
      all,
    });
    expect(moment?.text).toBe('亚索三杀，接得漂亮（04:12）。');
    expect(moment?.side).toBe('ours');
  });

  it('团灭分边：我方一次、被团灭一次，语气不同', () => {
    const ours = aramLiveMoments([event({ type: 'Ace', at: 570, detail: { acingTeam: 'ORDER' } })], {
      localTeam: 'ORDER',
    })[0];
    expect(ours?.text).toBe('团灭对面（09:30）。');
    expect(ours?.side).toBe('ours');

    const theirs = aramLiveMoments([event({ type: 'Ace', at: 665, detail: { acingTeam: 'CHAOS' } })], {
      localTeam: 'ORDER',
    })[0];
    expect(theirs?.text).toBe('这波没打成，复活就回来（11:05）。');
    expect(theirs?.kind).toBe('encourage');
    expect(theirs?.side).toBe('theirs');
  });

  it('名单读得到时不用 Ace 事件：那条在乱斗里本来就不来', () => {
    const ace = event({ type: 'Ace', at: 570, detail: { acingTeam: 'ORDER' } });
    expect(aramLiveMoments([ace], { localTeam: 'ORDER', roster: [me()] })).toHaveLength(0);
    // 名单路径另有一句，措辞与事件路径一致。
    expect(aceMoment('theirs', '09:30').text).toBe('团灭对面（09:30）。');
    expect(aceMoment('ours', '11:05').kind).toBe('encourage');
  });

  it('阵营不明时只说「团灭」，不说成对面', () => {
    const moment = aramLiveMoments([event({ type: 'Ace', at: 570, detail: { acingTeam: 'ORDER' } })], {
      localTeam: '',
    })[0];
    expect(moment?.text).toBe('团灭（09:30）。');
    expect(moment?.side).toBe('none');
  });

  it('推塔按塔名前缀分边，只说一塔 / 二塔', () => {
    const ours = aramLiveMoments([event({ type: 'TurretKilled', at: 860, detail: { turret: 'Turret_T1_C_02_A' } })], {
      localTeam: 'ORDER',
    })[0];
    expect(ours?.text).toBe('己方推掉二塔（14:20）。');

    const theirs = aramLiveMoments([event({ type: 'TurretKilled', at: 860, detail: { turret: 'Turret_T2_C_01_A' } })], {
      localTeam: 'ORDER',
    })[0];
    expect(theirs?.text).toBe('对面推掉一塔（14:20）。');

    const unknown = aramLiveMoments([event({ type: 'TurretKilled', at: 860 })], { localTeam: 'ORDER' })[0];
    expect(unknown?.text).toBe('一座塔掉了（14:20）。');
  });

  it('高地塔在大乱斗里不叫高地塔：只认一塔 / 二塔', () => {
    const moment = aramLiveMoments([event({ type: 'TurretKilled', at: 860, detail: { turret: 'Turret_T1_C_03_A' } })], {
      localTeam: 'ORDER',
    })[0];
    expect(moment?.text).toBe('己方推掉一座塔（14:20）。');
  });

  it('野区事件一律不说：乱斗没有野区，报点就是错', () => {
    for (const type of ['DragonKill', 'BaronKill', 'HeraldKill', 'InhibKilled', 'GameStart', 'Multikill']) {
      expect(aramLiveMoments([event({ type, at: 300 })], { localTeam: 'ORDER' })).toHaveLength(0);
    }
  });

  it('短句 ≤20 字，且不出现野区词汇', () => {
    const cases = [
      ...one(streak(4, 240)),
      ...aramLiveMoments([event({ type: 'Ace', at: 570, detail: { acingTeam: 'CHAOS' } })], { localTeam: 'ORDER' }),
      ...aramLiveMoments([event({ type: 'TurretKilled', at: 860, detail: { turret: 'Turret_T1_C_01_A' } })], {
        localTeam: 'ORDER',
      }),
    ];
    expect(cases).toHaveLength(3);
    for (const moment of cases) {
      expect(moment.text.length).toBeLessThanOrEqual(20);
      for (const banned of ['刷新', '野区', '大龙', '小龙', '先锋', '河蟹', '兵营']) {
        expect(moment.text).not.toContain(banned);
      }
      for (const banned of ['必须', '快去', '先别', '应该', '建议']) {
        expect(moment.text).not.toContain(banned);
      }
    }
  });

  it('去重键来自客户端的 EventID，同一件事推两次是同一个 id', () => {
    const ace = event({ type: 'Ace', at: 570, key: 'id:41', detail: { acingTeam: 'ORDER' } });
    const a = aramLiveMoments([ace], { localTeam: 'ORDER' })[0];
    const b = aramLiveMoments([ace], { localTeam: 'ORDER' })[0];
    expect(a?.id).toBe(b?.id);
  });

  it('facts 里不带召唤师名：它只在内存里比对', () => {
    const all = streak(3, 240);
    const [moment] = one(all);
    const facts = JSON.stringify(moment?.facts ?? {});
    expect(facts).not.toContain('me');
    expect(facts).not.toContain('foe');
    expect(facts).not.toContain('summoner');
  });
});

describe('AR8：普通乱斗没有三选一', () => {
  const choice = {
    id: 'c1',
    line: 'aram' as const,
    kind: 'choice' as const,
    weight: 3 as const,
    side: 'none' as const,
    text: '位2，本英雄 54.3%。',
    facts: {},
    at: '04:12',
  };

  it('海克斯的闸门放行 choice', () => {
    const gate = new VoiceGate('aram', { detail: 'aram.mayhem' });
    expect(gate.admit(choice, 0).ok).toBe(true);
  });

  it('普通乱斗的闸门按子档挡掉，而不是靠调用方记得', () => {
    const gate = new VoiceGate('aram', { detail: 'aram.classic' });
    expect(gate.admit(choice, 0)).toEqual({ ok: false, reason: 'line-detail' });
  });

  it('普通乱斗的普通播报照常放行', () => {
    const gate = new VoiceGate('aram', { detail: 'aram.classic' });
    expect(gate.admit({ ...choice, kind: 'highlight', id: 'h1' }, 0).ok).toBe(true);
  });
});

describe('AR3：窗口预算的两个数', () => {
  it('候选超过 60 秒只进回看，不推事件', () => {
    const offered = 1_000_000;
    expect(expiredCandidate(offered, offered + 59_999)).toBe(false);
    expect(expiredCandidate(offered, offered + 60_001)).toBe(true);
    expect(expiredCandidate(0, 10_000_000)).toBe(false); // 日志时间没解出来时不判过期
  });

  it('端到端超过 1.5 秒要自己承认窗口可能过去了', () => {
    expect(latencyText(900)).toBe('端到端 0.9 秒');
    expect(latencyText(2100)).toContain('超过 1.5 秒');
  });
});

// ── 自己阵亡（SH17）：乱斗里最频繁的一件事 ───────────────────────────

describe('乱斗：自己阵亡', () => {
  /** 这个 describe 在原来的作用域外，`event` 辅助要自己造一份。 */
  const kill = (at: number, killer: string, victim: string): LiveEvent => ({
    type: 'ChampionKill',
    at,
    label: '击杀',
    key: `id:${at}`,
    detail: { killer, victim },
  });
  const foe: RosterEntry = { summonerName: 'foe', championName: '阿狸', team: 'CHAOS', isDead: false };
  const mine: RosterEntry = { summonerName: 'me', championName: '劫', team: 'ORDER', isDead: false };

  it('一句说完，带时刻，不带复活秒数', () => {
    const death = kill(300, 'foe', 'me');
    const [moment] = aramLiveMoments([death], { localTeam: 'ORDER', meName: 'me', roster: [mine, foe], all: [death] });
    expect(moment.text).toBe('你被对面的阿狸击杀（05:00）。');
    expect(moment.side).toBe('theirs');
    expect(moment.text.length).toBeLessThanOrEqual(20);
    expect(moment.text).not.toMatch(/复活|秒/);
  });

  it('对面阵亡不算自己阵亡：不抢那一句', () => {
    const theirs = kill(300, 'me', 'foe');
    const moments = aramLiveMoments([theirs], { localTeam: 'ORDER', meName: 'me', roster: [mine, foe], all: [theirs] });
    expect(moments).toHaveLength(0);
  });

  it('击杀者认不出来时说「你阵亡了」，不硬凑一个英雄名', () => {
    const death = kill(300, 'stranger', 'me');
    const [moment] = aramLiveMoments([death], { localTeam: 'ORDER', meName: 'me', roster: [mine], all: [death] });
    expect(moment.text).toBe('你阵亡了（05:00）。');
  });
});
