/**
 * 说话层：去重键、闸门、话术。三条线共用的口径都在这里断言，实机只验「条数落不落在区间里」。
 *
 * 这几个用例的价值在于：闸门的数值是产品参数（25 / 60 / 90 秒），改错了要在单测里失败，
 * 而不是等第一局结束才被人说「太吵」。
 */
import { describe, expect, it } from 'vitest';
import { choiceText, enteredText, gamesLabel, lookBackLine, momentBody, spokenQueue, type CandidateView } from '../src/voice/speak.ts';
import { momentId, sortByPriority, speechOf, VERBATIM_KINDS, type Moment } from '../src/voice/moment.ts';
import {
  budgetFor,
  isVoiceLevel,
  KIND_COOLDOWN_MS,
  levelAllows,
  levelForLine,
  readVoiceLevel,
  readVoiceLevelOrEmpty,
  VOICE_BUDGETS,
  VOICE_LEVELS,
  VoiceGate,
} from '../src/voice/gate.ts';

const moment = (over: Partial<Moment> = {}): Moment => ({
  id: 'h:test',
  line: 'rift',
  kind: 'note',
  weight: 2,
  side: 'none',
  text: '一句。',
  facts: {},
  at: '05:12',
  ...over,
});

describe('momentId', () => {
  it('有事件 ID 就用它——客户端说的「同一件事」比任何启发式都准', () => {
    expect(momentId({ eventId: 693, at: '05:12', kind: 'choice', subject: 'x' })).toBe('evt:693');
    expect(momentId({ eventId: null, at: '05:12', kind: 'choice', subject: 'x' })).not.toBe('evt:null');
  });

  it('没有 ID 时按「时间 + 类型 + 主客体」哈希，同样的输入给同样的键', () => {
    const a = momentId({ at: '05:12', kind: 'milestone', subject: 'enter:9011' });
    const b = momentId({ at: '05:12', kind: 'milestone', subject: 'enter:9011' });
    const c = momentId({ at: '05:12', kind: 'milestone', subject: 'enter:9012' });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a.startsWith('h:')).toBe(true);
  });
});

describe('sortByPriority', () => {
  it('同一拍内 choice 先出场，同级保持先到先说', () => {
    const ordered = sortByPriority([
      moment({ id: 'a', kind: 'milestone' }),
      moment({ id: 'b', kind: 'note' }),
      moment({ id: 'c', kind: 'choice' }),
      moment({ id: 'd', kind: 'note' }),
    ]);
    expect(ordered.map((item) => item.id)).toEqual(['c', 'b', 'd', 'a']);
  });
});

describe('VoiceGate', () => {
  it('choice 无视最短静默与冷却：三选一窗口只有 5–6 秒，等闸门等于不说', () => {
    const gate = new VoiceGate('aram');
    expect(gate.admit(moment({ id: 'n1', line: 'aram', kind: 'note' }), 0).ok).toBe(true);
    // 紧接着的两条 choice 都放行（彼此 id 不同）。
    expect(gate.admit(moment({ id: 'c1', line: 'aram', kind: 'choice' }), 1).ok).toBe(true);
    expect(gate.admit(moment({ id: 'c2', line: 'aram', kind: 'choice' }), 2).ok).toBe(true);
  });

  it('内容型播报之间有最短静默，且按线取值（乱斗 25 秒）', () => {
    const gate = new VoiceGate('aram');
    expect(gate.admit(moment({ id: 'n1', line: 'aram', kind: 'highlight' }), 0).ok).toBe(true);
    // 刚过冷却（8 秒）但没到静默（25 秒）：仍然挡下，理由要说清是静默而不是冷却。
    expect(gate.admit(moment({ id: 'n2', line: 'aram', kind: 'note' }), 10_000)).toEqual({ ok: false, reason: 'silence' });
    expect(gate.admit(moment({ id: 'n3', line: 'aram', kind: 'note' }), VOICE_BUDGETS.aram.minSilenceMs).ok).toBe(true);
  });

  it('同一档位的冷却独立于静默（峡谷 note 30 秒）', () => {
    const gate = new VoiceGate('rift');
    expect(gate.admit(moment({ id: 'a', kind: 'note', line: 'rift' }), 0).ok).toBe(true);
    // 20 秒后：note 的 30 秒冷却未到，先报冷却（比静默更具体）。
    expect(gate.admit(moment({ id: 'b', kind: 'note', line: 'rift' }), 20_000)).toEqual({ ok: false, reason: 'cooldown' });
    // 61 秒后：冷却与静默都过了。
    expect(gate.admit(moment({ id: 'c', kind: 'note', line: 'rift' }), 61_000).ok).toBe(true);
    expect(KIND_COOLDOWN_MS.note).toBe(30_000);
  });

  it('id 去重：同一条事实推两次只算一次，被挡下的不占额度', () => {
    const gate = new VoiceGate('rift');
    expect(gate.admit(moment({ id: 'same' }), 0).ok).toBe(true);
    expect(gate.admit(moment({ id: 'same' }), 100_000)).toEqual({ ok: false, reason: 'duplicate' });
    expect(gate.count).toBe(1);
  });

  it('milestone 一局每类一次，不套时间冷却', () => {
    const gate = new VoiceGate('tft', { budget: { cap: 10, minSilenceMs: 90_000 } });
    const enter = moment({ id: 'e1', line: 'tft', kind: 'milestone', facts: { milestone: 'enter' } });
    const draft = moment({ id: 'd1', line: 'tft', kind: 'milestone', facts: { milestone: 'draft' } });
    expect(gate.admit(enter, 0).ok).toBe(true);
    expect(gate.admit(draft, 500).ok).toBe(true); // 500ms 之后也放行：这是事件型
    expect(gate.admit(moment({ id: 'e2', line: 'tft', kind: 'milestone', facts: { milestone: 'enter' } }), 1000)).toEqual({
      ok: false,
      reason: 'milestone-once',
    });
  });

  it('每局硬上限不看档位：到数就闭嘴', () => {
    const gate = new VoiceGate('none', { budget: { cap: 2, minSilenceMs: 0 } });
    expect(gate.admit(moment({ id: 'a', line: 'none', kind: 'choice' }), 0).ok).toBe(true);
    expect(gate.admit(moment({ id: 'b', line: 'none', kind: 'choice' }), 0).ok).toBe(true);
    expect(gate.admit(moment({ id: 'c', line: 'none', kind: 'choice' }), 0)).toEqual({ ok: false, reason: 'cap' });
  });

  it('线不对的 Moment 不进这道闸门', () => {
    const gate = new VoiceGate('rift');
    expect(gate.admit(moment({ id: 'x', line: 'aram' }), 0)).toEqual({ ok: false, reason: 'other-line' });
  });

  it('预算表就是设计文档那条三线表', () => {
    expect(VOICE_BUDGETS.rift).toEqual({ cap: 16, minSilenceMs: 60_000 });
    expect(VOICE_BUDGETS.aram).toEqual({ cap: 22, minSilenceMs: 25_000 });
    expect(VOICE_BUDGETS.tft).toEqual({ cap: 10, minSilenceMs: 90_000 });
  });
});

describe('enteredText', () => {
  it('云顶进局先说看不到棋盘（不装懂），再给一个能继续说话的口子', () => {
    const text = enteredText('tft', '自然之力 恭喜发财 (BETA)');
    expect(text).toContain('进了');
    expect(text).toContain('看不到你的棋盘');
    expect(text).toContain('阵容');
  });

  it('不支持的模式也有一句在场说明，不沉默', () => {
    expect(enteredText('none', '斗魂竞技场')).toContain('没有数据');
  });

  it('峡谷 / 乱斗只说进了，不啰嗦', () => {
    expect(enteredText('rift', '单双排')).toBe('进了（单双排）。');
    expect(enteredText('aram', '海克斯大乱斗')).toBe('进了（海克斯大乱斗）。');
  });
});

describe('spokenQueue', () => {
  it('客户端名是中文就用它——云顶的模式名只存在于客户端字段里', () => {
    expect(spokenQueue('自然之力 恭喜发财 (BETA)', '云顶其他')).toBe('自然之力 恭喜发财 (BETA)');
    expect(spokenQueue('极地大乱斗', '极地大乱斗')).toBe('极地大乱斗');
  });

  it('英文名念着别扭，改用分桶的中文名', () => {
    expect(spokenQueue('Ranked Solo/Duo', '单双排')).toBe('单双排');
    expect(spokenQueue('', '')).toBe('队列客户端没给');
  });
});

describe('choiceText', () => {
  const candidate = (over: Partial<CandidateView> = {}): CandidateView => ({
    slot: 0,
    name: '大力',
    tier: '银',
    heroWin: 0.5,
    heroGames: 12_000,
    lowSample: false,
    globalWin: 0.52,
    ...over,
  });

  it('三张都有本英雄口径时，首 8 字给位号', () => {
    const text = choiceText(
      [candidate({ slot: 0, heroWin: 0.5 }), candidate({ slot: 1, heroWin: 0.543 }), candidate({ slot: 2, heroWin: 0.51 })],
      { hideWinRates: false },
    );
    expect(text.startsWith('位2')).toBe(true);
    expect(text).toContain('本英雄 54.3%');
    expect(text).toContain('1.2 万局');
    expect(text.split('\n')).toHaveLength(1);
    expect(text.length).toBeLessThanOrEqual(40);
  });

  it('矩阵还没缓存时退回全局口径，并说明是全局', () => {
    const text = choiceText(
      [candidate({ slot: 0, heroWin: null, globalWin: 0.5 }), candidate({ slot: 1, heroWin: null, globalWin: 0.55 }), candidate({ slot: 2, heroWin: null, globalWin: 0.51 })],
      { hideWinRates: false },
    );
    expect(text).toContain('全局 55.0%');
    expect(text).toContain('本英雄口径还没缓存');
  });

  it('合规模式下只给位号、名字、稀有度：不给胜率、不排序、不给名次', () => {
    const text = choiceText([candidate({ slot: 0 }), candidate({ slot: 1, name: '防护面纱', tier: '金' })], {
      hideWinRates: true,
    });
    expect(text).not.toContain('%');
    expect(text).not.toContain('名次');
    expect(text).not.toContain('最高');
    expect(text).toContain('1 大力（银）');
    expect(text).toContain('合规模式');
  });

  it('一句里不出现指挥词，也没有百分比以外的指令性措辞', () => {
    const text = choiceText([candidate({ slot: 0, heroWin: 0.4 }), candidate({ slot: 1, heroWin: 0.6 })], {
      hideWinRates: false,
    });
    for (const banned of ['必须', '快去', '先别', '应该', '建议选', '可以推', '能推', '该拿']) {
      expect(text).not.toContain(banned);
    }
  });

  it('样本量按人一眼能掂量的粒度写', () => {
    expect(gamesLabel(12_345)).toBe('1.2 万局');
    expect(gamesLabel(8432)).toBe('8432 局');
    expect(gamesLabel(null)).toContain('客户端没给');
  });
});

describe('lookBackLine', () => {
  it('回看报事实与条数，不复述「它当时说的原话」', () => {
    const line = lookBackLine([
      moment({ id: 'a', text: '一血在对面（02:41）。', at: '02:41' }),
      moment({ id: 'b', text: '三杀（12:31）。', at: '12:31' }),
    ]);
    expect(line).toBe('这一局说过 2 条（事实）：一血在对面（02:41）；三杀（12:31）。');
  });

  it('超过上限时写明「最近几条」，总数照报', () => {
    const line = lookBackLine(
      [
        moment({ id: 'a', text: '一血在对面（02:41）。', at: '02:41' }),
        moment({ id: 'b', text: '三杀（12:31）。', at: '12:31' }),
        moment({ id: 'c', text: '己方推掉二塔（20:00）。', at: '20:00' }),
        moment({ id: 'd', text: '团灭对面（26:10）。', at: '26:10' }),
      ],
      2,
    );
    expect(line).toBe('这一局说过 4 条，最近 2 条（事实）：己方推掉二塔（20:00）；团灭对面（26:10）。');
  });

  it('成句没带时刻时由回看补上', () => {
    expect(lookBackLine([moment({ id: 'a', text: '进了（单双排）。', at: '00:00' })])).toBe(
      '这一局说过 1 条（事实）：进了（单双排）（00:00）。',
    );
  });

  it('一条都没说过时不出这一行', () => {
    expect(lookBackLine([])).toBe('');
  });
});


describe('话术三档（SH9）', () => {
  it('verbatim 是白名单：只有三选一与里程碑，集合外一律不是照说', () => {
    expect(VERBATIM_KINDS).toEqual(['choice', 'milestone']);
    for (const kind of ['highlight', 'note', 'encourage', 'result'] as const) {
      expect(speechOf({ kind })).not.toBe('verbatim');
    }
    expect(speechOf({ kind: 'choice' })).toBe('verbatim');
    expect(speechOf({ kind: 'milestone' })).toBe('verbatim');
    expect(speechOf({ kind: 'result' })).toBe('ledger');
  });

  it('显式写的 speech 优先于按 kind 推出来的档位', () => {
    expect(speechOf({ kind: 'choice', speech: 'fact' })).toBe('fact');
    expect(speechOf({ kind: 'note', speech: 'ledger' })).toBe('ledger');
  });

  it('fact 档：第一行事实，第二行参考；参考行整行删掉事实不丢', () => {
    const base = moment({ kind: 'highlight', text: '一血，你拿的（02:41）。' });
    expect(momentBody(base)).toBe('一血，你拿的（02:41）。');
    const withHint = momentBody(base, '一血，你拿的（02:41），这波赚了。');
    expect(withHint).toBe('一血，你拿的（02:41）。\n可参考这样说：一血，你拿的（02:41），这波赚了。');
    // 删掉第二行，第一行仍是完整一句，数字与时刻都在。
    expect(withHint.split('\n')[0]).toBe('一血，你拿的（02:41）。');
  });

  it('verbatim / ledger 不吃参考行：抢窗口的句子多一行就是干扰', () => {
    const choice = moment({ kind: 'choice', text: '位2，本英雄 54.3%（1.2 万局）。' });
    expect(momentBody(choice, '随便换一种说法。')).toBe(choice.text);
    const result = moment({ kind: 'result', text: '结果：这一局赢了（26:14）。' });
    expect(momentBody(result, '另一种说法。')).toBe(result.text);
  });

  it('参考行与事实逐字相同时不重复印一遍', () => {
    const base = moment({ kind: 'note', text: '三杀（12:31）。' });
    expect(momentBody(base, '三杀（12:31）。')).toBe('三杀（12:31）。');
  });
});


describe('锻造器不参与推荐（AR10）', () => {
  const candidate = (over: Partial<CandidateView> = {}): CandidateView => ({
    slot: 0,
    name: '大力',
    tier: '银',
    heroWin: 0.5,
    heroGames: 12_000,
    lowSample: false,
    globalWin: 0.52,
    ...over,
  });

  it('三张里有一张锻造器：只在另外两张里排序，并说明剔掉了谁', () => {
    const text = choiceText(
      [
        candidate({ slot: 0, heroWin: 0.52 }),
        candidate({ slot: 1, name: '属性！', tier: '银', heroWin: 0.61, anvil: true }),
        candidate({ slot: 2, heroWin: 0.55 }),
      ],
      { hideWinRates: false },
    );
    // 位号还是屏幕上那张牌的位置，不会因为剔掉一张而重排。
    expect(text.startsWith('位3')).toBe(true);
    expect(text).toContain('锻造器不参与');
    expect(text).not.toContain('61.0%');
  });

  it('三张全是锻造器：返回空串，调用方据此整条不说', () => {
    const text = choiceText(
      [
        candidate({ slot: 0, name: '属性！', anvil: true }),
        candidate({ slot: 1, name: '属性叠属性！', anvil: true }),
        candidate({ slot: 2, name: '属性叠属性叠属性！', anvil: true }),
      ],
      { hideWinRates: false },
    );
    expect(text).toBe('');
  });
});

describe('话痨档位（SH6）', () => {
  it('四个档位是仅有的合法值；认不出来的按 normal 走，不当成 off', () => {
    expect(VOICE_LEVELS).toEqual(['off', 'quiet', 'normal', 'chatty']);
    expect(isVoiceLevel('chatty')).toBe(true);
    expect(isVoiceLevel('norml')).toBe(false);
    expect(readVoiceLevel('norml')).toBe('normal');
    expect(readVoiceLevel(undefined)).toBe('normal');
    expect(readVoiceLevelOrEmpty('')).toBe('');
    expect(readVoiceLevelOrEmpty('loud')).toBe('');
  });

  it('off 什么都不说，quiet 只留三选一与赛果', () => {
    for (const kind of ['choice', 'result', 'highlight', 'note', 'encourage', 'milestone'] as const) {
      expect(levelAllows('off', kind)).toBe(false);
      expect(levelAllows('normal', kind)).toBe(true);
      expect(levelAllows('chatty', kind)).toBe(true);
    }
    expect(levelAllows('quiet', 'choice')).toBe(true);
    expect(levelAllows('quiet', 'result')).toBe(true);
    expect(levelAllows('quiet', 'highlight')).toBe(false);
  });

  it('chatty 只把静默窗口减半，不动每局上限', () => {
    const base = budgetFor('aram', 'normal');
    const chatty = budgetFor('aram', 'chatty');
    expect(chatty.cap).toBe(base.cap);
    expect(chatty.minSilenceMs).toBe(Math.round(base.minSilenceMs / 2));
    expect(budgetFor('rift', 'quiet')).toEqual(VOICE_BUDGETS.rift);
  });

  it('按线覆盖：空串跟随总档位，写死的值盖过总档位', () => {
    expect(levelForLine({ level: 'normal', aram: '' }, 'aram')).toBe('normal');
    expect(levelForLine({ level: 'normal', aram: 'off' }, 'aram')).toBe('off');
    expect(levelForLine({ level: 'chatty' }, 'rift')).toBe('chatty');
  });

  it('闸门用档位挡下播报，理由写 level 而不是 cooldown', () => {
    const gate = new VoiceGate('aram', { level: 'quiet' });
    expect(gate.admit(moment({ id: 'a', kind: 'highlight', line: 'aram' }), 0)).toEqual({ ok: false, reason: 'level' });
    expect(gate.admit(moment({ id: 'b', kind: 'choice', line: 'aram' }), 0).ok).toBe(true);
  });
});
