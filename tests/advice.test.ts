/**
 * 赛前建议的分档与口径：有数据的档给依据，没数据的档明说没有，任何一档都不给指令。
 */
import { describe, expect, it } from 'vitest';
import { adviceEventText, adviceKey, adviceLines, adviceStages, routeOf, shouldAnnounce } from '../src/advice.ts';
import { parseChampionSummary } from '../src/champions.ts';
import { versionNote } from '../src/format.ts';
import { parseChampSelect } from '../src/champselect.ts';
import type { QueueKind, SessionSnapshot } from '../src/modes.ts';
import { AramhexSource } from '../src/sources/aramhex.ts';
import type { AugmentCatalog, AugmentInfo } from '../src/sources/augments.ts';
import { RiftRankSource } from '../src/sources/rift-rank.ts';

function snapshot(kind: QueueKind, extra: Partial<SessionSnapshot> = {}): SessionSnapshot {
  return {
    phase: 'ChampSelect',
    gameMode: kind === 'mayhem' ? 'KIWI' : kind === 'aram' ? 'ARAM' : 'CLASSIC',
    queueId: kind === 'mayhem' ? 2400 : 420,
    queueName: null,
    queueKind: kind,
    patch: '14.23.1',
    gameId: null,
    gameTime: null,
    ...extra,
  };
}

const BOOK = parseChampionSummary([
  { id: 1, name: '安妮', alias: 'Annie', roles: ['mage'] },
  { id: 54, name: '墨菲特', alias: 'Malphite', roles: ['tank'] },
  { id: 157, name: '亚索', alias: 'Yasuo', roles: ['fighter'] },
  { id: 238, name: '劫', alias: 'Zed', roles: ['assassin'] },
  { id: 950, name: '纳亚菲利', alias: 'Naafiri', roles: ['assassin', 'fighter'] },
]);

/** 101 峡谷分路榜的离线替身：中路五行，含 T0/T1/T4 各一档。 */
function riftRank() {
  const details = [
    '1_105_T0_MIDDLE_52.96_5.36_13.72_268,31,75_0_0_0',
    '2_3_T1_MIDDLE_51.35_6.93_4.4_901,86,91_18_0_0',
    '3_112_T1_MIDDLE_50.92_8.85_11.68_38,101,84_-1_0_1',
    '41_54_T2_MIDDLE_48.3_6.1_6.2_1_0_0_0',
    '44_238_T4_MIDDLE_47.3_6.1_6.1_4_2_0_0',
  ].join('#');
  const source = new RiftRankSource({
    now: () => Date.UTC(2026, 10, 27, 12),
    fetchJson: async (url: string) => {
      if (url.includes('versionlist')) return { data: [{ name: '16.23' }] };
      return { data: { _fieldValues: { R17960: JSON.stringify({ dtstatdate: '20261126', datadetails: details }) } } };
    },
  });
  return source.load('MIDDLE', '16.23.1');
}

function aramhex(files?: { heroes?: unknown }) {  return new AramhexSource({
    fetchJson: async (url: string) => {
      if (url.endsWith('latest.json')) {
        return { patch: '16.23', path: 'patches/16.23/normal', snapshot_at: '2026-11-26T09:00:00+08:00', matches: 8_401_866 };
      }
      if (url.endsWith('heroes.json')) {
        return (
          files?.heroes ?? {
            '238': { name: '劫', title: '影流之主', win_rate: 0.523, pick_rate: 0.061, rank: 12, games: 120000, low_sample: false },
            '157': { name: '亚索', title: '疾风剑豪', win_rate: 0.55, pick_rate: 0.07, rank: 3, games: 300000, low_sample: false },
            '950': { name: '纳亚菲利', title: '百裂冥犬', win_rate: 0.5, pick_rate: 0.01, rank: 88, games: 400, low_sample: true },
          }
        );
      }
      return {};
    },
  });
}

function catalog(): AugmentCatalog {
  const rows: Record<string, AugmentInfo> = {
    ARAM_A: { apiName: 'ARAM_A', id: 1, nameCn: '大力', level: 'silver', desc: '', win: 0.593, winRank: 10, pick: 0.477 },
    ARAM_B: { apiName: 'ARAM_B', id: 2, nameCn: '逃跑计划', level: 'silver', desc: '', win: 0.569, winRank: 27, pick: 0.309 },
    ARAM_C: { apiName: 'ARAM_C', id: 3, nameCn: '防护面纱', level: 'silver', desc: '', win: 0.507, winRank: 154, pick: 0.076 },
  };
  return {
    get: (name: string) => rows[name] ?? { apiName: name, id: null, nameCn: '', level: '', desc: '', win: null, winRank: null, pick: null },
    rankDate: '20261124',
    note: '资料表 3 条，榜单 3 条（20261124）',
    sources: [],
  };
}

describe('分档', () => {
  it('routes every queue kind to the data it actually has', () => {
    expect(routeOf('mayhem')).toBe('mayhem');
    expect(routeOf('aram')).toBe('aram');
    expect(routeOf('ranked-solo')).toBe('rift');
    expect(routeOf('ranked-flex')).toBe('rift');
    expect(routeOf('normal')).toBe('rift');
    expect(routeOf('tft-ranked')).toBe('tft');
    expect(routeOf('tft-normal')).toBe('tft');
    expect(routeOf('tft-other')).toBe('tft');
    expect(routeOf('arena')).toBe('none');
    expect(routeOf('other')).toBe('none');
  });

  it('announces once, in champion select only, and keys on the match', () => {
    expect(shouldAnnounce(snapshot('ranked-solo'))).toBe(true);
    expect(shouldAnnounce(snapshot('arena'))).toBe(false);
    expect(shouldAnnounce(snapshot('tft-ranked'))).toBe(false); // 这一档还没数据，推了只是噪音
    expect(shouldAnnounce(snapshot('ranked-solo', { phase: 'InProgress' }))).toBe(false);
    expect(adviceKey(snapshot('ranked-solo', { gameId: 7 }))).toBe('game:7');
    expect(adviceKey(snapshot('ranked-solo'))).toBe('queue:420:14.23.1');
  });

  it('gives Rift one push at the draft and one more on my pick turn', () => {
    // 一选（双方都还是 0-0）：轮到我，但没有新内容可加，只推开局那一条。
    const firstPick = parseChampSelect(
      {
        localPlayerCellId: 0,
        timer: { phase: 'BAN_PICK' },
        myTeam: [{ cellId: 0, championId: 0, assignedPosition: 'MIDDLE' }],
        theirTeam: [],
        actions: [[{ actorCellId: 0, championId: 0, type: 'pick', completed: false, isAllyAction: true }]],
      },
      BOOK,
    );
    expect(adviceStages(snapshot('ranked-solo'), firstPick)).toEqual(['candidates']);

    // 场上已经有人锁了，又轮到我：这条才值得再推一次。
    const locked = parseChampSelect(
      {
        localPlayerCellId: 0,
        timer: { phase: 'BAN_PICK' },
        bans: { myTeamBans: [], theirTeamBans: [] },
        myTeam: [
          { cellId: 0, championId: 0, assignedPosition: 'MIDDLE' },
          { cellId: 1, championId: 54, assignedPosition: 'TOP' },
        ],
        theirTeam: [],
        actions: [
          [{ actorCellId: 1, championId: 54, type: 'pick', completed: true, isAllyAction: true }],
          [{ actorCellId: 0, championId: 0, type: 'pick', completed: false, isAllyAction: true }],
        ],
      },
      BOOK,
    );
    expect(adviceStages(snapshot('ranked-solo'), locked)).toEqual(['candidates', 'pick']);
    // 不是我选（没有指向本地格位的未完成动作）：只推开局那一条。
    const idle = parseChampSelect(
      { localPlayerCellId: 0, timer: { phase: 'BAN_PICK' }, myTeam: [{ cellId: 0, championId: 0 }], theirTeam: [], actions: [] },
      BOOK,
    );
    expect(adviceStages(snapshot('ranked-solo'), idle)).toEqual(['candidates']);
    // 只是「想选」还没锁：仍然轮到我，仍然值得再给一次（可以改）。
    const hover = parseChampSelect(
      {
        localPlayerCellId: 0,
        timer: { phase: 'BAN_PICK' },
        bans: { myTeamBans: [], theirTeamBans: [] },
        myTeam: [
          { cellId: 0, championId: 238 },
          { cellId: 1, championId: 54 },
        ],
        theirTeam: [],
        actions: [
          [{ actorCellId: 1, championId: 54, type: 'pick', completed: true, isAllyAction: true }],
          [{ actorCellId: 0, championId: 238, type: 'pick', completed: false, isAllyAction: true }],
        ],
      },
      BOOK,
    );
    expect(adviceStages(snapshot('ranked-solo'), hover)).toEqual(['candidates', 'pick']);
    // 已经锁了：再说「挑谁」已经没有意义。
    const done = parseChampSelect(
      {
        localPlayerCellId: 0,
        timer: { phase: 'FINALIZATION' },
        myTeam: [{ cellId: 0, championId: 238 }],
        theirTeam: [],
        actions: [[{ actorCellId: 0, championId: 238, type: 'pick', completed: true, isAllyAction: true }]],
      },
      BOOK,
    );
    expect(done?.myChampion?.locked).toBe(true);
    expect(adviceStages(snapshot('ranked-solo'), done)).toEqual(['candidates']);
  });

  it('does not promise an ARAM bench in the Rift message', async () => {
    const rank = await riftRank();
    const select = parseChampSelect(
      { localPlayerCellId: 0, timer: { phase: 'BAN_PICK' }, myTeam: [{ cellId: 0, championId: 238 }], theirTeam: [], actions: [] },
      BOOK,
    )!;
    const text = adviceEventText({ facts: snapshot('ranked-solo'), champSelect: select, book: BOOK, riftRank: rank }, 'candidates');
    expect(text).not.toContain('「可用」名单');
  });

  it('hands advice out in two stages: candidates first, then the available bench', () => {
    const bare = { localPlayerCellId: 0, timer: { phase: 'BAN_PICK' }, myTeam: [{ cellId: 0, championId: 0 }], theirTeam: [], actions: [] };
    // 刚进选人：候选和可用都还没发，推出去只会是「全员还没选」。
    expect(adviceStages(snapshot('mayhem'), parseChampSelect(bare, BOOK, []))).toEqual([]);
    // 系统候选到手：这一轮能挑哪几个。
    expect(adviceStages(snapshot('mayhem'), parseChampSelect(bare, BOOK, [157, 54]))).toEqual(['candidates']);
    // 选完英雄、「可用」也到了：再推一条换人建议，两条互不吞掉。
    const both = parseChampSelect(
      {
        localPlayerCellId: 0,
        benchEnabled: true,
        benchChampions: [{ championId: 1 }],
        timer: { phase: 'FINALIZATION' },
        myTeam: [{ cellId: 0, championId: 157 }],
        theirTeam: [],
        actions: [],
      },
      BOOK,
      [157, 54],
    );
    expect(adviceStages(snapshot('mayhem'), both)).toEqual(['candidates', 'bench']);
    // 旧客户端没有候选端点：bench 非空就够讲换人，不必再补一条「候选没发」。
    const legacy = parseChampSelect({ ...bare, benchEnabled: true, benchChampions: [{ championId: 1 }] }, BOOK, null);
    expect(adviceStages(snapshot('aram'), legacy)).toEqual(['bench']);
  });
});

describe('峡谷', () => {
  const select = parseChampSelect(
    {
      localPlayerCellId: 0,
      timer: { phase: 'BAN_PICK' },
      bans: { myTeamBans: [1], theirTeamBans: [54] },
      myTeam: [{ cellId: 0, championId: 238, assignedPosition: 'MIDDLE' }],
      theirTeam: [{ cellId: 5, championId: 157, assignedPosition: 'MIDDLE' }],
      actions: [],
    },
    BOOK,
  );

  it('says the board is missing, and still lists the draft facts', async () => {
    const text = adviceLines({
      facts: snapshot('ranked-solo'),
      champSelect: select,
      book: BOOK,
      aramhex: await aramhex().load(),
    }).join('\n');

    expect(text).toContain('中单 劫');
    expect(text).toContain('禁用：己方 安妮；对方 墨菲特');
    expect(text).toContain('101 的峡谷分路榜这一轮没取到');
    expect(text).toContain('不拿大乱斗的数据凑峡谷');
    expect(text).not.toContain('胜率 5'); // 榜没取到就不出现胜率数字
  });

  it('gives the lane board and the ban/pick lists once the board is there', async () => {
    const rank = await riftRank();
    const text = adviceLines({
      facts: snapshot('ranked-solo'),
      champSelect: select,
      book: BOOK,
      riftRank: rank,
    }).join('\n');

    expect(text).toContain('峡谷英雄榜（中路榜，不是指令）');
    expect(text).toContain('榜前五');
    expect(text).toContain('你现在这个');
    expect(text).toContain('劫');
    expect(text).toContain('还没被禁、也还没被选的榜上最强三个');
    expect(text).toContain('快照 20261126');
    // 只陈列数据，不给指令。
    for (const word of ['禁掉', '应该禁', '你必须', '建议你选']) expect(text).not.toContain(word);
  });

  it('switches to the pick view when it is my turn: lane counters plus what this side lacks', async () => {
    const rank = await riftRank();
    const select = parseChampSelect(
      {
        localPlayerCellId: 0,
        timer: { phase: 'BAN_PICK' },
        bans: { myTeamBans: [], theirTeamBans: [] },
        myTeam: [
          { cellId: 0, championId: 0, assignedPosition: 'MIDDLE' },
          { cellId: 1, championId: 238, assignedPosition: 'TOP' },
        ],
        theirTeam: [{ cellId: 5, championId: 1, assignedPosition: 'MIDDLE' }],
        actions: [
          [{ actorCellId: 5, championId: 1, type: 'pick', completed: true, isAllyAction: false }],
          [{ actorCellId: 0, championId: 0, type: 'pick', completed: false, isAllyAction: true }],
        ],
      },
      BOOK,
    )!;
    const text = adviceLines({
      facts: snapshot('ranked-solo'),
      champSelect: select,
      book: BOOK,
      riftRank: rank,
    }).join('\n');

    expect(text).toContain('按现在已出的阵容');
    // 对面中单已锁安妮，榜上第 41 的墨菲特带着「克制 1」这条字段。
    expect(text).toContain('对面中单已锁 安妮：本路榜上标着克制它、还没被禁的 墨菲特');
    // 己方只有刺客标签：缺口写前排，名单里是榜上还没被禁的坦克。
    expect(text).toContain('己方还没有坦克或战士标签：榜上还没被禁的前排有 墨菲特');
    // 选人阶段禁人已经结束，禁用率那一条不再出现。
    expect(text).not.toContain('禁用率最高的三个');
    for (const word of ['禁掉', '应该禁', '你必须', '建议你选']) expect(text).not.toContain(word);
  });
});

describe('大乱斗与海克斯', () => {
  it('gives the champion board figure and the bench option, with the sample size', async () => {
    const select = parseChampSelect(
      {
        localPlayerCellId: 1,
        benchEnabled: true,
        benchChampions: [{ championId: 157 }, { championId: 950 }],
        myTeam: [{ cellId: 1, championId: 238 }],
        theirTeam: [],
        actions: [],
      },
      BOOK,
    );
    const text = adviceLines({
      facts: snapshot('aram'),
      champSelect: select,
      book: BOOK,
      aramhex: await aramhex().load(),
      championId: 238,
    }).join('\n');

    expect(text).toContain('我方可选（大乱斗赛前看不到对面，这里只有我方）');
    expect(text).toContain('· 我当前：劫');
    expect(text).toContain('· 可用（能换上的）（2）：亚索、纳亚菲利');
    expect(text).toContain('劫 第 12 名（胜率 52.3%');
    expect(text).toContain('亚索 第 3 名（胜率 55.0%，30.0 万局）');
    expect(text).toContain('CC BY-NC 4.0');
    expect(text).not.toMatch(/必须|一定要/);
  });

  it('marks a low-sample option instead of ranking it as strong', async () => {
    const text = adviceLines({
      facts: snapshot('aram'),
      aramhex: await aramhex().load(),
      championId: 950,
    }).join('\n');
    expect(text).toContain('样本偏少');
  });

  it('quotes the global augment board for the three candidates, labelled as global', async () => {
    const text = adviceLines({
      facts: snapshot('mayhem'),
      aramhex: await aramhex().load(),
      catalog: catalog(),
      championId: 238,
      candidates: ['ARAM_A', 'ARAM_B', 'ARAM_C'],
    }).join('\n');
    expect(text).toContain('这三张的全局榜：位1 大力（胜率 59.3%，第 10 名）');
    expect(text).toContain('其中全局胜率最高的是 位1；这是全局口径，不是本英雄口径');
    expect(text).toContain('数据：aramhex-data 16.23');
  });

  it('gives no champion conclusion when the board is unreachable', async () => {
    const dead = new AramhexSource({ fetchJson: async () => { throw new Error('502'); } });
    const text = adviceLines({
      facts: snapshot('aram'),
      aramhex: await dead.load(),
      championId: 238,
    }).join('\n');
    expect(text).toContain('aramhex-data 这一轮没取到，所以不给英雄维度的结论');
    expect(text).toContain('502');
    expect(text).not.toContain('排第');
  });

  it('mentions a champion the board has not caught up with rather than skipping it', async () => {
    const text = adviceLines({
      facts: snapshot('aram'),
      aramhex: await aramhex({ heroes: {} }).load(),
      championId: 238,
    }).join('\n');
    expect(text).toContain('不在 16.23 的英雄榜里');
  });
});

describe('版本提醒（M6.2）', () => {
  it('puts the mismatch before the content', async () => {
    const text = adviceLines({
      facts: snapshot('aram'),
      aramhex: await aramhex().load(),
      championId: 238,
    }).join('\n');
    const lines = text.split('\n');
    expect(lines[2]).toContain('版本提醒：数据按 16.23 统计，客户端是 14.23');
    expect(text).toContain('排第 12 名');
  });

  it('stays quiet when the two versions agree', () => {
    expect(versionNote('16.23.840.6595', '16.23')).toBeNull();
    expect(versionNote('16.22.1', '16.23')).toContain('两者不一致');
    expect(versionNote('', '16.23')).toBeNull();
  });
});

describe('事件文本', () => {
  it('starts with a pre-game line and keeps the same body', async () => {
    const input = { facts: snapshot('aram'), aramhex: await aramhex().load(), championId: 157 };
    const event = adviceEventText(input).split('\n');
    expect(event[0]).toBe('赛前建议（极地大乱斗）');
    expect(event.join('\n')).toContain('亚索 在大乱斗排第 3 名');
  });
});
