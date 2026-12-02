/**
 * 局内数据（LCD）的纯解析与整页文本。
 *
 * 夹具照客户端 2026-11 的应答形状写：`playerlist` 不标「谁是我」，要靠 activeplayer 的召唤师名去对；
 * 事件里有 `EventID`，同一秒可能推两条一样的。
 */
import { describe, expect, it } from 'vitest';
import {
  buildLcdFacts,
  LcdClient,
  liveLines,
  parseActivePlayer,
  parseEvents,
  parseGameStats,
  parsePlayers,
} from '../src/lcd.ts';

const ACTIVE = {
  summonerName: '水映',
  championName: 'Zed',
  currentGold: 1234.5,
  level: 11,
  championStats: {
    attackDamage: 210.4,
    abilityPower: 45,
    armor: 88.2,
    magicResist: 52,
    moveSpeed: 370,
    maxHealth: 1650,
    critChance: 0.25,
  },
  abilities: {
    Q: { displayName: '影奥义！诸刃', abilityLevel: 5 },
    W: { displayName: '影奥义！分身', abilityLevel: 3 },
    E: { displayName: '影奥义！鬼斩', abilityLevel: 3 },
    R: { displayName: '禁奥义！瞬狱影杀阵', abilityLevel: 2 },
  },
};

function player(overrides: Record<string, unknown>) {
  return {
    team: 'ORDER',
    position: 'MIDDLE',
    level: 11,
    championName: 'Zed',
    summonerName: 'someone',
    scores: { kills: 3, deaths: 1, assists: 2, creepScore: 120, wardScore: 4 },
    items: [
      { itemID: 3153, displayName: '破败王者之刃', price: 3300, count: 1 },
      { itemID: 3006, displayName: '狂战士胫甲', price: 1100, count: 1 },
    ],
    summonerSpells: { summonerSpellOne: { displayName: '闪现' }, summonerSpellTwo: { displayName: '点燃' } },
    ...overrides,
  };
}

const PLAYERS = [
  player({ summonerName: '水映', championName: 'Zed', team: 'ORDER', position: 'MIDDLE' }),
  player({ summonerName: '队友一', championName: 'Malphite', team: 'ORDER', position: 'TOP' }),
  player({ summonerName: '对手一', championName: 'Yasuo', team: 'CHAOS', position: 'MIDDLE' }),
];

describe('事件', () => {
  it('keeps the objective events, sorts them by time and drops the duplicate push', () => {
    const events = parseEvents({
      Events: [
        { EventID: 3, EventName: 'DragonKill', EventTime: 320.4, DragonType: 'Fire' },
        { EventID: 1, EventName: 'GameStart', EventTime: 0 },
        { EventID: 2, EventName: 'FirstBlood', EventTime: 95.2 },
        { EventID: 3, EventName: 'DragonKill', EventTime: 320.4, DragonType: 'Fire' }, // 同一秒的重推
        { EventID: 4, EventName: 'LevelUp', EventTime: 400 }, // 与资源无关
      ],
    });
    expect(events.map((event) => event.label)).toEqual(['开局', '一血', '小龙（火）']);
    expect(events.map((event) => event.at)).toEqual([0, 95.2, 320.4]);
  });

  it('falls back to time + type when the client gives no EventID', () => {
    const events = parseEvents({
      Events: [
        { EventName: 'TurretKilled', EventTime: 610 },
        { EventName: 'TurretKilled', EventTime: 610 },
        { EventName: 'BaronKill', EventTime: 1200 },
      ],
    });
    expect(events).toHaveLength(2);
    expect(events[1].label).toBe('大龙');
  });

  it('answers an empty list rather than throwing on a broken payload', () => {
    expect(parseEvents(null)).toEqual([]);
    expect(parseEvents({ Events: 'nope' })).toEqual([]);
  });
});

describe('自己的资源', () => {
  it('reads gold, level, the key stats and the ability levels', () => {
    const me = parseActivePlayer(ACTIVE)!;
    expect(me.gold).toBe(1234.5);
    expect(me.level).toBe(11);
    expect(me.stats.attackDamage).toBe(210.4);
    expect(me.stats.critChance).toBe(0.25);
    expect(me.abilities.map((ability) => `${ability.slot}${ability.level}`)).toEqual(['Q5', 'W3', 'E3', 'R2']);
  });

  it('leaves a field empty instead of writing zero when the client omits it', () => {
    const me = parseActivePlayer({ championName: 'Zed' })!;
    expect(me.gold).toBeNull();
    expect(me.stats.attackDamage).toBeNull();
    expect(me.abilities).toEqual([]);
  });
});

describe('分边', () => {
  it('puts both teams on their own side, without carrying summoner names out', () => {
    const { self, enemy, note } = parsePlayers(PLAYERS, '水映');
    expect(self.map((p) => p.championName)).toEqual(['Zed', 'Malphite']);
    expect(enemy.map((p) => p.championName)).toEqual(['Yasuo']);
    expect(note).toBe('');
    expect(Object.keys(self[0])).not.toContain('summonerName');
  });

  it('says so instead of guessing when the local summoner name does not match', () => {
    const { self, enemy, note } = parsePlayers(PLAYERS, '改过名的人');
    expect(self).toHaveLength(2); // 退回第一个人的队
    expect(enemy).toHaveLength(1);
    expect(note).toContain('对不上自己的召唤师名');
  });

  it('estimates item value from prices, and says nothing when prices are absent', () => {
    const { self } = parsePlayers(PLAYERS, '水映');
    expect(self[0].itemValue).toBe(4400);
    const noPrice = parsePlayers([player({ items: [{ itemID: 1, displayName: '某装备' }] })], 'someone');
    expect(noPrice.self[0].itemValue).toBeNull();
  });
});

describe('整页', () => {
  const facts = buildLcdFacts(
    {
      allGameData: { gameData: { gameTime: 754.2, mapName: "Summoner's Rift", gameMode: 'CLASSIC' } },
      activePlayer: ACTIVE,
      playerList: PLAYERS,
      eventData: { Events: [{ EventID: 1, EventName: 'DragonKill', EventTime: 320.4, DragonType: 'Chemtech' }] },
    },
    '2026-11-26T09:02:11.000Z',
  );

  it('says the four endpoints answered and keeps the match clock', () => {
    expect(parseGameStats({ gameData: { gameTime: 61 } }).gameTime).toBe(61);
    expect(facts.gameTime).toBe(754.2);
    expect(facts.note).toBe('四个端点都取到了');
  });

  it('writes the facts, marks the estimate, and gives no command', () => {
    const text = liveLines(facts).join('\n');
    expect(text).toContain('对局 12:34');
    expect(text).toContain('我：金币 1235，11 级');
    expect(text).toContain('技能：Q5 W3 E3 R2');
    expect(text).toContain('己方（2 人）');
    expect(text).toContain('对方（1 人）');
    expect(text).toContain('装备估值 4400 金');
    expect(text).toContain('小龙（化工）');
    expect(text).toContain('估算');
    // M7.6：只给事实，不给指令。
    expect(text).not.toMatch(/必须|立刻|马上去|应该去/);
  });

  it('falls back to the last event time when the client gives no match clock', () => {
    const noClock = buildLcdFacts(
      {
        allGameData: { gameData: { mapName: 'Map11' } },
        activePlayer: ACTIVE,
        playerList: PLAYERS,
        eventData: { Events: [{ EventID: 2, EventName: 'BaronKill', EventTime: 1200 }] },
      },
      '2026-11-26T09:02:11.000Z',
    );
    expect(noClock.gameTime).toBe(1200);
    expect(noClock.note).toContain('按最后一条事件时间估算');
  });

  it('names the endpoint that did not answer', () => {
    const partial = buildLcdFacts(
      { allGameData: { gameData: { gameTime: 10 } }, activePlayer: ACTIVE, playerList: null, eventData: null },
      '2026-11-26T09:02:11.000Z',
    );
    expect(partial.note).toContain('playerlist');
    expect(partial.note).toContain('eventdata');
    expect(liveLines(partial).join('\n')).toContain('对方：客户端没给');
  });
});

describe('客户端', () => {
  it('says the game is not running when nothing answers on 2999', async () => {
    const client = new LcdClient({ get: async () => { throw new Error('ECONNREFUSED'); } });
    const result = await client.read();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('还没开始');
  });

  it('reads the four endpoints and builds one answer', async () => {
    const client = new LcdClient({
      get: async (path: string) => {
        if (path.endsWith('allgamedata')) return { gameData: { gameTime: 60, mapName: 'Map11' } };
        if (path.endsWith('activeplayer')) return ACTIVE;
        if (path.endsWith('playerlist')) return PLAYERS;
        return { Events: [] };
      },
      readAt: () => '2026-11-26T09:02:11.000Z',
    });
    const result = await client.read();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.facts.self).toHaveLength(2);
      expect(result.facts.readAt).toBe('2026-11-26T09:02:11.000Z');
    }
  });
});

describe('乱斗要用的两类事件（AR5）', () => {
  it('多杀带连杀数、团灭带阵营、推塔带塔名：缺字段就不补默认值', () => {
    const events = parseEvents({
      Events: [
        { EventID: 11, EventName: 'Multikill', EventTime: 252.4, KillStreak: 3 },
        { EventID: 12, EventName: 'Ace', EventTime: 570.1, AcingTeam: 'ORDER' },
        { EventID: 13, EventName: 'TurretKilled', EventTime: 860, TurretKilled: 'Turret_T1_C_02_A' },
        { EventID: 14, EventName: 'Multikill', EventTime: 900 }, // 客户端没给连杀数
      ],
    });
    expect(events.map((event) => event.label)).toEqual(['三杀', '团灭', '推塔', '连杀']);
    expect(events[0].detail).toEqual({ killStreak: 3 });
    expect(events[1].detail).toEqual({ acingTeam: 'ORDER' });
    expect(events[2].detail).toEqual({ turret: 'Turret_T1_C_02_A' });
    expect(events[3].detail).toBeUndefined();
    expect(events.map((event) => event.key)).toEqual(['id:11', 'id:12', 'id:13', 'id:14']);
  });

  it('阵营记在整份事实里：事件分边要靠它，读不到就是空串', () => {
    const facts = buildLcdFacts({
      allGameData: { gameData: { gameTime: 60 } },
      activePlayer: ACTIVE,
      playerList: PLAYERS,
      eventData: { Events: [] },
    });
    expect(facts.localTeam).toBe('ORDER');
    const unknown = buildLcdFacts({ allGameData: null, activePlayer: null, playerList: null, eventData: null });
    expect(unknown.localTeam).toBe('');
  });

  it('击杀的标签不带召唤师名：那两个人只在内存里比对', () => {
    const events = parseEvents({
      Events: [{ EventID: 21, EventName: 'ChampionKill', EventTime: 161, KillerName: '张三', VictimName: '李四' }],
    });
    expect(events).toHaveLength(1);
    expect(events[0].label).toBe('击杀');
    expect(events[0].label).not.toContain('张三');
    expect(events[0].label).not.toContain('李四');
    // 字段本身要留着——连杀与归因都要靠它，只是不进 `label` / `facts`。
    expect(events[0].detail).toEqual({ killer: '张三', victim: '李四' });
  });
});

describe('LcdClient.readEvents（局内每拍只读一个端点）', () => {
  it('只打 eventdata，不碰另外三个', async () => {
    const calls: string[] = [];
    const client = new LcdClient({
      get: async (path: string) => {
        calls.push(path);
        return { Events: [{ EventID: 7, EventName: 'Ace', EventTime: 570, AcingTeam: 'ORDER' }] };
      },
    });
    const result = await client.readEvents();
    expect(calls).toEqual(['/liveclientdata/eventdata']);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.events[0].label).toBe('团灭');
  });

  it('读不到时给一句原因，不抛错（V8 未通过时就是这条路）', async () => {
    const client = new LcdClient({
      get: async () => {
        throw new Error('/liveclientdata/eventdata 应答 404');
      },
    });
    const result = await client.readEvents();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('eventdata');
  });
});
