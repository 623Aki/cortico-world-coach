/**
 * 云顶线（`TF3`–`TF5` / `TF8`）：从日志事实到「可以开口」的那几句。
 *
 * 这一条线的验收和另外两条不同：它不靠条数证明自己，靠**不说什么**——不报强化名、不逐回合播、
 * 不评价阵容、quiet 档不问。所以这里的断言大一半是「没有」。
 */
import { describe, expect, it } from 'vitest';
import { sortByPriority } from '../src/voice/moment.ts';
import { VoiceGate, VOICE_BUDGETS } from '../src/voice/gate.ts';
import { TFT_CHOICE_DEBOUNCE_MS, tftMoments, type TftVoiceInput, type TftVoicePrev } from '../src/voice/tft.ts';
import type { TftLogFacts } from '../src/tftlog.ts';

const BANNED = ['必须', '快去', '先别', '应该', '建议选', '可以推', '能推', '该拿', '更强', '该 D', '该拉'];

function facts(over: Partial<TftLogFacts> = {}): TftLogFacts {
  return {
    at: '2026-11-26T14:09:00.000Z',
    firstAt: null,
    lobbyState: 'ingame',
    phase: 'combat',
    queueId: 1100,
    queueName: '云顶之弈 排位',
    afkCheck: false,
    afkAt: null,
    choiceCount: null,
    choiceAt: null,
    choiceEvent: '',
    ageMs: 1000,
    ...over,
  };
}

const prev = (over: Partial<TftVoicePrev> = {}): TftVoicePrev => ({
  kind: 'ingame',
  afkCheck: false,
  phase: 'combat',
  choiceAt: null,
  ...over,
});

function input(over: Partial<TftVoiceInput> = {}): TftVoiceInput {
  const f = over.facts === undefined ? facts() : over.facts;
  return {
    facts: f,
    state: {
      kind: (f?.lobbyState === 'ingame' ? 'ingame' : 'lobby') as 'ingame' | 'lobby',
      queueId: f?.queueId ?? null,
      queueName: f?.queueName ?? '',
      phase: f?.phase ?? '',
    },
    // 默认「上一拍已经在局内、在战斗阶段」：进局与选秀都由用例显式给出转变，
    // 否则每一条都会被当成「刚进局」。
    previous: prev({ phase: 'combat' }),
    queue: '云顶之弈 排位',
    clock: '22:10',
    draftSaid: false,
    lastChoiceAt: null,
    allowAsk: true,
    now: Date.UTC(2026, 10, 26, 14, 10),
    ...over,
  };
}

/** 所有正文拼起来，逐条查禁用词。 */
function texts(moments: { text: string; ask?: string }[]): string {
  return moments.map((moment) => `${moment.text}${moment.ask ?? ''}`).join('\n');
}

describe('tftMoments', () => {
  it('进局一句：承认看不到棋盘，并留一个能接话的口子', () => {
    const [enter] = tftMoments(input({ previous: prev({ kind: 'lobby' }) }));
    expect(enter.kind).toBe('milestone');
    expect(enter.text).toContain('我看不到你的棋盘');
    expect(enter.text).toContain('云顶之弈 排位');
    expect(enter.ask).toBe('这局打算走哪套？');
    expect(enter.at).toBe('22:10');
  });

  it('进局只报一次——`planning`/`combat` 来回切换不再说话', () => {
    const playing = tftMoments(input({ facts: facts({ phase: 'planning' }), previous: prev({ phase: 'combat' }) }));
    // 阶段只是一行状态（coach_state），不进事件流。
    expect(playing).toEqual([]);
  });

  it('确认框必说，且同一个框只算一次（用那一行的时间做键）', () => {
    const afk = facts({ lobbyState: 'matchmaking', afkCheck: true, afkAt: '2026-11-26T14:07:57.204Z' });
    const first = tftMoments(
      input({ facts: afk, state: { kind: 'matchmaking', queueId: 1100, queueName: '排位', phase: '' }, previous: prev({ kind: 'matchmaking' }) }),
    );
    expect(first).toHaveLength(1);
    expect(first[0].text).toContain('这个框只能你点');
    expect(first[0].facts.milestone).toBe('tft-afk:2026-11-26T14:07:57.204Z');

    // 下一拍日志还在往后写（`at` 变了），但框是同一个：靠 `afkAt` 与 `previous.afkCheck` 挡住。
    const later = tftMoments(
      input({
        facts: facts({ ...afk, at: '2026-11-26T14:08:02.000Z' }),
        state: { kind: 'matchmaking', queueId: 1100, queueName: '排位', phase: '' },
        previous: prev({ kind: 'matchmaking', afkCheck: true }),
      }),
    );
    expect(later).toEqual([]);
  });

  it('第一次选秀报一句并问人口；第二次不再报', () => {
    const draft = facts({ phase: 'draft' });
    const [line] = tftMoments(input({ facts: draft }));
    expect(line.text).toBe('选秀开始了。');
    expect(line.ask).toBe('现在几人口？');

    const again = tftMoments(input({ facts: draft, draftSaid: true }));
    expect(again).toEqual([]);

    // 第二次进入 draft 也同样不报：`draftSaid` 是按局记的。
    const second = tftMoments(input({ facts: draft, previous: prev({ phase: 'combat' }), draftSaid: true }));
    expect(second).toEqual([]);
  });

  it('强化只报窗口：没有名字、没有档位、没有强弱', () => {
    const window = facts({ choiceAt: '2026-11-26T14:08:23.943Z', choiceCount: 3, choiceEvent: 'BeginGame' });
    const [line] = tftMoments(input({ facts: window }));
    expect(line.kind).toBe('choice');
    expect(line.text).toBe('该选强化了。');
    expect(line.id).toBe('tft:choice:2026-11-26T14:08:23.943Z');
    expect(line.facts.namesAvailable).toBe(false);
    // 一句里没有强化名、也没有任何「哪个更强」的判断。
    expect(texts([line])).not.toMatch(/棱彩|金[^色]|银[^行]/);
  });

  it('`ChoiceCount=0` 不推：恭喜发财整局不给候选，说了就是编的', () => {
    const quiet = facts({ choiceAt: '2026-11-26T14:08:23.943Z', choiceCount: 0 });
    expect(tftMoments(input({ facts: quiet }))).toEqual([]);
  });

  it('同一个窗口连写几行时，20 秒去抖只算一次', () => {
    const window = facts({ choiceAt: '2026-11-26T14:08:23.943Z', choiceCount: 3 });
    const now = Date.UTC(2026, 10, 26, 14, 10);
    const suppressed = tftMoments(input({ facts: window, now, lastChoiceAt: now - TFT_CHOICE_DEBOUNCE_MS + 1000 }));
    expect(suppressed).toEqual([]);
    const allowed = tftMoments(input({ facts: window, now, lastChoiceAt: now - TFT_CHOICE_DEBOUNCE_MS }));
    expect(allowed).toHaveLength(1);
  });

  it('quiet 档一个问号都没有，但该说的照说', () => {
    const moments = tftMoments(
      input({
        previous: prev({ kind: 'lobby' }),
        facts: facts({ phase: 'draft' }),
        allowAsk: false,
      }),
    );
    expect(moments.length).toBeGreaterThan(0);
    for (const moment of moments) expect(moment.ask).toBeUndefined();
  });

  it('日志没读到（facts 为 null）就什么都不说', () => {
    expect(tftMoments(input({ facts: null }))).toEqual([]);
  });

  it('日志两分钟没动：旧的确认框与旧的进局都不再念', () => {
    const stale = facts({ ageMs: 130_000, afkCheck: true, afkAt: '2026-11-26T13:50:00.000Z' });
    const afk = tftMoments(
      input({
        facts: stale,
        state: { kind: 'matchmaking', queueId: 1100, queueName: '排位', phase: '' },
        previous: prev({ kind: 'matchmaking' }),
      }),
    );
    expect(afk).toEqual([]);
    expect(tftMoments(input({ facts: facts({ ageMs: 130_000 }), previous: prev({ kind: 'lobby' }) }))).toEqual([]);
  });

  it('窗口那一行已经是一分钟前的：不再说「该选强化了」', () => {
    const old = facts({
      at: '2026-11-26T14:10:00.000Z',
      choiceAt: '2026-11-26T14:05:00.000Z',
      choiceCount: 3,
    });
    expect(tftMoments(input({ facts: old }))).toEqual([]);

    const justNow = facts({ at: '2026-11-26T14:10:00.000Z', choiceAt: '2026-11-26T14:09:30.000Z', choiceCount: 3 });
    expect(tftMoments(input({ facts: justNow }))).toHaveLength(1);
  });

  it('全部正文都没有指挥词，也没有召唤师名与百分号', () => {
    const all = tftMoments(
      input({
        previous: prev({ kind: 'lobby' }),
        facts: facts({ phase: 'draft', choiceAt: '2026-11-26T14:08:23.943Z', choiceCount: 3 }),
      }),
    );
    const body = texts(all);
    expect(all.length).toBe(3);
    for (const banned of BANNED) expect(body).not.toContain(banned);
    expect(body).not.toContain('%');
    for (const moment of sortByPriority(all)) expect(moment.text.length).toBeLessThanOrEqual(40);
  });

  it('一局的条数落在设计给的 6–9 区间里（四类事件各一次 + 每轮一个窗口）', () => {
    const gate = new VoiceGate('tft');
    const now = Date.UTC(2026, 10, 26, 14, 0);
    // 进局 → 第一次选秀 → 五次强化窗口 → 一次重复窗口。
    const rounds = [0, 1, 2, 3, 4].map((index) => ({
      at: new Date(now + (60 + index * 120) * 1000).toISOString(),
      count: 3,
    }));
    const said = [
      ...tftMoments(input({ previous: prev({ kind: 'lobby' }), now })),
      ...tftMoments(input({ facts: facts({ phase: 'draft' }), now: now + 60_000 })),
      ...rounds.flatMap((round) => {
        const when = Date.parse(round.at);
        return tftMoments(
          // 窗口那一行就是日志的最后一行：这是「正在选」的常态，而不是一分钟前的旧窗口。
          input({
            facts: facts({ phase: 'combat', at: round.at, choiceAt: round.at, choiceCount: round.count }),
            now: when,
          }),
        );
      }),
      ...tftMoments(input({ facts: facts({ choiceAt: rounds[0].at, choiceCount: 3 }), now: now + 900_000 })),
    ];
    for (const moment of sortByPriority(said)) gate.admit(moment, now);
    expect(gate.count).toBeGreaterThanOrEqual(6);
    expect(gate.count).toBeLessThanOrEqual(9);
    expect(VOICE_BUDGETS.tft.cap).toBe(10);
  });
});
