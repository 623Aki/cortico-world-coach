import { appendFileSync, mkdtempSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { judgeTftFromLog, parseTftLogStamp, reduceTftLog, TftLogWatcher, tftQueueKind, type TftLogFacts } from '../src/tftlog.ts';

/** 真实日志行（2026-11-26 实测，UTC 时间就是日志里写的那个）。 */
const QUEUE = '[2026.11.26-14.07.52:951][ 28]TFT: [Standalone] TFTLobbySubsystem_2147482174: Setting ActiveQueueId=[6080]; current=[0]';
const MODE = '[2026.11.26-14.07.52:952][ 28]TFT: [Standalone] TFTLobbySubsystem_2147482174: Selecting GameMode[自然之力 恭喜发财 (BETA)] with QueueId[6080]';
const MATCHMAKING = '[2026.11.26-14.07.55:375][152]TFT: [Standalone] TFTLobbySubsystem_2147482174: Entering LobbyState[ETFTLobbyState::Matchmaking]';
const AFK = '[2026.11.26-14.07.57:204][261]TFT: [Standalone] TFTLobbySubsystem_2147482174: Match found, showing AFK Check Modal';
const ACCEPTED = '[2026.11.26-14.08.06:501][819]TFT: [Standalone] TFTLobbySubsystem_2147482174: Accepted match';
const INGAME = '[2026.11.26-14.08.24:118][379]TFT: [Client] TFTLobbySubsystem_2147482174: Entering LobbyState[ETFTLobbyState::InGame]';
const COMBAT = '[2026.11.26-14.23.47:622][684]TFT: [Client] TFTPerformanceSubsystem_2147482144: Scheduled phase garbage collection - Phase[ETFTPhaseType::CombatDeparture]';
const CHOICES = '[2026.11.26-14.08.23:943][379]TFT: [Client] TFTAugmentPlayerSubsystem_2: Augment choice lifecycle Event[BeginGame] Initialized[1] ChoiceCount[3] ReceivedChoices[0]';
// 2026-11-30 16:10 实测：一局打完的两个状态。之前没登记，状态页于是印成「大厅」。
const END_OF_GAME_INTERSTITIAL = '[2026.11.30-08.10.40:198][615]TFT: [Standalone] TFTLobbySubsystem_2147482174: Entering LobbyState[ETFTLobbyState::EndOfGameInterstitial]';
const END_OF_GAME_SUMMARY = '[2026.11.30-08.10.40:198][615]TFT: [Standalone] TFTLobbySubsystem_2147482174: Entering LobbyState[ETFTLobbyState::EndOfGameSummary]';
const NOISE = '[2026.11.26-14.23.25:362][349]TFT: [Client] TFTCursorSubsystem_2147482210: Cursor style changed Style[ETFTCursorStyle::Drag]';

const stamp = (lines: string[], mtimeMs = Date.now()) => reduceTftLog(lines.join('\n'), mtimeMs);

describe('parseTftLogStamp', () => {
  it('把日志里的时间按 UTC 解析（本机 UTC+8，差 8 小时）', () => {
    expect(parseTftLogStamp(INGAME)).toBe('2026-11-26T14:08:24.118Z');
  });

  it('没有时间戳的行返回 null', () => {
    expect(parseTftLogStamp('TFT: no stamp here')).toBeNull();
  });
});

describe('reduceTftLog', () => {
  it('走得完整条流程：排队 → 待确认 → 局内', () => {
    const queued = stamp([QUEUE, MODE, MATCHMAKING]);
    expect(queued.lobbyState).toBe('matchmaking');
    expect(queued.queueId).toBe(6080);
    expect(queued.queueName).toBe('自然之力 恭喜发财 (BETA)');
    expect(queued.afkCheck).toBe(false);

    const waiting = stamp([QUEUE, MODE, MATCHMAKING, AFK]);
    expect(waiting.afkCheck).toBe(true);
    // 确认框的时间是**那一行**的，不是日志最后一行：同一个框在下一拍不会变成「新的一次」。
    expect(waiting.afkAt).toBe('2026-11-26T14:07:57.204Z');
    expect(waiting.at).toBe(waiting.afkAt);

    const playing = stamp([QUEUE, MODE, MATCHMAKING, AFK, ACCEPTED, INGAME, COMBAT]);
    expect(playing.lobbyState).toBe('ingame');
    // 进了对局，确认框那一轮已经过去，不能还挂着「在等接受」。
    expect(playing.afkCheck).toBe(false);
    expect(playing.phase).toBe('combat');
  });

  it('阶段只认日志里那三种，别的一概不猜', () => {
    expect(stamp([COMBAT]).phase).toBe('combat');
    expect(stamp(['[2026.11.26-14.23.47:622][684]TFT: Phase[ETFTPhaseType::Unknown]']).phase).toBe('');
  });

  it('强化候选数量从生命周期里读，0 与「没出现」要分开', () => {
    expect(stamp([CHOICES]).choiceCount).toBe(3);
    expect(stamp(['[2026.11.26-14.00.00:000][  1]TFT: Augment choice lifecycle ChoiceCount[0]']).choiceCount).toBe(0);
    expect(stamp([NOISE]).choiceCount).toBeNull();
  });

  it('强化窗口记下它自己那一行的时间与事件名（窗口的同一性只认这个）', () => {
    const facts = stamp([CHOICES]);
    expect(facts.choiceAt).toBe('2026-11-26T14:08:23.943Z');
    expect(facts.choiceEvent).toBe('BeginGame');

    // 第二个窗口是另一行：时间变了，事件名与数量可以一模一样。
    const second = '[2026.11.26-14.20.01:512][801]TFT: TFTAugmentPlayerSubsystem_2: Augment choice lifecycle Event[BeginGame] Initialized[1] ChoiceCount[3] ReceivedChoices[0]';
    const later = stamp([CHOICES, second]);
    expect(later.choiceAt).toBe('2026-11-26T14:20:01.512Z');
    expect(later.choiceCount).toBe(3);
  });

  it('只有 Exiting 没有 Entering 时，用退出的那个状态兜底', () => {
    const facts = stamp(['[2026.11.26-14.07.53:853][ 64]TFT: Exiting LobbyState[ETFTLobbyState::Frontend]']);
    expect(facts.lobbyState).toBe('frontend');
  });

  it('记录末行时间与文件年龄', () => {
    const facts = stamp([QUEUE], Date.now() - 5000);
    expect(facts.at).toBe('2026-11-26T14:07:52.951Z');
    expect(facts.firstAt).toBe('2026-11-26T14:07:52.951Z');
    expect(facts.ageMs).toBeGreaterThanOrEqual(4000);
  });
});

describe('tftQueueKind', () => {
  it('已知的云顶号段照旧归类，新号段一律算云顶其他', () => {
    expect(tftQueueKind(1100)).toBe('tft-ranked');
    expect(tftQueueKind(1090)).toBe('tft-normal');
    // 6080 是恭喜发财，队列表里还没有这个号，但在云顶里就该算云顶。
    expect(tftQueueKind(6080)).toBe('tft-other');
    expect(tftQueueKind(null)).toBeNull();
  });
});

describe('judgeTftFromLog', () => {
  const facts = (over: Partial<TftLogFacts> = {}): TftLogFacts => ({
    at: new Date().toISOString(),
    firstAt: null,
    lobbyState: 'frontend',
    phase: '',
    queueId: null,
    queueName: '',
    afkCheck: false,
    afkAt: null,
    choiceCount: null,
    choiceAt: null,
    choiceEvent: '',
    ageMs: 1000,
    ...over,
  });

  it('日志说 InGame 就是局内，并带上阶段与队列', () => {
    const state = judgeTftFromLog(
      facts({ lobbyState: 'ingame', phase: 'combat', queueId: 6080, queueName: '自然之力 恭喜发财 (BETA)' }),
      { clientUp: true, lolInGame: false },
    );
    expect(state.kind).toBe('ingame');
    expect(state.phase).toBe('combat');
    expect(state.queueKind).toBe('tft-other');
    expect(state.queueName).toContain('恭喜发财');
    expect(state.why).toContain('LobbyState=ingame');
  });

  it('确认框在等就是待确认，不冒充排队中', () => {
    const state = judgeTftFromLog(facts({ lobbyState: 'matchmaking', afkCheck: true }), { clientUp: true, lolInGame: false });
    expect(state.kind).toBe('matchmaking');
    expect(state.label).toBe('待确认');
    expect(state.why).toContain('确认框');
  });

  it('排队中与大厅分开', () => {
    expect(judgeTftFromLog(facts({ lobbyState: 'matchmaking' }), { clientUp: true, lolInGame: false }).label).toBe('排队中');
    expect(judgeTftFromLog(facts({ lobbyState: 'frontend' }), { clientUp: true, lolInGame: false }).kind).toBe('lobby');
  });

  it('局末两个状态都认作「结算」，不再落回 unknown 说「还没出现状态切换」', () => {
    for (const line of [END_OF_GAME_INTERSTITIAL, END_OF_GAME_SUMMARY]) {
      expect(stamp([INGAME, line]).lobbyState).toBe('endofgame');
      const state = judgeTftFromLog(facts({ lobbyState: 'endofgame' }), { clientUp: true, lolInGame: false });
      // 不在局内是这一条的要点：`syncTftVoice` 靠它把「这一局结束了」判出来。
      expect(state.kind).toBe('lobby');
      expect(state.label).toBe('结算');
      expect(state.why).toContain('结算');
    }
  });

  it('离开局内会把阶段与强化窗口一起清掉，不留上一局的残值', () => {
    const leaving = stamp([INGAME, COMBAT, CHOICES, END_OF_GAME_SUMMARY]);
    expect(leaving.phase).toBe('');
    expect(leaving.choiceCount).toBeNull();
    expect(leaving.choiceAt).toBeNull();
  });

  it('日志很久没写时明说过期，而不是照抄旧状态', () => {
    const state = judgeTftFromLog(facts({ lobbyState: 'ingame', ageMs: 600_000 }), { clientUp: true, lolInGame: false });
    expect(state.why).toContain('没动');
  });

  it('LoL 在打一局时，云顶一律算大厅', () => {
    const state = judgeTftFromLog(facts({ lobbyState: 'ingame' }), { clientUp: true, lolInGame: true });
    expect(state.kind).toBe('lobby');
    expect(state.why).toContain('英雄联盟');
  });

  it('TFT 进程不在时什么都不判', () => {
    const state = judgeTftFromLog(facts(), { clientUp: false, lolInGame: false });
    expect(state.kind).toBe('absent');
  });

  it('日志里还没出现状态切换时，说清是「还没读到」', () => {
    const state = judgeTftFromLog(facts({ lobbyState: 'unknown' }), { clientUp: true, lolInGame: false });
    expect(state.why).toContain('还没出现状态切换');
  });
});

describe('TftLogWatcher（TF1：增量读）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tft-log-'));
  const path = join(dir, 'TFT.log');

  afterEach(() => {
    try {
      truncateSync(path, 0);
    } catch {
      // 文件还不存在就算了。
    }
  });

  it('第一拍建立基线，之后只吃新增行，历史事实仍然连续', () => {
    writeFileSync(path, [QUEUE, MODE, MATCHMAKING].join('\n') + '\n');
    const watcher = new TftLogWatcher(path);
    const first = watcher.poll();
    expect(first?.lobbyState).toBe('matchmaking');
    expect(first?.queueId).toBe(6080);

    // 只追加了「确认框」那一行：队列号来自上一拍，说明状态是累积的而不是每拍重算。
    appendFileSync(path, AFK + '\n');
    const second = watcher.poll();
    expect(second?.afkCheck).toBe(true);
    expect(second?.queueId).toBe(6080);

    appendFileSync(path, ACCEPTED + '\n' + INGAME + '\n' + COMBAT + '\n');
    const third = watcher.poll();
    expect(third?.lobbyState).toBe('ingame');
    expect(third?.phase).toBe('combat');
    expect(third?.afkCheck).toBe(false);
  });

  it('写了一半的行留到下一拍，不把半截行喂进状态机', () => {
    writeFileSync(path, [QUEUE, MODE].join('\n') + '\n');
    const watcher = new TftLogWatcher(path);
    expect(watcher.poll()?.lobbyState).toBe('unknown');

    const half = MATCHMAKING.slice(0, 30);
    appendFileSync(path, half);
    expect(watcher.poll()?.lobbyState).toBe('unknown'); // 没有换行：一个字都不认

    appendFileSync(path, MATCHMAKING.slice(30) + '\n');
    expect(watcher.poll()?.lobbyState).toBe('matchmaking');
  });

  it('文件变小（轮转 / 截断）时重建基线，不残留上一局的局内状态', () => {
    writeFileSync(path, [QUEUE, MODE, MATCHMAKING, AFK, ACCEPTED, INGAME].join('\n') + '\n');
    const watcher = new TftLogWatcher(path);
    expect(watcher.poll()?.lobbyState).toBe('ingame');

    // 新的一份日志：比上次短，且没有 InGame。
    writeFileSync(path, [QUEUE, MODE].join('\n') + '\n');
    const after = watcher.poll();
    expect(after?.lobbyState).toBe('unknown');
    expect(after?.queueId).toBe(6080);
  });

  it('日志不在时返回 null（「没有来源」不是「不在对局」）', () => {
    const watcher = new TftLogWatcher(join(dir, 'nope', 'TFT.log'));
    expect(watcher.poll()).toBeNull();
  });
});
