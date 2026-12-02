/**
 * 云顶局末一页（`TF6`）：一份 JSON → 四段正文。
 *
 * 这一页的验收全在「缺了什么怎么说」上：名次没有就写「客户端没给」，棋子认不出就写「资料表未收录」，
 * 对不上赛前榜就说对不上——三种都不许拿一个像样的数填进去。
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  compareText,
  matchComp,
  parseTftEog,
  readTftEog,
  tftResultLines,
  type TftEogSummary,
} from '../src/tfteog.ts';

const BANNED = ['必须', '快去', '先别', '应该', '建议选', '可以推', '能推', '该拿'];

/** 实测形态的替身：整份就是自己那一局，`boardPieces` 是 `DA_` 前缀。 */
function sample(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    gameId: 901148277421,
    queueId: 1100,
    gameLengthSeconds: 1884,
    placement: 3,
    augments: ['Boxing Lessons', 'Cybernetic Uplink'],
    boardPieces: ['DA_18_Cassiopeia', 'DA_18_Silco', 'DA_18_Defender'],
    ...over,
  };
}

describe('parseTftEog', () => {
  it('读出编号、队列、时长、名次、强化与棋子', () => {
    const summary = parseTftEog(sample())!;
    expect(summary.gameId).toBe(901148277421);
    expect(summary.queueId).toBe(1100);
    expect(summary.durationSec).toBe(1884);
    expect(summary.placement).toBe(3);
    expect(summary.augments).toEqual(['Boxing Lessons', 'Cybernetic Uplink']);
    expect(summary.pieces.map((piece) => piece.apiName)).toEqual(['DA_18_Cassiopeia', 'DA_18_Silco', 'DA_18_Defender']);
    expect(summary.note).toBe('局末统计读到了');
  });

  it('`players[]` 里挑自己那一行：明确标记优先，其次「谁带棋子」', () => {
    const raw = {
      queueId: 1100,
      players: [
        { name: '别人', boardPieces: ['DA_18_A'] },
        { name: '我', localPlayer: true, placement: 2, augments: ['X'], boardPieces: ['DA_18_B', 'DA_18_C'] },
      ],
    };
    const summary = parseTftEog(raw)!;
    expect(summary.placement).toBe(2);
    expect(summary.augments).toEqual(['X']);
    expect(summary.pieces).toHaveLength(2);

    // 没有标记时，只有一行带棋子就是自己；两行都带就退回整份的字段，不猜。
    const onlyOne = parseTftEog({ players: [{ boardPieces: ['DA_18_A'] }, { name: '别人' }] })!;
    expect(onlyOne.pieces).toHaveLength(1);
    expect(parseTftEog({ players: [{ boardPieces: ['DA_18_A'] }, { boardPieces: ['DA_18_B'] }] })).toBeNull();
  });

  it('`gameLength` 按大小判单位：毫秒与秒都认，不写死', () => {
    expect(parseTftEog(sample({ gameLengthSeconds: undefined, gameLength: 1_884_000 }))!.durationSec).toBe(1884);
    expect(parseTftEog(sample({ gameLengthSeconds: undefined, gameLength: 1884 }))!.durationSec).toBe(1884);
  });

  it('名次没有就是 null，并用血量之类的东西反推（这里连猜的机会都不给）', () => {
    const summary = parseTftEog(sample({ placement: undefined, health: 12 }))!;
    expect(summary.placement).toBeNull();
    expect(summary.note).toContain('名次');
  });

  it('空对象返回 null：不是「一局零数据」', () => {
    expect(parseTftEog({})).toBeNull();
    expect(parseTftEog(null)).toBeNull();
  });
});

describe('matchComp', () => {
  const comps = [
    { avgPlace: 4.06, games: 12_000, units: ['DA_18_A', 'DA_18_B', 'DA_18_C', 'DA_18_D'] },
    { avgPlace: 4.4, games: 9_000, units: ['DA_18_A', 'DA_18_B', 'DA_18_C', 'DA_18_E'] },
    { avgPlace: 3.1, games: 3_000, units: ['DA_18_Z'] },
  ];
  const pieces = ['DA_18_A', 'DA_18_B', 'DA_18_C', 'DA_18_D', 'DA_18_Q'].map((apiName) => ({ apiName, name: null }));

  it('取重合最多的那一套，重合一样时取平均名次更靠前的', () => {
    const match = matchComp(pieces, comps)!;
    expect(match.index).toBe(0);
    expect(match.overlap).toBe(4);
    expect(compareText(match)).toContain('赛前榜第 1 套');
    expect(compareText(match)).toContain('样本 12000 局');

    const tied = matchComp(pieces, [comps[1], comps[0]])!;
    expect(tied.comp.avgPlace).toBe(4.06);
  });

  it('重合不足 4 个就不算「像这一套」', () => {
    expect(matchComp(pieces, [{ avgPlace: 4, games: 100, units: ['DA_18_A', 'DA_18_B', 'DA_18_C'] }])).toBeNull();
    expect(matchComp([], comps)).toBeNull();
    expect(compareText(null)).toBeNull();
  });
});

describe('tftResultLines', () => {
  const summary: TftEogSummary = {
    gameId: 1,
    queueId: 1100,
    durationSec: 1884,
    placement: 3,
    augments: ['A', 'B'],
    pieces: [
      { apiName: 'DA_18_Cassiopeia', name: null },
      { apiName: 'DA_18_Unknown', name: null },
    ],
    note: '局末统计读到了',
  };

  it('四段：结果 / 我 / 强化 / 对照', () => {
    const lines = tftResultLines({
      summary,
      queue: '云顶之弈 排位',
      nameOf: (apiName) => (apiName === 'DA_18_Cassiopeia' ? '卡西奥佩娅' : null),
      compare: '这套最接近赛前榜第 4 套。',
    });
    expect(lines[0]).toContain('第 3 名');
    expect(lines[0]).toContain('31:24');
    expect(lines[1]).toContain('卡西奥佩娅');
    // 认不出的棋子写清楚，不拿相近名字顶替。
    expect(lines[1]).toContain('资料表未收录');
    expect(lines[2]).toBe('　　强化：A / B');
    expect(lines[3]).toContain('对照：');
  });

  it('名次与棋子都缺时明说缺什么，不印 0 与空串', () => {
    const lines = tftResultLines({
      summary: { ...summary, placement: null, pieces: [], augments: [] },
      queue: '',
      compare: null,
    });
    expect(lines[0]).toContain('名次客户端没给');
    expect(lines[0]).toContain('队列 1100');
    expect(lines[1]).toBe('我：最终棋子客户端没给');
    expect(lines[2]).toBe('　　强化：客户端没给');
    // 没有对照就不出现这一段，不留一行「暂无」。
    expect(lines.some((line) => line.startsWith('对照：'))).toBe(false);
  });

  it('正文没有指挥词，也没有百分号与召唤师名', () => {
    const body = tftResultLines({ summary, queue: '云顶之弈 排位', compare: '这套最接近赛前榜第 1 套。' }).join('\n');
    for (const banned of BANNED) expect(body).not.toContain(banned);
    expect(body).not.toContain('%');
  });
});

/**
 * 实测结构（2026-11-30，国服独立版，恭喜发财 6080）。
 *
 * 这一段是补上来的：原来的样例是照「想象的文件形状」写的（扁平、`placement`、`apiName`），
 * 与真实文件处处不同，于是测试全绿、实机上一句「局末统计里没有可用的字段」。真实文件是
 * `statsBlock` 包着玩家与时长、名次叫 `ffaStanding`、棋子用 `championName`、八行里没有本地标记。
 */
function realSample(): Record<string, unknown> {
  const player = (puuid: string, name: string, standing: number, champions: string[]): Record<string, unknown> => ({
    PUUID: puuid,
    augments: [],
    boardPieces: champions.map((championName) => ({
      championName,
      endOfGameAlias: '',
      itemNames: [],
      price: 5,
      starLevel: 2,
    })),
    ffaStanding: standing,
    health: 48,
    isInteractable: true,
    playerId: 17357619176,
    riotIdGameName: name,
    riotIdTagLine: '54520',
    summonerName: name,
  });
  return {
    gameId: 901152782485,
    gameMode: 'TFT',
    isRanked: false,
    queueId: 6080,
    queueType: 'CHONCC_TREASURE_TFT',
    statsBlock: {
      customAugmentContainer: 'TFT_Portals_Default_NoPortal',
      gameLengthSeconds: 1675,
      setCoreName: 'TFTSet18',
      players: [
        player('c091ef39-359e-5f7a-aba9-c9589ea1ef5e', '别人', 2, ['DA_18_Taric']),
        player('532aecfd-0146-5dbe-8dec-b26fbb2ecf8e', '揚城丶Bobbie', 1, [
          'DA_Sentinel18',
          'DA_18_Ivern',
          'DA_18_Maokai',
        ]),
      ],
    },
  };
}

describe('parseTftEog（实测结构）', () => {
  it('读 `statsBlock` 里的时长与玩家，按 PUUID 认出自己那一行', () => {
    const summary = parseTftEog(realSample(), { puuid: '532aecfd-0146-5dbe-8dec-b26fbb2ecf8e' })!;
    expect(summary.durationSec).toBe(1675);
    expect(summary.queueId).toBe(6080);
    // 名次在 `ffaStanding` 里，不叫 `placement`。
    expect(summary.placement).toBe(1);
    expect(summary.pieces.map((piece) => piece.apiName)).toEqual(['DA_Sentinel18', 'DA_18_Ivern', 'DA_18_Maokai']);
    expect(summary.note).toContain('强化');
    expect(summary.augments).toEqual([]);
  });

  it('PUUID 对不上时退到名字；两样都没有就说「分不清哪一行是你」，仍给得出时长', () => {
    const byName = parseTftEog(realSample(), { name: '揚城丶Bobbie' })!;
    expect(byName.placement).toBe(1);

    const blind = parseTftEog(realSample())!;
    expect(blind.durationSec).toBe(1675);
    expect(blind.placement).toBeNull();
    expect(blind.pieces).toHaveLength(0);
    expect(blind.note).toContain('自己那一行');
  });

  it('这个模式给的空强化不会被当成「读到了」', () => {
    const summary = parseTftEog(realSample(), { puuid: '532aecfd-0146-5dbe-8dec-b26fbb2ecf8e' })!;
    expect(summary.note).not.toBe('局末统计读到了');
    expect(tftResultLines({ summary, queue: '恭喜发财' })[2]).toBe('　　强化：客户端没给');
  });
});

describe('readTftEog', () => {  it('文件不在时说「没有」，不是「零数据」', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coach-tfteog-'));
    const read = readTftEog(join(dir, 'TFTEoGStats.json'));
    expect(read.summary).toBeNull();
    expect(read.reason).toContain('没有局末统计');
  });

  it('读到一份就可以用；坏 JSON 与空文件各自有一句原因', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coach-tfteog-'));
    const path = join(dir, 'TFTEoGStats.json');
    writeFileSync(path, JSON.stringify(sample()), 'utf8');
    const read = readTftEog(path);
    expect(read.summary?.placement).toBe(3);
    expect(read.mtimeMs).toBeGreaterThan(0);

    writeFileSync(path, '{ not json', 'utf8');
    expect(readTftEog(path).reason).toContain('局末统计读不了');

    writeFileSync(path, '', 'utf8');
    expect(readTftEog(path).reason).toContain('空文件');
  });
});
