/**
 * 峡谷线的说话规则（`SR3` / `SR4`，设计文档 §4.3–§4.5）。
 *
 * 这个文件守的是峡谷最容易说错、也最容易说多的几件事：
 *   1. 0–10 分钟只放行一血 / 3 杀以上 / 首龙 / 首塔，其余事件连 Moment 都不生成；
 *   2. 归因不到人时不说「你」，也不把别人的高光算到自己头上；
 *   3. 缺字段就不说——没有 `KillerName` 不猜谁拿的，没有 `DragonType` 只叫「小龙」；
 *   4. 句子短、无指挥词、无召唤师名；
 *   5. 大龙出生只说一次，措辞是「到点了」而不是「快去打」。
 */
import { describe, expect, it } from 'vitest';
import type { LiveEvent } from '../src/lcd.ts';
import type { RosterEntry } from '../src/live-roster.ts';
import { RIFT_QUIET_SEC, riftLiveMoments, type RiftLiveContext } from '../src/voice/rift.ts';

const event = (over: Partial<LiveEvent> & Pick<LiveEvent, 'type' | 'at'>): LiveEvent => ({
  label: over.type,
  key: over.key ?? `id:${over.at}:${over.type}`,
  ...over,
});

const me = (over: Partial<RosterEntry> = {}): RosterEntry => ({
  summonerName: 'me',
  championName: '劫',
  team: 'ORDER',
  isDead: false,
  ...over,
});

const mate = me({ summonerName: 'mate', championName: '亚索' });
const foe = me({ summonerName: 'foe', championName: '阿狸', team: 'CHAOS' });

const ctx = (over: Partial<RiftLiveContext> = {}): RiftLiveContext => ({
  localTeam: 'ORDER',
  meName: 'me',
  roster: [me(), mate, foe],
  ...over,
});

/** 一串击杀：默认同一个击杀者，间隔 6 秒。 */
const streak = (count: number, startAt: number, killer = 'me', victim = 'foe'): LiveEvent[] =>
  Array.from({ length: count }, (_, i) =>
    event({ type: 'ChampionKill', at: startAt + i * 6, detail: { killer, victim: `${victim}${i}` } }),
  );

/** 只把最后一刀当新事件：`eventdata` 是累积的。 */
const last = (all: LiveEvent[], context = ctx()): ReturnType<typeof riftLiveMoments> =>
  riftLiveMoments([all[all.length - 1]], { ...context, all });

const texts = (moments: ReturnType<typeof riftLiveMoments>): string[] => moments.map((moment) => moment.text);

describe('riftLiveMoments（SR3：局内七类事件）', () => {
  it('一血自己拿的是 highlight，说「你拿的」', () => {
    const [moment] = last(streak(1, 161));
    expect(moment?.text).toBe('一血，你拿的（02:41）。');
    expect(moment?.kind).toBe('highlight');
    expect(moment?.side).toBe('ours');
  });

  it('队友一血用英雄名，不把高光算到自己头上', () => {
    const [moment] = last(streak(1, 161, 'mate'));
    expect(moment?.text).toBe('己方-亚索 拿了一血（02:41）。');
  });

  it('一血在对面只说事实，档位降到 note', () => {
    const [moment] = last(streak(1, 161, 'foe'));
    expect(moment?.text).toBe('一血在对面（02:41）。');
    expect(moment?.kind).toBe('note');
    expect(moment?.side).toBe('theirs');
  });

  it('归因不到人时只说「一血」，不猜是谁', () => {
    const [moment] = last(streak(1, 161, 'someone-else'));
    expect(moment?.text).toBe('一血（02:41）。');
    expect(moment?.side).toBe('none');
  });

  it('双杀是 note，3 杀起才是 highlight', () => {
    const [double] = last(streak(2, 660));
    expect(double?.text).toBe('双杀（11:06）。');
    expect(double?.kind).toBe('note');

    const [triple] = last(streak(3, 660));
    expect(triple?.text).toBe('三杀，漂亮（11:12）。');
    expect(triple?.kind).toBe('highlight');
  });

  it('同一串还没打完就先不说：等这一串结束再报一次', () => {
    const all = streak(3, 660);
    expect(riftLiveMoments([all[1]], { ...ctx(), all })).toHaveLength(0);
  });

  it('团灭对面是 highlight，被团灭是 encourage', () => {
    const ours = riftLiveMoments([event({ type: 'Ace', at: 1142, detail: { acingTeam: 'ORDER' } })], ctx())[0];
    expect(ours?.text).toBe('团灭对面（19:02）。');
    expect(ours?.kind).toBe('highlight');

    const theirs = riftLiveMoments([event({ type: 'Ace', at: 1142, detail: { acingTeam: 'CHAOS' } })], ctx())[0];
    expect(theirs?.text).toBe('被团灭（19:02），还有机会。');
    expect(theirs?.kind).toBe('encourage');
    expect(theirs?.side).toBe('theirs');
  });

  it('首龙带属性，远古龙升档', () => {
    const [first] = riftLiveMoments([event({ type: 'DragonKill', at: 312, detail: { dragonType: 'Fire', killer: 'me' } })], ctx());
    expect(first?.text).toBe('己方第一条小龙，火龙（05:12）。');
    expect(first?.kind).toBe('note');

    const [elder] = riftLiveMoments([event({ type: 'DragonKill', at: 1900, detail: { dragonType: 'Elder', killer: 'me' } })], ctx());
    expect(elder?.text).toBe('己方拿下远古龙（31:40）。');
    expect(elder?.kind).toBe('highlight');
  });

  it('客户端没给龙属性时只叫「小龙」，不编一个属性', () => {
    const [moment] = riftLiveMoments([event({ type: 'DragonKill', at: 312, detail: { killer: 'foe' } })], ctx());
    expect(moment?.text).toBe('对面拿到第一条小龙，小龙（05:12）。');
    expect(moment?.text).not.toMatch(/火龙|水龙|风龙|土龙/);
  });

  it('先锋、大龙、兵营各有自己的说法', () => {
    const [herald] = riftLiveMoments([event({ type: 'HeraldKill', at: 900, detail: { killer: 'mate' } })], ctx());
    expect(herald?.text).toBe('己方拿下峡谷先锋（15:00）。');

    const [baron] = riftLiveMoments([event({ type: 'BaronKill', at: 1450, detail: { killer: 'mate' } })], ctx());
    expect(baron?.text).toBe('己方拿下大龙（24:10）。');
    expect(baron?.kind).toBe('highlight');

    const [inhib] = riftLiveMoments([event({ type: 'InhibKilled', at: 1000, detail: { inhib: 'Barracks_T1_C1' } })], ctx());
    expect(inhib?.text).toBe('己方推掉一座兵营（16:40）。');
    expect(inhib?.kind).toBe('highlight');
  });

  it('丢大龙是 encourage，语气不追责', () => {
    const [moment] = riftLiveMoments([event({ type: 'BaronKill', at: 1450, detail: { killer: 'foe' } })], ctx());
    expect(moment?.text).toBe('大龙被对面拿了（24:10），还有机会。');
    expect(moment?.kind).toBe('encourage');
  });

  it('推塔认四级，兵营名按前缀分边', () => {
    const cases: Array<[string, string]> = [
      ['Turret_T1_C_01_A', '己方推掉一塔（14:20）。'],
      ['Turret_T2_C_02_A', '对面推掉二塔（14:20）。'],
      ['Turret_T2_C_03_A', '对面推掉高地塔（14:20）。'],
      ['Turret_T1_C_04_A', '己方推掉门牙塔（14:20）。'],
    ];
    for (const [turret, expected] of cases) {
      const [moment] = riftLiveMoments([event({ type: 'TurretKilled', at: 860, detail: { turret } })], ctx());
      expect(moment?.text).toBe(expected);
    }
  });

  it('客户端没给击杀者 / 塔名时归因退到未识别，不猜边', () => {
    const [dragon] = riftLiveMoments([event({ type: 'DragonKill', at: 312, detail: { dragonType: 'Fire' } })], ctx());
    expect(dragon?.text).toBe('第一条小龙，火龙（05:12）。');
    expect(dragon?.side).toBe('none');

    const [turret] = riftLiveMoments([event({ type: 'TurretKilled', at: 860 })], ctx());
    expect(turret?.text).toBe('一座塔掉了（14:20）。');
  });

  it('Multikill 与 FirstBlood 事件不用：它们不带击杀者，归因不了', () => {
    const moments = riftLiveMoments(
      [
        event({ type: 'FirstBlood', at: 161, detail: { recipient: 'me' } }),
        event({ type: 'Multikill', at: 700, detail: { killStreak: 3 } }),
      ],
      ctx(),
    );
    expect(moments).toHaveLength(0);
  });
});

describe('SR3 的 0–10 分钟静默窗口', () => {
  const early = (moment: LiveEvent, all: LiveEvent[] = [moment]) => riftLiveMoments([moment], { ...ctx(), all });

  it('窗口就是 600 秒', () => {
    expect(RIFT_QUIET_SEC).toBe(600);
  });

  it('一血、首龙、首塔放行', () => {
    expect(early(event({ type: 'ChampionKill', at: 161, detail: { killer: 'me' } }))).toHaveLength(1);
    expect(early(event({ type: 'DragonKill', at: 312, detail: { dragonType: 'Fire', killer: 'me' } }))).toHaveLength(1);
    expect(early(event({ type: 'TurretKilled', at: 500, detail: { turret: 'Turret_T1_C_01_A' } }))).toHaveLength(1);
  });

  it('3 杀以上放行，双杀丢掉', () => {
    expect(early(streak(3, 400)[2], streak(3, 400))).toHaveLength(1);
    expect(early(streak(2, 400)[1], streak(2, 400))).toHaveLength(0);
  });

  it('第二条龙、第二座塔、先锋、团灭、兵营：对线期一概不说', () => {
    const firstDragon = event({ type: 'DragonKill', at: 312, detail: { dragonType: 'Fire', killer: 'me' } });
    const secondDragon = event({ type: 'DragonKill', at: 500, detail: { dragonType: 'Water', killer: 'me' } });
    expect(early(secondDragon, [firstDragon, secondDragon])).toHaveLength(0);

    const firstTurret = event({ type: 'TurretKilled', at: 400, detail: { turret: 'Turret_T1_C_01_A' } });
    const secondTurret = event({ type: 'TurretKilled', at: 500, detail: { turret: 'Turret_T1_C_02_A' } });
    expect(early(secondTurret, [firstTurret, secondTurret])).toHaveLength(0);

    expect(early(event({ type: 'HeraldKill', at: 500, detail: { killer: 'me' } }))).toHaveLength(0);
    expect(early(event({ type: 'Ace', at: 500, detail: { acingTeam: 'ORDER' } }))).toHaveLength(0);
    expect(early(event({ type: 'InhibKilled', at: 500, detail: { inhib: 'Barracks_T1_C1' } }))).toHaveLength(0);
  });

  it('过了 10 分钟全部放行', () => {
    expect(early(event({ type: 'HeraldKill', at: 601, detail: { killer: 'me' } }))).toHaveLength(1);
    expect(early(event({ type: 'Ace', at: 601, detail: { acingTeam: 'ORDER' } }))).toHaveLength(1);
  });
});

describe('SR4：大龙出生不再单独报时', () => {
  it('只按事件说话：没有被拿的大龙就没有任何一行', () => {
    expect(riftLiveMoments([], ctx())).toEqual([]);
  });
});

describe('句子本身', () => {
  const samples = (): ReturnType<typeof riftLiveMoments> => [
    ...last(streak(1, 161)),
    ...last(streak(3, 660)),
    ...riftLiveMoments([event({ type: 'Ace', at: 1142, detail: { acingTeam: 'CHAOS' } })], ctx()),
    ...riftLiveMoments([event({ type: 'DragonKill', at: 312, detail: { dragonType: 'Fire', killer: 'me' } })], ctx()),
    ...riftLiveMoments([event({ type: 'BaronKill', at: 1450, detail: { killer: 'foe' } })], ctx()),
    ...riftLiveMoments([event({ type: 'InhibKilled', at: 1000, detail: { inhib: 'Barracks_T1_C1' } })], ctx()),
    ...riftLiveMoments([event({ type: 'TurretKilled', at: 860, detail: { turret: 'Turret_T1_C_03_A' } })], ctx()),
  ];

  it('每条都短：≤2 行、≤40 字', () => {
    for (const moment of samples()) {
      expect(moment.text.split('\n').length).toBeLessThanOrEqual(2);
      expect(moment.text.length).toBeLessThanOrEqual(40);
    }
  });

  it('不出现指挥词，也不出现召唤师名', () => {
    for (const moment of samples()) {
      for (const banned of ['必须', '快去', '先别', '应该', '建议选', '可以推', '能推', '该拿']) {
        expect(moment.text).not.toContain(banned);
      }
      expect(moment.text).not.toContain('me');
      expect(moment.text).not.toContain('summoner');
      // `facts` 也会推给模型和页面：召唤师名同样不许出现（`safeFacts` 的白名单）。
      const facts = JSON.stringify(moment.facts);
      for (const name of ['me', 'mate', 'foe', 'summoner']) {
        expect(facts).not.toContain(name);
      }
    }
  });

  it('去重键来自客户端的 EventID，同一件事推两次是同一个 id', () => {
    const kill = event({ type: 'ChampionKill', at: 161, key: 'id:7', detail: { killer: 'me', victim: 'foe' } });
    const a = riftLiveMoments([kill], ctx())[0];
    const b = riftLiveMoments([kill], ctx())[0];
    expect(a?.id).toBe(b?.id);
  });
});

// ── 自己阵亡（SH17）：唯一「主语一定是自己」的一类事件 ──────────────────

describe('峡谷：自己阵亡', () => {
  it('说清是被谁击杀的，分边在对面', () => {
    const death = event({ type: 'ChampionKill', at: 720, detail: { killer: 'foe', victim: 'me' } });
    const moments = riftLiveMoments([death], ctx({ all: [death] }));
    expect(moments).toHaveLength(1);
    expect(moments[0].text).toBe('你被对面的阿狸击杀（12:00）。');
    expect(moments[0].side).toBe('theirs');
    expect(moments[0].kind).toBe('note');
    expect(moments[0].facts.death).toBe(true);
  });

  it('对线期连阵亡也不说：静默窗口只放一血 / 3 杀 / 首龙 / 首塔', () => {
    const early = event({ type: 'ChampionKill', at: 200, detail: { killer: 'foe', victim: 'me' } });
    expect(riftLiveMoments([early], ctx({ all: [early] }))).toEqual([]);
  });

  it('击杀者认不出来时只说「你阵亡了」，不编一个名字', () => {
    const death = event({ type: 'ChampionKill', at: 800, detail: { killer: 'nobody', victim: 'me' } });
    const moments = riftLiveMoments([death], ctx({ all: [death] }));
    expect(moments[0].text).toBe('你阵亡了（13:20）。');
  });

  it('不出现召唤师名，也不给复活秒数', () => {
    const death = event({ type: 'ChampionKill', at: 720, detail: { killer: 'foe', victim: 'me' } });
    const [moment] = riftLiveMoments([death], ctx({ all: [death] }));
    expect(moment.text).not.toContain('foe');
    expect(moment.text).not.toMatch(/复活|秒/);
  });
});
