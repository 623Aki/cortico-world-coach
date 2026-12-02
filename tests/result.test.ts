/**
 * 一局的胜负（`R4.1` / `R4.2`）。
 *
 * 这里钉的是「不知道就说不知道」：两种来源都可能缺字段，缺了就是 `unknown`，
 * 绝不按「第一队」或「布尔字段默认 true」猜一个——猜错一次，整局复盘都是错的。
 */
import { describe, expect, it } from 'vitest';
import {
  DAMAGE_GAP_WORD,
  durationText,
  gameEndOf,
  outcomeBrief,
  outcomeLabel,
  outcomeOf,
  parseEogBlock,
  parseResultSummary,
  resultLines,
} from '../src/result.ts';

describe('outcomeOf', () => {
  it('两种写法的胜负都认，其余一律 unknown', () => {
    expect(outcomeOf('Win')).toBe('win');
    expect(outcomeOf('Victory')).toBe('win');
    expect(outcomeOf('Lose')).toBe('loss');
    expect(outcomeOf('Fail')).toBe('loss');
    expect(outcomeOf('Defeat')).toBe('loss');
    expect(outcomeOf('')).toBe('unknown');
    expect(outcomeOf('Tie')).toBe('unknown');
  });

  it('说出口的写法带结论，缺的时候明说没给', () => {
    expect(outcomeLabel('win')).toBe('这一局赢了');
    expect(outcomeLabel('loss')).toBe('这一局输了');
    expect(outcomeLabel('unknown')).toBe('客户端没给胜负');
  });

  it('一行汇总用短式，前面接「上一局」不会自相矛盾', () => {
    // 页面那一行是「上一局：赢了（26:14） · 结算面板」；套上 outcomeLabel 会读成「上一局：这一局赢了」。
    expect(outcomeBrief({ outcome: 'win', durationSec: 1574, source: 'eog', raw: 'Win' })).toBe('赢了（26:14）');
    expect(outcomeBrief({ outcome: 'loss', durationSec: 600, source: 'lcd', raw: 'Lose' })).toBe('输了（10:00）');
    // 时长缺失时只留结论，不补 00:00。
    expect(outcomeBrief({ outcome: 'win', durationSec: null, source: 'eog', raw: 'Win' })).toBe('赢了');
    // unknown 交给调用方去说清卡在哪一条来源，这里不占位。
    expect(outcomeBrief({ outcome: 'unknown', durationSec: null, source: 'eog', raw: '' })).toBe('');
  });
});

describe('gameEndOf（局内最后一拍）', () => {
  const kill = { type: 'ChampionKill', at: 100 };
  const end = (result?: string, at = 1520) => ({ type: 'GameEnd', at, detail: result === undefined ? {} : { result } });

  it('取最后一条 GameEnd，时长用它的时刻', () => {
    const result = gameEndOf([kill, end('Win', 1391)]);
    expect(result).toMatchObject({ outcome: 'win', durationSec: 1391, source: 'lcd', raw: 'Win' });
  });

  it('没有 GameEnd 时返回 null，不拿「快结束了」当结束', () => {
    expect(gameEndOf([kill])).toBeNull();
  });

  it('客户端没给 Result 时是 unknown，不默认成胜', () => {
    const result = gameEndOf([end()]);
    expect(result?.outcome).toBe('unknown');
    expect(result?.raw).toBe('');
  });
});

describe('parseEogBlock（结算面板）', () => {
  const block = (over: Record<string, unknown> = {}) => ({
    gameLength: 1_574_000,
    participants: [
      { summonerName: '打野#1122', teamId: 100 },
      { summonerName: '另一位#3344', teamId: 200 },
    ],
    teams: [
      { teamId: 100, win: 'Win' },
      { teamId: 200, win: 'Fail' },
    ],
    ...over,
  });

  it('用自己那一行定位队伍，胜负与时长都取得到', () => {
    const result = parseEogBlock(block(), '打野#1122');
    expect(result).toMatchObject({ outcome: 'win', durationSec: 1574, source: 'eog', raw: 'Win' });
  });

  it('名字比对忽略 # 之后的部分，也忽略大小写', () => {
    const result = parseEogBlock(block(), '打野');
    expect(result?.outcome).toBe('win');
  });

  it('对面那一队赢时给的是 loss', () => {
    const result = parseEogBlock(block(), '另一位');
    expect(result?.outcome).toBe('loss');
  });

  it('只给布尔字段时也认；两个都不给就是 unknown', () => {
    const bool = block({ teams: [{ teamId: 100, isWinningTeam: false }] });
    expect(parseEogBlock(bool, '打野#1122')?.outcome).toBe('loss');
    const neither = block({ teams: [{ teamId: 100 }] });
    expect(parseEogBlock(neither, '打野#1122')?.outcome).toBe('unknown');
  });

  it('找不到自己那一行时返回 null：不按「第一队」猜', () => {
    expect(parseEogBlock(block(), '不在这局')).toBeNull();
    expect(parseEogBlock(block(), '')).toBeNull();
    expect(parseEogBlock(null, '打野#1122')).toBeNull();
  });

  it('时长缺失时留 null，不补 0', () => {
    const result = parseEogBlock(block({ gameLength: undefined }), '打野#1122');
    expect(result?.durationSec).toBeNull();
    expect(durationText(result?.durationSec ?? null)).toBe('');
  });
});

describe('durationText', () => {
  it('写成 mm:ss，不足一秒的 0 不写成 00:00', () => {
    expect(durationText(1574)).toBe('26:14');
    expect(durationText(65)).toBe('01:05');
    expect(durationText(0)).toBe('');
    expect(durationText(null)).toBe('');
  });
});

// ── 赛后一页（SH7 / SR6） ──────────────────────────────────────────────

const meRow = {
  summonerName: '打野#1122',
  championName: '劫',
  stats: { kills: 9, deaths: 4, assists: 7, minionsKilled: 180, neutralMinionsKilledTotal: 34, goldEarned: 13200, totalDamageDealtToChampions: 24310 },
};
const mateRow = {
  summonerName: '上单#3344',
  championName: '亚索',
  stats: { kills: 3, deaths: 2, assists: 11, minionsKilled: 190, goldEarned: 11000, totalDamageDealtToChampions: 18000 },
};
const foeRow = {
  summonerName: '对手#5566',
  championName: '阿狸',
  stats: { kills: 5, deaths: 6, assists: 4, minionsKilled: 170, goldEarned: 12000, totalDamageDealtToChampions: 21000 },
};

const summaryBlock = (over: Record<string, unknown> = {}) => ({
  gameLength: 1_574_000,
  teams: [
    { teamId: 100, win: 'Win', towerKills: 7, dragonKills: 3, baronKills: 1, playerList: [meRow, mateRow] },
    { teamId: 200, win: 'Fail', towerKills: 4, dragonKills: 2, baronKills: 0, playerList: [foeRow] },
  ],
  ...over,
});

describe('parseResultSummary（结算面板 → 四段）', () => {
  it('自己那一行、双方资源与总击杀都取得到', () => {
    const summary = parseResultSummary(summaryBlock(), '打野#1122', null);
    expect(summary.panel).toBe(true);
    expect(summary.result.outcome).toBe('win');
    expect(summary.me).toMatchObject({ champion: '劫', kills: 9, deaths: 4, assists: 7, cs: 214, gold: 13200, damageToChampions: 24310 });
    expect(summary.ours).toMatchObject({ towers: 7, dragons: 3, barons: 1, kills: 12 });
    expect(summary.theirs).toMatchObject({ towers: 4, dragons: 2, barons: 0, kills: 5 });
  });

  it('伤害占比用本队全部成员之和，伤转用本人经济', () => {
    const summary = parseResultSummary(summaryBlock(), '打野#1122', null);
    expect(summary.damage.teamPlayerCount).toBe(2);
    expect(summary.damage.damageSharePct).toBe(57.5);
    expect(summary.damage.damagePerGold).toBe(1.84);
    expect(summary.damage.shareGap).toBeNull();
    expect(summary.damage.perGoldGap).toBeNull();
  });

  it('本队有人没给伤害时占比为 null，并说清卡在哪一项', () => {
    const incomplete = summaryBlock({
      teams: [
        { teamId: 100, win: 'Win', playerList: [meRow, { summonerName: '上单#3344', stats: { kills: 3, goldEarned: 11000 } }] },
      ],
    });
    const summary = parseResultSummary(incomplete, '打野#1122', null);
    expect(summary.damage.damageSharePct).toBeNull();
    expect(summary.damage.shareGap).toBe('team-damage-incomplete');
    expect(DAMAGE_GAP_WORD['team-damage-incomplete']).toBe('本队有成员没给对英雄伤害');
  });

  it('经济是 0 时伤转为 null，不写成 0.00', () => {
    const zeroGold = summaryBlock({
      teams: [
        { teamId: 100, win: 'Win', playerList: [{ ...meRow, stats: { ...meRow.stats, goldEarned: 0 } }, mateRow] },
      ],
    });
    const summary = parseResultSummary(zeroGold, '打野#1122', null);
    expect(summary.damage.damagePerGold).toBeNull();
    expect(summary.damage.perGoldGap).toBe('gold-zero');
  });

  it('面板没读到时沿用局内胜负，并说明只有胜负与时长', () => {
    const summary = parseResultSummary(null, '打野#1122', { outcome: 'loss', durationSec: 900, source: 'lcd', raw: 'Lose' });
    expect(summary.panel).toBe(false);
    expect(summary.result.outcome).toBe('loss');
    expect(summary.result.source).toBe('lcd');
    expect(summary.note).toContain('结算面板没读到');
  });

  it('面板有胜负时以面板为准，不被局内值覆盖', () => {
    const summary = parseResultSummary(summaryBlock(), '打野#1122', { outcome: 'loss', durationSec: 900, source: 'lcd', raw: 'Lose' });
    expect(summary.result.outcome).toBe('win');
    expect(summary.result.source).toBe('eog');
  });

  it('认不出本人那一行时不拿别人顶，并说明', () => {
    const summary = parseResultSummary(summaryBlock(), '不在这局', null);
    expect(summary.me).toBeNull();
    expect(summary.note).toContain('认不出本人');
  });
});

describe('resultLines（四段成句）', () => {
  it('按结果 / 我 / 占比与伤转 / 双方 / 一句 出场', () => {
    const lines = resultLines(parseResultSummary(summaryBlock(), '打野#1122', null), '己方拿下大龙（24:10）。');
    expect(lines[0]).toBe('结果：这一局赢了（26:14）');
    expect(lines[1]).toBe('我：劫 9/4/7，补刀 214，经济 13200，对英雄伤害 24310');
    expect(lines[2]).toBe('占比 57.5%，伤转 1.84');
    expect(lines[3]).toBe('双方：己方 塔 7，龙 3，大龙 1，总击杀 12；对方 塔 4，龙 2，大龙 0，总击杀 5');
    expect(lines[4]).toBe('一句：己方拿下大龙（24:10）。');
  });

  it('面板没读到时不硬凑「我」，也不编双方数据', () => {
    const lines = resultLines(parseResultSummary(null, '打野#1122', { outcome: 'win', durationSec: 1574, source: 'lcd', raw: 'Win' }));
    expect(lines[0]).toBe('结果：这一局赢了（26:14）');
    expect(lines[1]).toBe('我：结算面板没给这一行');
    expect(lines[2]).toBe('双方：结算面板没给塔、龙与总击杀');
    expect(lines.some((line) => line.startsWith('一句：'))).toBe(false);
  });

  it('没有 highlight 时不写第四段，不做「本局发挥一般」这类空话', () => {
    const lines = resultLines(parseResultSummary(summaryBlock(), '打野#1122', null), null);
    expect(lines.some((line) => line.startsWith('一句：'))).toBe(false);
  });

  it('不出召唤师名、puuid 与指挥词', () => {
    const body = resultLines(parseResultSummary(summaryBlock(), '打野#1122', null), '团灭对面（19:02）。').join('\n');
    for (const name of ['打野', '上单', '对手', '#1122', 'summoner', 'puuid']) {
      expect(body).not.toContain(name);
    }
    for (const banned of ['必须', '快去', '先别', '应该', '建议选', '可以推', '能推', '该拿']) {
      expect(body).not.toContain(banned);
    }
  });
});
